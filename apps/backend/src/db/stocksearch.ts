import { sql } from "drizzle-orm";
import type { AppDb } from "../db.js";
import { queryAll } from "./query.js";
import { partsMasterByWcl } from "./partsMaster.js";
import { normalizePartNo } from "../decode/codecs.js";
import { allowedOrgFilter } from "./org-filter.js";
import { resolveTransferSupplyPair } from "./allocate.js";
import { userScopeFilter, type UserScopeEntry } from "./user-scope.js";
import { outdatedStockYears } from "../config.js";
import { dateCodeRank, outdatedThresholdRank } from "./dateCode.js";
import { transferConsumedPackageQtySql } from "./internalTransferAvailability.js";
import { lotExactDate } from "./lotExactDate.js";
import { listDateCodePeriods } from "./dateCodePeriods.js";

// Canonical YYWW date-code helpers (dateCodeRank / dateToDateCode / threshold
// ranks) live in ./dateCode.ts — shared with the supplier outdated-scan check.
// Canonical YYWW sorts chronologically both by rank (year*100 + week) and as a
// plain string ("2652" = 2026w52 < "2701" = 2027w01 lexicographically). The
// SQL rank below mirrors dateCodeRank (kept for the outdated threshold, where
// the 2-digit-year window matters); plain range filters use string compares.

/** SQL rank expression for inventory_lots.date_code (aliased il) — mirrors
 *  dateCodeRank including the 2-digit-year window (a YY landing more than a
 *  year ahead of the DB clock is read as a century earlier). Canonical codes
 *  are YYWW: left pair = year, right pair = week. */
const DC_RANK = sql`((2000 + left(il.date_code, 2)::int) - CASE WHEN 2000 + left(il.date_code, 2)::int > EXTRACT(YEAR FROM now())::int + 1 THEN 100 ELSE 0 END) * 100 + right(il.date_code, 2)::int`;
/** SQL guard: date_code is a well-formed canonical YYWW code (week 01–53). */
const DC_VALID = sql`il.date_code ~ '^[0-9]{4}$' AND right(il.date_code, 2)::int BETWEEN 1 AND 53`;

// ---------------------------------------------------------------------------
// Stock search (read-only). One aggregate query replaces the old 3-call
// cascade (/stock-search/suppliers → /suppliers/:id/parts → /parts/lots):
// lots are the primary result, `parts` is the distinct part list of those
// lots with onHandQty = Σ total_qty over the matching lots of that part.
//
// Filter semantics (all optional, ANDed):
//   - partNo: case-insensitive substring on parts.part_no OR
//     parts.wcl_item_no, normalized with the same normalizePartNo as scan
//     matching (uppercase + all whitespace stripped) — the column side
//     applies the identical transform in SQL.
//   - drawingNo: same normalized-substring semantics as partNo, on
//     inventory_lots.drawing_no.
//   - shelfCode: any-of match on the lot's shelf_code.
//   - zone: any-of match on the shelf's zone (shelves join; lots whose shelf
//     has no zone never match).
//   - brand: any-of match on the part's brand (parts.brand).
//   - orgId / subInventoryCode: any-of match on the lot's location pair
//     (independent dimensions — kept for backwards compatibility).
//   - location: any-of match on the EXACT (org_id, sub_inventory_code) pair
//     (no cross-product) — the combined location dropdown's filter.
//   - dateCodeFrom / dateCodeTo: canonical YYWW date-code range; valid codes
//     compare chronologically as plain strings (year pair first — "2652" <
//     "2701"), so the filter is a string range over valid codes only; lots
//     with NULL/invalid date codes never match once a bound is set.
//   - supplierCode: the lot traces to the supplier via inventory_lot_sources →
//     receiving_invoice_items → receiving_invoices → receiving_orders —
//     filtered on receiving_orders.supplier_code, mirroring the old
//     /stock-search/suppliers/:id/parts join.
// Zero-qty lots are returned: the old /stock-search/parts/lots had no
// total_qty filter (the >0 rule was only the suppliers-stats CTE and a
// client-side "only with inventory" toggle), so it is mirrored here.
// No actorId, no mutations, no allocateAll.
//
// Opt-in paging: searchStock(db, filters, { page, pageSize?, sort?, dir? })
// with `page` defined returns `{ rows, total }` — LIMIT/OFFSET + COUNT over
// the same FROM/WHERE, no `parts` aggregate (a whole-result aggregate the
// admin doesn't use). Without `page` the legacy full `{ parts, lots }`
// response is returned unchanged (the PDA consumes that shape). Sorting is a
// key whitelist (LOT_SORTS); unknown/missing keys fall back to the default
// order, which is always appended as tiebreakers for stable pagination.
// ---------------------------------------------------------------------------

