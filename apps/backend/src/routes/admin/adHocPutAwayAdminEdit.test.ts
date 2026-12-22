// Route-level tests for the admin ad-hoc put-away maintenance ops (owner
// request 2026-12-23): ① list keyword search (?q=), ② POST
// /admin/ad-hoc-put-aways/:id/move-shelf (whole-batch shelf move),
// ③ DELETE /admin/ad-hoc-put-aways/:id/items/:itemIndex, ④ PATCH
// /admin/ad-hoc-put-aways/:id/items/:itemIndex. All three ops ride the
// shared reverse & re-apply core (src/db/adhocAdminEdit.ts) — the ledger is
// the source of truth; covers:
//   • search: shelf / part / wcl / jsonb date-code hits, miss, wildcard
//     escaping;
//   • shelf move: old lots reversed, new lot on the target shelf (merged
//     batch items), batch shelf_code + transaction_logs, allocation 409,
//     unknown/same-shelf 400s;
//   • item delete: shared-lot share removal, last item removes the lot,
//     items jsonb / totalQty / itemCount updates, allocation 409;
//   • item edit: qty change, dateCode identity change (new lot), no-change
//     no-op, externally-gone stock → 409 item_credit_not_found;
//   • optimistic guard: stale expectedLastUpdate → 409 batch_modified;
//   • netting regression: delete the batch AFTER edits only removes the
//     batch's net share (old positive rows are already reversed).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { sql, eq, and } from "drizzle-orm";
import { setupTestDb, TEST_DATABASE_URL, type TestDb } from "../../db/test-helper.js";
import { commitAdHocPutAway } from "../../db/adhocPutaway.js";
import { inventoryLots } from "../../db/schema/inventory.js";
import { inventoryTransactions } from "../../db/schema/audit.js";
import { adHocPutAways } from "../../db/schema/adhocPutaway.js";
import { transactionLogs } from "../../db/schema/index.js";
import { allocations } from "../../db/schema/allocation.js";
import { parts, shelves, subInventories, users } from "../../db/schema/master.js";
import { newId } from "../../db/id.js";
import { swapDateCode } from "../../db/dateCode.js";

process.env.DATABASE_URL = TEST_DATABASE_URL;

let client: TestDb;
let app: (typeof import("../../index.js"))["app"];
let token: string;

const run = `adhocedit-test-${Date.now().toString(36)}`;
const actorId = `${run}-user`;
const shelfA = `${run}-A`;
const shelfB = `${run}-B`;
const pn1 = `${run}-PN1`;
const pn2 = `${run}-PN2`;
const wcl1 = `${run}-W1`;
const ORG = 2;
const SUB = "MAIN";

before(async () => {
  client = await setupTestDb();
  ({ app } = await import("../../index.js"));
  const res = await app.request("/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "DocPalAdmin2026!" }),
  });
  token = (await res.json()).token;

  await client.db.insert(users).values({
    id: actorId,
    username: actorId,
    passwordHash: "x",
    displayName: "Adhoc Admin Edit Test User",
  });
  await client.db.insert(shelves).values([
    { id: newId(), code: shelfA, zone: run },
    { id: newId(), code: shelfB, zone: run },
  ]);
  await client.db.insert(subInventories).values({
    id: newId(),
    orgId: ORG,
    secondaryInventoryName: SUB,
  }).onConflictDoNothing();
  await client.db.insert(parts).values([
    { id: newId(), partNo: pn1, wclItemNo: wcl1, brand: "TEST" },
    { id: newId(), partNo: pn2, wclItemNo: `${run}-W2`, brand: "TEST" },
  ]);
});

