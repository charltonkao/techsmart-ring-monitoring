/**
 * Web server + scheduler.
 *
 *   - Schedules the poller via node-cron based on a setting stored in SQLite.
 *     Changing the setting via the API live-reschedules the job; no restart needed.
 *   - Serves the dashboard static files from /public.
 *   - Exposes a small JSON API used by the dashboard:
 *
 *       GET  /api/health                       → server status + DB stats
 *       GET  /api/cameras                      → all cameras grouped by location, latest snapshot
 *       GET  /api/cameras/:id/history?days=7   → time-series history for one camera
 *       POST /api/poll                         → manually trigger a poll
 *       GET  /api/settings                     → current settings + allowed values
 *       PUT  /api/settings                     → update settings; live-reschedules cron
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const express = require('express');
const cron = require('node-cron');

const dbm = require('./db');
const { pollOnce, pruneOldSnapshots } = require('./poller');

const PORT = parseInt(process.env.PORT || '3030', 10);
const PRUNE_CRON = '17 3 * * *'; // 03:17 daily

// ---------------- Poll interval mapping ----------------

// User-facing poll interval choices. Keep this list aligned with the
// frontend dropdown in public/index.html.
const POLL_INTERVALS = {
  '15m': { cron: '*/15 * * * *', label: 'Every 15 minutes' },
  '30m': { cron: '*/30 * * * *', label: 'Every 30 minutes' },
  '1h':  { cron: '0 * * * *',    label: 'Every hour' },
  '4h':  { cron: '0 */4 * * *',  label: 'Every 4 hours' },
  '8h':  { cron: '0 */8 * * *',  label: 'Every 8 hours' },
  '1d':  { cron: '0 0 * * *',    label: 'Once a day (midnight)' },
};
const DEFAULT_POLL_INTERVAL = '15m';

function readPollInterval() {
  const stored = dbm.getSetting('poll_interval');
  if (stored && POLL_INTERVALS[stored]) return stored;
  // Migration path: honor POLL_CRON env var on first run if it matches a known choice.
  const envCron = process.env.POLL_CRON;
  if (envCron) {
    const match = Object.entries(POLL_INTERVALS).find(([, v]) => v.cron === envCron);
    if (match) return match[0];
  }
  return DEFAULT_POLL_INTERVAL;
}

// Hold a reference so we can stop + re-create the task when settings change.
let pollTask = null;

function startPollTask(intervalKey) {
  const def = POLL_INTERVALS[intervalKey];
  if (!def) throw new Error(`Unknown poll interval: ${intervalKey}`);
  if (pollTask) {
    try { pollTask.stop(); } catch (_) {}
    pollTask = null;
  }
  pollTask = cron.schedule(def.cron, () => {
    pollOnce().catch((err) => console.error('[poll] error:', err.message));
  });
  console.log(`[scheduler] polling ${def.label} (cron "${def.cron}")`);
}

// ---------------- App ----------------

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));

app.get('/api/health', (req, res) => {
  const intervalKey = readPollInterval();
  res.json({
    ok: true,
    now: Date.now(),
    poll_interval: intervalKey,
    poll_cron: POLL_INTERVALS[intervalKey].cron,
    stats: dbm.getStats(),
    ring_token_set: Boolean(process.env.RING_REFRESH_TOKEN),
  });
});

app.get('/api/cameras', (req, res) => {
  try {
    const rows = dbm.getAllCamerasWithLatest();
    const byLocation = new Map();
    for (const row of rows) {
      const key = row.location_id || '__none__';
      if (!byLocation.has(key)) {
        byLocation.set(key, {
          location_id: row.location_id,
          location_name: row.location_name || 'Unassigned',
          cameras: [],
        });
      }
      byLocation.get(key).cameras.push({
        id: row.camera_id,
        name: row.camera_name,
        kind: row.camera_kind,
        latest: row.snapshot_ts
          ? {
              ts: row.snapshot_ts,
              battery_level: row.battery_level,
              battery_level_2: row.battery_level_2,
              battery_status: row.battery_status,
              signal_strength_dbm: row.signal_strength_dbm,
              signal_category: row.signal_category,
              wifi_network: row.wifi_network,
              firmware: row.firmware,
              is_offline: Boolean(row.is_offline),
            }
          : null,
      });
    }
    res.json({
      generated_at: Date.now(),
      locations: Array.from(byLocation.values()).sort((a, b) =>
        (a.location_name || '').localeCompare(b.location_name || '')
      ),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/cameras/:id/history', (req, res) => {
  try {
    const days = Math.max(1, Math.min(parseInt(req.query.days || '7', 10), 365));
    const since = Date.now() - days * 24 * 60 * 60 * 1000;
    const cam = dbm.getCamera(req.params.id);
    if (!cam) return res.status(404).json({ error: 'camera not found' });
    const history = dbm.getHistory(req.params.id, since);
    res.json({ camera: cam, days, points: history });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/poll', async (req, res) => {
  try {
    const result = await pollOnce();
    res.json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---------------- Settings API ----------------

app.get('/api/settings', (req, res) => {
  const intervalKey = readPollInterval();
  res.json({
    poll_interval: intervalKey,
    poll_interval_label: POLL_INTERVALS[intervalKey].label,
    options: Object.entries(POLL_INTERVALS).map(([key, v]) => ({
      key, label: v.label, cron: v.cron,
    })),
  });
});

app.put('/api/settings', (req, res) => {
  const body = req.body || {};
  const next = String(body.poll_interval || '').trim();
  if (!POLL_INTERVALS[next]) {
    return res.status(400).json({
      ok: false,
      error: `Invalid poll_interval "${next}". Allowed: ${Object.keys(POLL_INTERVALS).join(', ')}`,
    });
  }
  dbm.setSetting('poll_interval', next);
  try {
    startPollTask(next);
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
  res.json({
    ok: true,
    poll_interval: next,
    poll_interval_label: POLL_INTERVALS[next].label,
  });
});

// ---------------- Scheduler ----------------

function startScheduler() {
  startPollTask(readPollInterval());

  console.log(`[scheduler] pruning on cron "${PRUNE_CRON}"`);
  cron.schedule(PRUNE_CRON, () => {
    try { pruneOldSnapshots(); }
    catch (err) { console.error('[prune] error:', err.message); }
  });
}

// ---------------- Boot ----------------

// Persist the default poll interval on first ever launch so it shows up in the UI.
if (!dbm.getSetting('poll_interval')) {
  dbm.setSetting('poll_interval', readPollInterval());
}

app.listen(PORT, '0.0.0.0', () => {
  console.log(`\nTechsmart Ring Dashboard listening on http://localhost:${PORT}`);
  if (!process.env.RING_REFRESH_TOKEN) {
    console.warn('\n⚠️  RING_REFRESH_TOKEN is not set. Run `npm run auth` first.');
    console.warn('   The dashboard will load, but no data will be collected until auth is done.\n');
  } else {
    startScheduler();
    pollOnce().catch((err) => console.error('[startup poll] error:', err.message));
  }
});