export interface StockSearchFilters {
  supplierCode?: string[];
  partNo?: string;
  drawingNo?: string;
  shelfCode?: string[];
  zone?: string[];
  brand?: string[];
  orgId?: number[];
  subInventoryCode?: string[];
  /** Exact (orgId, subInventoryCode) pairs, any-of — the combined location
   *  dropdown filter (selecting (2,A)+(3,B) does NOT match (2,B)/(3,A)). */
  location?: { orgId: number; code: string }[];
  /** Canonical YYWW date-code range bounds (either optional; swapped bounds
   *  are normalized). When a bound is set, lots with NULL/invalid date codes
   *  never match. */
  dateCodeFrom?: string;
  dateCodeTo?: string;
}

export interface StockSearchPartRow {
  id: string;
  partNo: string;
  wclItemNo: string | null;
  description: string | null;
  onHandQty: number;
}

export interface StockSearchLotRow {
  /** The lot PK — internal UUID, surfaced so the admin lot-history
   *  drill-down can fetch /admin/inventory-lots/:id/history. */
  lotId: string;
  partNo: string;
  /** The part's WCL item no (via the parts join) — primary display key. */
  wclItemNo: string | null;
  /** Part identity fields, for display/sort/group on lot rows. */
  description: string | null;
  brand: string;
  dateCode: string | null;
  /** Exact production date recovered from lotCode for convention rendering
   *  (KOA/NCC/COPAL/NIDEC; spec 2026-12-02); null when unavailable. */
  dateCodeExact: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  drawingNo: string | null;
  shelfCode: string | null;
  /** The shelf's display alias (shelves join; null when none). */
  shelfDisplayName: string | null;
  /** The shelf's zone (shelves join; null when the lot has no/unknown shelf). */
  zone: string | null;
  boxId: string | null;
  /** Stamped from the shelf at put-away (the lot's location pair). */
  orgId: number | null;
  subInventoryCode: string | null;
  /** The org's org_info.office_code (display form of orgId; null when the
   *  pair has no org_info row). */
  officeCode: string | null;
  totalQty: number;
  allocatedQty: number;
  availableQty: number;
}

/** Distinct filter values present in the current stock (for dropdowns). */
export interface StockSearchOptions {
  brands: string[];
  zones: string[];
  shelves: { code: string; displayName: string | null; zone: string | null }[];
  /** Filter values for the admin dropdowns: brands/zones/shelves are the
   *  distinct values present in stock; locations are every org_info pair
   *  within the allowed orgs (whether stocked or not), so the org/sub-inventory
   *  filters can target locations that currently hold no stock. officeCode is
   *  the org's org_info.office_code (the org dropdown label). */
  locations: { orgId: number | null; subInventoryCode: string | null; description: string | null; officeCode: string | null }[];
}

export interface StockSearchResult {
  parts: StockSearchPartRow[];
  lots: StockSearchLotRow[];
  /** Confirmed internal transfer items as picking supply (spec
   *  2026-11-17-internal-transfer-allocation-supply-design.md) — populated
   *  only when the partNo filter is set; pair-resolved per item like the
   *  engine's resolveTransferSupplyPair, netted against ALL picking
   *  allocations on the item, filtered by the org/sub/location filters on the
   *  RESOLVED pair. */
  internalTransfers: StockSearchInternalTransferRow[];
}

