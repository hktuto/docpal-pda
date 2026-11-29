// Debug: run scanInternalTransferItem against a real DB inside a transaction
// that is always rolled back, and print the outcome. Safe — no data committed.
import { createDb } from "../src/db/client.js";
import { scanInternalTransferItem } from "../src/db/internalTransferPicking.js";

const [itemId, allocationId, qtyArg, shelfCode, actorId] = process.argv.slice(2);
const qty = Number(qtyArg);
if (!itemId || !allocationId || !Number.isInteger(qty) || !actorId) {
  console.error("usage: tsx debug-scan-it-transfer.ts <transferItemId> <allocationId> <qty> <shelfCode> <actorId>");
  process.exit(1);
}

const { sql, db } = createDb(process.env.DATABASE_URL!);

let result: unknown = null;
try {
  await db.transaction(async (tx) => {
    result = await scanInternalTransferItem(tx as never, itemId, {
      actorId,
      allocationId,
      qty,
      shelfCode,
    });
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
