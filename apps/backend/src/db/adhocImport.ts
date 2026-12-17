import { eq, sql, or } from "drizzle-orm";
import type { AppDb } from "../db.js";
import { adHocPutAways } from "./schema/adhocPutaway.js";
import { inventoryTransactions } from "./schema/audit.js";
import { parts, shelves, subInventories } from "./schema/master.js";
import { newId } from "./id.js";
import { now } from "./now.js";
import { emitEvent } from "./events.js";
import { creditLotTx } from "./adhocPutaway.js";
import { normPartExpr } from "./partIdentity.js";
import { normalizePartNo } from "../decode/codecs.js";
import { classifyDateCode, mmyyToYyww } from "./nccDateCodeConvert.js";
import type { Worksheet } from "exceljs";

// ---------------------------------------------------------------------------
// Admin ad-hoc put-away import (owner request 2026-12-18): the inventory
// import template xlsx (same shape the admin export produces — owner
// decision 2026-12-13, 11 columns) reads back IN and the imported rows
// credit stock through the SAME creditLotTx path, writing
// ad_hoc_put_aways audit row(s) so export → import → delete → replay all
// share the batch semantics (ledger key reference_type='ad_hoc_put_away' +
// reference_id=batch id).
//
// One uploaded file normally carries one (shelf, sub) group → ONE audit
// row. Rows spread over several shelves/subs (or the sheet mixes master
// brands) are grouped by (shelfCode, orgId, subInventoryCode) — each group
// becomes its own batch row, keeping the batch-level shelf/org/sub columns
// truthful. Ledger rows always reference their own batch id, so deleting
// one imported batch reverses exactly its rows.
//
// Date codes go through classifyDateCode (BUG-077 lesson — never the
// boot-config-dependent toCanonicalDateCode in a data-restore path):
//   MMYY      → converted at the 15th-of-month anchor (15 號錨) to YYWW
//   YYWW      → stored as-is
//   anything else → the ROW is rejected and listed in the report — never
//               guessed (a PDA wwyy user typing wwyy into the sheet is
//               indistinguishable from a bad value, so reject).
// An empty Date Code cell stores NULL (ad-hoc lots legitimately carry none).
//
// Required-field (brand_config) checks are deliberately NOT applied here:
// the template has no serial column and imports originate from exports of
// already-committed batches — enforcing PDA entry gates on a bulk restore
// would hard-reject rows the owner wants restored.
// ---------------------------------------------------------------------------

/** One parsed data row of the import sheet (raw cell values, not yet validated). */
export interface AdHocImportRowInput {
  rowNumber: number; // 1-based sheet row (header = 1)
  shelfCode: string;
  wclItemNo: string;
  qty: number;
  lotCode: string | null;
  dateCode: string | null; // raw cell text — classified per row below
  coo: string | null;
  cow: string | null;
  subInventoryCode: string;
}

export interface AdHocImportRejection {
  rowNumber: number;
  wclItemNo: string | null;
  shelfCode: string | null;
  reason: string;
}

export interface AdHocImportResult {
  /** ad_hoc_put_aways audit rows created (one per shelf/sub group). */
  batches: number;
  batchIds: string[];
  importedRows: number;
  importedQty: number;
  rejected: AdHocImportRejection[];
}

/** ad_hoc_put_aways.items jsonb entry shape (same as the commit snapshot). */
interface ImportItem {
  partNo: string;
  wclItemNo: string | null;
  qty: number;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  orgId: number;
  subInventoryCode: string;
  shelfCode: string;
  brand: string;
}

/** Excel cell → trimmed text; numbers stringify whole (2602 stays "2602"). */
export function cellText(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "object" && v !== null && "text" in (v as Record<string, unknown>)) {
    // ExcelJS rich-text/hyperlink cells
    return String((v as { text: unknown }).text).trim() || null;
  }
  if (typeof v === "number") return Number.isFinite(v) ? String(Math.round(v)) : null;
  if (v instanceof Date) return v.toISOString();
  const s = String(v).trim();
  return s === "" ? null : s;
}

/**
 * Import parsed template rows (single transaction): per-row validation with
 * explicit rejections, then one ad_hoc_put_aways audit row per
 * (shelf, org, sub) group + creditLotTx stock credit + ledger rows keyed to
 * the batch id. Nothing partial: an unexpected failure rolls back the whole
 * file; per-row problems are reported, never silently skipped.
 */
