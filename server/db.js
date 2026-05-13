/**
 * SQLite database setup + helpers.
 * Schema is created on first run. All queries are synchronous via better-sqlite3.
 */
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const DB_PATH = path.join(__dirname, '..', 'data', 'ring-cameras.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS locations (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    first_seen INTEGER NOT NULL,
    last_seen INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS cameras (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT,
    location_id TEXT,
    first_seen INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    FOREIGN KEY (location_id) REFERENCES locations(id)
  );

  CREATE TABLE IF NOT EXISTS snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    camera_id TEXT NOT NULL,
    ts INTEGER NOT NULL,
    battery_level INTEGER,
    battery_level_2 INTEGER,
    battery_status TEXT,
    signal_strength_dbm INTEGER,
    signal_category TEXT,
    wifi_network TEXT,
    firmware TEXT,
    is_offline INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (camera_id) REFERENCES cameras(id)
  );

  CREATE INDEX IF NOT EXISTS idx_snapshots_camera_ts ON snapshots(camera_id, ts DESC);
  CREATE INDEX IF NOT EXISTS idx_snapshots_ts ON snapshots(ts);

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
`);

// ---------- Prepared statements ----------

const upsertLocationStmt = db.prepare(`
  INSERT INTO locations (id, name, first_seen, last_seen)
  VALUES (@id, @name, @now, @now)
  ON CONFLICT(id) DO UPDATE SET
    name = excluded.name,
    last_seen = excluded.last_seen
`);

const upsertCameraStmt = db.prepare(`
  INSERT INTO cameras (id, name, kind, location_id, first_seen, last_seen)
  VALUES (@id, @name, @kind, @location_id, @now, @now)
  ON CONFLICT(id) DO UPDATE SET
    name = excluded.name,
    kind = excluded.kind,
    location_id = excluded.location_id,
    last_seen = excluded.last_seen
`);

const insertSnapshotStmt = db.prepare(`
  INSERT INTO snapshots
    (camera_id, ts, battery_level, battery_level_2, battery_status,
     signal_strength_dbm, signal_category, wifi_network, firmware, is_offline)
  VALUES
    (@camera_id, @ts, @battery_level, @battery_level_2, @battery_status,
     @signal_strength_dbm, @signal_category, @wifi_network, @firmware, @is_offline)
`);

function upsertLocation(loc) {
  upsertLocationStmt.run({ id: String(loc.id), name: loc.name, now: Date.now() });
}

function upsertCamera(cam) {
  upsertCameraStmt.run({
    id: String(cam.id),
    name: cam.name,
    kind: cam.kind || null,
    location_id: cam.location_id ? String(cam.location_id) : null,
    now: Date.now(),
  });
}

function insertSnapshot(snap) {
  insertSnapshotStmt.run({
    camera_id: String(snap.camera_id),
    ts: snap.ts,
    battery_level: snap.battery_level ?? null,
    battery_level_2: snap.battery_level_2 ?? null,
    battery_status: snap.battery_status ?? null,
    signal_strength_dbm: snap.signal_strength_dbm ?? null,
    signal_category: snap.signal_category ?? null,
    wifi_network: snap.wifi_network ?? null,
    firmware: snap.firmware ?? null,
    is_offline: snap.is_offline ? 1 : 0,
  });
}

// ---------- Read queries used by the API ----------

const latestSnapshotPerCameraSql = `
  SELECT s.*
  FROM snapshots s
  INNER JOIN (
    SELECT camera_id, MAX(ts) AS max_ts
    FROM snapshots
    GROUP BY camera_id
  ) latest
    ON s.camera_id = latest.camera_id AND s.ts = latest.max_ts
`;

function getAllCamerasWithLatest() {
  return db.prepare(`
    SELECT
      c.id            AS camera_id,
      c.name          AS camera_name,
      c.kind          AS camera_kind,
      c.location_id   AS location_id,
      l.name          AS location_name,
      s.ts            AS snapshot_ts,
      s.battery_level,
      s.battery_level_2,
      s.battery_status,
      s.signal_strength_dbm,
      s.signal_category,
      s.wifi_network,
      s.firmware,
      s.is_offline
    FROM cameras c
    LEFT JOIN locations l ON l.id = c.location_id
    LEFT JOIN ( ${latestSnapshotPerCameraSql} ) s ON s.camera_id = c.id
    ORDER BY l.name COLLATE NOCASE, c.name COLLATE NOCASE
  `).all();
}

function getHistory(cameraId, sinceTs) {
  return db.prepare(`
    SELECT ts, battery_level, battery_level_2, signal_strength_dbm, signal_category, is_offline
    FROM snapshots
    WHERE camera_id = ? AND ts >= ?
    ORDER BY ts ASC
  `).all(cameraId, sinceTs);
}

function getCamera(cameraId) {
  return db.prepare(`
    SELECT c.*, l.name AS location_name
    FROM cameras c
    LEFT JOIN locations l ON l.id = c.location_id
    WHERE c.id = ?
  `).get(cameraId);
}

function pruneOlderThan(tsCutoff) {
  return db.prepare(`DELETE FROM snapshots WHERE ts < ?`).run(tsCutoff).changes;
}

// ---------- settings ----------

const getSettingStmt = db.prepare(`SELECT value FROM settings WHERE key = ?`);
const setSettingStmt = db.prepare(`
  INSERT INTO settings (key, value, updated_at)
  VALUES (@key, @value, @now)
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
`);
const listSettingsStmt = db.prepare(`SELECT key, value, updated_at FROM settings`);

function getSetting(key, fallback = null) {
  const row = getSettingStmt.get(key);
  return row ? row.value : fallback;
}
function setSetting(key, value) {
  setSettingStmt.run({ key, value: String(value), now: Date.now() });
}
function listSettings() {
  return listSettingsStmt.all();
}

function getStats() {
  const totals = db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM cameras)   AS cameras,
      (SELECT COUNT(*) FROM locations) AS locations,
      (SELECT COUNT(*) FROM snapshots) AS snapshots,
      (SELECT MIN(ts)  FROM snapshots) AS earliest_ts,
      (SELECT MAX(ts)  FROM snapshots) AS latest_ts
  `).get();
  return totals;
}

module.exports = {
  db,
  upsertLocation,
  upsertCamera,
  insertSnapshot,
  getAllCamerasWithLatest,
  getHistory,
  getCamera,
  pruneOlderThan,
  getStats,
  getSetting,
  setSetting,
  listSettings,
};
