import { HTTPException } from "hono/http-exception";
import { eq, sql } from "drizzle-orm";
import type { AppDb } from "../db.js";
import { inventoryLots } from "./schema/inventory.js";
import { inventoryTransactions } from "./schema/audit.js";
import { shelfExchanges } from "./schema/shelfExchange.js";
import { shelves } from "./schema/master.js";
import { newId } from "./id.js";
import { now } from "./now.js";
import { queryGet } from "./query.js";
import { allowedOrgFilter } from "./org-filter.js";
import { normalizePartNo } from "../decode/codecs.js";
import { lookupAdHocPutAwayPart } from "./adhocPutaway.js";
import { toCanonicalDateCode } from "./dateCode.js";
import { dateCodeFormat } from "../config.js";

// Shelf exchange domain logic (spec 2026-10-12-shelf-exchange-design.md):
// move stock from one shelf to another. Scan-driven, order-free; qty comes
// from the item label. The PDA previews the move (resolving the lot on the
// source shelf), then commits with the pinned lotId.

export interface ShelfExchangeLabelInput {
  /** Parsed label part key (either part_no or wcl_item_no). */
  partNo?: string;
  wclItemNo?: string | null;
  qty: number;
  dateCode?: string | null;
  lotCode?: string | null;
  coo?: string | null;
  cow?: string | null;
}

export interface ShelfExchangePreviewInput extends ShelfExchangeLabelInput {
  sourceShelfCode: string;
}

export interface ShelfExchangePreviewResult {
  lotId: string;
  partNo: string;
  wclItemNo: string | null;
  /** parts.brand of the lot's part — clients resolve per-brand date-code
   *  display formats against it (spec 2026-11-24). */
  brand: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  totalQty: number;
  availableQty: number;
  qty: number;
}

// NB: a type alias (not an interface) so it satisfies the
// `Record<string, unknown>` constraint of `db.execute<T>` — interfaces lack
// the implicit index signature.
type ResolvedLot = {
  id: string;
  partNo: string;
  wclItemNo: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  drawingNo: string | null;
  shelfCode: string | null;
  orgId: number | null;
  subInventoryCode: string | null;
  totalQty: number;
  allocatedQty: number;
  availableQty: number;
};

/**
 * Resolve the lot on the source shelf for a scanned label: part keys matched
 * space-insensitively against both part_no and wcl_item_no, extended with the
 * parts master's canonical raw key forms when the scan resolves to a master
 * row (TE AMP(...)/TE-AMP(...) wrapped lot keys vs the label's bare MPN).
 * Batch fields follow the picking scan validation rules (spec
 * 2026-10-14): a carried scan date code must not be NEWER than the
 * record's (canonical YYWW compare; record NULL passes); lot code / coo /
 * cow hard-match only when the record carries them. Org filter from the
 * flow config, lots whose shelf is missing from shelves excluded (the
 * allocate.ts FK-update guard), FIFO by date_code. 409
 * no_stock_at_location when no lot covers the qty; 409
 * insufficient_available_qty when lots exist but all are (partially)
 * allocated.
 */
