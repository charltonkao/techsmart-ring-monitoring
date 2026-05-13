/**
 * Periodic poller. Run standalone with `npm run poll-once`, or imported
 * by server/index.js and scheduled via node-cron.
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const { fetchAllSnapshots } = require('./ring');
const dbm = require('./db');

async function pollOnce() {
  const startedAt = Date.now();
  console.log(`[poll] starting fetch at ${new Date(startedAt).toISOString()}`);
  let snapshots;
  try {
    snapshots = await fetchAllSnapshots();
  } catch (err) {
    console.error('[poll] fetchAllSnapshots failed:', err.message);
    return { ok: false, error: err.message };
  }

  // Insert everything in a single transaction for speed + atomicity.
  const insertAll = dbm.db.transaction((rows) => {
    for (const r of rows) {
      dbm.upsertLocation({ id: r.location.id, name: r.location.name });
      dbm.upsertCamera({
        id: r.camera.id,
        name: r.camera.name,
        kind: r.camera.kind,
        location_id: r.location.id,
      });
      dbm.insertSnapshot({ camera_id: r.camera.id, ...r.snapshot });
    }
  });
  insertAll(snapshots);

  const elapsed = Date.now() - startedAt;
  const offline = snapshots.filter((s) => s.snapshot.is_offline).length;
  console.log(
    `[poll] wrote ${snapshots.length} snapshots in ${elapsed}ms ` +
      `(${offline} offline)`
  );
  return { ok: true, count: snapshots.length, offline, elapsed_ms: elapsed };
}

function pruneOldSnapshots() {
  const days = parseInt(process.env.HISTORY_RETENTION_DAYS || '365', 10);
  if (!days || days <= 0) return 0;
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  const removed = dbm.pruneOlderThan(cutoff);
  if (removed > 0) console.log(`[prune] removed ${removed} snapshots older than ${days} days`);
  return removed;
}

module.exports = { pollOnce, pruneOldSnapshots };

// CLI entry point: `node server/poller.js --once`
if (require.main === module) {
  pollOnce().then((res) => {
    console.log('[poll] done:', res);
    process.exit(res.ok ? 0 : 1);
  });
}
