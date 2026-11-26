// Debug: run scanPickingItem against a real DB inside a transaction that is
// always rolled back, and print the outcome. Safe — no data is committed.
import { createDb } from "../src/db/client.js";
import { scanPickingItem } from "../src/db/picking.js";

const [orderId, itemId, allocationId, qtyArg, actorId] = process.argv.slice(2);
const qty = Number(qtyArg ?? "1");
if (!orderId || !itemId || !allocationId || !actorId) {
  console.error("usage: tsx debug-scan-transfer.ts <pickingOrderId> <pickingItemId> <allocationId> <qty> <actorId>");
  process.exit(1);
}

const { sql, db } = createDb(process.env.DATABASE_URL);

let result: unknown = null;
try {
  await db.transaction(async (tx) => {
    result = await scanPickingItem(tx as never, itemId, {
      actorId,
      allocationId,
      qty,
    });
    // Force rollback: unwind with a sentinel error.
    throw Object.assign(new Error("__ROLLBACK__"), { __result: result });
  });
} catch (e) {
  const err = e as Error & { __result?: unknown };
  if (err.message === "__ROLLBACK__") {
    console.log("SCAN OK (rolled back):", JSON.stringify(err.__result, null, 2));
  } else {
    console.log("SCAN FAILED (rolled back):", JSON.stringify(err, Object.getOwnPropertyNames(err), 2));
  }
} finally {
  await sql.end();
}