export async function previewShelfExchange(
  db: AppDb,
  input: ShelfExchangePreviewInput
): Promise<ShelfExchangePreviewResult> {
  const { sourceShelfCode } = input;
  if (!Number.isInteger(input.qty) || input.qty <= 0) {
    throw new HTTPException(400, { message: "qty must be a positive integer" });
  }
  const partKeys = [input.partNo, input.wclItemNo]
    .filter((v): v is string => !!v)
    .map(normalizePartNo);
  if (partKeys.length === 0) {
    throw new HTTPException(400, { message: "part_no_required" });
  }

  // Lots are keyed by the parts master's canonical part_no/wcl_item_no,
  // which for TE are the wrapped forms (AMP(<mpn>) / TE-AMP(<mpn>)) while
  // the label carries the bare MPN — the SQL side only strips spaces, so a
  // bare-MPN scan never matches a wrapped lot key. Resolve the scan against
  // the master (same normalization as commitAdHocPutAway) and add the
  // master's raw key forms — uppercased, spaces stripped, mirroring the SQL
  // side — to the match set.
  const matchKeys = new Set(partKeys);
  for (const scanned of [input.partNo, input.wclItemNo]) {
    if (!scanned) continue;
    const master = await lookupAdHocPutAwayPart(db, scanned);
    if (master) {
      matchKeys.add(master.partNo.toUpperCase().replace(/\s+/g, ""));
      matchKeys.add(master.wclItemNo.toUpperCase().replace(/\s+/g, ""));
    }
  }

  const shelf = await queryGet<{ code: string }>(
    db,
    sql`SELECT code FROM shelves WHERE code = ${sourceShelfCode}`
  );
  if (!shelf) throw new HTTPException(404, { message: "shelf_not_found" });

  // The scanned label's date code arrives in the label format; lots store
  // canonical YYWW — canonicalize before the match (spec
  // 2026-10-22-datecode-format-config-design.md).
  const scannedDateCode = toCanonicalDateCode(input.dateCode, dateCodeFormat());

  const rows = await db.execute<{
    id: string;
    partNo: string;
    wclItemNo: string | null;
    dateCode: string | null;
    lotCode: string | null;
    coo: string | null;
    cow: string | null;
    drawingNo: string | null;
    orgId: number | null;
    subInventoryCode: string | null;
    totalQty: number;
    allocatedQty: number;
    availableQty: number;
  }>(
    sql`SELECT il.id, il.part_no AS "partNo", il.wcl_item_no AS "wclItemNo",
               il.date_code AS "dateCode", il.lot_code AS "lotCode", il.coo, il.cow,
               il.drawing_no AS "drawingNo", il.org_id AS "orgId",
               il.sub_inventory_code AS "subInventoryCode",
               il.total_qty AS "totalQty", il.allocated_qty AS "allocatedQty",
               (il.total_qty - il.allocated_qty) AS "availableQty"
        FROM inventory_lots il
        WHERE (${sql.join(
          [...matchKeys].map(
            (k) => sql`(upper(replace(il.part_no, ' ', '')) = ${k} OR upper(replace(il.wcl_item_no, ' ', '')) = ${k})`
          ),
          sql` OR `
        )})
          AND il.shelf_code = ${sourceShelfCode}
          ${allowedOrgFilter(sql`il.org_id`)}
          -- Batch-field rules mirror the picking scan batch validation (spec
          -- 2026-10-14-picking-scan-batch-validation-design.md): a carried
          -- scan date code passes when it is not newer than the record's
          -- (canonical YYWW string compare); a record with no date code
          -- cannot contradict the label.
          AND (${scannedDateCode ?? null}::text IS NULL OR il.date_code IS NULL OR il.date_code >= ${scannedDateCode ?? null})
          -- Lot code hard-matches only when the record carries one — an
          -- empty/NULL record lot code is a wildcard. btrim: some synced
          -- rows carry whitespace-only lot codes (e.g. ' ') — those are
          -- wildcards too.
          AND (${input.lotCode ?? null}::text IS NULL OR il.lot_code IS NULL OR btrim(il.lot_code) = '' OR il.lot_code = ${input.lotCode ?? null})
          AND (${input.coo ?? null}::text IS NULL OR il.coo IS NULL OR il.coo = '' OR upper(il.coo) = upper(${input.coo ?? null}))
          AND (${input.cow ?? null}::text IS NULL OR il.cow IS NULL OR il.cow = '' OR upper(il.cow) = upper(${input.cow ?? null}))
          -- Same guard as allocate.ts: lots whose shelf is missing from
          -- shelves fail the FK on UPDATE, never touch them.
          AND EXISTS (SELECT 1 FROM shelves sh WHERE sh.code = il.shelf_code)
        ORDER BY il.date_code ASC NULLS LAST, il.id`
  );
  const lots = Array.from(rows as Iterable<ResolvedLot>);
  if (!lots.length) {
    throw new HTTPException(409, { message: "no_stock_at_location" });
  }
  // FIFO, but only unallocated stock is movable — allocated qty belongs to
  // picking orders and moving it would break their picks.
  const lot = lots.find((l) => l.totalQty - l.allocatedQty >= input.qty);
  if (!lot) {
    throw new HTTPException(409, { message: "insufficient_available_qty" });
  }

  // Brand for per-brand date-code display (spec 2026-11-24) — the master
  // lookup is already in hand from the matchKeys pass; null when the part
  // isn't in the local master (unmatched rows keep the warehouse format).
  const scannedForBrand = input.partNo ?? input.wclItemNo;
  const brand = scannedForBrand ? (await lookupAdHocPutAwayPart(db, scannedForBrand))?.brand ?? null : null;

  return {
    lotId: lot.id,
    partNo: lot.partNo,
    wclItemNo: lot.wclItemNo,
    brand,
    dateCode: lot.dateCode,
    lotCode: lot.lotCode,
    coo: lot.coo,
    cow: lot.cow,
    totalQty: lot.totalQty,
    availableQty: lot.totalQty - lot.allocatedQty,
    qty: input.qty,
  };
}

