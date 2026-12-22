import { and, desc, eq, inArray, isNull, sql, or, type SQL } from "drizzle-orm";
import type { AppDb } from "../db.js";
import { adHocPutAways } from "./schema/adhocPutaway.js";
import { inventoryLots } from "./schema/inventory.js";
import { inventoryTransactions } from "./schema/audit.js";
import { shelves, parts, subInventories, users } from "./schema/master.js";
import { inventoryLabels } from "./schema/inventory-labels.js";
import { missingRequiredFields, requiredFieldsConflict, requiredFieldsForBrands } from "./requiredFields.js";
import { newId } from "./id.js";
import { now } from "./now.js";
import type { DbOrTx } from "./query.js";
import { allowedOrgCondition, allowedOrgFilter } from "./org-filter.js";
import { normalizePartNo } from "../decode/codecs.js";
import { normPartExpr } from "./partIdentity.js";
import { resolveScanException } from "./scanPartExceptions.js";
import { toCanonicalDateCode } from "./dateCode.js";
import { dateCodeFormat, adhocPutawayDefaultSub } from "../config.js";

// Ad-hoc put-away domain logic (spec 2026-10-07-ad-hoc-put-away-design.md).
// Commits scanned items (no receiving order) directly to a shelf in one
// transaction: find-or-create inventory lots, write ledger rows, insert an
// audit row. The PDA holds the in-progress scan list in local state; this
// module only sees the confirmed batch.

export interface AdHocPutAwayItemInput {
  partNo: string;
  wclItemNo: string | null;
  qty: number;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  serialNo: string | null;
  orgId: number;
  subInventoryCode: string;
}

export interface AdHocPutAwayInput {
  brand: string;
  shelfCode: string;
  items: AdHocPutAwayItemInput[];
  actorId: string;
}

export interface AdHocPutAwayResult {
  id: string;
  itemCount: number;
  totalQty: number;
  shelfCode: string;
}

interface LotKey {
  partNo: string;
  shelfCode: string;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  orgId: number;
  subInventoryCode: string;
}

/** One lot credit for creditLotTx. */
export interface CreditLotInput extends LotKey {
  wclItemNo: string | null;
  qty: number;
  /** Optional business timestamp: lots created/updated by this credit are
   *  stamped with it instead of wall-clock now() — the ad-hoc replay uses it
   *  to restore inventory_lots created/last_update dates to the batch's
   *  original created_date (owner request 2026-12-18). A PRE-EXISTING lot
   *  keeps its own created_date (only last_update_date moves). */
  at?: Date;
}

/**
 * Resolve a scanned part number to the canonical parts-master row for
 * display — same normalization/matching as commitAdHocPutAway (spaces
 * stripped, TE AMP(...) wrapper unwrapped, matched against part_no and
 * wcl_item_no). Returns null when the part is unknown. Lets the PDA show the
 * master wcl_item_no right after the scan instead of the client-side
 * single-brand guess (<brand>/<mpn>), which is wrong for brands whose wcl
 * key has a different shape (TE-AMP(<pn>) / TE+<pn>).
 */
