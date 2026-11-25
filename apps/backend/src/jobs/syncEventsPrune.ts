import { sql } from "drizzle-orm";
import type { AppDb } from "../db.js";
import {
  syncEventsPruneDisabled,
  syncEventsPruneIntervalSec,
  syncEventsPruneRetentionDays,
} from "../config.js";

// ---------------------------------------------------------------------------
// sync_events housekeeping prune. sync_events is the trigger-written
// outbound table-change feed (docs/backend/event-catalog.md); every backend
// mutation appends a row and nothing pruned them — the table grew unbounded
// (1.7M rows / 1.6 GB on the HK instance, 2026-11). The external sync service
// reads rows by id cursor, so this job deletes only rows older than a
// retention window (SYNC_EVENTS_PRUNE_DAYS, default 7) in batches, then
// VACUUMs the table so the space is reusable without a full rewrite.
// SYNC_EVENTS_PRUNE=off disables; SYNC_EVENTS_PRUNE_INTERVAL_SEC sets the
// interval (default 6 h). Log-only failures — the cron never throws.
// ---------------------------------------------------------------------------

const BATCH = 50000;

/** One prune pass — exported for tests. Returns deleted row count. */
export async function runSyncEventsPruneOnce(db: AppDb): Promise<number> {
  const days = syncEventsPruneRetentionDays();
  let deleted = 0;
  // Loop until a batch deletes nothing. id IN (SELECT … LIMIT n) keeps each
  // statement's lock footprint small on the hot feed table.
  for (;;) {
    const res = await db.execute(sql`
      WITH dead AS (
        SELECT id FROM sync_events
        WHERE created_date < now() - (${days} || ' days')::interval
        LIMIT ${BATCH}
      )
      DELETE FROM sync_events USING dead WHERE sync_events.id = dead.id
    `);
    const n = Number(res.count ?? 0);
    if (n === 0) break;
    deleted += n;
    if (n < BATCH) break;
  }
  if (deleted > 0) {
    await db.execute(sql`VACUUM ANALYZE sync_events`);
  }
  return deleted;
}

export function startSyncEventsPruneCron(db: AppDb): void {
  if (syncEventsPruneDisabled()) return;
  function schedule(): void {
    const timer = setTimeout(
      () =>
        void runSyncEventsPruneOnce(db)
          .then((n) => {
            if (n > 0) console.log(`sync_events prune: deleted ${n} row(s) older than ${syncEventsPruneRetentionDays()} day(s)`);
          })
          .catch((err) => console.error("sync_events prune run failed", err))
          .finally(schedule),
      syncEventsPruneIntervalSec() * 1000
    );
    timer.unref();
  }
  schedule();
}