export interface ShelfExchangeCommitInput {
  sourceShelfCode: string;
  targetShelfCode: string;
  lotId: string;
  qty: number;
  actorId: string;
}

export interface ShelfExchangeBatchItemInput {
  lotId: string;
  qty: number;
}

export interface ShelfExchangeBatchCommitInput {
  sourceShelfCode: string;
  targetShelfCode: string;
  items: ShelfExchangeBatchItemInput[];
  actorId: string;
}

export interface ShelfExchangeBatchItemResult {
  /** The pinned source lot id the PDA queued. */
  lotId: string;
  /** shelf_exchanges audit row id for this move. */
  id: string;
  partNo: string;
  qty: number;
  sourceRemaining: number;
  targetTotal: number;
}

export interface ShelfExchangeBatchCommitResult {
  sourceShelfCode: string;
  targetShelfCode: string;
  items: ShelfExchangeBatchItemResult[];
  /** Sum of the moved qty across all items. */
  totalQty: number;
}

export interface ShelfExchangeCommitResult {
  id: string;
  sourceShelfCode: string;
  targetShelfCode: string;
  partNo: string;
  qty: number;
  sourceRemaining: number;
  targetTotal: number;
}

/** Lock a source lot FOR UPDATE (no row → undefined — callers decide the
 *  error, drift vs unknown lotId both surface as no_stock_at_location). */
async function lockShelfExchangeLot(db: AppDb, lotId: string): Promise<ResolvedLot | undefined> {
  const rows = await db.execute<ResolvedLot>(
    sql`SELECT il.id, il.part_no AS "partNo", il.wcl_item_no AS "wclItemNo",
               il.date_code AS "dateCode", il.lot_code AS "lotCode", il.coo, il.cow,
               il.drawing_no AS "drawingNo", il.shelf_code AS "shelfCode",
               il.org_id AS "orgId",
               il.sub_inventory_code AS "subInventoryCode",
               il.total_qty AS "totalQty", il.allocated_qty AS "allocatedQty",
               (il.total_qty - il.allocated_qty) AS "availableQty"
        FROM inventory_lots il WHERE il.id = ${lotId} FOR UPDATE`
  );
  return Array.from(rows as Iterable<ResolvedLot>)[0];
}

async function assertShelfExists(db: AppDb, code: string): Promise<void> {
  const shelf = await db.execute<{ code: string }>(
    sql`SELECT code FROM shelves WHERE code = ${code}`
  );
  if (!Array.from(shelf).length) {
    throw new HTTPException(404, { message: "shelf_not_found" });
  }
}

/**
 * One lot's move inside an open transaction. The caller holds the FOR
 * UPDATE lock on `source` and has validated: the lot still sits on
 * `sourceShelfCode`, its available qty covers `qty`, and the target shelf
 * exists. Decrement the source lot; find-or-create the target lot on the
 * unique-lot index key (nullable columns need IS NOT DISTINCT FROM;
 * box_id NULL — the target is a shelf, not a box) and total_qty += qty —
 * merge semantics, matching put-away/ad-hoc; insert the shelf_exchanges
 * audit row + two MOVE ledger rows.
 */