export async function lookupAdHocPutAwayPart(
  db: AppDb,
  scanned: string
): Promise<{ partNo: string; wclItemNo: string; brand: string } | null> {
  const needle = normalizePartNo(scanned);
  if (!needle) return null;
  // Full-table fetch + JS loop used to ship the ~100k-row parts master per
  // scan (~3 s); the normalized comparison rides the idx_parts_norm_* btrees.
  const rows = await db
    .select({ partNo: parts.partNo, wclItemNo: parts.wclItemNo, brand: parts.brand })
    .from(parts)
    .where(or(
      sql`${normPartExpr(parts.partNo)} = ${needle}`,
      sql`${normPartExpr(parts.wclItemNo)} = ${needle}`
    ))
    // wcl_item_no is the business key (part_no is NOT unique): when the
    // needle matches one row's part_no and another row's wcl_item_no, the
    // wcl row wins (owner decision 2026-12-21, mirrors commitAdHocPutAway).
    .orderBy(sql`CASE WHEN ${normPartExpr(parts.wclItemNo)} = ${needle} THEN 0 ELSE 1 END, ${parts.wclItemNo}`)
    .limit(1);
  if (rows[0]) return rows[0];
  // LAST NET — scan part-exception map (owner 2026-12-22): a scan that
  // matches no master row can still be a maintained exception (source key →
  // target wcl_item_no). Resolve inside a transaction so the hit's
  // use_count increment is atomic (same helper the commit path uses).
  const hit = await db.transaction((tx) =>
    resolveScanException(tx, { partNo: scanned, wclItemNo: scanned })
  );
  if (!hit) return null;
  const targetRows = await db
    .select({ partNo: parts.partNo, wclItemNo: parts.wclItemNo, brand: parts.brand })
    .from(parts)
    .where(sql`${normPartExpr(parts.wclItemNo)} = ${normalizePartNo(hit.targetKey)}`)
    .orderBy(parts.wclItemNo)
    .limit(1);
  return targetRows[0] ?? null;
}

/** One parts-master row as fetched for the commit match. */
interface MasterRow {
  partNo: string;
  wclItemNo: string;
  brand: string;
}

/** Add one master row under a normalized key — arrays, never overwrite
 *  (a part_no shared by sibling rows must keep all of them). */
function pushMasterRow(map: Map<string, MasterRow[]>, key: string, row: MasterRow): void {
  if (!key) return;
  const rows = map.get(key);
  if (!rows) map.set(key, [row]);
  else if (!rows.includes(row)) rows.push(row);
}

/** Collapse master rows that share one wcl_item_no (upstream fan-out
 *  duplicates of the same business item) into one candidate each. */