export interface StockSearchInternalTransferRow {
  transferOrderNo: string;
  transferOrderId: string;
  internalTransferItemId: string;
  poNo: string | null;
  /** Resolved supply pair (to_sub_inventory_code when the order sets one,
   *  else rule match over to_org_id/po_no — resolveTransferSupplyPair). */
  orgId: number | null;
  subInventoryCode: string | null;
  /** Internal transfer order status (`allocated | picking | issue` — the
   *  Confirm-gated supply pool). */
  status: string;
  createdDate: string | null;
  /** item.qty − Σ picking allocations on the item (all picking orders). */
  available: number;
}

/** Opt-in paging/sorting for searchStock. When `page` is defined the result
 *  switches to StockSearchPage (`{ rows, total }`). */
export interface StockSearchPaging {
  page?: number;
  pageSize?: number;
  /** Sort key — whitelist in LOT_SORTS; unknown keys fall back to the
   *  default order. */
  sort?: string;
  dir?: "asc" | "desc";
}

/** Paged lot rows (no `parts` — a whole-result aggregate the admin doesn't
 *  use). */
export interface StockSearchPage {
  rows: StockSearchLotRow[];
  total: number;
}

/** Overall (unfiltered) stock totals for the admin summary header. */
export interface StockSearchSummary {
  /** Distinct parts (joined to the parts master) present in stock. */
  partCount: number;
  lotCount: number;
  totalQty: number;
  allocatedQty: number;
  availableQty: number;
  /** Distinct shelves holding at least one lot (NULL shelf_code ignored). */
  shelfCount: number;
  /** Newest last_update_date across all lots (ISO string), null when empty. */
  lastUpdateDate: string | null;
  /** Outdated threshold in force (flow config outdatedStockYears). */
  outdatedYears: number;
  /** Distinct parts with at least one outdated lot (canonical YYWW date code
   *  older than outdatedYears). */
  outdatedPartCount: number;
  outdatedLotCount: number;
  /** Σ total_qty over outdated lots. */
  outdatedQty: number;
}

/** Lot row plus the part PK (stitched away in TS after parts aggregation). */
interface LotJoinRow extends StockSearchLotRow {
  partPk: string;
}

/**
 * Aggregate stock search: one query for the matching lots (part identity
 * embedded), then the distinct `parts` list with on-hand sums is stitched in
 * TS. Rows come back ordered by part_no, date_code NULLS LAST, shelf_code,
 * box_id — the same order drives both arrays.
 * With `paging.page` defined the response switches to `{ rows, total }`:
 * the same lot rows (no partPk, no `parts` aggregate) with LIMIT/OFFSET +
 * COUNT, optionally sorted by a LOT_SORTS key.
 */
/** Shared FROM/WHERE fragment for the lot search, its count, and the summary
 *  aggregate — expects aliases `il` (inventory_lots), `p` (parts), `s`
 *  (shelves, LEFT JOINed), `oi` (org_info, LEFT JOINed on the location
 *  pair). */
function stockFromWhere(filters: StockSearchFilters) {
  return sql`
    FROM inventory_lots il
    -- parts wcl_item_no is no longer unique on upstream-synced DBs: join
    -- the deduped master (partsMaster.ts) so each lot matches exactly one
    -- master row (fan-out would double lots in rows, counts and sums).
    JOIN ${partsMasterByWcl} p ON p.wcl_item_no = il.wcl_item_no
    LEFT JOIN shelves s ON s.code = il.shelf_code
    LEFT JOIN org_info oi ON oi.org_id = il.org_id AND oi.secondary_inventory_name = il.sub_inventory_code
    WHERE TRUE
    ${stockFilterClauses(filters)}
  `;
}