async function moveLotInTx(
  db: AppDb,
  args: {
    sourceShelfCode: string;
    targetShelfCode: string;
    source: ResolvedLot;
    qty: number;
    actorId: string;
  }
): Promise<{ exchangeId: string; targetLotId: string; sourceRemaining: number; targetTotal: number }> {
  const { sourceShelfCode, targetShelfCode, source, qty, actorId } = args;
  const lotId = source.id;

  // Decrement the source lot.
  await db
    .update(inventoryLots)
    .set({ totalQty: sql`${inventoryLots.totalQty} - ${qty}`, lastUpdateDate: now() })
    .where(eq(inventoryLots.id, lotId));

  // Find-or-create the target lot on the unique-lot index key (nullable
  // columns need IS NOT DISTINCT FROM; box_id NULL — the target is a
  // shelf, not a box).
  const existing = await db.execute<{ id: string }>(
    sql`SELECT il.id FROM inventory_lots il
        WHERE il.part_no = ${source.partNo}
          AND il.date_code IS NOT DISTINCT FROM ${source.dateCode}
          AND il.coo IS NOT DISTINCT FROM ${source.coo}
          AND il.cow IS NOT DISTINCT FROM ${source.cow}
          AND il.shelf_code = ${targetShelfCode}
          AND il.box_id IS NULL
          AND il.org_id IS NOT DISTINCT FROM ${source.orgId}
          AND il.sub_inventory_code IS NOT DISTINCT FROM ${source.subInventoryCode}
        LIMIT 1`
  );
  let targetLotId = Array.from(existing as Iterable<{ id: string }>)[0]?.id;
  if (targetLotId) {
    await db
      .update(inventoryLots)
      .set({ totalQty: sql`${inventoryLots.totalQty} + ${qty}`, lastUpdateDate: now() })
      .where(eq(inventoryLots.id, targetLotId));
  } else {
    targetLotId = newId();
    await db.insert(inventoryLots).values({
      id: targetLotId,
      partNo: source.partNo,
      wclItemNo: source.wclItemNo,
      dateCode: source.dateCode,
      lotCode: source.lotCode,
      coo: source.coo,
      cow: source.cow,
      drawingNo: source.drawingNo,
      shelfCode: targetShelfCode,
      orgId: source.orgId,
      subInventoryCode: source.subInventoryCode,
      totalQty: qty,
      allocatedQty: 0,
    });
  }

  // Audit row.
  const exchangeId = newId();
  await db.insert(shelfExchanges).values({
    id: exchangeId,
    sourceShelfCode,
    targetShelfCode,
    sourceLotId: lotId,
    targetLotId,
    partNo: source.partNo,
    wclItemNo: source.wclItemNo,
    qty,
    dateCode: source.dateCode,
    lotCode: source.lotCode,
    coo: source.coo,
    cow: source.cow,
    orgId: source.orgId,
    subInventoryCode: source.subInventoryCode,
    actorId,
  });

  // Two MOVE ledger rows: −qty at the source shelf, +qty at the target.
  const at = now();
  await db.insert(inventoryTransactions).values([
    {
      id: newId(),
      inventoryLotId: lotId,
      partNo: source.partNo,
      shelfCode: sourceShelfCode,
      txnType: "MOVE",
      qtyType: "on_hand",
      qtyDelta: -qty,
      dateCode: source.dateCode,
      lotCode: source.lotCode,
      coo: source.coo,
      cow: source.cow,
      referenceType: "shelf_exchange",
      referenceId: exchangeId,
      actorId,
      txnReason: "shelf exchange",
      txnAt: at,
    },
    {
      id: newId(),
      inventoryLotId: targetLotId,
      partNo: source.partNo,
      shelfCode: targetShelfCode,
      txnType: "MOVE",
      qtyType: "on_hand",
      qtyDelta: qty,
      dateCode: source.dateCode,
      lotCode: source.lotCode,
      coo: source.coo,
      cow: source.cow,
      referenceType: "shelf_exchange",
      referenceId: exchangeId,
      actorId,
      txnReason: "shelf exchange",
      txnAt: at,
    },
  ]);

  const totals = await db.execute<{ sourceRemaining: number; targetTotal: number }>(
    sql`SELECT (SELECT total_qty FROM inventory_lots WHERE id = ${lotId}) AS "sourceRemaining",
               (SELECT total_qty FROM inventory_lots WHERE id = ${targetLotId}) AS "targetTotal"`
  );
  const t = Array.from(totals as Iterable<{ sourceRemaining: number; targetTotal: number }>)[0];

  return {
    exchangeId,
    targetLotId,
    sourceRemaining: t?.sourceRemaining ?? source.totalQty - qty,
    targetTotal: t?.targetTotal ?? qty,
  };
}

/**
 * Commit a shelf exchange. Single transaction:
 * 1. Re-validate the pinned lot (still on the source shelf, enough
 *    unallocated stock — availability can drift between preview and commit).
 * 2. Validate the target shelf exists and differs from the source.
 * 3. Move the qty (moveLotInTx).
 */
export async function commitShelfExchange(
  db: AppDb,
  input: ShelfExchangeCommitInput
): Promise<ShelfExchangeCommitResult> {
  const { sourceShelfCode, targetShelfCode, lotId, qty, actorId } = input;
  if (!Number.isInteger(qty) || qty <= 0) {
    throw new HTTPException(400, { message: "qty must be a positive integer" });
  }
  if (sourceShelfCode === targetShelfCode) {
    throw new HTTPException(400, { message: "same_shelf" });
  }

  return db.transaction(async (tx): Promise<ShelfExchangeCommitResult> => {
    const source = await lockShelfExchangeLot(tx, lotId);
    if (!source || source.shelfCode !== sourceShelfCode) {
      // The lot moved (or vanished) between preview and commit.
      throw new HTTPException(409, { message: "no_stock_at_location" });
    }
    if (source.totalQty < qty || source.totalQty - source.allocatedQty < qty) {
      throw new HTTPException(409, { message: "insufficient_available_qty" });
    }
    await assertShelfExists(tx, targetShelfCode);

    const moved = await moveLotInTx(tx, {
      sourceShelfCode,
      targetShelfCode,
      source,
      qty,
      actorId,
    });

    return {
      id: moved.exchangeId,
      sourceShelfCode,
      targetShelfCode,
      partNo: source.partNo,
      qty,
      sourceRemaining: moved.sourceRemaining,
      targetTotal: moved.targetTotal,
    };
  });
}