function distinctByWclKey(rows: MasterRow[]): MasterRow[] {
  const seen = new Set<string>();
  return rows.filter((r) => {
    const k = normalizePartNo(r.wclItemNo);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** part_no fallback hit several master rows under different wcl keys —
 *  flag it (nothing commits) instead of silently picking a sibling. */
function partAmbiguousError(partNo: string, candidates: string[]): Error {
  return new Error(`part_ambiguous:${partNo} (wcl candidates: ${candidates.join(", ")})`);
}

/** Parse a part_ambiguous error message back into its fields — the commit
 *  route turns it into a structured 409 body for the PDA. */
export function parsePartAmbiguous(message: string): { partNo: string; candidates: string[] } | null {
  const m = /^part_ambiguous:(.+?) \(wcl candidates: (.*)\)$/.exec(message);
  if (!m) return null;
  return { partNo: m[1], candidates: m[2] ? m[2].split(", ").filter(Boolean) : [] };
}

/**
 * Find-or-create the shelf lot for these batch keys and credit `qty` to
 * total_qty (no box in the match key — shelf-direct, spec
 * 2026-10-07-ad-hoc-put-away-design.md). Shared by commitAdHocPutAway and the
 * cancel put-back completion (spec 2026-11-07-cancel-invoice-putback-design.md)
 * so "stock lands on a shelf" has ONE implementation. dateCode must already be
 * canonical YYWW. Pass a `cache` from a multi-item batch to merge in-batch
 * lots. Callers write their own ledger rows.
 */
export async function creditLotTx(
  tx: DbOrTx,
  input: CreditLotInput,
  cache?: Map<string, string>
): Promise<{ lotId: string; boxId: string | null }> {
  const key: LotKey = {
    partNo: input.partNo,
    shelfCode: input.shelfCode,
    dateCode: input.dateCode,
    lotCode: input.lotCode,
    coo: input.coo,
    cow: input.cow,
    orgId: input.orgId,
    subInventoryCode: input.subInventoryCode,
  };
  const cacheKey = JSON.stringify(key);
  let lotId = cache?.get(cacheKey);
  if (!lotId) {
    // nullable columns need sql conditions
    const conditions = [
      eq(inventoryLots.partNo, key.partNo),
      eq(inventoryLots.shelfCode, key.shelfCode),
      key.dateCode === null ? isNull(inventoryLots.dateCode) : eq(inventoryLots.dateCode, key.dateCode),
      key.lotCode === null ? isNull(inventoryLots.lotCode) : eq(inventoryLots.lotCode, key.lotCode),
      key.coo === null ? isNull(inventoryLots.coo) : eq(inventoryLots.coo, key.coo),
      key.cow === null ? isNull(inventoryLots.cow) : eq(inventoryLots.cow, key.cow),
      eq(inventoryLots.orgId, key.orgId),
      eq(inventoryLots.subInventoryCode, key.subInventoryCode),
    ];
    const existing = await tx
      .select({ id: inventoryLots.id })
      .from(inventoryLots)
      .where(and(...conditions));
    if (existing.length) {
      lotId = existing[0].id;
    } else {
      lotId = newId();
      await tx.insert(inventoryLots).values({
        id: lotId,
        partNo: key.partNo,
        wclItemNo: input.wclItemNo,
        dateCode: key.dateCode,
        lotCode: key.lotCode,
        coo: key.coo,
        cow: key.cow,
        shelfCode: key.shelfCode,
        orgId: key.orgId,
        subInventoryCode: key.subInventoryCode,
        totalQty: 0,
        allocatedQty: 0,
        ...(input.at ? { createdDate: input.at, lastUpdateDate: input.at } : {}),
      });
    }
    cache?.set(cacheKey, lotId);
  }
  await tx
    .update(inventoryLots)
    .set(
      input.at
        ? { totalQty: sql`${inventoryLots.totalQty} + ${input.qty}`, lastUpdateDate: input.at }
        : { totalQty: sql`${inventoryLots.totalQty} + ${input.qty}`, lastUpdateDate: now() }
    )
    .where(eq(inventoryLots.id, lotId));
  const box = await tx
    .select({ boxId: inventoryLots.boxId })
    .from(inventoryLots)
    .where(eq(inventoryLots.id, lotId));
  return { lotId, boxId: box[0]?.boxId ?? null };
}

/**
 * Commit an ad-hoc put-away batch. Single transaction:
 * 1. Validate shelf exists.
 * 2. Validate each item's part exists.
 * 3. For each item: find-or-create inventory_lots row, increment total_qty,
 *    write inventory_transactions ledger row.
 * 4. Insert ad_hoc_put_aways audit row.
 * New stock takes part in allocation at the admin's next Re-allocate.
 */
export async function commitAdHocPutAway(
  db: AppDb,
  input: AdHocPutAwayInput
): Promise<AdHocPutAwayResult> {
  const { brand, shelfCode, items, actorId } = input;

  if (!items.length) {
    throw new Error("ad-hoc put-away requires at least one item");
  }

  return db.transaction(async (tx) => {
    // 1. Validate shelf exists
    const shelf = await tx
      .select({ code: shelves.code })
      .from(shelves)
      .where(eq(shelves.code, shelfCode));
    if (!shelf.length) {
      throw new Error(`shelf_not_found:${shelfCode}`);
    }

    // 2. Validate each item's part exists — wcl_item_no FIRST (owner
    // decision 2026-12-21): parts.part_no is NOT unique (the same MPN can
    // sit under several WCL item numbers) while wcl_item_no is the business
    // key, so a scan that carries a wcl_item_no must match on it before
    // part_no is considered at all (mirrors receiving.ts scan matching and
    // the PDA's filterScannedPartMatches). The part_no fallback stays for
    // labels that carry no usable wcl key; when THAT fallback is ambiguous
    // — several master rows share the normalized part_no under different
    // wcl keys — the item is flagged part_ambiguous instead of silently
    // picking a sibling (nothing commits, same guard shape as
    // part_not_found).
    const wclKeys = [...new Set(items.map((i) => normalizePartNo(i.wclItemNo ?? "")).filter(Boolean))];
    const partKeys = [...new Set(items.map((i) => normalizePartNo(i.partNo)).filter(Boolean))];
    const matchConds = [
      wclKeys.length ? inArray(normPartExpr(parts.wclItemNo), wclKeys) : null,
      partKeys.length ? inArray(normPartExpr(parts.partNo), partKeys) : null,
      // The fallback keys ride the SAME union as before: a scanned part_no
      // string can actually be a wcl_item_no (the PDA derives
      // "<brand>/<mpn>" and manual entry copies partNo into wclItemNo).
      partKeys.length ? inArray(normPartExpr(parts.wclItemNo), partKeys) : null,
    ].filter((c): c is SQL => c !== null);
    const matchedParts = matchConds.length
      ? await tx
          .select({ partNo: parts.partNo, wclItemNo: parts.wclItemNo, brand: parts.brand })
          .from(parts)
          .where(or(...matchConds))
      : [];
    // Group the master rows by BOTH normalized keys — arrays, so a part_no
    // shared by sibling rows no longer lets the last row clobber the others
    // (the old single-row normalizedMap did exactly that).
    const byWcl = new Map<string, MasterRow[]>();
    const byPart = new Map<string, MasterRow[]>();
    for (const p of matchedParts) {
      pushMasterRow(byWcl, normalizePartNo(p.wclItemNo), p);
      pushMasterRow(byPart, normalizePartNo(p.partNo), p);
    }
    // Per-item parts-master brand (required_fields brand_config key; the
    // batch brand is only the fallback for brandless master rows) — set
    // from the matched row right in the loop below.
    const itemMasterBrands = new Map<string, string | null>();
    for (const item of items) {
      let match: MasterRow | undefined;
      const wclKey = item.wclItemNo ? normalizePartNo(item.wclItemNo) : "";
      if (wclKey && byWcl.has(wclKey)) {
        // wcl hit — same-wcl duplicates are upstream fan-out of one item;
        // the first row backfills.
        match = byWcl.get(wclKey)![0];
      }
      if (!match) {
        // Fallback on the scanned part_no: union of the part_no and
        // wcl_item_no groups (the needle may be either key — same union as
        // the old map and the receiving scan fallback).
        const partKey = normalizePartNo(item.partNo);
        const candidates = distinctByWclKey([
          ...(byPart.get(partKey) ?? []),
          ...(byWcl.get(partKey) ?? []),
        ]);
        if (candidates.length === 0) {
          // LAST NET — scan part-exception map (owner 2026-12-22): after the
          // normal wcl/part union matched nothing, try the maintained
          // source→target map (wcl key first, part_no key after; exact
          // normalized; use_count incremented in THIS tx). A hit rewrites
          // the item keys onto the target's canonical master row — the
          // exception never introduces new ambiguity (the target is a
          // single wcl business key; same-wcl fan-out rows are one part).
          // Miss → the original part_not_found stands.
          const hit = await resolveScanException(tx, {
            partNo: item.partNo,
            wclItemNo: item.wclItemNo,
          });
          if (hit) {
            const targetRows = await tx
              .select({ partNo: parts.partNo, wclItemNo: parts.wclItemNo, brand: parts.brand })
              .from(parts)
              .where(sql`${normPartExpr(parts.wclItemNo)} = ${normalizePartNo(hit.targetKey)}`)
              .orderBy(parts.wclItemNo);
            if (targetRows.length > 0) {
              match = targetRows[0];
              // Register the canonical row so further items in this batch
              // resolve from the in-memory maps without re-hitting the
              // exception table.
              pushMasterRow(byWcl, normalizePartNo(match.wclItemNo), match);
              pushMasterRow(byPart, normalizePartNo(match.partNo), match);
            }
          }
          if (!match) {
            throw new Error(`part_not_found:${item.partNo}`);
          }
        } else if (candidates.length > 1) {
          throw partAmbiguousError(item.partNo, candidates.map((r) => r.wclItemNo));
        } else {
          match = candidates[0];
        }
      }
      // Backfill canonical part_no and wcl_item_no from the master — the
      // master is authoritative once the part is matched: client-side single
      // brand derivation (<brand>/<mpn>) is wrong for brands whose wcl key
      // has a different shape (TE-AMP(<pn>) / TE+<pn>).
      item.partNo = match.partNo;
      item.wclItemNo = match.wclItemNo;
      itemMasterBrands.set(item.partNo, match.brand);
    }

    // 3. For each item: find-or-create lot, increment qty, write ledger
    const lotCache = new Map<string, string>(); // key → lot id
    const nowDate = now();
    const fmt = dateCodeFormat();

    for (const item of items) {
      // Scanned labels decode to the receiving enclave's label format; lots,
      // ledger rows and the audit snapshot store canonical YYWW (spec
      // 2026-10-22-datecode-format-config-design.md).
      item.dateCode = toCanonicalDateCode(item.dateCode, fmt);
      // Brand required_fields (spec 2026-12-17-brand-required-fields): the
      // item's parts-master brand gates the entry (batch brand as the
      // fallback when the master row is brandless), judged AFTER the
      // canonicalization above. The PDA pre-gates with the locked batch
      // brand — this server check is the authority.
      const required = await requiredFieldsForBrands(tx, [itemMasterBrands.get(item.partNo) ?? brand]);
      if (required.length > 0) {
        const missing = missingRequiredFields(required, item);
        if (missing.length > 0) {
          throw requiredFieldsConflict(missing);
        }
      }
      const { lotId } = await creditLotTx(tx, { ...item, shelfCode }, lotCache);

      // Write ledger row
      await tx.insert(inventoryTransactions).values({
        id: newId(),
        inventoryLotId: lotId,
        partNo: item.partNo,
        shelfCode,
        txnType: "ADJUST",
        qtyType: "on_hand",
        qtyDelta: item.qty,
        dateCode: item.dateCode,
        lotCode: item.lotCode,
        coo: item.coo,
        cow: item.cow,
        referenceType: "ad_hoc_put_away",
        referenceId: "", // will be updated after batch insert
        actorId,
        txnReason: "ad-hoc put-away",
        txnAt: nowDate,
      });
    }

    // 4. Insert audit row
    const batchId = newId();
    const totalQty = items.reduce((sum, i) => sum + i.qty, 0);

    await tx.insert(adHocPutAways).values({
      id: batchId,
      brand,
      shelfCode,
      orgId: items[0].orgId,
      subInventoryCode: items[0].subInventoryCode,
      totalQty,
      itemCount: items.length,
      items: items.map((i) => ({
        partNo: i.partNo,
        wclItemNo: i.wclItemNo,
        qty: i.qty,
        dateCode: i.dateCode,
        lotCode: i.lotCode,
        coo: i.coo,
        cow: i.cow,
        serialNo: i.serialNo,
      })),
      actorId,
    });

    // Update ledger rows with the batch reference id
    await tx
      .update(inventoryTransactions)
      .set({ referenceId: batchId })
      .where(
        and(
          eq(inventoryTransactions.referenceType, "ad_hoc_put_away"),
          eq(inventoryTransactions.referenceId, ""),
          eq(inventoryTransactions.actorId, actorId)
        )
      );

    return {
      id: batchId,
      itemCount: items.length,
      totalQty,
      shelfCode,
    };
  });
}

/**
 * Return valid (org_id, sub_inventory_code) pairs from org_info for the
 * PDA location selector. Limited to allowedOrgIds from warehouse_config.
 */
export async function listAdHocPutAwayLocations(
  db: AppDb
): Promise<{
  locations: { orgId: number; subInventoryCode: string; label: string | null }[];
  defaultLocation: { orgId: number; subInventoryCode: string } | null;
}> {
  const rows = await db
    .select({
      orgId: subInventories.orgId,
      subInventoryCode: subInventories.secondaryInventoryName,
      label: inventoryLabels.label,
    })
    .from(subInventories)
    .leftJoin(
      inventoryLabels,
      and(
        eq(inventoryLabels.orgId, subInventories.orgId),
        eq(inventoryLabels.subInventoryCode, subInventories.secondaryInventoryName),
        eq(inventoryLabels.isActive, true)
      )
    )
    .where(allowedOrgCondition(sql`${subInventories.orgId}`))
    .orderBy(subInventories.orgId, subInventories.secondaryInventoryName);

  // Deduplicate (org_info may have multiple rows per pair)
  const seen = new Set<string>();
  const locations: { orgId: number; subInventoryCode: string; label: string | null }[] = [];
  for (const row of rows) {
    const key = `${row.orgId}:${row.subInventoryCode}`;
    if (!seen.has(key)) {
      seen.add(key);
      locations.push({ orgId: row.orgId, subInventoryCode: row.subInventoryCode, label: row.label ?? null });
    }
  }

  // Optional ADHOC_PUTAWAY_DEFAULT_SUB pre-select, validated against the
  // actual org_info pairs — an env that names no real pair degrades to no
  // pre-select (warn), never to a location the commit would reject.
  const pref = adhocPutawayDefaultSub();
  let defaultLocation: { orgId: number; subInventoryCode: string } | null = null;
  if (pref) {
    const hits = locations.filter(
      (l) =>
        l.subInventoryCode === pref.code && (pref.orgId === undefined || l.orgId === pref.orgId)
    );
    if (hits.length === 0) {
      console.warn(`[adhoc] ADHOC_PUTAWAY_DEFAULT_SUB "${pref.orgId ? `${pref.orgId}:${pref.code}` : pref.code}" matches no allowed org_info pair — ignoring`);
    } else if (pref.orgId === undefined && hits.length > 1) {
      console.warn(`[adhoc] ADHOC_PUTAWAY_DEFAULT_SUB "${pref.code}" matches ${hits.length} orgs — set "orgId:${pref.code}" to disambiguate; ignoring`);
    } else {
      defaultLocation = { orgId: hits[0].orgId, subInventoryCode: hits[0].subInventoryCode };
    }
  }
  return { locations, defaultLocation };
}

/**
 * Return distinct brand values from parts for the PDA brand dropdown.
 */
export async function listAdHocPutAwayBrands(
  db: AppDb
): Promise<{ brands: string[] }> {
  const rows = await db
    .selectDistinct({ brand: parts.brand })
    .from(parts)
    .orderBy(parts.brand);
  return { brands: rows.map((r) => r.brand) };
}

// ---------------------------------------------------------------------------
// Admin read-only queries
// ---------------------------------------------------------------------------

export interface AdHocPutAwayListRow {
  id: string;
  brand: string;
  shelfCode: string;
  orgId: number;
  subInventoryCode: string;
  totalQty: number;
  itemCount: number;
  actorId: string;
  actorName: string | null;
  createdDate: string;
  /** Optimistic-guard stamp for the admin maintenance ops (shelf move). */
  lastUpdateDate: string;
}

export interface AdHocPutAwayDetail extends AdHocPutAwayListRow {
  items: Array<{
    partNo: string;
    wclItemNo: string | null;
    qty: number;
    dateCode: string | null;
    lotCode: string | null;
    coo: string | null;
    cow: string | null;
    serialNo: string | null;
  }>;
}

/** Shared WHERE builder for the admin list + export (same filters). */
function adHocPutAwayFilter(opts: {
  supplierCode?: string;
  shelfCode?: string;
  from?: string;
  to?: string;
  q?: string;
}): SQL | undefined {
  const { supplierCode, shelfCode, from, to } = opts;
  const conditions: SQL[] = [];
  if (supplierCode) conditions.push(eq(adHocPutAways.brand, supplierCode));
  if (shelfCode) conditions.push(eq(adHocPutAways.shelfCode, shelfCode));
  if (from) conditions.push(sql`${adHocPutAways.createdDate} >= ${from}`);
  if (to) conditions.push(sql`${adHocPutAways.createdDate} <= ${to}`);
  // Keyword search (owner request 2026-12-23): shelf_code match OR any item
  // in the jsonb snapshot matching (part_no / wcl_item_no / any other field
  // — the batch volume is small, an items::text ILIKE scan is enough). LIKE
  // wildcards in the needle are escaped so "%" searches literally.
  const q = opts.q?.trim();
  if (q) {
    const needle = `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
    conditions.push(
      sql`(${adHocPutAways.shelfCode} ILIKE ${needle} OR ${adHocPutAways.items}::text ILIKE ${needle})`
    );
  }
  return conditions.length > 0 ? and(...conditions) : undefined;
}

/**
 * List ad-hoc put-away batches with optional filters. Used by the admin
 * console. Returns rows + total count for pagination.
 */
export async function listAdHocPutAways(
  db: AppDb,
  opts: {
    page?: number;
    pageSize?: number;
    supplierCode?: string; // brand filter (legacy param name)
    shelfCode?: string;
    from?: string;
    to?: string;
    q?: string;
  } = {}
): Promise<{ rows: AdHocPutAwayListRow[]; total: number }> {
  const { page = 1, pageSize = 20, supplierCode, shelfCode, from, to, q } = opts;
  const where = adHocPutAwayFilter({ supplierCode, shelfCode, from, to, q });

  const rows = await db
    .select({
      id: adHocPutAways.id,
      brand: adHocPutAways.brand,
      shelfCode: adHocPutAways.shelfCode,
      orgId: adHocPutAways.orgId,
      subInventoryCode: adHocPutAways.subInventoryCode,
      totalQty: adHocPutAways.totalQty,
      itemCount: adHocPutAways.itemCount,
      actorId: adHocPutAways.actorId,
      actorName: users.displayName,
      createdDate: adHocPutAways.createdDate,
      lastUpdateDate: adHocPutAways.lastUpdateDate,
    })
    .from(adHocPutAways)
    .leftJoin(users, eq(users.id, adHocPutAways.actorId))
    .where(where)
    .orderBy(desc(adHocPutAways.createdDate))
    .limit(pageSize)
    .offset((page - 1) * pageSize);

  const countRow = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(adHocPutAways)
    .where(where);

  return {
    rows: rows.map((r) => ({ ...r, createdDate: r.createdDate.toISOString(), lastUpdateDate: r.lastUpdateDate.toISOString() })),
    total: countRow[0]?.count ?? 0,
  };
}

/** One Excel row of the admin ad-hoc put-away export — item granularity
 *  (inventory import template, owner decision 2026-12-13). Drawing No and
 *  To Sub Inventory are intentionally blank (filled by hand later). */
export interface AdHocPutAwayExportRow {
  shelfCode: string;
  wclItemNo: string | null;
  qty: number;
  lotCode: string | null;
  dateCode: string | null;
  coo: string | null;
  cow: string | null;
  actorName: string | null;
  subInventoryCode: string;
}

/**
 * All ad-hoc put-away items matching the same filters as listAdHocPutAways —
 * no pagination (the admin Excel export). One row per item (the batch's
 * items jsonb is expanded; a multi-item batch yields multiple rows). Same
 * default sort as the batch list (createdDate desc, batches), items within a
 * batch keep their stored array order. Operator comes from the same
 * LEFT JOIN users actorName as the list.
 */
export async function exportAdHocPutAways(
  db: AppDb,
  opts: {
    supplierCode?: string;
    shelfCode?: string;
    from?: string;
    to?: string;
    q?: string;
  } = {}
): Promise<AdHocPutAwayExportRow[]> {
  const where = adHocPutAwayFilter(opts);
  const rows = await db
    .select({
      shelfCode: adHocPutAways.shelfCode,
      subInventoryCode: adHocPutAways.subInventoryCode,
      items: adHocPutAways.items,
      actorName: users.displayName,
      createdDate: adHocPutAways.createdDate,
    })
    .from(adHocPutAways)
    .leftJoin(users, eq(users.id, adHocPutAways.actorId))
    .where(where)
    .orderBy(desc(adHocPutAways.createdDate));
  // Owner decision 2026-12-18: this export doubles as the inventory
  // re-import source, so rows whose stock no longer exists (e.g. deleted
  // via admin stock-search delete-stock) are EXCLUDED — otherwise a
  // re-import resurrects the deleted stock. Match each snapshot item
  // against current lots on the batch's shelf by the creditLotTx key
  // (part identity + date/lot/coo/cow); no matching lot → drop the row.
  // Legacy snapshots may carry a non-canonical partNo, so the part
  // identity matches on either wcl_item_no or part_no.
  const lotKey = (shelf: string | null, ident: string | null, dateCode: string | null, lotCode: string | null, coo: string | null, cow: string | null) =>
    [shelf, ident, dateCode, lotCode, coo, cow].map((v) => (v ?? "").trim()).join("\u0000");
  const shelfCodes = [...new Set(rows.map((r) => r.shelfCode).filter((s): s is string => !!s))];
  const existing = new Set<string>();
  if (shelfCodes.length > 0) {
    const lots = await db
      .select({
        shelfCode: inventoryLots.shelfCode,
        partNo: inventoryLots.partNo,
        wclItemNo: inventoryLots.wclItemNo,
        dateCode: inventoryLots.dateCode,
        lotCode: inventoryLots.lotCode,
        coo: inventoryLots.coo,
        cow: inventoryLots.cow,
      })
      .from(inventoryLots)
      .where(inArray(inventoryLots.shelfCode, shelfCodes));
    for (const l of lots) {
      existing.add(lotKey(l.shelfCode, l.partNo, l.dateCode, l.lotCode, l.coo, l.cow));
      if (l.wclItemNo) existing.add(lotKey(l.shelfCode, l.wclItemNo, l.dateCode, l.lotCode, l.coo, l.cow));
    }
  }
  const out: AdHocPutAwayExportRow[] = [];
  for (const row of rows) {
    const items = row.items as AdHocPutAwayDetail["items"];
    for (const item of items) {
      const kPart = lotKey(row.shelfCode, item.partNo, item.dateCode, item.lotCode, item.coo, item.cow);
      const kWcl = item.wclItemNo
        ? lotKey(row.shelfCode, item.wclItemNo, item.dateCode, item.lotCode, item.coo, item.cow)
        : null;
      if (!existing.has(kPart) && (!kWcl || !existing.has(kWcl))) continue;
      out.push({
        shelfCode: row.shelfCode,
        wclItemNo: item.wclItemNo,
        qty: item.qty,
        lotCode: item.lotCode,
        dateCode: item.dateCode,
        coo: item.coo,
        cow: item.cow,
        actorName: row.actorName,
        subInventoryCode: row.subInventoryCode,
      });
    }
  }
  return out;
}

/**
 * Get a single ad-hoc put-away batch with its items. Used by the admin
 * detail page.
 */
export async function getAdHocPutAwayDetail(
  db: AppDb,
  id: string
): Promise<AdHocPutAwayDetail | null> {
  const row = await db
    .select({
      id: adHocPutAways.id,
      brand: adHocPutAways.brand,
      shelfCode: adHocPutAways.shelfCode,
      orgId: adHocPutAways.orgId,
      subInventoryCode: adHocPutAways.subInventoryCode,
      totalQty: adHocPutAways.totalQty,
      itemCount: adHocPutAways.itemCount,
      actorId: adHocPutAways.actorId,
      actorName: users.displayName,
      createdDate: adHocPutAways.createdDate,
      lastUpdateDate: adHocPutAways.lastUpdateDate,
      items: adHocPutAways.items,
    })
    .from(adHocPutAways)
    .leftJoin(users, eq(users.id, adHocPutAways.actorId))
    .where(eq(adHocPutAways.id, id))
    .limit(1);
  if (!row.length) return null;
  return {
    ...row[0],
    createdDate: row[0].createdDate.toISOString(),
    lastUpdateDate: row[0].lastUpdateDate.toISOString(),
    items: row[0].items as AdHocPutAwayDetail["items"],
  };
}
