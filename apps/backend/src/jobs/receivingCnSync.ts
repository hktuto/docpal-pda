import { sql } from "drizzle-orm";
import type { AppDb } from "../db.js";
import { queryAll } from "../db/query.js";
import {
  completeCnGitConfirmWorkflow,
  completeCnWorkflowForDirectOrder,
  cnOrderDirectlyPutAway,
  finalizeCnOrder,
  markCnWorkflowTerminal,
  type CnWorkflowRow,
} from "../db/receivingCn.js";
import { getProcess } from "../docpalWorkflow.js";
import { cnReceiving, receivingCnFinalizeMaxAgeSec, receivingCnRemoteDbUrl, receivingCnSyncDisabled, receivingCnSyncIntervalSec } from "../config.js";
import { now } from "../db/now.js";
import { markCnWorkflowVerify } from "../db/receivingCn.js";
import { pullCnOrderFromRemote } from "../db/receivingCnRemotePull.js";

// ---------------------------------------------------------------------------
// CN receiving workflow-status cron (spec
// docs/superpowers/specs/2026-10-16-customer-receiving-upload-design.md).
// Self-rescheduling setTimeout loop modeled on jobs/goodsVerifyDayEnd.ts:
// polls DocPal for each receiving_cn_workflows row in workflow_running;
// terminal states update the tracking row (completed → finalizeCnOrder, which
// is idempotent via the put_away_tasks_cn unique index). RECEIVING_CN_SYNC=off
// disables; RECEIVING_CN_SYNC_INTERVAL_SEC sets the interval (default 120).
// Each pass also no-ops while the flow-config `receiving-cn` step is disabled
// (checked per pass so an admin flow-config toggle takes effect without a
// restart). Log-only failures — the cron never throws.
// ---------------------------------------------------------------------------

/** Defensive state mapping — DocPal's exact terminal vocabulary is unconfirmed. */
function mapTerminalState(stateType: string | undefined): "completed" | "failed" | "cancelled" | "unknown" {
  switch ((stateType ?? "").toLowerCase()) {
    case "completed":
    case "complete":
    case "ended":
    case "finished":
    case "success":
      return "completed";
    case "failed":
    case "failure":
    case "error":
      return "failed";
    case "cancelled":
    case "canceled":
    case "terminated":
    case "aborted":
      return "cancelled";
    default:
      return "unknown";
  }
}

/** One poll pass — exported for tests. No-op while the `receiving-cn` flow
 *  step is disabled (nothing in this warehouse uses the CN workflow). */
