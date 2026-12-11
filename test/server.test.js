const test = require('node:test');
const assert = require('node:assert/strict');
const { WebSocket } = require('ws');
const { createTrackerServer } = require('../src/app');

async function startTestServer() {
  const ctx = createTrackerServer({ dbPath: ':memory:' });
  await new Promise((resolve) => ctx.server.listen(0, '127.0.0.1', resolve));
  const addr = ctx.server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const wsUrl = `ws://127.0.0.1:${addr.port}/ws`;
  return { ...ctx, baseUrl, wsUrl };
}

async function closeTestServer(ctx) {
  ctx.closeAll();
  await new Promise((resolve) => ctx.server.close(resolve));
}

function waitForMessage(ws, predicate) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for WebSocket message')), 4000);
    const handler = (raw) => {
      const parsed = JSON.parse(raw.toString('utf8'));
      if (predicate(parsed)) {
        clearTimeout(timer);
        ws.off('message', handler);
        resolve(parsed);
      }
    };
    ws.on('message', handler);
  });
}

test('health endpoint and seeded VAN-101 exist', async () => {
  const ctx = await startTestServer();
  try {
    const health = await fetch(`${ctx.baseUrl}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);

    const list = await fetch(`${ctx.baseUrl}/api/vans`).then((r) => r.json());
    assert.ok(Array.isArray(list.vans));
    assert.equal(list.vans[0].vanId, 'VAN-101');
  } finally {
    await closeTestServer(ctx);
  }
});

test('driver streams live location over WebSocket to subscribed parent', async () => {
  const ctx = await startTestServer();
  const parentWs = new WebSocket(ctx.wsUrl);
  const driverWs = new WebSocket(ctx.wsUrl);

  try {
    await Promise.all([
      new Promise((resolve) => parentWs.once('open', resolve)),
      new Promise((resolve) => driverWs.once('open', resolve))
    ]);

    const initialStatePromise = waitForMessage(parentWs, (m) => m.type === 'van_state');
    parentWs.send(JSON.stringify({ type: 'subscribe', vanId: 'VAN-101' }));
    const initialState = await initialStatePromise;
    assert.equal(initialState.van.vanId, 'VAN-101');
    assert.equal(initialState.stops.length, 3);

    const updatePromise = waitForMessage(parentWs, (m) => m.type === 'location_update');
    const ackPromise = waitForMessage(driverWs, (m) => m.type === 'ack');
    driverWs.send(JSON.stringify({
      type: 'driver_location',
      vanId: 'VAN-101',
      driverPin: '1234',
      driverName: 'Ramesh',
      lat: 28.6152,
      lng: 77.2111,
      speedKmh: 34.5,
      bearing: 90,
      accuracyMeters: 6
    }));

    const [ack, update] = await Promise.all([ackPromise, updatePromise]);
    assert.equal(ack.vanId, 'VAN-101');
    assert.equal(update.van.isLive, true);
    assert.equal(update.van.driverName, 'Ramesh');
    assert.equal(update.van.lat, 28.6152);
    assert.equal(update.van.speedKmh, 34.5);

    const stopUpdatePromise = waitForMessage(parentWs, (m) => m.type === 'van_status');
    driverWs.send(JSON.stringify({ type: 'driver_stop', vanId: 'VAN-101', driverPin: '1234' }));
    const stopUpdate = await stopUpdatePromise;
    assert.equal(stopUpdate.van.isLive, false);
  } finally {
    parentWs.terminate();
    driverWs.terminate();
    await closeTestServer(ctx);
  }
});

test('REST location endpoint rejects invalid PIN and records history for valid PIN', async () => {
  const ctx = await startTestServer();
  try {
    const badRes = await fetch(`${ctx.baseUrl}/api/vans/VAN-101/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ driverPin: '9999', lat: 28.62, lng: 77.22 })
    });
    assert.equal(badRes.status, 403);

    const okRes = await fetch(`${ctx.baseUrl}/api/vans/VAN-101/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ driverPin: '1234', lat: 28.621, lng: 77.222, speedKmh: 28 })
    });
    assert.equal(okRes.status, 200);

    const history = await fetch(`${ctx.baseUrl}/api/vans/VAN-101/history`).then((r) => r.json());
    assert.equal(history.trail.length, 1);
    assert.equal(history.trail[0].lat, 28.621);
  } finally {
    await closeTestServer(ctx);
  }
});

test('parent can subscribe to multiple specific van IDs and ignore others', async () => {
  const ctx = await startTestServer();
  const parentWs = new WebSocket(ctx.wsUrl);
  try {
    await new Promise((resolve) => parentWs.once('open', resolve));

    const received = [];
    parentWs.on('message', (raw) => received.push(JSON.parse(raw.toString('utf8'))));

    parentWs.send(JSON.stringify({ type: 'subscribe', vanIds: ['VAN-101', 'VAN-202'] }));
    await new Promise((resolve) => setTimeout(resolve, 60));

    const initialIds = received.filter((m) => m.type === 'van_state').map((m) => m.van.vanId);
    assert.deepEqual(initialIds, ['VAN-101', 'VAN-202']);

    // Unsubscribed van VAN-303 should not be pushed to this parent
    await fetch(`${ctx.baseUrl}/api/vans/VAN-303/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ driverPin: '5678', lat: 28.63, lng: 77.23, speedKmh: 20 })
    });

    const van202Update = waitForMessage(
      parentWs,
      (m) => m.type === 'location_update' && m.van.vanId === 'VAN-202'
    );
    await fetch(`${ctx.baseUrl}/api/vans/VAN-202/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ driverPin: '4321', lat: 28.64, lng: 77.24, speedKmh: 31 })
    });
    const update = await van202Update;
    assert.equal(update.van.lat, 28.64);
    assert.equal(
      received.some((m) => m.type === 'location_update' && m.van.vanId === 'VAN-303'),
      false
    );
  } finally {
    parentWs.terminate();
    await closeTestServer(ctx);
  }
});

test('route stops can be set/changed and trail cleared with live WebSocket broadcast', async () => {
  const ctx = await startTestServer();
  const parentWs = new WebSocket(ctx.wsUrl);
  try {
    await new Promise((resolve) => parentWs.once('open', resolve));
    const initPromise = waitForMessage(parentWs, (m) => m.type === 'van_state');
    parentWs.send(JSON.stringify({ type: 'subscribe', vanId: 'VAN-404' }));
    await initPromise;

    const stopsPromise = waitForMessage(parentWs, (m) => m.type === 'van_stops');
    const putRes = await fetch(`${ctx.baseUrl}/api/vans/VAN-404/stops`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        driverPin: '9876',
        stops: [
          { seq: 1, name: 'School Gate', lat: 28.61, lng: 77.20 },
          { seq: 2, name: 'Oak Street', lat: 28.62, lng: 77.21 }
        ]
      })
    });
    assert.equal(putRes.status, 200);
    const stopsMsg = await stopsPromise;
    assert.equal(stopsMsg.stops.length, 2);
    assert.equal(stopsMsg.stops[1].name, 'Oak Street');

    await fetch(`${ctx.baseUrl}/api/vans/VAN-404/location`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ driverPin: '9876', lat: 28.615, lng: 77.205 })
    });

    const clearPromise = waitForMessage(parentWs, (m) => m.type === 'trail_cleared');
    const delRes = await fetch(`${ctx.baseUrl}/api/vans/VAN-404/history`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ driverPin: '9876' })
    });
    assert.equal(delRes.status, 200);
    const clearMsg = await clearPromise;
    assert.equal(clearMsg.vanId, 'VAN-404');
  } finally {
    parentWs.terminate();
    await closeTestServer(ctx);
  }
});
