const http = require('node:http');
const path = require('node:path');
const express = require('express');
const { WebSocketServer } = require('ws');
const { VanStore, normalizeVanId } = require('./store');

function createTrackerServer({ dbPath } = {}) {
  const store = new VanStore(dbPath);
  const app = express();

  app.use(express.json());
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') {
      res.sendStatus(204);
      return;
    }
    next();
  });

  app.use(express.static(path.join(__dirname, '..', 'public')));

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws' });

  function broadcastToVan(vanId, message) {
    const target = normalizeVanId(vanId);
    const payload = JSON.stringify(message);
    for (const client of wss.clients) {
      if (
        client.readyState === 1 &&
        (client.subscribeAll || client.subscribedVanIds.has(target))
      ) {
        client.send(payload);
      }
    }
  }

  function sendVanBundle(ws, vanId) {
    const bundle = store.getVanBundle(vanId);
    if (bundle) {
      ws.send(JSON.stringify({ type: 'van_state', ...bundle }));
      return;
    }
    ws.send(JSON.stringify({
      type: 'van_state',
      van: {
        vanId,
        name: `School Van ${vanId}`,
        driverName: '',
        lat: null,
        lng: null,
        speedKmh: 0,
        bearing: 0,
        accuracyMeters: 0,
        isLive: false,
        updatedAt: null
      },
      trail: [],
      stops: []
    }));
  }

  function parseRequestedVanIds(msg) {
    const rawList = Array.isArray(msg.vanIds)
      ? msg.vanIds
      : String(msg.vanId || '').split(',');
    const unique = [];
    for (const item of rawList) {
      const normalized = normalizeVanId(item);
      if (normalized && !unique.includes(normalized)) {
        unique.push(normalized);
      }
    }
    return unique;
  }

  wss.on('connection', (ws) => {
    ws.subscribedVanIds = new Set();
    ws.subscribeAll = false;
    ws.driverVanId = null;
    ws.isAlive = true;

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        ws.send(JSON.stringify({ type: 'error', message: 'Invalid JSON payload' }));
        return;
      }

      if (!msg || typeof msg.type !== 'string') {
        ws.send(JSON.stringify({ type: 'error', message: 'Message type is required' }));
        return;
      }

      try {
        if (msg.type === 'subscribe') {
          const requested = parseRequestedVanIds(msg);
          if (requested.length === 0) {
            ws.send(JSON.stringify({ type: 'error', message: 'vanId or vanIds is required' }));
            return;
          }

          ws.subscribedVanIds.clear();
          if (requested.includes('*')) {
            ws.subscribeAll = true;
            for (const van of store.listVans()) {
              sendVanBundle(ws, van.vanId);
            }
          } else {
            ws.subscribeAll = false;
            for (const vanId of requested) {
              ws.subscribedVanIds.add(vanId);
              sendVanBundle(ws, vanId);
            }
          }
          return;
        }

        if (msg.type === 'driver_location') {
          const van = store.updateDriverLocation(msg);
          ws.driverVanId = van.vanId;
          ws.driverPin = String(msg.driverPin || '').trim();
          ws.send(JSON.stringify({ type: 'ack', vanId: van.vanId, updatedAt: van.updatedAt }));
          broadcastToVan(van.vanId, { type: 'location_update', van });
          return;
        }

        if (msg.type === 'driver_stop') {
          const van = store.markVanOffline(msg.vanId || ws.driverVanId, msg.driverPin);
          ws.driverVanId = null;
          ws.send(JSON.stringify({ type: 'ack_stop', vanId: van.vanId }));
          broadcastToVan(van.vanId, { type: 'van_status', van });
          return;
        }

        if (msg.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong', now: Date.now() }));
          return;
        }

        ws.send(JSON.stringify({ type: 'error', message: `Unknown message type: ${msg.type}` }));
      } catch (err) {
        ws.send(JSON.stringify({ type: 'error', message: err.message || 'Server error' }));
      }
    });

    ws.on('close', () => {
      if (ws.driverVanId) {
        try {
          const van = store.markVanOffline(ws.driverVanId, ws.driverPin);
          broadcastToVan(van.vanId, { type: 'van_status', van });
        } catch {
          // Ignore cleanup errors if van was removed.
        }
      }
    });
  });

  const heartbeat = setInterval(() => {
    for (const client of wss.clients) {
      if (!client.isAlive) {
        client.terminate();
        continue;
      }
      client.isAlive = false;
      client.ping();
    }
  }, 30000);
  heartbeat.unref();

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'school-van-tracker', timestamp: Date.now() });
  });

  app.get('/api/vans', (_req, res) => {
    res.json({ vans: store.listVans() });
  });

  app.get('/api/vans/:vanId', (req, res) => {
    const bundle = store.getVanBundle(req.params.vanId);
    if (!bundle) {
      res.status(404).json({ error: 'Van not found' });
      return;
    }
    res.json(bundle);
  });

  app.get('/api/vans/:vanId/history', (req, res) => {
    const van = store.getVan(req.params.vanId);
    if (!van) {
      res.status(404).json({ error: 'Van not found' });
      return;
    }
    res.json({ vanId: van.vanId, trail: store.getHistory(van.vanId, req.query.limit) });
  });

  app.post('/api/vans', (req, res) => {
    try {
      const van = store.upsertVan(req.body || {});
      res.status(201).json({ van });
    } catch (err) {
      res.status(err.statusCode || 400).json({ error: err.message });
    }
  });

  app.post('/api/vans/:vanId/location', (req, res) => {
    try {
      const van = store.updateDriverLocation({
        ...(req.body || {}),
        vanId: req.params.vanId
      });
      broadcastToVan(van.vanId, { type: 'location_update', van });
      res.json({ van });
    } catch (err) {
      res.status(err.statusCode || 400).json({ error: err.message });
    }
  });

  app.post('/api/vans/:vanId/stop', (req, res) => {
    try {
      const van = store.markVanOffline(req.params.vanId, req.body?.driverPin);
      broadcastToVan(van.vanId, { type: 'van_status', van });
      res.json({ van });
    } catch (err) {
      res.status(err.statusCode || 400).json({ error: err.message });
    }
  });

  app.put('/api/vans/:vanId/stops', (req, res) => {
    try {
      const vanId = normalizeVanId(req.params.vanId);
      const stops = store.replaceStops(vanId, req.body?.driverPin, req.body?.stops);
      broadcastToVan(vanId, { type: 'van_stops', vanId, stops });
      res.json({ vanId, stops });
    } catch (err) {
      res.status(err.statusCode || 400).json({ error: err.message });
    }
  });

  app.delete('/api/vans/:vanId/history', (req, res) => {
    try {
      const pin = req.body?.driverPin ?? req.query?.driverPin;
      const vanId = store.clearHistory(req.params.vanId, pin);
      broadcastToVan(vanId, { type: 'trail_cleared', vanId });
      res.json({ vanId, cleared: true });
    } catch (err) {
      res.status(err.statusCode || 400).json({ error: err.message });
    }
  });

  function closeAll() {
    clearInterval(heartbeat);
    for (const client of wss.clients) {
      client.terminate();
    }
    wss.close();
    store.close();
  }

  return { app, server, wss, store, closeAll };
}

module.exports = { createTrackerServer };