/** Default row order — also the tiebreaker tail for stable pagination when a
 *  sort key is active. Canonical YYWW date codes sort chronologically as
 *  plain strings (year pair first), so the lexicographic date_code order is
 *  correct across year boundaries. */
const DEFAULT_ORDER = sql`il.part_no, il.date_code NULLS LAST, il.shelf_code, il.box_id`;

/** Sort key whitelist → SQL expression(s), each rendered `<expr> ASC|DESC
 *  NULLS LAST` followed by the default order as tiebreakers. Keys are the
 *  admin lots-table column keys. */
const LOT_SORTS: Record<string, ReturnType<typeof sql>[]> = {
  partNo: [sql`p.wcl_item_no`], // the admin column displays wclItemNo ?? partNo (wcl_item_no NOT NULL)
  description: [sql`p.description`],
  brand: [sql`p.brand`],
  drawingNo: [sql`il.drawing_no`],
  dateCode: [sql`il.date_code`],
  lotCode: [sql`il.lot_code`],
  shelfCode: [sql`il.shelf_code`],
  zone: [sql`s.zone`],
  boxId: [sql`il.box_id`],
  orgSubInventory: [sql`il.org_id`, sql`il.sub_inventory_code`],
  totalQty: [sql`il.total_qty`],
  allocatedQty: [sql`il.allocated_qty`],
  availableQty: [sql`il.available_qty`],
};

function stockOrderBy(paging?: StockSearchPaging) {
  const exprs = paging?.sort ? LOT_SORTS[paging.sort] : undefined;
  if (!exprs?.length) return sql`ORDER BY ${DEFAULT_ORDER}`;
  const dir = paging!.dir === "desc" ? sql`DESC` : sql`ASC`;
  return sql`ORDER BY ${sql.join(
    exprs.map((e) => sql`${e} ${dir} NULLS LAST`),
    sql`, `
  )}, ${DEFAULT_ORDER}`;
}

