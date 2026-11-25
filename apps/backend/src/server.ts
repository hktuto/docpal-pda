import "dotenv/config";
import { serve } from "@hono/node-server";
import { app } from "./index.js";
import { db } from "./db.js";
import { pruneEvents } from "./db/events.js";
import { startGoodsVerifyDayEndCron } from "./jobs/goodsVerifyDayEnd.js";
import { startReceivingCnSyncCron } from "./jobs/receivingCnSync.js";
import { startCancelInvoiceSyncCron } from "./jobs/cancelInvoiceSync.js";
import { startSyncEventsPruneCron, runSyncEventsPruneOnce } from "./jobs/syncEventsPrune.js";
import { startAllocationSnapshotCron } from "./jobs/allocationSnapshot.js";
import { docpalBaseUrl } from "./config.js";
import { logDocpalConnectivity } from "./auth/docpal.js";
const port = Number(process.env.PORT ?? 3002);

// Fail closed in production (audit 2026-11-06 #2): the built-in dev JWT
// secret is a repo constant, so a forgotten AUTH_SECRET would let anyone with
// repo access forge admin tokens. Dev/test runs (DEV_ROUTES unset) keep
// zero-config.
if (process.env.DEV_ROUTES === "off" && !process.env.AUTH_SECRET) {
  console.error("[auth] AUTH_SECRET is required when DEV_ROUTES=off — refusing to start with the built-in dev secret.");
  process.exit(1);
}

serve({ fetch: app.fetch, port }, (info) => {
  console.log(`backend listening on http://localhost:${info.port}`);
  if (docpalBaseUrl()) {
    console.log(`[auth] DocPal identity provider: ${docpalBaseUrl()}`);
  } else {
    console.warn("[auth] DOCPAL_URL is not set — /auth/login will fail (500). Set it to the DocPal API base URL.");
  }
});

// Probe DocPal reachability once at boot so container → DocPal network
// problems show up in the log before the first login attempt.
void logDocpalConnectivity();

// Housekeeping at boot (pruneEvents also runs fire-and-forget on each new
// SSE connection).
void pruneEvents(db).catch((err) => console.error("pruneEvents at boot failed", err));

// Nightly goods-verify day-end generation at local 00:00 (GOODS_VERIFY_CRON=off
// to disable).
startGoodsVerifyDayEndCron(db);

// CN receiving workflow-status polling (RECEIVING_CN_SYNC=off to disable;
// RECEIVING_CN_SYNC_INTERVAL_SEC sets the interval, default 120 s).
startReceivingCnSyncCron(db);

// Cancel-invoice / cancel-TN ingest from the externally-managed upstream
// tables (CANCEL_INVOICE_SYNC=off to disable;
// CANCEL_INVOICE_SYNC_INTERVAL_SEC sets the interval, default 120 s).
startCancelInvoiceSyncCron(db);

// sync_events housekeeping prune (SYNC_EVENTS_PRUNE=off to disable;
// SYNC_EVENTS_PRUNE_DAYS sets the retention window, default 7;
// SYNC_EVENTS_PRUNE_INTERVAL_SEC sets the interval, default 6 h). A boot catch-up
// run plus a recurring interval cron — both are no-ops when the table is small.
void runSyncEventsPruneOnce(db)
  .then((n) => {
    if (n > 0) console.log(`sync_events prune at boot: deleted ${n} row(s)`);
  })
  .catch((err) => console.error("sync_events prune at boot failed", err));
startSyncEventsPruneCron(db);

// UAT allocation recovery (UAT_ALLOCATION_RECOVERY=on; ALLOCATE_BACKUP /
// ALLOCATE_RECOVER use HH:mm:ss±HHmm, defaulting to 17:45 / 08:00 at +0800).
startAllocationSnapshotCron(db);
