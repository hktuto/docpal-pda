/**
 * One-off repair helper: run retryReceivingOrderClear (putaway.ts — the FULL
 * auto-clear guard: in_hand + no unresolved outdated warnings + every item's
 * remaining ≤ 0) for a batch of receiving order ids. For orders the picking-
 * finish discovery bug (order-level reel-scan packages / rii-only dock
 * allocations, PR #37) left stuck in_hand. Safe to re-run: tryMarkReceiving
 * OrderClear is a no-op for non-in_hand orders and when a guard fails.
 *
 * Called by scripts/retry-receiving-order-clear.mjs (detection + backup +
 * verification wrapper). Run directly:
 *   cd apps/backend && DATABASE_URL=postgresql://... ORDER_IDS='["id1"]' \
 *       [ACTOR=username] node_modules/.bin/tsx scripts/retry-clear-orders.ts
 */
import { createDb } from "../src/db/client.js";
import { loadFlowConfig } from "../src/config.js";
import { retryReceivingOrderClear } from "../src/db/putaway.js";
import { sql } from "drizzle-orm";

const ids: string[] = JSON.parse(process.env.ORDER_IDS ?? "[]");
if (!Array.isArray(ids) || ids.length === 0) throw new Error("ORDER_IDS env (json array of receiving order ids) required");

const { sql: pg, db } = createDb();
await loadFlowConfig(db);

let actorId: string | null = null;
if (process.env.ACTOR) {
  const rows = (await db.execute(
    sql`SELECT id FROM users WHERE username = ${process.env.ACTOR}`
  )) as unknown as { id: string }[];
  actorId = rows[0]?.id ?? null;
  if (!actorId) {
    console.error(`actor user "${process.env.ACTOR}" not found — transaction_logs will record a NULL actor`);
  }
}

for (const id of ids) {
  try {
    await retryReceivingOrderClear(db, { receivingOrderId: id, actorId });
    const rows = (await db.execute(
      sql`SELECT status FROM receiving_orders WHERE id = ${id}`
    )) as unknown as { status: string }[];
    console.log(`RETRY ${id} → status "${rows[0]?.status ?? "??"}"`);
  } catch (err) {
    console.log(`RETRY ${id} ERROR ${err instanceof Error ? err.message : String(err)}`);
  }
}

await pg.end();
