import { test, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { sql, eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { setupTestDb, reseed, type TestDb } from "./test-helper.js";
import { queryGet, queryAll } from "./query.js";
import { parts, shelves, subInventories } from "./schema/master.js";
import { scanPartExceptions } from "./schema/scanPartExceptions.js";
import { inventoryLots } from "./schema/inventory.js";
import { adHocPutAways } from "./schema/adhocPutaway.js";
import { commitAdHocPutAway, lookupAdHocPutAwayPart } from "./adhocPutaway.js";
import { scanReceivingOrder } from "./receiving.js";
import { insertReceivingOrder } from "./test-fixtures.js";
import {
  createScanPartException,
  resolveScanException,
  scanExceptionCandidateKeys,
  updateScanPartException,
  listActiveScanPartExceptions,
} from "./scanPartExceptions.js";

// Scan part-identity exception map (scan_part_exceptions — owner decision
// 2026-12-22): helper resolution order/semantics, the ad-hoc put-away and
// receiving scan integrations, and the multi-row-same-wcl master premise
// (several parts rows sharing one wcl_item_no are ONE part — never an
// ambiguity).

let client: TestDb;

before(async () => {
  client = await setupTestDb();
});

beforeEach(async () => {
  await reseed(client);
});

afterEach(async () => {
  // The scratch rows are wiped by the next reseed; nothing persists.
});

async function actorId(): Promise<string> {
  const user = await queryGet<{ id: string }>(client.db, sql`SELECT id FROM users WHERE username = 'operator'`);
  return user!.id;
}

async function insertPart(over: {
  id: string;
  partNo: string;
  wclItemNo: string;
  brand?: string;
}): Promise<void> {
  await client.db.insert(parts).values({
    id: over.id,
    brand: over.brand ?? "TEST",
    partNo: over.partNo,
    wclItemNo: over.wclItemNo,
    description: "scan exception test part",
  });
}

async function ensureShelfAndSub(): Promise<void> {
  await client.db.insert(shelves).values({ id: "shelf-exc-1", code: "A-01-01", zone: "A" }).onConflictDoNothing();
  await client.db.insert(subInventories).values({
    id: "org-exc-1",
    orgId: 2,
    secondaryInventoryName: "MAIN",
  }).onConflictDoNothing();
}

async function exceptionRow(over: {
  id: string;
  keyType: string;
  sourceKey: string;
  targetKey: string;
  active?: boolean;
}): Promise<void> {
  await client.db.insert(scanPartExceptions).values({
    id: over.id,
    keyType: over.keyType,
    sourceKey: over.sourceKey,
    targetKey: over.targetKey,
    active: over.active ?? true,
    createdBy: "test",
  });
}

// ---------------------------------------------------------------------------
// helper: candidate key order (wcl first, part_no after)
// ---------------------------------------------------------------------------

test("scanExceptionCandidateKeys: wcl key first, part_no after, normalized + deduped", () => {
  assert.deepEqual(
    scanExceptionCandidateKeys({ partNo: " foobar ", wclItemNo: "AMP(FOO-BAR)" }),
    ["FOO-BAR", "FOOBAR"]
  );
  assert.deepEqual(
    scanExceptionCandidateKeys({ partNo: "  AB-1  ", wclItemNo: "KOA*AB-1" }),
    ["KOA*AB-1", "AB-1"]
  );
  assert.deepEqual(scanExceptionCandidateKeys({ partNo: null, wclItemNo: null }), []);
});

// ---------------------------------------------------------------------------
// helper: resolveScanException
// ---------------------------------------------------------------------------

test("resolveScanException: wcl key hit wins before the part_no key is tried", async () => {
  await insertPart({ id: "p-wclhit", partNo: "WCLHIT-1", wclItemNo: "EXC/WCLHIT-1" });
  await exceptionRow({ id: "e-wclhit", keyType: "wcl_item_no", sourceKey: "EXC/WCLHIT-1", targetKey: "EXC/WCLHIT-1" });
  await exceptionRow({ id: "e-wclhit-part", keyType: "part_no", sourceKey: "WCLHIT-1", targetKey: "EXC/WCLHIT-1" });

  const hit = await resolveScanException(client.db, { partNo: "WCLHIT-1", wclItemNo: "EXC/WCLHIT-1" });
  assert.ok(hit);
  assert.equal(hit.id, "e-wclhit");
  assert.equal(hit.keyType, "wcl_item_no");
  assert.equal(hit.targetKey, "EXC/WCLHIT-1");

  const row = await queryGet<{ use_count: number; last_used_date: Date }>(
    client.db,
    sql`SELECT use_count, last_used_date FROM scan_part_exceptions WHERE id = 'e-wclhit'`
  );
  assert.equal(row!.use_count, 1);
  assert.ok(row!.last_used_date);
  // The part_no-key row was never consulted.
  const other = await queryGet<{ use_count: number }>(
    client.db,
    sql`SELECT use_count FROM scan_part_exceptions WHERE id = 'e-wclhit-part'`
  );
  assert.equal(other!.use_count, 0);
});

test("resolveScanException: falls back to the part_no key when the wcl key misses", async () => {
  await insertPart({ id: "p-fallback", partNo: "FALLBACK-1", wclItemNo: "EXC/FALLBACK-1" });
  await exceptionRow({ id: "e-fallback", keyType: "part_no", sourceKey: "FALLBACK-1", targetKey: "EXC/FALLBACK-1" });

  const hit = await resolveScanException(client.db, { partNo: "fallback-1 ", wclItemNo: "KOA*FALLBACK-1" });
  assert.ok(hit);
  assert.equal(hit.id, "e-fallback");
});

test("resolveScanException: miss on both keys → null (caller keeps its failure)", async () => {
  const hit = await resolveScanException(client.db, { partNo: "NO-SUCH-KEY", wclItemNo: null });
  assert.equal(hit, null);
});

test("resolveScanException: inactive row never hits", async () => {
  await insertPart({ id: "p-dead", partNo: "DEAD-1", wclItemNo: "EXC/DEAD-1" });
  await exceptionRow({ id: "e-dead", keyType: "part_no", sourceKey: "DEAD-1", targetKey: "EXC/DEAD-1", active: false });

  const hit = await resolveScanException(client.db, { partNo: "DEAD-1", wclItemNo: null });
  assert.equal(hit, null);
});

test("resolveScanException: use_count increments per hit inside the tx", async () => {
  await insertPart({ id: "p-count", partNo: "COUNT-1", wclItemNo: "EXC/COUNT-1" });
  await exceptionRow({ id: "e-count", keyType: "part_no", sourceKey: "COUNT-1", targetKey: "EXC/COUNT-1" });

  await resolveScanException(client.db, { partNo: "COUNT-1", wclItemNo: null });
  await resolveScanException(client.db, { partNo: "COUNT-1", wclItemNo: null });
  const row = await queryGet<{ use_count: number }>(
    client.db,
    sql`SELECT use_count FROM scan_part_exceptions WHERE id = 'e-count'`
  );
  assert.equal(row!.use_count, 2);
});

// ---------------------------------------------------------------------------
// save-time validation (rule ②: the target must exist in the parts master)
// ---------------------------------------------------------------------------

test("createScanPartException: normalizes the source, backfills brand from the master row", async () => {
  await insertPart({ id: "p-create", partNo: "CREATE-1", wclItemNo: "EXC/CREATE-1", brand: "MYBRAND" });
  const row = await createScanPartException(client.db, {
    keyType: "part_no",
    sourceKey: "  create-1  ",
    targetKey: "EXC/CREATE-1",
    actorId: "admin-test",
  });
  assert.equal(row.sourceKey, "CREATE-1");
  assert.equal(row.targetKey, "EXC/CREATE-1");
  assert.equal(row.brand, "MYBRAND");
  assert.equal(row.active, true);
});

test("createScanPartException: target must hit the parts master (400 target_part_not_found)", async () => {
  await assert.rejects(
    createScanPartException(client.db, {
      keyType: "part_no",
      sourceKey: "SOME-KEY",
      targetKey: "NO-SUCH-WCL-ANYWHERE",
      actorId: "admin-test",
    }),
    (e: unknown) => e instanceof HTTPException && e.status === 400
  );
});

test("createScanPartException: second ACTIVE mapping for one source key collapses (unique partial index)", async () => {
  await insertPart({ id: "p-dup", partNo: "DUP-1", wclItemNo: "EXC/DUP-1" });
  await createScanPartException(client.db, {
    keyType: "part_no",
    sourceKey: "DUP-1",
    targetKey: "EXC/DUP-1",
    actorId: "admin-test",
  });
  await assert.rejects(
    createScanPartException(client.db, {
      keyType: "part_no",
      sourceKey: "dup-1",
      targetKey: "EXC/DUP-1",
      actorId: "admin-test",
    }),
    (e: unknown) => {
      const code = (e as { code?: string })?.code ?? (e as { cause?: { code?: string } })?.cause?.code;
      return code === "23505";
    }
  );
});

test("updateScanPartException: active toggle; retired row leaves the active list", async () => {
  await insertPart({ id: "p-toggle", partNo: "TOGGLE-1", wclItemNo: "EXC/TOGGLE-1" });
  const row = await createScanPartException(client.db, {
    keyType: "part_no",
    sourceKey: "TOGGLE-1",
    targetKey: "EXC/TOGGLE-1",
    actorId: "admin-test",
  });
  assert.deepEqual(
    (await listActiveScanPartExceptions(client.db)).map((r) => r.sourceKey),
    ["TOGGLE-1"]
  );
  const updated = await updateScanPartException(client.db, row.id, { active: false, actorId: "admin-test" });
  assert.equal(updated.active, false);
  assert.deepEqual(await listActiveScanPartExceptions(client.db), []);
  // Reactivate works (the partial unique index only covers active rows).
  const back = await updateScanPartException(client.db, row.id, { active: true, actorId: "admin-test" });
  assert.equal(back.active, true);
});

// ---------------------------------------------------------------------------
// integration 1: ad-hoc put-away
// ---------------------------------------------------------------------------

test("ad-hoc put-away: part_not_found → exception hit rewrites the item keys and commits", async () => {
  await ensureShelfAndSub();
  await insertPart({ id: "p-canonical", partNo: "EXC-CANON-1", wclItemNo: "EXC/CANON-1", brand: "TEST" });
  // The scanned identity matches NO master row; the exception maps it onto
  // the canonical wcl.
  await exceptionRow({ id: "e-adhoc", keyType: "part_no", sourceKey: "EXC-UNKNOWN-99", targetKey: "EXC/CANON-1" });

  const before = await queryGet<{ use_count: number }>(
    client.db,
    sql`SELECT use_count FROM scan_part_exceptions WHERE id = 'e-adhoc'`
  );

  const result = await commitAdHocPutAway(client.db, {
    brand: "TEST",
    shelfCode: "A-01-01",
    items: [{
      partNo: "EXC-UNKNOWN-99",
      wclItemNo: null,
      qty: 5,
      dateCode: "2640",
      lotCode: null,
      coo: null,
      cow: null,
      serialNo: null,
      orgId: 2,
      subInventoryCode: "MAIN",
    }],
    actorId: await actorId(),
  });
  assert.equal(result.itemCount, 1);

  // The audit snapshot + the lot carry the CANONICAL master keys.
  const batch = await queryGet<{ items: { partNo: string; wclItemNo: string }[] }>(
    client.db,
    sql`SELECT items FROM ad_hoc_put_aways WHERE id = ${result.id}`
  );
  assert.equal(batch!.items[0].partNo, "EXC-CANON-1");
  assert.equal(batch!.items[0].wclItemNo, "EXC/CANON-1");
  const lot = await queryGet<{ part_no: string }>(
    client.db,
    sql`SELECT part_no FROM inventory_lots WHERE shelf_code = 'A-01-01' AND part_no = 'EXC-CANON-1'`
  );
  assert.ok(lot);

  const after = await queryGet<{ use_count: number }>(
    client.db,
    sql`SELECT use_count FROM scan_part_exceptions WHERE id = 'e-adhoc'`
  );
  assert.equal(after!.use_count, before!.use_count + 1);
});

test("ad-hoc put-away: no exception → part_not_found stands (the net never invents a match)", async () => {
  await ensureShelfAndSub();
  await assert.rejects(
    commitAdHocPutAway(client.db, {
      brand: "TEST",
      shelfCode: "A-01-01",
      items: [{
        partNo: "UTTERLY-UNKNOWN",
        wclItemNo: null,
        qty: 1,
        dateCode: null,
        lotCode: null,
        coo: null,
        cow: null,
        serialNo: null,
        orgId: 2,
        subInventoryCode: "MAIN",
      }],
      actorId: await actorId(),
    }),
    /part_not_found:UTTERLY-UNKNOWN/
  );
});

test("ad-hoc put-away: exception target with TWO master rows sharing one wcl commits as ONE part (owner premise)", async () => {
  await ensureShelfAndSub();
  // Upstream fan-out: two parts rows sharing one wcl_item_no, same part_no
  // (only MOQ/MPQ-style procurement columns differ). The parts master's
  // wcl_item_no UNIQUE constraint only still exists on fresh local DBs —
  // upstream-synced remotes dropped it. Drop it for this test (only when
  // present), restore in finally so the shared schema keeps its shape.
  const con = await queryGet<{ n: number }>(
    client.db,
    sql`SELECT count(*)::int AS n FROM pg_constraint WHERE conrelid = 'parts'::regclass AND conname = 'parts_wcl_item_no_unique'`
  );
  const hadConstraint = (con?.n ?? 0) > 0;
  if (hadConstraint) {
    await client.db.execute(sql`ALTER TABLE parts DROP CONSTRAINT parts_wcl_item_no_unique`);
  }
  try {
    await insertPart({ id: "p-fanout-a", partNo: "FANOUT-1", wclItemNo: "EXC/FANOUT-1" });
    await insertPart({ id: "p-fanout-b", partNo: "FANOUT-1", wclItemNo: "EXC/FANOUT-1" });
    await exceptionRow({ id: "e-fanout", keyType: "part_no", sourceKey: "FANOUT-UNKNOWN", targetKey: "EXC/FANOUT-1" });

    // Same-wcl rows are the same part: a DIRECT scan of the part_no must
    // also go through without a part_ambiguous flag.
    await commitAdHocPutAway(client.db, {
      brand: "TEST",
      shelfCode: "A-01-01",
      items: [{
        partNo: "FANOUT-1",
        wclItemNo: null,
        qty: 2,
        dateCode: "2640",
        lotCode: null,
        coo: null,
        cow: null,
        serialNo: null,
        orgId: 2,
        subInventoryCode: "MAIN",
      }],
      actorId: await actorId(),
    });

    // And the exception path resolves onto the same canonical wcl with no
    // ambiguity either.
    const result = await commitAdHocPutAway(client.db, {
      brand: "TEST",
      shelfCode: "A-01-01",
      items: [{
        partNo: "FANOUT-UNKNOWN",
        wclItemNo: null,
        qty: 3,
        dateCode: "2640",
        lotCode: null,
        coo: null,
        cow: null,
        serialNo: null,
        orgId: 2,
        subInventoryCode: "MAIN",
      }],
      actorId: await actorId(),
    });
    const batch = await queryGet<{ items: { partNo: string; wclItemNo: string }[] }>(
      client.db,
      sql`SELECT items FROM ad_hoc_put_aways WHERE id = ${result.id}`
    );
    assert.equal(batch!.items[0].partNo, "FANOUT-1");
    assert.equal(batch!.items[0].wclItemNo, "EXC/FANOUT-1");
  } finally {
    // Remove the fan-out rows first — the constraint re-add fails on the
    // duplicates otherwise.
    await client.db.execute(sql`DELETE FROM parts WHERE id IN ('p-fanout-a', 'p-fanout-b')`);
    if (hadConstraint) {
      await client.db.execute(sql`ALTER TABLE parts ADD CONSTRAINT parts_wcl_item_no_unique UNIQUE (wcl_item_no)`);
    }
  }
});

test("lookupAdHocPutAwayPart: exception miss → null; exception hit → canonical master row", async () => {
  await insertPart({ id: "p-lookup", partNo: "LOOKUP-1", wclItemNo: "EXC/LOOKUP-1", brand: "TEST" });
  await exceptionRow({ id: "e-lookup", keyType: "part_no", sourceKey: "LOOKUP-UNKNOWN", targetKey: "EXC/LOOKUP-1" });

  assert.equal(await lookupAdHocPutAwayPart(client.db, "UTTERLY-UNKNOWN-2"), null);
  const hit = await lookupAdHocPutAwayPart(client.db, "LOOKUP-UNKNOWN");
  assert.ok(hit);
  assert.equal(hit!.partNo, "LOOKUP-1");
  assert.equal(hit!.wclItemNo, "EXC/LOOKUP-1");
  assert.equal(hit!.brand, "TEST");
});

// ---------------------------------------------------------------------------
// integration 2: receiving scan
// ---------------------------------------------------------------------------

test("receiving scan: no_match → exception hit retries the union match and credits the item", async () => {
  const orderId = await insertReceivingOrder(client.db, "EXC-SCAN-1", {
    order: { supplierCode: null },
    invoices: [{
      invoiceNo: "EXC-INV-1",
      items: [{ partNo: "EXC-RCV-1", wclItemNo: "EXC/RCV-1", lineQty: 100 }],
    }],
  });
  await insertPart({ id: "p-rcv", partNo: "EXC-RCV-1", wclItemNo: "EXC/RCV-1", brand: "TEST" });

  const actor = await actorId();
  // No master/exception match yet → 409 no_match.
  const err = await (async () => {
    try {
      await scanReceivingOrder(client.db, orderId, { actorId: actor, partNo: "RCV-WEIRD", qty: 10 });
      return null;
    } catch (e) {
      return e as HTTPException;
    }
  })();
  assert.ok(err instanceof HTTPException);
  assert.equal(err.status, 409);
  assert.equal((err.res ? await err.res.clone().json() : {}).message, "no_match");

  // Admin adds the mapping: the scanned MPN → the item's wcl_item_no.
  await exceptionRow({ id: "e-rcv", keyType: "part_no", sourceKey: "RCV-WEIRD", targetKey: "EXC/RCV-1" });

  const result = await scanReceivingOrder(client.db, orderId, { actorId: actor, partNo: "RCV-WEIRD", qty: 10 });
  assert.equal(result.wclItemNo, "EXC/RCV-1");
  assert.equal(result.partNo, "EXC-RCV-1");
  assert.equal(result.receivedQty, 10);
  const item = await queryGet<{ received_qty: number }>(
    client.db,
    sql`SELECT received_qty FROM receiving_invoice_items WHERE wcl_item_no = 'EXC/RCV-1'`
  );
  assert.equal(item!.received_qty, 10);
  const counter = await queryGet<{ use_count: number }>(
    client.db,
    sql`SELECT use_count FROM scan_part_exceptions WHERE id = 'e-rcv'`
  );
  assert.equal(counter!.use_count, 1);
});

// ---------------------------------------------------------------------------
// admin route + PDA read endpoint (route-level, dynamic app import)
// ---------------------------------------------------------------------------

test("admin CRUD + GET /scan-part-exceptions", async () => {
  // Route tests need the real app; DATABASE_URL must point at the test DB
  // BEFORE the import (same pattern as admin-sub-inventories.test.ts).
  process.env.DATABASE_URL = (await import("./test-helper.js")).TEST_DATABASE_URL;
  const { app } = await import("../index.js");
  const res = await app.request("/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "DocPalAdmin2026!" }),
  });
  const token = (await res.json()).token as string;
  const req = (path: string, init?: RequestInit) =>
    app.request(path, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...init?.headers },
    });

  await ensureShelfAndSub();
  await insertPart({ id: "p-route", partNo: "ROUTE-1", wclItemNo: "EXC/ROUTE-1", brand: "TEST" });

  // POST create — 201 with the normalized row.
  const created = await req("/admin/scan-part-exceptions", {
    method: "POST",
    body: JSON.stringify({ keyType: "part_no", sourceKey: " route-unknown ", targetKey: "EXC/ROUTE-1", note: "long tail" }),
  });
  assert.equal(created.status, 201);
  const createdRow = await created.json();
  assert.equal(createdRow.sourceKey, "ROUTE-UNKNOWN");
  assert.equal(createdRow.brand, "TEST");

  // POST with a nonexistent target → 400 target_part_not_found.
  const bad = await req("/admin/scan-part-exceptions", {
    method: "POST",
    body: JSON.stringify({ keyType: "part_no", sourceKey: "X-1", targetKey: "NO-SUCH-WCL" }),
  });
  assert.equal(bad.status, 400);
  assert.equal(await bad.text(), "target_part_not_found");

  // POST duplicate active source → 409 source_key_conflict.
  const dup = await req("/admin/scan-part-exceptions", {
    method: "POST",
    body: JSON.stringify({ keyType: "part_no", sourceKey: "route-unknown", targetKey: "EXC/ROUTE-1" }),
  });
  assert.equal(dup.status, 409);
  assert.equal(await dup.text(), "source_key_conflict");

  // GET list (q + sort by use_count).
  const list = await (await req("/admin/scan-part-exceptions?q=route&sort=use_count")).json();
  assert.ok(Array.isArray(list.rows));
  assert.ok(list.rows.some((r: { sourceKey: string }) => r.sourceKey === "ROUTE-UNKNOWN"));

  // PATCH deactivate → the public active list drops it.
  const off = await req(`/admin/scan-part-exceptions/${createdRow.id}`, {
    method: "PATCH",
    body: JSON.stringify({ active: false }),
  });
  assert.equal(off.status, 200);
  assert.equal((await off.json()).active, false);
  const publicList = await (await req("/scan-part-exceptions")).json();
  assert.ok(!publicList.some((r: { sourceKey: string }) => r.sourceKey === "ROUTE-UNKNOWN"));

  // PATCH re-point to a nonexistent target → 400.
  const badPatch = await req(`/admin/scan-part-exceptions/${createdRow.id}`, {
    method: "PATCH",
    body: JSON.stringify({ targetKey: "NO-SUCH-WCL-2" }),
  });
  assert.equal(badPatch.status, 400);
});