export function searchStock(db: AppDb, filters: StockSearchFilters): Promise<StockSearchResult>;
export function searchStock(db: AppDb, filters: StockSearchFilters, paging: StockSearchPaging & { page: number }): Promise<StockSearchPage>;
export async function searchStock(
  db: AppDb,
  filters: StockSearchFilters,
  paging?: StockSearchPaging
): Promise<StockSearchResult | StockSearchPage> {
  const fromWhere = stockFromWhere(filters);
  // Exact production dates ride the lot payload for the Sunday-convention
  // render (spec 2026-12-02); periods are only consumed by KOA resolution.
  const dateCodePeriods = await listDateCodePeriods(db);
  const withExactDates = <T extends StockSearchLotRow>(rows: T[]): T[] => {
    for (const row of rows) row.dateCodeExact = lotExactDate(row.brand, row.lotCode, dateCodePeriods);
    return rows;
  };
  if (paging?.page !== undefined) {
    const page = Math.max(1, paging.page);
    const pageSize = Math.min(200, Math.max(1, paging.pageSize ?? 50));
    const [rows, count] = await Promise.all([
      queryAll<StockSearchLotRow>(
        db,
        sql`
          SELECT
            il.id AS "lotId",
            il.part_no AS "partNo",
            il.date_code AS "dateCode",
            NULL AS "dateCodeExact",
            il.lot_code AS "lotCode",
            il.coo, il.cow,
            il.drawing_no AS "drawingNo",
            il.shelf_code AS "shelfCode",
            s.display_name AS "shelfDisplayName",
            il.box_id AS "boxId",
            il.org_id AS "orgId",
            il.sub_inventory_code AS "subInventoryCode",
            oi.office_code AS "officeCode",
            il.total_qty AS "totalQty",
            il.allocated_qty AS "allocatedQty",
            il.available_qty AS "availableQty",
            p.wcl_item_no AS "wclItemNo",
            p.description,
            p.brand,
            s.zone
          ${fromWhere}
          ${stockOrderBy(paging)}
          LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}
        `
      ),
      queryAll<{ total: number }>(db, sql`SELECT COUNT(*)::int AS total ${fromWhere}`),
    ]);
    return { rows: withExactDates(rows), total: count[0]?.total ?? 0 };
  }
  const rows = await queryAll<LotJoinRow>(
    db,
    sql`
      SELECT
        il.id AS "lotId",
        il.part_no AS "partNo",
        il.date_code AS "dateCode",
        NULL AS "dateCodeExact",
        il.lot_code AS "lotCode",
        il.coo, il.cow,
        il.drawing_no AS "drawingNo",
        il.shelf_code AS "shelfCode",
        s.display_name AS "shelfDisplayName",
        il.box_id AS "boxId",
        il.org_id AS "orgId",
        il.sub_inventory_code AS "subInventoryCode",
        oi.office_code AS "officeCode",
        il.total_qty AS "totalQty",
        il.allocated_qty AS "allocatedQty",
        il.available_qty AS "availableQty",
        p.id AS "partPk",
        p.wcl_item_no AS "wclItemNo",
        p.description,
        p.brand,
        s.zone
      ${fromWhere}
      ${stockOrderBy()}
    `
  );

  withExactDates(rows);
  const parts: StockSearchPartRow[] = [];
  const partIndexById = new Map<string, number>();
  const lots: StockSearchLotRow[] = [];
  for (const row of rows) {
    const { partPk, ...lot } = row;
    lots.push(lot);
    const idx = partIndexById.get(partPk);
    if (idx === undefined) {
      partIndexById.set(partPk, parts.length);
      parts.push({ id: partPk, partNo: row.partNo, wclItemNo: row.wclItemNo, description: row.description, onHandQty: row.totalQty });
    } else {
      parts[idx].onHandQty += row.totalQty;
    }
  }
  return { parts, lots, internalTransfers: await internalTransferSupplyRows(db, filters) };
}

/** Confirmed internal transfer items as picking supply for the partNo filter
 *  (see StockSearchResult.internalTransfers). Without a partNo filter the
 *  whole supply pool would come back — meaningless next to a lot search — so
 *  the caller only invokes this when partNo is set. */