after(async () => {
  if (!client) return;
  await client.db.delete(allocations).where(
    sql`${allocations.inventoryLotId} IN (SELECT id FROM inventory_lots WHERE part_no IN (${pn1}, ${pn2}))`
  );
  await client.db.delete(transactionLogs).where(sql`entity_id LIKE ${run + "-%"}`);
  await client.db.delete(inventoryTransactions).where(sql`part_no IN (${pn1}, ${pn2})`);
  await client.db.delete(inventoryLots).where(sql`part_no IN (${pn1}, ${pn2})`);
  await client.db.delete(adHocPutAways).where(sql`${adHocPutAways.brand} = ${run}`);
  await client.db.delete(shelves).where(sql`${shelves.zone} = ${run}`);
  await client.db.delete(parts).where(sql`${parts.partNo} IN (${pn1}, ${pn2})`);
  await client.db.delete(users).where(eq(users.id, actorId));
  await client.sql.end();
});

async function authed(method: string, path: string, body?: unknown) {
  return app.request(`/admin/ad-hoc-put-aways${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

interface Item {
  partNo: string;
  wclItemNo: string | null;
  qty: number;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
}

async function commitBatch(items: Item[], shelfCode = shelfA) {
  return commitAdHocPutAway(client.db, {
    brand: run,
    shelfCode,
    items: items.map((i) => ({ ...i, serialNo: null, orgId: ORG, subInventoryCode: SUB })),
    actorId,
  });
}

async function lotRows(partNo: string) {
  return client.db.select().from(inventoryLots).where(eq(inventoryLots.partNo, partNo));
}

async function detail(id: string) {
  const res = await authed("GET", `/${id}`);
  assert.equal(res.status, 200);
  return res.json();
}

async function setAllocated(lotId: string, qty: number) {
  await client.db.update(inventoryLots).set({ allocatedQty: qty }).where(eq(inventoryLots.id, lotId));
}

// ---------------------------------------------------------------------------
// ① List keyword search
// ---------------------------------------------------------------------------

test("list ?q= search: shelf / part / wcl / jsonb date-code hits, miss, wildcard escape", async () => {
  const b1 = await commitBatch([
    { partNo: pn1, wclItemNo: wcl1, qty: 10, dateCode: "2602", lotCode: null, coo: null, cow: null },
  ]);
  const b2 = await commitBatch([
    { partNo: pn2, wclItemNo: null, qty: 20, dateCode: null, lotCode: null, coo: null, cow: null },
  ], shelfB);

  const search = async (q: string) => {
    const res = await authed("GET", `?q=${encodeURIComponent(q)}`);
    assert.equal(res.status, 200);
    const json = await res.json();
    return json.rows.map((r: { id: string }) => r.id).sort();
  };

  // Shelf hit
  assert.deepEqual(await search(shelfA), [b1.id].sort());
  assert.deepEqual(await search(shelfB), [b2.id].sort());
  // Part / wcl hit (items jsonb)
  assert.deepEqual(await search(pn1), [b1.id]);
  assert.deepEqual(await search(wcl1), [b1.id]);
  assert.deepEqual(await search(pn2), [b2.id]);
  // jsonb date-code hit — the stored canonical value (WWYY → YYWW swap)
  assert.deepEqual(await search(String(swapDateCode("2602"))), [b1.id]);
  // Case-insensitive ILIKE
  assert.deepEqual(await search(pn1.toLowerCase()), [b1.id]);
  // Miss
  assert.deepEqual(await search(`${run}-no-such-keyword`), []);
  // LIKE wildcards are literal (nothing matches a bare %)
  assert.deepEqual(await search("%"), []);
});

// ---------------------------------------------------------------------------
// ② Whole-batch shelf move
// ---------------------------------------------------------------------------

test("move-shelf: reversed at the old shelf, re-credited on the new shelf (merged batch items), batch + audit updated", async () => {
  // Two same-identity items merge into ONE lot on shelf A.
  const b1 = await commitBatch([
    { partNo: pn1, wclItemNo: wcl1, qty: 5, dateCode: null, lotCode: null, coo: null, cow: null },
    { partNo: pn1, wclItemNo: wcl1, qty: 3, dateCode: null, lotCode: null, coo: null, cow: null },
  ]);
  const d1 = await detail(b1.id);
  // The search test's pn1 lot (dateCode 0226) also exists — scope by identity.
  const nullIdentityLot = (await lotRows(pn1)).find((l) => l.dateCode === null && l.shelfCode === shelfA);
  assert.ok(nullIdentityLot);
  assert.equal(nullIdentityLot.totalQty, 8);
  const oldLotId = nullIdentityLot.id;

  const res = await authed("POST", `/${b1.id}/move-shelf`, {
    targetShelfCode: shelfB,
    expectedLastUpdate: d1.lastUpdateDate,
  });
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.equal(out.itemsMoved, 2);

  // Old lot emptied → deleted; new lot on shelf B with the full qty. The
  // search test's pn1 lot (dateCode 0226) is a different identity and stays.
  const afterA = await lotRows(pn1);
  assert.equal(afterA.filter((l) => l.shelfCode === shelfA && l.dateCode === null).length, 0);
  const afterB = afterA.filter((l) => l.shelfCode === shelfB);
  assert.equal(afterB.length, 1);
  assert.equal(afterB[0].totalQty, 8);
  assert.notEqual(afterB[0].id, oldLotId);

  // Batch row moved.
  const d2 = await detail(b1.id);
  assert.equal(d2.shelfCode, shelfB);

  // Ledger: negative reversal rows + new positive rows under the same batch id.
  const ledger = await client.db
    .select()
    .from(inventoryTransactions)
    .where(and(eq(inventoryTransactions.referenceType, "ad_hoc_edit"), sql`part_no = ${pn1}`));
  assert.equal(ledger.reduce((s, r) => s + r.qtyDelta, 0), -8);
  const positives = await client.db
    .select()
    .from(inventoryTransactions)
    .where(
      and(
        eq(inventoryTransactions.referenceType, "ad_hoc_put_away"),
        eq(inventoryTransactions.referenceId, b1.id),
        eq(inventoryTransactions.shelfCode, shelfB)
      )
    );
  assert.equal(positives.reduce((s, r) => s + r.qtyDelta, 0), 8);

  // transaction_logs audit row (entity ad_hoc_put_away, shelf → shelf).
  const logs = await client.db
    .select()
    .from(transactionLogs)
    .where(and(eq(transactionLogs.entityType, "ad_hoc_put_away"), eq(transactionLogs.entityId, b1.id)));
  assert.equal(logs.length, 1);
  assert.equal(logs[0].fromState, shelfA);
  assert.equal(logs[0].toState, shelfB);
  assert.equal((logs[0].metadata as { action?: string }).action, "shelf_move");
});

test("move-shelf guards: unknown shelf 404, same shelf 400, missing target 400", async () => {
  const b = await commitBatch([
    { partNo: pn2, wclItemNo: null, qty: 4, dateCode: null, lotCode: null, coo: null, cow: null },
  ]);
  const d = await detail(b.id);
  assert.equal((await authed("POST", `/${b.id}/move-shelf`, { targetShelfCode: `${run}-GHOST` })).status, 404);
  assert.equal((await authed("POST", `/${b.id}/move-shelf`, { targetShelfCode: shelfA })).status, 400);
  assert.equal((await authed("POST", `/${b.id}/move-shelf`, { targetShelfCode: "" })).status, 400);
  // Stale optimistic stamp → 409 batch_modified, nothing moved.
  const stale = await authed("POST", `/${b.id}/move-shelf`, {
    targetShelfCode: shelfB,
    expectedLastUpdate: new Date(0).toISOString(),
  });
  assert.equal(stale.status, 409);
  assert.equal((await (await authed("GET", `/${b.id}`)).json()).shelfCode, shelfA);
  void d;
});

test("move-shelf: a lot with allocations blocks the whole move (409, nothing moved)", async () => {
  const b = await commitBatch([
    { partNo: pn1, wclItemNo: wcl1, qty: 50, dateCode: null, lotCode: "ALLOC-MOVE", coo: null, cow: null },
  ]);
  const lots = await lotRows(pn1);
  const lot = lots.find((l) => l.lotCode === "ALLOC-MOVE");
  assert.ok(lot);
  await setAllocated(lot.id, 10);
  const d = await detail(b.id);

  const res = await authed("POST", `/${b.id}/move-shelf`, {
    targetShelfCode: shelfB,
    expectedLastUpdate: d.lastUpdateDate,
  });
  assert.equal(res.status, 409);
  assert.match((await res.text()).toLowerCase(), /lot_has_allocations/);

  // Nothing moved: lot still on shelf A, batch row unchanged.
  const still = (await lotRows(pn1)).find((l) => l.id === lot.id);
  assert.equal(still?.shelfCode, shelfA);
  assert.equal(still?.totalQty, 50);
  assert.equal((await (await authed("GET", `/${b.id}`)).json()).shelfCode, shelfA);
});

// ---------------------------------------------------------------------------
// ③ Per-item delete
// ---------------------------------------------------------------------------

test("item delete: shared-lot share removed, items jsonb / totalQty / itemCount updated", async () => {
  // A helper batch fills the identity lot first, so the deleted item's lot
  // survives (partial decrement, not deletion).
  await commitBatch([
    { partNo: pn1, wclItemNo: wcl1, qty: 100, dateCode: null, lotCode: null, coo: null, cow: null },
  ]);
  const b1 = await commitBatch([
    { partNo: pn1, wclItemNo: wcl1, qty: 30, dateCode: null, lotCode: null, coo: null, cow: null },
    { partNo: pn1, wclItemNo: wcl1, qty: 12, dateCode: "2602", lotCode: null, coo: null, cow: null },
  ]);
  const d1 = await detail(b1.id);
  const lotBefore = (await lotRows(pn1)).find((l) => l.dateCode === null && l.lotCode === null && l.shelfCode === shelfA);
  assert.ok(lotBefore);
  const totalBefore = lotBefore.totalQty; // includes any earlier test stock

  const res = await authed("DELETE", `/${b1.id}/items/0`, { expectedLastUpdate: d1.lastUpdateDate });
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.equal(out.reversedQty, 30);
  assert.equal(out.stockGone, false);
  assert.equal(out.itemCount, 1);
  assert.equal(out.totalQty, 12);

  // Lot decremented by the deleted item's share only.
  const lotAfter = (await lotRows(pn1)).find((l) => l.id === lotBefore.id);
  assert.equal(lotAfter?.totalQty, totalBefore - 30);

  const d2 = await detail(b1.id);
  assert.equal(d2.itemCount, 1);
  assert.equal(d2.totalQty, 12);
  assert.equal(d2.items.length, 1);
  assert.equal(d2.items[0].qty, 12);
});

test("item delete: last item of its lot removes the emptied lot", async () => {
  const b = await commitBatch([
    { partNo: pn2, wclItemNo: null, qty: 7, dateCode: "2605", lotCode: "SOLO-DEL", coo: "JP", cow: null },
  ]);
  const d = await detail(b.id);
  const lot = (await lotRows(pn2)).find((l) => l.lotCode === "SOLO-DEL");
  assert.ok(lot);

  const res = await authed("DELETE", `/${b.id}/items/0`, { expectedLastUpdate: d.lastUpdateDate });
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.equal(out.lotDeleted, true);
  assert.equal((await lotRows(pn2)).find((l) => l.id === lot.id), undefined);

  const d2 = await detail(b.id);
  assert.equal(d2.itemCount, 0);
  assert.equal(d2.totalQty, 0);
  assert.deepEqual(d2.items, []);

  // Out-of-range index → 404.
  const res2 = await authed("DELETE", `/${b.id}/items/5`, { expectedLastUpdate: d2.lastUpdateDate });
  assert.equal(res2.status, 404);
});

test("item delete: a lot with allocations blocks the delete (409, nothing removed)", async () => {
  const b = await commitBatch([
    { partNo: pn2, wclItemNo: null, qty: 9, dateCode: null, lotCode: "ALLOC-DEL", coo: null, cow: null },
  ]);
  const lot = (await lotRows(pn2)).find((l) => l.lotCode === "ALLOC-DEL");
  assert.ok(lot);
  await setAllocated(lot.id, 2);
  const d = await detail(b.id);

  const res = await authed("DELETE", `/${b.id}/items/0`, { expectedLastUpdate: d.lastUpdateDate });
  assert.equal(res.status, 409);
  const still = (await lotRows(pn2)).find((l) => l.id === lot.id);
  assert.equal(still?.totalQty, 9);
  const d2 = await detail(b.id);
  assert.equal(d2.itemCount, 1);
});

// ---------------------------------------------------------------------------
// ④ Per-item edit
// ---------------------------------------------------------------------------

test("item edit: qty change re-credits the new amount through the ledger", async () => {
  const b = await commitBatch([
    { partNo: pn1, wclItemNo: wcl1, qty: 10, dateCode: null, lotCode: "EDIT-QTY", coo: null, cow: null },
  ]);
  const d = await detail(b.id);
  const lotBefore = (await lotRows(pn1)).find((l) => l.lotCode === "EDIT-QTY");
  assert.ok(lotBefore);
  const before = lotBefore.totalQty;

  const res = await authed("PATCH", `/${b.id}/items/0`, {
    fields: { qty: 4 },
    expectedLastUpdate: d.lastUpdateDate,
  });
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.deepEqual(out.changedFields, ["qty"]);

  // The old lot zeroes out → deleted; the re-apply re-creates a fresh
  // same-identity lot with the new qty.
  assert.equal((await lotRows(pn1)).find((l) => l.id === lotBefore.id), undefined);
  const lotAfter = (await lotRows(pn1)).find((l) => l.lotCode === "EDIT-QTY");
  assert.ok(lotAfter);
  assert.equal(lotAfter.totalQty, 4);

  const d2 = await detail(b.id);
  assert.equal(d2.items[0].qty, 4);
  assert.equal(d2.totalQty, 4);

  // Negative reversal + positive re-credit rows exist for this batch.
  const ledger = await client.db
    .select()
    .from(inventoryTransactions)
    .where(and(eq(inventoryTransactions.referenceType, "ad_hoc_edit"), sql`part_no = ${pn1} AND lot_code = 'EDIT-QTY'`));
  assert.equal(ledger.reduce((s, r) => s + r.qtyDelta, 0), -10);
  const reapply = await client.db
    .select()
    .from(inventoryTransactions)
    .where(
      and(
        eq(inventoryTransactions.referenceType, "ad_hoc_put_away"),
        eq(inventoryTransactions.referenceId, b.id),
        sql`txn_reason = 'ad-hoc put-away (admin item edit)'`
      )
    );
  assert.equal(reapply.reduce((s, r) => s + r.qtyDelta, 0), 4);
});

test("item edit: dateCode change builds a NEW lot identity (old share reversed, new lot created)", async () => {
  const b = await commitBatch([
    { partNo: pn1, wclItemNo: wcl1, qty: 6, dateCode: null, lotCode: "EDIT-ID", coo: null, cow: null },
  ]);
  const d = await detail(b.id);
  const oldLot = (await lotRows(pn1)).find((l) => l.lotCode === "EDIT-ID");
  assert.ok(oldLot);

  const res = await authed("PATCH", `/${b.id}/items/0`, {
    fields: { dateCode: "2602", coo: "JP" },
    expectedLastUpdate: d.lastUpdateDate,
  });
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.deepEqual(out.changedFields.sort(), ["coo", "dateCode"]);

  // Old lot emptied → deleted; new lot with the new identity holds the qty.
  // Date codes are stored AS-SUBMITTED (raw "2602" — the admin edits read
  // back the stored value; same policy as the stock-search lot edit).
  const lots = await lotRows(pn1);
  assert.equal(lots.find((l) => l.id === oldLot.id), undefined);
  const newLot = lots.find((l) => l.dateCode === "2602" && l.lotCode === "EDIT-ID");
  assert.ok(newLot);
  assert.equal(newLot.totalQty, 6);
  assert.equal(newLot.coo, "JP");

  const d2 = await detail(b.id);
  assert.equal(d2.items[0].dateCode, "2602");
  assert.equal(d2.items[0].coo, "JP");
});

test("item edit: no-change submit is a no-op; invalid qty rejected; stale guard 409; gone stock 409", async () => {
  const b = await commitBatch([
    { partNo: pn1, wclItemNo: wcl1, qty: 3, dateCode: "2602", lotCode: "EDIT-NOOP", coo: null, cow: null },
  ]);
  const d = await detail(b.id);
  const canonDate = String(swapDateCode("2602"));

  // No-op (same values — the stored dateCode is the commit-canonical one)
  // → 200, nothing changed, no new ledger rows.
  const noopCount = (await client.db.select().from(inventoryTransactions).where(eq(inventoryTransactions.referenceType, "ad_hoc_edit"))).length;
  const res = await authed("PATCH", `/${b.id}/items/0`, {
    fields: { qty: 3, dateCode: d.items[0].dateCode, lotCode: "EDIT-NOOP", coo: "", cow: null },
    expectedLastUpdate: d.lastUpdateDate,
  });
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.deepEqual(out.changedFields, []);
  const noopAfter = (await client.db.select().from(inventoryTransactions).where(eq(inventoryTransactions.referenceType, "ad_hoc_edit"))).length;
  assert.equal(noopAfter, noopCount);

  // Invalid qty.
  assert.equal(
    (await authed("PATCH", `/${b.id}/items/0`, { fields: { qty: 0 }, expectedLastUpdate: d.lastUpdateDate })).status,
    400
  );
  // Stale optimistic stamp.
  assert.equal(
    (await authed("PATCH", `/${b.id}/items/0`, { fields: { qty: 5 }, expectedLastUpdate: new Date(0).toISOString() })).status,
    409
  );

  // Externally-gone stock → 409 item_credit_not_found (editing must not
  // resurrect stock).
  const lot = (await lotRows(pn1)).find((l) => l.lotCode === "EDIT-NOOP");
  assert.ok(lot);
  await client.db.execute(
    sql`UPDATE inventory_transactions SET inventory_lot_id = NULL WHERE inventory_lot_id = ${lot.id}`
  );
  await client.db.execute(sql`DELETE FROM inventory_lots WHERE id = ${lot.id}`);
  const d2 = await detail(b.id);
  const gone = await authed("PATCH", `/${b.id}/items/0`, {
    fields: { qty: 5 },
    expectedLastUpdate: d2.lastUpdateDate,
  });
  assert.equal(gone.status, 409);
  assert.match(await gone.text(), /item_credit_not_found/);
  void canonDate;
});

test("item edit after edit: per-item ops keep correct attribution (reversed rows are never reversed twice)", async () => {
  // Two items with identical identity + qty — the dangerous greedy case.
  const b = await commitBatch([
    { partNo: pn1, wclItemNo: wcl1, qty: 5, dateCode: null, lotCode: "EDIT-TWICE", coo: null, cow: null },
    { partNo: pn1, wclItemNo: wcl1, qty: 5, dateCode: null, lotCode: "EDIT-TWICE", coo: null, cow: null },
  ]);
  const lot0 = (await lotRows(pn1)).find((l) => l.lotCode === "EDIT-TWICE");
  assert.ok(lot0);
  const before = lot0.totalQty; // may include other test stock in the same lot

  // Edit item 0's qty 5 → 2.
  const d = await detail(b.id);
  const res = await authed("PATCH", `/${b.id}/items/0`, {
    fields: { qty: 2 },
    expectedLastUpdate: d.lastUpdateDate,
  });
  assert.equal(res.status, 200);
  let lot = (await lotRows(pn1)).find((l) => l.id === lot0.id)!;
  assert.equal(lot.totalQty, before - 5 + 2);

  // Delete item 1 (qty 5): only ONE more 5 may be reversed, even though the
  // already-reversed old row also carries qty 5 and the same identity.
  const d2 = await detail(b.id);
  const res2 = await authed("DELETE", `/${b.id}/items/1`, { expectedLastUpdate: d2.lastUpdateDate });
  assert.equal(res2.status, 200);
  lot = (await lotRows(pn1)).find((l) => l.id === lot0.id)!;
  assert.equal(lot.totalQty, before - 5 + 2 - 5);
});

// ---------------------------------------------------------------------------
// Netting regression: batch delete AFTER edits
// ---------------------------------------------------------------------------

test("batch delete after item edit + shelf move removes only the batch's net share", async () => {
  // b_base fills the shared lot first (100); b_top adds 5 + 3 on top. A
  // distinctive lotCode keeps this scenario's identity separate from the
  // other tests' stock.
  const bBase = await commitBatch([
    { partNo: pn1, wclItemNo: wcl1, qty: 100, dateCode: null, lotCode: "NET-SHARE", coo: null, cow: null },
  ]);
  const bTop = await commitBatch([
    { partNo: pn1, wclItemNo: wcl1, qty: 5, dateCode: null, lotCode: "NET-SHARE", coo: null, cow: null },
    { partNo: pn1, wclItemNo: wcl1, qty: 3, dateCode: null, lotCode: "NET-SHARE", coo: null, cow: null },
  ]);
  const lot = (await lotRows(pn1)).find((l) => l.shelfCode === shelfA && l.lotCode === "NET-SHARE");
  assert.ok(lot);
  const base = lot.totalQty; // 100 + anything the earlier tests left

  // Edit bTop item 0: 5 → 2.
  const dTop = await detail(bTop.id);
  assert.equal(
    (await authed("PATCH", `/${bTop.id}/items/0`, { fields: { qty: 2 }, expectedLastUpdate: dTop.lastUpdateDate })).status,
    200
  );
  let after = (await lotRows(pn1)).find((l) => l.id === lot.id)!;
  assert.equal(after.totalQty, base - 5 + 2);

  // Move bTop to shelf B (its net 5 leaves the shared lot).
  const dTop2 = await detail(bTop.id);
  assert.equal(
    (await authed("POST", `/${bTop.id}/move-shelf`, { targetShelfCode: shelfB, expectedLastUpdate: dTop2.lastUpdateDate })).status,
    200
  );
  // After the move the shared lot holds only b_base's share (b_top's whole
  // original credit left: the edit trimmed its net to 5, the move took it).
  after = (await lotRows(pn1)).find((l) => l.id === lot.id)!;
  assert.equal(after.totalQty, base - 8);
  const moved = (await lotRows(pn1)).find((l) => l.shelfCode === shelfB && l.lotCode === "NET-SHARE");
  assert.ok(moved);
  assert.equal(moved.totalQty, 5);

  // Delete the whole moved batch: the net (5) goes, the base's 100 stays.
  assert.equal((await authed("DELETE", `/${bTop.id}`)).status, 200);
  assert.equal((await lotRows(pn1)).find((l) => l.id === moved.id), undefined);
  after = (await lotRows(pn1)).find((l) => l.id === lot.id)!;
  assert.equal(after.totalQty, base - 8);
  void bBase;
});
