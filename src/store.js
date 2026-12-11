const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const MAX_HISTORY_POINTS = 200;

function normalizeVanId(vanId) {
  return String(vanId || '').trim().toUpperCase();
}

function toFiniteNumber(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

class VanStore {
  constructor(dbPath = path.join(__dirname, '..', 'data', 'van-tracker.db')) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
    this.seedDefaults();
  }

  initSchema() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS vans (
        van_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        driver_name TEXT NOT NULL DEFAULT '',
        driver_pin TEXT NOT NULL,
        lat REAL,
        lng REAL,
        speed_kmh REAL NOT NULL DEFAULT 0,
        bearing REAL NOT NULL DEFAULT 0,
        accuracy_m REAL NOT NULL DEFAULT 0,
        is_live INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS stops (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        van_id TEXT NOT NULL,
        name TEXT NOT NULL,
        lat REAL NOT NULL,
        lng REAL NOT NULL,
        seq INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (van_id) REFERENCES vans(van_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS location_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        van_id TEXT NOT NULL,
        lat REAL NOT NULL,
        lng REAL NOT NULL,
        speed_kmh REAL NOT NULL DEFAULT 0,
        bearing REAL NOT NULL DEFAULT 0,
        recorded_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_history_van_time
        ON location_history (van_id, recorded_at DESC, id DESC);
    `);
  }

  seedDefaults() {
    const existing = this.db.prepare('SELECT van_id FROM vans WHERE van_id = ?').get('VAN-101');
    if (!existing) {
      this.db.prepare(`
        INSERT INTO vans (van_id, name, driver_name, driver_pin, lat, lng, speed_kmh, bearing, accuracy_m, is_live, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, 0, NULL)
      `).run('VAN-101', 'Morning School Route A', 'Demo Driver', '1234', 28.6139, 77.2090);

      const insertStop = this.db.prepare(`
        INSERT INTO stops (van_id, name, lat, lng, seq) VALUES (?, ?, ?, ?, ?)
      `);
      insertStop.run('VAN-101', 'Greenwood Public School', 28.6139, 77.2090, 1);
      insertStop.run('VAN-101', 'Central Park Gate', 28.6185, 77.2145, 2);
      insertStop.run('VAN-101', 'Sunrise Apartments', 28.6230, 77.2195, 3);
    }
  }

  mapVanRow(row) {
    if (!row) return null;
    return {
      vanId: row.van_id,
      name: row.name,
      driverName: row.driver_name,
      lat: row.lat,
      lng: row.lng,
      speedKmh: row.speed_kmh,
      bearing: row.bearing,
      accuracyMeters: row.accuracy_m,
      isLive: Boolean(row.is_live),
      updatedAt: row.updated_at
    };
  }

  listVans() {
    const rows = this.db.prepare(`
      SELECT van_id, name, driver_name, lat, lng, speed_kmh, bearing, accuracy_m, is_live, updated_at
      FROM vans
      ORDER BY is_live DESC, van_id ASC
    `).all();
    return rows.map((row) => this.mapVanRow(row));
  }

  getVan(vanId) {
    const id = normalizeVanId(vanId);
    if (!id) return null;
    const row = this.db.prepare(`
      SELECT van_id, name, driver_name, lat, lng, speed_kmh, bearing, accuracy_m, is_live, updated_at
      FROM vans
      WHERE van_id = ?
    `).get(id);
    return this.mapVanRow(row);
  }

  getStops(vanId) {
    const id = normalizeVanId(vanId);
    return this.db.prepare(`
      SELECT id, van_id AS vanId, name, lat, lng, seq
      FROM stops
      WHERE van_id = ?
      ORDER BY seq ASC, id ASC
    `).all(id);
  }

  getHistory(vanId, limit = 100) {
    const id = normalizeVanId(vanId);
    const safeLimit = Math.max(1, Math.min(MAX_HISTORY_POINTS, toFiniteNumber(limit, 100)));
    const rows = this.db.prepare(`
      SELECT lat, lng, speed_kmh AS speedKmh, bearing, recorded_at AS recordedAt
      FROM location_history
      WHERE van_id = ?
      ORDER BY id DESC
      LIMIT ?
    `).all(id, safeLimit);
    return rows.reverse();
  }

  getVanBundle(vanId) {
    const van = this.getVan(vanId);
    if (!van) return null;
    return {
      van,
      trail: this.getHistory(van.vanId, 120),
      stops: this.getStops(van.vanId)
    };
  }

  upsertVan({ vanId, name, driverName, driverPin }) {
    const id = normalizeVanId(vanId);
    if (!id) throw new Error('vanId is required');
    const pin = String(driverPin || '').trim();
    if (!pin) throw new Error('driverPin is required');

    const existing = this.db.prepare('SELECT van_id, driver_pin, name, driver_name FROM vans WHERE van_id = ?').get(id);
    if (existing) {
      if (existing.driver_pin !== pin) {
        const err = new Error('Invalid driver PIN for existing van');
        err.statusCode = 403;
        throw err;
      }
      this.db.prepare(`
        UPDATE vans
        SET name = ?, driver_name = ?
        WHERE van_id = ?
      `).run(
        String(name || existing.name).trim(),
        String(driverName ?? existing.driver_name).trim(),
        id
      );
    } else {
      this.db.prepare(`
        INSERT INTO vans (van_id, name, driver_name, driver_pin, is_live)
        VALUES (?, ?, ?, ?, 0)
      `).run(id, String(name || id).trim(), String(driverName || '').trim(), pin);
    }
    return this.getVan(id);
  }

  verifyOrRegisterVanForDriver(vanId, driverPin, driverName, defaultLive = 1) {
    const id = normalizeVanId(vanId);
    const pin = String(driverPin || '').trim();
    if (!id || !pin) {
      const err = new Error('vanId and driverPin are required');
      err.statusCode = 400;
      throw err;
    }

    const existing = this.db.prepare('SELECT van_id, driver_pin FROM vans WHERE van_id = ?').get(id);
    if (!existing) {
      this.db.prepare(`
        INSERT INTO vans (van_id, name, driver_name, driver_pin, is_live)
        VALUES (?, ?, ?, ?, ?)
      `).run(id, `School Van ${id}`, String(driverName || 'Driver').trim(), pin, defaultLive ? 1 : 0);
      return;
    }

    if (existing.driver_pin !== pin) {
      const err = new Error('Invalid driver PIN');
      err.statusCode = 403;
      throw err;
    }
  }

  updateDriverLocation(payload) {
    const id = normalizeVanId(payload.vanId);
    const lat = Number(payload.lat);
    const lng = Number(payload.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      const err = new Error('Valid lat and lng coordinates are required');
      err.statusCode = 400;
      throw err;
    }

    this.verifyOrRegisterVanForDriver(id, payload.driverPin, payload.driverName);

    const speedKmh = Math.max(0, toFiniteNumber(payload.speedKmh, 0));
    const bearing = ((toFiniteNumber(payload.bearing, 0) % 360) + 360) % 360;
    const accuracyMeters = Math.max(0, toFiniteNumber(payload.accuracyMeters, 0));
    const updatedAt = toFiniteNumber(payload.timestamp, Date.now()) || Date.now();
    const driverName = payload.driverName != null ? String(payload.driverName).trim() : null;

    if (driverName) {
      this.db.prepare(`
        UPDATE vans
        SET driver_name = ?, lat = ?, lng = ?, speed_kmh = ?, bearing = ?, accuracy_m = ?, is_live = 1, updated_at = ?
        WHERE van_id = ?
      `).run(driverName, lat, lng, speedKmh, bearing, accuracyMeters, updatedAt, id);
    } else {
      this.db.prepare(`
        UPDATE vans
        SET lat = ?, lng = ?, speed_kmh = ?, bearing = ?, accuracy_m = ?, is_live = 1, updated_at = ?
        WHERE van_id = ?
      `).run(lat, lng, speedKmh, bearing, accuracyMeters, updatedAt, id);
    }

    this.db.prepare(`
      INSERT INTO location_history (van_id, lat, lng, speed_kmh, bearing, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, lat, lng, speedKmh, bearing, updatedAt);

    // Keep history bounded so local storage stays small over months of trips.
    this.db.prepare(`
      DELETE FROM location_history
      WHERE van_id = ?
        AND id NOT IN (
          SELECT id FROM location_history
          WHERE van_id = ?
          ORDER BY id DESC
          LIMIT ?
        )
    `).run(id, id, MAX_HISTORY_POINTS);

    return this.getVan(id);
  }

  markVanOffline(vanId, driverPin) {
    const id = normalizeVanId(vanId);
    const existing = this.db.prepare('SELECT van_id, driver_pin FROM vans WHERE van_id = ?').get(id);
    if (!existing) {
      const err = new Error('Van not found');
      err.statusCode = 404;
      throw err;
    }
    if (driverPin !== undefined && existing.driver_pin !== String(driverPin).trim()) {
      const err = new Error('Invalid driver PIN');
      err.statusCode = 403;
      throw err;
    }
    const updatedAt = Date.now();
    this.db.prepare(`
      UPDATE vans SET is_live = 0, speed_kmh = 0, updated_at = ? WHERE van_id = ?
    `).run(updatedAt, id);
    return this.getVan(id);
  }

  replaceStops(vanId, driverPin, stops) {
    const id = normalizeVanId(vanId);
    this.verifyOrRegisterVanForDriver(id, driverPin, 'Driver', 0);
    if (!Array.isArray(stops)) {
      const err = new Error('stops must be an array');
      err.statusCode = 400;
      throw err;
    }

    this.db.prepare('DELETE FROM stops WHERE van_id = ?').run(id);
    const insertStop = this.db.prepare(`
      INSERT INTO stops (van_id, name, lat, lng, seq) VALUES (?, ?, ?, ?, ?)
    `);
    stops.forEach((stop, index) => {
      const lat = Number(stop.lat);
      const lng = Number(stop.lng);
      const name = String(stop.name || `Stop ${index + 1}`).trim();
      const seq = toFiniteNumber(stop.seq, index + 1);
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        insertStop.run(id, name, lat, lng, seq);
      }
    });
    return this.getStops(id);
  }

  clearHistory(vanId, driverPin) {
    const id = normalizeVanId(vanId);
    const existing = this.db.prepare('SELECT van_id, driver_pin FROM vans WHERE van_id = ?').get(id);
    if (!existing) {
      const err = new Error('Van not found');
      err.statusCode = 404;
      throw err;
    }
    if (existing.driver_pin !== String(driverPin || '').trim()) {
      const err = new Error('Invalid driver PIN');
      err.statusCode = 403;
      throw err;
    }
    this.db.prepare('DELETE FROM location_history WHERE van_id = ?').run(id);
    return id;
  }

  close() {
    this.db.close();
  }
}

module.exports = { VanStore, normalizeVanId };