/**
 * Commit a batch of shelf exchanges in ONE transaction (spec
 * 2026-12-03-shelf-exchange-batch-design.md): the PDA accumulates scanned
 * labels on a source shelf, then moves the whole list on one target-shelf
 * confirm. All-or-nothing — every lot is locked (deterministic id order,
 * no deadlock between concurrent batches) and validated (shelf match,
 * aggregated available qty) BEFORE any write, so a bad row rolls the
 * whole batch back. Duplicate lotIds are summed server-side — the PDA
 * merges client-side too, but the server must not double-decrement. Two
 * source lots with the same batch key merge into one target lot (the
 * second find-or-create sees the first's row inside the transaction).
 */
export async function commitShelfExchangeBatch(
  db: AppDb,
  input: ShelfExchangeBatchCommitInput
): Promise<ShelfExchangeBatchCommitResult> {
  const { sourceShelfCode, targetShelfCode, actorId } = input;
  if (sourceShelfCode === targetShelfCode) {
    throw new HTTPException(400, { message: "same_shelf" });
  }
  if (!Array.isArray(input.items) || input.items.length === 0) {
    throw new HTTPException(400, { message: "items_required" });
  }
  const aggregated = new Map<string, number>();
  for (const item of input.items) {
    if (!item?.lotId) {
      throw new HTTPException(400, { message: "lotId is required" });
    }
    if (!Number.isInteger(item.qty) || item.qty <= 0) {
      throw new HTTPException(400, { message: "qty must be a positive integer" });
    }
    aggregated.set(item.lotId, (aggregated.get(item.lotId) ?? 0) + item.qty);
  }

  return db.transaction(async (tx): Promise<ShelfExchangeBatchCommitResult> => {
    const ids = [...aggregated.keys()];
    const lotRows = await tx.execute<ResolvedLot>(
      sql`SELECT il.id, il.part_no AS "partNo", il.wcl_item_no AS "wclItemNo",
                 il.date_code AS "dateCode", il.lot_code AS "lotCode", il.coo, il.cow,
                 il.drawing_no AS "drawingNo", il.shelf_code AS "shelfCode",
                 il.org_id AS "orgId",
                 il.sub_inventory_code AS "subInventoryCode",
                 il.total_qty AS "totalQty", il.allocated_qty AS "allocatedQty",
                 (il.total_qty - il.allocated_qty) AS "availableQty"
          FROM inventory_lots il
          WHERE il.id IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})
          ORDER BY il.id FOR UPDATE`
    );
    const lots = new Map(
      Array.from(lotRows as Iterable<ResolvedLot>).map((lot) => [lot.id, lot])
    );

    // Validate everything before any write.
    for (const [lotId, qty] of aggregated) {
      const lot = lots.get(lotId);
      if (!lot || lot.shelfCode !== sourceShelfCode) {
        throw new HTTPException(409, { message: "no_stock_at_location" });
      }
      if (lot.totalQty < qty || lot.totalQty - lot.allocatedQty < qty) {
        throw new HTTPException(409, { message: "insufficient_available_qty" });
      }
    }
    await assertShelfExists(tx, targetShelfCode);

    const results: ShelfExchangeBatchItemResult[] = [];
    for (const [lotId, qty] of aggregated) {
      const source = lots.get(lotId)!;
      const moved = await moveLotInTx(tx, {
        sourceShelfCode,
        targetShelfCode,
        source,
        qty,
        actorId,
      });
      results.push({
        lotId,
        id: moved.exchangeId,
        partNo: source.partNo,
        qty,
        sourceRemaining: moved.sourceRemaining,
        targetTotal: moved.targetTotal,
      });
    }

    return {
      sourceShelfCode,
      targetShelfCode,
      items: results,
      totalQty: results.reduce((sum, r) => sum + r.qty, 0),
    };
  });
}