export async function runReceivingCnSyncOnce(db: AppDb): Promise<void> {
  if (!cnReceiving()) return;
  const rows = await queryAll<CnWorkflowRow>(
    db,
    sql`SELECT id, phase, invoice_no AS "invoiceNo", supplier, filename,
               docpal_document_id AS "docpalDocumentId", docpal_process_id AS "docpalProcessId",
               docpal_business_key AS "docpalBusinessKey", batch_no AS "batchNo", status, payload, error,
               workflow_completed_date AS "workflowCompletedDate",
               created_by AS "createdBy", created_date AS "createdDate", last_update_date AS "lastUpdateDate"
        FROM receiving_cn_workflows
        WHERE status = 'workflow_running' AND docpal_process_id IS NOT NULL
        ORDER BY created_date`
  );
  for (const row of rows) {
    try {
      const process = await getProcess(row.docpalProcessId!);
      // Verification log: shows the raw process payload the cron sees, so the
      // state mapping can be checked against live DocPal responses.
      // console.log(`[receiving-cn] getProcess ${row.docpalProcessId}:`);
      const stateType =
        typeof process.state?.type === "string" ? process.state.type : undefined;
      const terminal = mapTerminalState(stateType);
      if (terminal === "unknown") {
        if (stateType) {
          console.warn(`receiving-cn sync: workflow ${row.id} unknown process state "${stateType}" — skipping`);
        }
        continue;
      }
      if (terminal === "completed") {
        // GIT confirm rows (owner decision 2026-12-23): a completed kick is
        // just completed — the batch was already received locally, so NO
        // verify/finalize/remote-pull machinery runs for this phase.
        if (row.phase === "git_confirm") {
          await completeCnGitConfirmWorkflow(db, row);
          continue;
        }
        // Opt-in direct remote pull (REMOTE_CN_DB_URL): copy the CN trio for
        // this batch from the upstream DB. With the admin-verify gate, a
        // pulled/created order parks the workflow in `verify` — an admin
        // reviews/edits it on the detail page and presses 確認收貨
        // (confirmCnOrder) to start the PDA scan.
        // Fail-fast (agreed with the upstream workflow developer,
        // 2026-12-01): a completed workflow means the remote
        // wms_receiving_orders_cn row must exist — a definitive remote
        // `not_found` marks the workflow failed immediately. The other
        // outcomes keep the old retry: `off` (remote pull disabled — the
        // check is impossible) and `error` (transient connection failure)
        // retry each poll until RECEIVING_CN_FINALIZE_MAX_AGE_SEC (default
        // 1 h) past the first completed-observation, then fail.
        const matchKey = row.batchNo ?? row.invoiceNo;
        const pull = matchKey
          ? await pullCnOrderFromRemote(db, matchKey)
          : { pulled: false as const, reason: undefined };
        // Ready = the CN order row now exists locally (pulled, pre-created by
        // the excel upload, or synced by upstream).
        const ready = matchKey
          ? (await queryAll<{ ok: number }>(
              db,
              sql`SELECT 1 AS ok FROM receiving_orders_cn WHERE batch_no = ${matchKey} LIMIT 1`
            )).length > 0
          : false;
        if (ready) {
          // Idempotency guard (direct put-away switch, owner decision
          // 2026-12-14): an order already in_hand with its put-away task
          // (manifest upload or the receivingCn.directPutAway excel switch)
          // never parks in verify — the workflow just completes, leaving
          // received_qty and the single task untouched.
          if (await cnOrderDirectlyPutAway(db, matchKey!)) {
            await completeCnWorkflowForDirectOrder(db, row);
          } else {
            await markCnWorkflowVerify(db, row.id);
          }
        } else if (pull.reason === "not_found") {
          const error = `cn order (batch_no ${matchKey}) not found in remote DB — workflow completed but upstream wrote no matching wms_receiving_orders_cn row`;
          console.warn(`receiving-cn sync: workflow ${row.id} ${error}`);
          await markCnWorkflowTerminal(db, { id: row.id, status: "failed", error, actorId: null });
        } else {
          if (!row.workflowCompletedDate) {
            await db.execute(
              sql`UPDATE receiving_cn_workflows SET workflow_completed_date = ${now()} WHERE id = ${row.id} AND workflow_completed_date IS NULL`
            );
          } else if (Date.now() - row.workflowCompletedDate.getTime() > receivingCnFinalizeMaxAgeSec() * 1000) {
            const error = `cn order (batch_no ${matchKey ?? "?"}) not available after ${Math.round(receivingCnFinalizeMaxAgeSec() / 60)} min — remote pull + upstream sync both did not deliver it`;
            console.warn(`receiving-cn sync: workflow ${row.id} ${error}`);
            await markCnWorkflowTerminal(db, { id: row.id, status: "failed", error, actorId: null });
          }
        }
      } else {
        await markCnWorkflowTerminal(db, {
          id: row.id,
          status: terminal,
          error: `docpal process state: ${stateType ?? "unknown"}`,
          actorId: null,
        });
      }
    } catch (err) {
      console.error(`receiving-cn sync: workflow ${row.id} poll failed`, err);
    }
  }
}

/** Start the self-rescheduling poll loop (unref'd; log-only failures). */
export function startReceivingCnSyncCron(db: AppDb): void {
  if (receivingCnSyncDisabled()) return;

  function schedule(): void {
    const timer = setTimeout(
      () => void runReceivingCnSyncOnce(db).catch((err) => console.error("receiving-cn sync run failed", err)).finally(schedule),
      receivingCnSyncIntervalSec() * 1000
    );
    timer.unref();
  }

  schedule();
}