async function internalTransferSupplyRows(db: AppDb, filters: StockSearchFilters): Promise<StockSearchInternalTransferRow[]> {
  if (!filters.partNo) return [];
  const partNoNorm = normalizePartNo(filters.partNo);
  const raw = await queryAll<{
    transferOrderNo: string;
    transferOrderId: string;
    internalTransferItemId: string;
    poNo: string | null;
    toOrgId: number | null;
    toSubInventoryCode: string | null;
    status: string;
    createdDate: Date | string | null;
    available: number;
  }>(
    db,
    sql`
      SELECT
        ito.order_no AS "transferOrderNo",
        ito.id AS "transferOrderId",
        iti.id AS "internalTransferItemId",
        iti.po_no AS "poNo",
        ito.to_org_id AS "toOrgId",
        ito.to_sub_inventory_code AS "toSubInventoryCode",
        ito.status,
        ito.created_date AS "createdDate",
        (iti.qty - ${transferConsumedPackageQtySql(sql`iti.id`)} - COALESCE(promised.qty, 0))::int AS "available"
      FROM internal_transfer_items iti
      JOIN internal_transfer_orders ito ON ito.id = iti.transfer_order_id
      LEFT JOIN (
        SELECT internal_transfer_item_id AS iti_id, SUM(qty)::int AS qty
        FROM allocations
        WHERE internal_transfer_item_id IS NOT NULL
        GROUP BY internal_transfer_item_id
      ) promised ON promised.iti_id = iti.id
      WHERE ito.status IN ('allocated', 'picking', 'issue')
        AND iti.qty - ${transferConsumedPackageQtySql(sql`iti.id`)} - COALESCE(promised.qty, 0) > 0
        AND (strpos(regexp_replace(upper(iti.part_no), '\\s', '', 'g'), ${partNoNorm}) > 0
             OR strpos(regexp_replace(upper(iti.wcl_item_no), '\\s', '', 'g'), ${partNoNorm}) > 0)
        ${allowedOrgFilter(sql`ito.to_org_id`)}
      ORDER BY ito.priority_seq, ito.created_date, iti.id
    `
  );
  // The org/sub-inventory/location filters target the RESOLVED pair (the
  // engine matches demand against the pair, not the raw to_ columns).
  const wantOrg = filters.orgId?.length ? new Set(filters.orgId) : null;
  const wantSub = filters.subInventoryCode?.length ? new Set(filters.subInventoryCode.map((v) => v.toUpperCase())) : null;
  const wantLoc = filters.location?.length ? filters.location : null;
  const rows: StockSearchInternalTransferRow[] = [];
  for (const r of raw) {
    const pair = resolveTransferSupplyPair(r);
    if (wantOrg && (pair.orgId === null || !wantOrg.has(pair.orgId))) continue;
    if (wantSub && (pair.subInventoryCode === null || !wantSub.has(pair.subInventoryCode.toUpperCase()))) continue;
    if (wantLoc && !wantLoc.some((l) => l.orgId === pair.orgId && l.code === pair.subInventoryCode)) continue;
    rows.push({
      transferOrderNo: r.transferOrderNo,
      transferOrderId: r.transferOrderId,
      internalTransferItemId: r.internalTransferItemId,
      poNo: r.poNo,
      orgId: pair.orgId,
      subInventoryCode: pair.subInventoryCode,
      status: r.status,
      createdDate: r.createdDate ? new Date(r.createdDate).toISOString() : null,
      available: r.available,
    });
  }
  return rows;
}

/** Shared WHERE fragment for the lot search and the summary aggregate —
 *  expects aliases `il` (inventory_lots), `p` (parts), `s` (shelves, LEFT
 *  JOINed). All filters optional and ANDed. */
function stockFilterClauses(filters: StockSearchFilters) {
  const partNoNorm = filters.partNo ? normalizePartNo(filters.partNo) : "";
  const drawingNoNorm = filters.drawingNo ? normalizePartNo(filters.drawingNo) : "";
  // Normalize the canonical YYWW date-code range: valid codes compare
  // chronologically as plain strings (year pair first); swapped bounds are
  // fixed up, invalid codes treated as unbounded.
  const fromOk = dateCodeRank(filters.dateCodeFrom) !== null ? filters.dateCodeFrom! : null;
  const toOk = dateCodeRank(filters.dateCodeTo) !== null ? filters.dateCodeTo! : null;
  const dcLo = fromOk !== null && toOk !== null ? (fromOk <= toOk ? fromOk : toOk) : fromOk;
  const dcHi = fromOk !== null && toOk !== null ? (fromOk <= toOk ? toOk : fromOk) : toOk;
  return sql`
    ${allowedOrgFilter(sql`il.org_id`)}
    ${partNoNorm ? sql`AND (strpos(regexp_replace(upper(p.part_no), '\\s', '', 'g'), ${partNoNorm}) > 0 OR strpos(regexp_replace(upper(p.wcl_item_no), '\\s', '', 'g'), ${partNoNorm}) > 0)` : sql``}
    ${drawingNoNorm ? sql`AND strpos(regexp_replace(upper(il.drawing_no), '\\s', '', 'g'), ${drawingNoNorm}) > 0` : sql``}
    ${filters.shelfCode?.length ? sql`AND il.shelf_code IN (${sql.join(filters.shelfCode.map((v) => sql`${v}`), sql`, `)})` : sql``}
    ${filters.zone?.length ? sql`AND s.zone IN (${sql.join(filters.zone.map((v) => sql`${v}`), sql`, `)})` : sql``}
    ${filters.brand?.length ? sql`AND p.brand IN (${sql.join(filters.brand.map((v) => sql`${v}`), sql`, `)})` : sql``}
    ${filters.orgId?.length ? sql`AND il.org_id IN (${sql.join(filters.orgId.map((v) => sql`${v}`), sql`, `)})` : sql``}
    ${filters.subInventoryCode?.length ? sql`AND il.sub_inventory_code IN (${sql.join(filters.subInventoryCode.map((v) => sql`${v}`), sql`, `)})` : sql``}
    ${
      filters.location?.length
        ? sql`AND (il.org_id, il.sub_inventory_code) IN (${sql.join(
            filters.location.map((l) => sql`(${l.orgId}, ${l.code})`),
            sql`, `
          )})`
        : sql``
    }
    ${
      dcLo !== null || dcHi !== null
        ? sql`AND ${DC_VALID}
          ${dcLo !== null ? sql`AND il.date_code >= ${dcLo}` : sql``}
          ${dcHi !== null ? sql`AND il.date_code <= ${dcHi}` : sql``}`
        : sql``
    }
    ${
      filters.supplierCode?.length
        ? sql`AND EXISTS (
            SELECT 1
            FROM inventory_lot_sources ils
            JOIN receiving_invoice_items rii ON rii.id = ils.receiving_invoice_item_id
            JOIN receiving_invoices ri ON ri.id = rii.receiving_invoice_id
            JOIN receiving_orders ro ON ro.id = ri.receiving_order_id
            WHERE ils.inventory_lot_id = il.id AND ro.supplier_code IN (${sql.join(filters.supplierCode.map((v) => sql`${v}`), sql`, `)})
          )`
        : sql``
    }
  `;
}

