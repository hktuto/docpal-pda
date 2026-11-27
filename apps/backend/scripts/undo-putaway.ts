/**
 * One-off: undo ALL put-away scans of a receiving order (wrong-shelf redo).
 * Uses the same domain functions as the API:
 *   removeScanFromBox   — boxed scan → staging box + lot/ledger reversal
 *   deleteStagedPutAwayScan — hard-delete the staged scan
 * Then resets order status clear→in_hand (+ transaction log) and the
 * put_away_task completed→pending so the order shows up on the PDA again.
 *
 * Run: cd apps/backend && DATABASE_URL=postgresql://warehouse:warehouse@192.168.3.99/warehouse_backend \
 *      ORDER_ID=01M7RYK139GXBQENEBQ59XJ7AA ACTOR=administrator pnpm exec tsx scripts/undo-putaway.ts
 */
import { createDb } from "../src/db/client.js";
import { loadFlowConfig } from "../src/config.js";
import { removeScanFromBox, deleteStagedPutAwayScan, tryMarkReceivingOrderClear } from "../src/db/putaway.js";
import { sql } from "drizzle-orm";
import { transactionLogs } from "../src/db/schema/index.js";
import { newId } from "../src/db/id.js";

const ORDER_ID = process.env.ORDER_ID;
const ACTOR = process.env.ACTOR;
if (!ORDER_ID || !ACTOR) throw new Error("ORDER_ID and ACTOR env required");

const { sql: pg, db } = createDb();

const actor = await db.execute(sql`SELECT id, username FROM users WHERE username = ${ACTOR}`);
const actorId = (actor as unknown as { id: string }[])[0]?.id;
if (!actorId) throw new Error(`actor user ${ACTOR} not found`);

await loadFlowConfig(db);

const scans = await db.execute(sql`
  SELECT sbi.id, sbi.shelf_box_id AS "shelfBoxId", sbi.qty, sbi.part_no AS "partNo"
  FROM receiving_invoices ri
  JOIN receiving_invoice_items rii ON rii.receiving_invoice_id = ri.id
  JOIN shelf_box_items sbi ON sbi.receiving_invoice_item_id = rii.id
  WHERE ri.receiving_order_id = ${ORDER_ID}
  ORDER BY sbi.created_date`);
console.log(`scans to undo: ${(scans as unknown as unknown[]).length}`);

let n = 0;
for (const s of scans as unknown as { id: string; shelfBoxId: string; qty: number; partNo: string }[]) {
  await removeScanFromBox(db, { shelfBoxId: s.shelfBoxId, scanId: s.id, actorId });
  await deleteStagedPutAwayScan(db, { scanId: s.id, actorId });
  n++;
  console.log(`  undone ${n}/${(scans as unknown as unknown[]).length} ${s.partNo} qty=${s.qty}`);
}

// Reset order + task status (remove-from-box only auto-marks clear, never reverts).
const at = new Date();
await db.transaction(async (tx) => {
  const order = await tx.execute(sql`SELECT status FROM receiving_orders WHERE id = ${ORDER_ID} FOR UPDATE`);
  const status = ((order as unknown as { status: string }[])[0] as { status: string } | undefined)?.status;
  if (status === "clear") {
    await tx.execute(sql`UPDATE receiving_orders SET status = 'in_hand', last_update_date = ${at} WHERE id = ${ORDER_ID}`);
    await tx.insert(transactionLogs).values({
      id: newId(),
      entityType: "receiving_order",
      entityId: ORDER_ID,
      fromState: "clear",
      toState: "in_hand",
      actorId,
      createdDate: at,
    });
    console.log("order status: clear → in_hand");
  } else {
    console.log(`order status unchanged (${status})`);
  }
  await tx.execute(
    sql`UPDATE put_away_tasks SET status = 'pending', last_update_date = ${at}
        WHERE receiving_order_id = ${ORDER_ID} AND status = 'completed'`
  );
});

// Sanity check
const left = await db.execute(sql`
  SELECT count(*)::int AS n FROM receiving_invoices ri
  JOIN receiving_invoice_items rii ON rii.receiving_invoice_id = ri.id
  JOIN shelf_box_items sbi ON sbi.receiving_invoice_item_id = rii.id
  WHERE ri.receiving_order_id = ${ORDER_ID}`);
console.log(`remaining scans: ${(left as unknown as { n: number }[])[0].n}`);
await pg.end();
console.log("DONE");