export async function importAdHocPutAwayRows(
  db: AppDb,
  rows: AdHocImportRowInput[],
  input: { actorId: string }
): Promise<AdHocImportResult> {
  const rejected: AdHocImportRejection[] = [];
  const valid: ImportItem[] = [];

  // ---- reference data (fetched once) ---------------------------------------
  const shelfRows = await db.select({ code: shelves.code }).from(shelves);
  const shelfSet = new Set(shelfRows.map((s) => s.code));
  const subRows = await db
    .selectDistinct({ orgId: subInventories.orgId, code: subInventories.secondaryInventoryName })
    .from(subInventories);
  const subOrgs = new Map<string, number[]>();
  for (const r of subRows) {
    const list = subOrgs.get(r.code) ?? [];
    list.push(r.orgId);
    subOrgs.set(r.code, list);
  }
  const identities = [
    ...new Set(rows.map((r) => normalizePartNo(r.wclItemNo)).filter(Boolean)),
  ];
  const masterRows = identities.length
    ? await db
        .select({ partNo: parts.partNo, wclItemNo: parts.wclItemNo, brand: parts.brand })
        .from(parts)
        .where(
          or(
            sql`${normPartExpr(parts.partNo)} IN (${sql.join(
              identities.map((k) => sql`${k}`),
              sql`, `
            )})`,
            sql`${normPartExpr(parts.wclItemNo)} IN (${sql.join(
              identities.map((k) => sql`${k}`),
              sql`, `
            )})`
          )
        )
    : [];
  const masterByIdentity = new Map<string, { partNo: string; wclItemNo: string; brand: string | null }>();
  for (const p of masterRows) {
    masterByIdentity.set(normalizePartNo(p.partNo), p);
    masterByIdentity.set(normalizePartNo(p.wclItemNo), p);
  }

  // ---- per-row validation ---------------------------------------------------
  for (const row of rows) {
    const fail = (reason: string): AdHocImportRejection => ({
      rowNumber: row.rowNumber,
      wclItemNo: row.wclItemNo || null,
      shelfCode: row.shelfCode || null,
      reason,
    });
    if (!row.shelfCode) {
      rejected.push(fail("missing_shelf"));
      continue;
    }
    if (!shelfSet.has(row.shelfCode)) {
      rejected.push(fail(`shelf_not_found:${row.shelfCode}`));
      continue;
    }
    if (!row.wclItemNo) {
      rejected.push(fail("missing_wcl_item_no"));
      continue;
    }
    const master = masterByIdentity.get(normalizePartNo(row.wclItemNo));
    if (!master) {
      rejected.push(fail(`part_not_found:${row.wclItemNo}`));
      continue;
    }
    if (!Number.isInteger(row.qty) || row.qty <= 0) {
      rejected.push(fail(`invalid_qty:${row.qty}`));
      continue;
    }
    if (!row.subInventoryCode) {
      rejected.push(fail("missing_sub_inventory"));
      continue;
    }
    const orgs = subOrgs.get(row.subInventoryCode);
    if (!orgs || orgs.length === 0) {
      rejected.push(fail(`sub_inventory_not_found:${row.subInventoryCode}`));
      continue;
    }
    if (orgs.length > 1) {
      // The template carries no org column — an ambiguous sub code cannot be
      // resolved without guessing which warehouse's stock partition receives
      // it; reject and let the owner split the file.
      rejected.push(fail(`ambiguous_sub_inventory:${row.subInventoryCode}`));
      continue;
    }
    // Date code classify (15 號錨): MMYY → YYWW, YYWW stays, anything else
    // rejects the row — no silent swaps, no boot-config dependency.
    let dateCode: string | null = null;
    if (row.dateCode) {
      const c = classifyDateCode(row.dateCode);
      if (c.kind === "mmyy") dateCode = mmyyToYyww(row.dateCode);
      else if (c.kind === "yyww") dateCode = row.dateCode;
      else {
        rejected.push(fail(`invalid_date_code:${row.dateCode}`));
        continue;
      }
    }
    // Brand: master first, then the WCL prefix before "/" (e.g. KOA/R-1K),
    // else the audit brand column falls back to IMPORT.
    const brand =
      master.brand ??
      (row.wclItemNo.includes("/") ? row.wclItemNo.split("/")[0].trim() : null) ??
      "IMPORT";
    valid.push({
      partNo: master.partNo,
      wclItemNo: master.wclItemNo,
      qty: row.qty,
      dateCode,
      lotCode: row.lotCode,
      coo: row.coo,
      cow: row.cow,
      orgId: orgs[0],
      subInventoryCode: row.subInventoryCode,
      shelfCode: row.shelfCode,
      brand,
    });
  }

  if (!valid.length) {
    return { batches: 0, batchIds: [], importedRows: 0, importedQty: 0, rejected };
  }

  // ---- commit: one audit row per (shelf, org, sub) group --------------------
  return db.transaction(async (tx) => {
    const groups = new Map<
      string,
      { shelfCode: string; orgId: number; subInventoryCode: string; brand: string; items: ImportItem[] }
    >();
    for (const it of valid) {
      const key = `shelf:${it.shelfCode}|sub:${it.orgId}:${it.subInventoryCode}`;
      let g = groups.get(key);
      if (!g) {
        g = { shelfCode: it.shelfCode, orgId: it.orgId, subInventoryCode: it.subInventoryCode, brand: it.brand, items: [] };
        groups.set(key, g);
      }
      g.items.push(it);
    }

    const batchIds: string[] = [];
    let importedQty = 0;
    const at = now();
    for (const g of groups.values()) {
      const batchId = newId();
      const lotCache = new Map<string, string>();
      for (const it of g.items) {
        const { lotId } = await creditLotTx(
          tx,
          {
            partNo: it.partNo,
            wclItemNo: it.wclItemNo,
            qty: it.qty,
            dateCode: it.dateCode,
            lotCode: it.lotCode,
            coo: it.coo,
            cow: it.cow,
            orgId: it.orgId,
            subInventoryCode: it.subInventoryCode,
            shelfCode: g.shelfCode,
          },
          lotCache
        );
        await tx.insert(inventoryTransactions).values({
          id: newId(),
          inventoryLotId: lotId,
          partNo: it.partNo,
          shelfCode: g.shelfCode,
          txnType: "ADJUST",
          qtyType: "on_hand",
          qtyDelta: it.qty,
          dateCode: it.dateCode,
          lotCode: it.lotCode,
          coo: it.coo,
          cow: it.cow,
          referenceType: "ad_hoc_put_away",
          referenceId: batchId,
          actorId: input.actorId,
          txnReason: "ad-hoc put-away (admin import)",
          txnAt: at,
        });
        importedQty += it.qty;
      }
      const totalQty = g.items.reduce((s, i) => s + i.qty, 0);
      await tx.insert(adHocPutAways).values({
        id: batchId,
        brand: g.brand,
        shelfCode: g.shelfCode,
        orgId: g.orgId,
        subInventoryCode: g.subInventoryCode,
        totalQty,
        itemCount: g.items.length,
        items: g.items.map((i) => ({
          partNo: i.partNo,
          wclItemNo: i.wclItemNo,
          qty: i.qty,
          dateCode: i.dateCode,
          lotCode: i.lotCode,
          coo: i.coo,
          cow: i.cow,
          serialNo: null,
        })),
        actorId: input.actorId,
      });
      batchIds.push(batchId);
    }

    await emitEvent(tx, {
      type: "ad_hoc_put_away.imported",
      topics: ["/ad-hoc-put-aways"],
      data: { batches: batchIds.length, importedRows: valid.length, rejected: rejected.length },
    });

    return {
      batches: batchIds.length,
      batchIds,
      importedRows: valid.length,
      importedQty,
      rejected,
    };
  });
}