/**
 * Stock totals for the admin summary header: one aggregate over the lots
 * matching the given search filters ({} = overall), scoped by the same
 * allowed-org filter as searchStock. Sums are cast to int — pg returns
 * SUM(int) as a bigint string.
 * Outdated = lot canonical YYWW date code older than the flow config's
 * outdatedStockYears (lots with NULL/invalid date codes never count).
 */
export async function stockSearchSummary(db: AppDb, filters: StockSearchFilters = {}): Promise<StockSearchSummary> {
  const years = outdatedStockYears();
  const thresholdRank = outdatedThresholdRank(years);
  const outdated = sql`${DC_VALID} AND ${DC_RANK} < ${thresholdRank}`;
  const [row] = await queryAll<{
    partCount: number;
    lotCount: number;
    totalQty: number;
    allocatedQty: number;
    availableQty: number;
    shelfCount: number;
    lastUpdateDate: Date | string | null;
    outdatedPartCount: number;
    outdatedLotCount: number;
    outdatedQty: number;
  }>(
    db,
    sql`
      SELECT
        COUNT(DISTINCT p.id)::int AS "partCount",
        COUNT(*)::int AS "lotCount",
        COALESCE(SUM(il.total_qty), 0)::int AS "totalQty",
        COALESCE(SUM(il.allocated_qty), 0)::int AS "allocatedQty",
        COALESCE(SUM(il.total_qty - il.allocated_qty), 0)::int AS "availableQty",
        COUNT(DISTINCT il.shelf_code)::int AS "shelfCount",
        MAX(il.last_update_date) AS "lastUpdateDate",
        COUNT(DISTINCT p.id) FILTER (WHERE ${outdated})::int AS "outdatedPartCount",
        COUNT(*) FILTER (WHERE ${outdated})::int AS "outdatedLotCount",
        COALESCE(SUM(il.total_qty) FILTER (WHERE ${outdated}), 0)::int AS "outdatedQty"
      FROM inventory_lots il
      JOIN ${partsMasterByWcl} p ON p.wcl_item_no = il.wcl_item_no
      LEFT JOIN shelves s ON s.code = il.shelf_code
      WHERE TRUE
      ${stockFilterClauses(filters)}
    `
  );
  return {
    partCount: row?.partCount ?? 0,
    lotCount: row?.lotCount ?? 0,
    totalQty: row?.totalQty ?? 0,
    allocatedQty: row?.allocatedQty ?? 0,
    availableQty: row?.availableQty ?? 0,
    shelfCount: row?.shelfCount ?? 0,
    lastUpdateDate: row?.lastUpdateDate ? new Date(row.lastUpdateDate).toISOString() : null,
    outdatedYears: years,
    outdatedPartCount: row?.outdatedPartCount ?? 0,
    outdatedLotCount: row?.outdatedLotCount ?? 0,
    outdatedQty: row?.outdatedQty ?? 0,
  };
}

