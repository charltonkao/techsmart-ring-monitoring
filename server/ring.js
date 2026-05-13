/**
 * Thin wrapper over ring-client-api.
 *
 * Exposes:
 *   - createRingApi()      → an authenticated RingApi instance using REFRESH_TOKEN from env
 *   - fetchAllSnapshots()  → returns an array of normalized camera snapshot records
 *
 * Snapshot record shape:
 * {
 *   location: { id, name },
 *   camera:   { id, name, kind },
 *   snapshot: {
 *     ts, battery_level, battery_level_2, battery_status,
 *     signal_strength_dbm, signal_category, wifi_network, firmware, is_offline
 *   }
 * }
 */
const { RingApi } = require('ring-client-api');
const fs = require('fs');
const path = require('path');

const ENV_PATH = path.join(__dirname, '..', '.env');

function readRefreshToken() {
  const token = process.env.RING_REFRESH_TOKEN;
  if (!token) {
    throw new Error(
      'RING_REFRESH_TOKEN is not set. Run `npm run auth` once to generate it.'
    );
  }
  return token;
}

/**
 * Persist a refreshed token back to .env so we don't lose it across restarts.
 * ring-client-api rotates the refresh token periodically.
 */
function persistRefreshToken(newToken) {
  try {
    let contents = '';
    if (fs.existsSync(ENV_PATH)) {
      contents = fs.readFileSync(ENV_PATH, 'utf8');
    }
    const line = `RING_REFRESH_TOKEN=${newToken}`;
    if (/^RING_REFRESH_TOKEN=.*$/m.test(contents)) {
      contents = contents.replace(/^RING_REFRESH_TOKEN=.*$/m, line);
    } else {
      contents = (contents.trim() + '\n' + line + '\n').trimStart();
    }
    fs.writeFileSync(ENV_PATH, contents, { mode: 0o600 });
    process.env.RING_REFRESH_TOKEN = newToken;
    console.log('[ring] Refresh token rotated and saved to .env');
  } catch (err) {
    console.error('[ring] Could not persist new refresh token:', err.message);
  }
}

function createRingApi() {
  const refreshToken = readRefreshToken();
  const api = new RingApi({
    refreshToken,
    controlCenterDisplayName: 'Techsmart Ring Dashboard',
    debug: false,
  });
  api.onRefreshTokenUpdated.subscribe((tokens) => {
    const newToken = tokens && (tokens.newRefreshToken || tokens.refreshToken);
    if (newToken && newToken !== refreshToken) persistRefreshToken(newToken);
  });
  return api;
}

/**
 * Pull the live data for a single camera, normalized to our snapshot shape.
 *
 * Offline detection strategy (combined signals — any of these → offline):
 *   1. `camera.data.alerts.connection` — Ring's own connection state. The most
 *      reliable signal; values include 'online' / 'offline' / 'never_connected'.
 *      Ring's health endpoint frequently returns stale-but-successful data for
 *      cameras that are actually offline, so checking only `getHealth()` errors
 *      under-reports offline state. Anything other than an explicit 'online' is
 *      treated as offline.
 *   2. `getHealth()` threw — Ring couldn't even return cached health data.
 *   3. No usable signal data in the health response (no signal_strength AND no
 *      battery info) — likely the camera hasn't reported in.
 */
async function snapshotCamera(camera, locationId, locationName) {
  const data = camera.data || {};
  const connectionAlert = data.alerts && data.alerts.connection;
  const connectionOffline =
    connectionAlert != null && connectionAlert !== 'online';

  let health = null;
  let healthError = null;
  try {
    health = await camera.getHealth();
  } catch (err) {
    healthError = err.message || String(err);
  }

  const h = health || {};

  // Ring's health payload uses these field names; some firmwares vary, so we
  // probe a few possible keys.
  const dbm =
    h.latest_signal_strength ??
    h.signal_strength ??
    h.wifi_signal_strength ??
    null;
  const category =
    h.latest_signal_category ??
    h.signal_category ??
    h.wifi_link_quality ??
    null;

  // Some battery-powered devices have two batteries (battery_life and battery_life_2).
  const bat1 = data.battery_life ?? h.battery_percentage ?? null;
  const bat2 = data.battery_life_2 ?? null;

  // Third offline signal: no usable readings came back at all. (A truly online
  // camera will return at least signal strength; wired cameras report signal
  // even when they don't report battery.)
  const noReadings = dbm == null && bat1 == null && bat2 == null;
  const isOffline = connectionOffline || healthError != null || noReadings;

  return {
    location: { id: String(locationId), name: locationName },
    camera: {
      id: String(camera.id),
      name: camera.name,
      kind: camera.deviceType || data.kind || null,
    },
    snapshot: {
      ts: Date.now(),
      battery_level: typeof bat1 === 'string' ? parseInt(bat1, 10) || null : bat1,
      battery_level_2: typeof bat2 === 'string' ? parseInt(bat2, 10) || null : bat2,
      battery_status: data.battery_status ?? h.battery_status ?? null,
      signal_strength_dbm: typeof dbm === 'number' ? dbm : (parseInt(dbm, 10) || null),
      signal_category: category ? String(category) : null,
      wifi_network: h.wifi_name ?? h.wifi_ssid ?? null,
      firmware: data.firmware_version ?? h.firmware_version ?? null,
      is_offline: isOffline,
    },
  };
}

async function fetchAllSnapshots() {
  const api = createRingApi();
  const locations = await api.getLocations();

  const results = [];
  for (const location of locations) {
    let cameras = [];
    try {
      cameras = await location.cameras;
    } catch (err) {
      console.error(`[ring] Could not enumerate cameras for ${location.name}:`, err.message);
      continue;
    }
    for (const camera of cameras) {
      try {
        const snap = await snapshotCamera(camera, location.id, location.name);
        results.push(snap);
      } catch (err) {
        console.error(`[ring] Snapshot failed for ${camera.name}:`, err.message);
        // Still record an offline snapshot so the dashboard knows we tried.
        results.push({
          location: { id: String(location.id), name: location.name },
          camera: {
            id: String(camera.id),
            name: camera.name,
            kind: camera.deviceType || null,
          },
          snapshot: {
            ts: Date.now(),
            battery_level: null,
            battery_level_2: null,
            battery_status: null,
            signal_strength_dbm: null,
            signal_category: null,
            wifi_network: null,
            firmware: null,
            is_offline: true,
          },
        });
      }
    }
  }

  return results;
}

module.exports = { createRingApi, fetchAllSnapshots, persistRefreshToken };