/**
 * Parse the uploaded inventory-import template workbook (single sheet, header
 * row 1) into raw row inputs. Column matching is by header text
 * (case/space-insensitive aliases of the 11-column template; Drawing No / To
 * Sub Inventory / Operator are ignored). Throws a plain Error when the sheet
 * shape is unusable (no headers / no recognizable columns) — the route turns
 * that into a 400.
 */
export function parseImportSheet(
  worksheets: Worksheet[]
): AdHocImportRowInput[] {
  const ws = worksheets[0];
  if (!ws) throw new Error("empty_workbook");

  // Header row → column index by alias.
  const colByField = new Map<keyof Omit<AdHocImportRowInput, "rowNumber">, number>();
  const headerRow = ws.getRow(1);
  headerRow.eachCell((cell, col) => {
    const text = cellText(cell.value)?.toLowerCase().replace(/\s+/g, " ");
    if (!text) return;
    const field = (Object.entries({
      shelf: "shelfCode",
      "wcl item no": "wclItemNo",
      qty: "qty",
      lotno: "lotCode",
      "date code": "dateCode",
      coo: "coo",
      cow: "cow",
      "from sub inventory": "subInventoryCode",
    }) as [string, keyof Omit<AdHocImportRowInput, "rowNumber">][]).find(
      ([alias]) => alias === text
    )?.[1];
    if (field && !colByField.has(field)) colByField.set(field, col);
  });
  if (!colByField.has("shelfCode") || !colByField.has("wclItemNo") || !colByField.has("qty")) {
    throw new Error("missing_required_columns");
  }

  const out: AdHocImportRowInput[] = [];
  for (let r = 2; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    if (!row || row.cellCount === 0) continue;
    const get = (field: keyof Omit<AdHocImportRowInput, "rowNumber">) => {
      const col = colByField.get(field);
      return col === undefined ? null : cellText(row.getCell(col).value);
    };
    const shelfCode = get("shelfCode") ?? "";
    const wclItemNo = get("wclItemNo") ?? "";
    const qtyRaw = get("qty");
    // Skip fully blank rows (trailing formatting rows are common in exports).
    if (!shelfCode && !wclItemNo && !qtyRaw && !get("dateCode") && !get("lotCode")) continue;
    const qty = qtyRaw === null ? NaN : Number(qtyRaw);
    out.push({
      rowNumber: r,
      shelfCode,
      wclItemNo,
      qty,
      lotCode: get("lotCode"),
      dateCode: get("dateCode"),
      coo: get("coo"),
      cow: get("cow"),
      subInventoryCode: get("subInventoryCode") ?? "",
    });
  }
  return out;
}