/**
 * Filter values for the admin filter dropdowns. brands/zones are the
 * distinct values present in the current stock (scoped by the same allowed-org
 * filter as searchStock); shelves come from the shelves MASTER (every shelf in
 * the warehouse layout, including empty ones — 2026-12-01 fix, previously the
 * lot-derived list hid shelves with no stock); locations come from org_info —
 * every (org_id, secondary_inventory_name) pair within the allowed orgs,
 * whether or not it holds stock — so the location dropdown always matches the
 * org_info master rather than whatever happens to be stocked. When the
 * caller's user_profiles sub-inventory scope is given, locations are limited
 * to the scoped pairs (null scope = unrestricted); the other option sets are
 * not scope-filtered.
 */
export async function stockSearchOptions(db: AppDb, scope?: UserScopeEntry[] | null): Promise<StockSearchOptions> {
  const brands = await queryAll<{ brand: string }>(
    db,
    sql`
      SELECT DISTINCT p.brand
      FROM inventory_lots il
      JOIN parts p ON p.wcl_item_no = il.wcl_item_no
      WHERE TRUE
      ${allowedOrgFilter(sql`il.org_id`)}
      ORDER BY p.brand
    `
  );
  const zones = await queryAll<{ zone: string }>(
    db,
    sql`
      SELECT DISTINCT s.zone
      FROM inventory_lots il
      JOIN shelves s ON s.code = il.shelf_code
      WHERE s.zone IS NOT NULL
      ${allowedOrgFilter(sql`il.org_id`)}
      ORDER BY s.zone
    `
  );
  // Shelves come from the shelves MASTER (2026-12-01 fix): the lot-derived
  // DISTINCT hid every shelf that currently holds no stock — the stock-search
  // shelf filter and the move/split-shelf dialogs need the whole warehouse
  // layout, including empty shelves. Shelves are warehouse-global (no org
  // column), so no org filter applies here.
  const shelves = await queryAll<{ code: string; displayName: string | null; zone: string | null }>(
    db,
    sql`
      SELECT s.code, s.display_name AS "displayName", s.zone
      FROM shelves s
      ORDER BY s.code
    `
  );
  const locations = await queryAll<{ orgId: number | null; subInventoryCode: string | null; description: string | null; officeCode: string | null; label: string | null }>(
    db,
    sql`
      SELECT
        oi.org_id AS "orgId",
        oi.secondary_inventory_name AS "subInventoryCode",
        oi.subinv_description AS "description",
        oi.office_code AS "officeCode",
        il.label AS "label"
      FROM org_info oi
      LEFT JOIN inventory_labels il ON il.org_id = oi.org_id AND il.sub_inventory_code = oi.secondary_inventory_name AND il.is_active = true
      WHERE TRUE
      ${allowedOrgFilter(sql`oi.org_id`)}
      ${userScopeFilter(sql`oi.org_id`, sql`oi.secondary_inventory_name`, scope)}
      ORDER BY oi.org_id, oi.secondary_inventory_name
    `
  );
  return {
    brands: brands.map((r) => r.brand),
    zones: zones.map((r) => r.zone),
    shelves,
    locations,
  };
}
