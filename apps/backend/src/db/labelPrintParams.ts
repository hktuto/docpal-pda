// Label-print param conversion, backend-side (spec
// docs/superpowers/specs/2026-10-29-backend-label-print-conversion-design.md).
// Converters dispatch per print_template_id; templates without a registered
// converter fall back to the default superset builder keyed by label_type
// (each row is a SUPERSET of the documented template fields
// (docs/backend/print-service.md) — canvas templates bind by name and ignore
// extras. All values are strings unless boolean).

import { inArray, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { queryAll, queryGet, type DbOrTx } from "./query.js";
import { isUsablePrintParams, buildMappedLabelPrintParams, type MappedPrintOverride } from "./labelPrintMapping.js";
import { getPickingOrderDetail, type PickingItemDetail, type PickingOrderDetail, type PickingPackageDetail } from "./picking.js";
import { resolveLabelPrintRulesForOrder, type LabelPrintRuleMatch } from "./labelPrint.js";
import { dateCodeRank, toWeekConventionDateCode } from "./dateCode.js";
import { dateCodeWeekConvention, printStubSuccess } from "../config.js";
import { extractMoq, lookupCustItems } from "./custItemLookup.js";
import type { UserScopeEntry } from "./user-scope.js";
import { dynamicPrint, type DynamicPrintBody } from "../print.js";
import { newId } from "./id.js";
import { labelApplyRecords, labelPrints } from "./schema/index.js";
import { now } from "./now.js";

export interface LabelPrintContext {
  db: DbOrTx;
  order: PickingOrderDetail;
  match: LabelPrintRuleMatch;
  /** Print-time chunk mode (D3): "moq" = cross-package MOQ chunking for
   *  item/item_box rows of mapped rules; absent = one row per package. */
  chunkBy?: string | null;
  /** Print-time MOQ/MPQ overrides per part key (D5) — used by mapped rules. */
  overrides?: MappedPrintOverride[];
}

/** A converted param row plus its print-record linkage: carton rows carry
 *  `shippingBoxId`, item/item_box rows carry `packageId`. `params` is exactly
 *  what goes upstream to the print service. */
export interface LabelPrintParamRow {
  shippingBoxId: string | null;
  packageId: string | null;
  params: Record<string, unknown>;
}

type LinkedLabelParamConverter = (ctx: LabelPrintContext) => Promise<LabelPrintParamRow[]>;

// Per-templateId overrides register here (A4 chunking, customer-specific
// payloads, DB-enriched fields).
const linkedConverters: Record<string, LinkedLabelParamConverter> = {
  "yhft-ch-01": yhftCh01Linked,
  "gd-rfdl-01": gdRfdl01Linked,
};

interface BatchFields {
  dateCode: string;
  lotCode: string;
  coo: string;
  cow: string;
}

const str = (v: string | number | null | undefined): string =>
  v === null || v === undefined ? "" : String(v);

/** Batch fields anchor to the pick-time scanned values when present, falling
 *  back to the stored source snapshot (same rule as verify re-scan matching). */
export function packageBatch(pkg: PickingPackageDetail): BatchFields {
  return {
    dateCode: str(pkg.scannedDateCode ?? pkg.dateCode),
    lotCode: str(pkg.scannedLotCode ?? pkg.lotCode),
    coo: str(pkg.scannedCoo ?? pkg.coo),
    cow: str(pkg.scannedCow ?? pkg.cow),
  };
}

/** Batch fields for a CUSTOMER-PRINTED label. Unlike packageBatch/packageTrace
 *  (which retain canonical ISO values for trace/QR payloads), only the visible
 *  dateCode is rendered under the configured week convention. The package's
 *  exact production date wins when its lot codec carries day precision. */
export function packagePrintBatch(pkg: PickingPackageDetail): BatchFields {
  const batch = packageBatch(pkg);
  return {
    ...batch,
    dateCode:
      toWeekConventionDateCode(batch.dateCode, {
        convention: dateCodeWeekConvention(),
        exactDate: pkg.dateCodeExact,
      }) ?? "",
  };
}

/** Canonical trace string for a package: `part|dateCode|lotCode|qty` with
 *  empty segments skipped. */
function packageTrace(item: PickingItemDetail, pkg: PickingPackageDetail): string {
  const batch = packageBatch(pkg);
  return [str(item.wclItemNo) || item.partNo, batch.dateCode, batch.lotCode, str(pkg.qty)]
    .filter((s) => s !== "")
    .join("|");
}

/**
 * Every printable package of an order, each paired with its part identity:
 * item-bound packages pair with their order line; reel (aggregate
 * scan-record) packages — `picking_item_id` NULL, part on the row itself —
 * get a pseudo item resolved through the parts master by the scanned wcl
 * item no (fallback: the row's own partNo). Without this, orders picked in
 * the default aggregate mode printed ZERO labels: the converters walked
 * item-bound packages only (found in the 2026-11-28 clean-DB UAT).
 */
export interface PrintablePackage {
  pkg: PickingPackageDetail;
  item: PickingItemDetail;
}

export async function printablePackages(db: DbOrTx, order: PickingOrderDetail): Promise<PrintablePackage[]> {
  const entries: PrintablePackage[] = [];
  for (const item of order.items) {
    for (const pkg of item.packages) entries.push({ pkg, item });
  }
  const reel = order.orderScanRecord ?? [];
  if (reel.length === 0) return entries;
  // Resolve the reel identity through the parts master (brand + canonical
  // partNo/wcl pair); unmatched keys fall back to the row's own values.
  const keys = [...new Set(
    reel
      .map((p) => str(p.scannedWclItemNo) || str(p.partNo) || str(p.scannedPartNo))
      .filter((k) => k !== "")
  )];
  const masterRows = keys.length
    ? await queryAll<{ wclItemNo: string; partNo: string; brand: string | null }>(
        db,
        sql`SELECT DISTINCT ON (wcl_item_no)
                   wcl_item_no AS "wclItemNo", part_no AS "partNo", brand
            FROM parts
            WHERE wcl_item_no IN (${sql.join(keys.map((k) => sql`${k}`), sql`, `)})
            ORDER BY wcl_item_no, id`
      )
    : [];
  const masterByWcl = new Map(masterRows.map((r) => [r.wclItemNo, r]));
  for (const pkg of reel) {
    const key = str(pkg.scannedWclItemNo) || str(pkg.partNo ?? pkg.scannedPartNo);
    const master = masterByWcl.get(key);
    const pseudoItem = {
      id: "",
      partNo: master?.partNo ?? str(pkg.partNo ?? pkg.scannedPartNo),
      wclItemNo: master?.wclItemNo ?? key,
      brand: master?.brand ?? null,
      qty: pkg.qty,
      pickedQty: pkg.qty,
      allocatedQty: pkg.qty,
      lineId: "",
      lineNumber: 0,
      shipmentNumber: 0,
      status: "picked",
      allocations: [],
      packages: [pkg],
    } as unknown as PickingItemDetail;
    entries.push({ pkg, item: pseudoItem });
  }
  return entries;
}

function identityFields(order: PickingOrderDetail): Record<string, string> {
  return {
    orderNo: order.orderNo,
    poNo: str(order.poNo),
    customerCode: str(order.customerCode),
    customerName: str(order.customerCode),
    shipTo: str(order.shipTo),
    invNo: str(order.poNo),
  };
}

function partFields(item: PickingItemDetail | null): Record<string, string> {
  const partNo = item?.partNo ?? "";
  const wclItemNo = str(item?.wclItemNo);
  const brand = str(item?.brand);
  return {
    partNo,
    wclItemNo,
    itemCode: wclItemNo,
    itemNum: wclItemNo,
    sku: wclItemNo || partNo,
    productCode: partNo,
    mfgPn: partNo,
    partNumber: partNo,
    ATICode: partNo,
    MFRCode: brand,
  };
}

function batchFields(batch: BatchFields): Record<string, string> {
  return {
    dateCode: batch.dateCode,
    lotCode: batch.lotCode,
    lotNo: batch.lotCode,
    coo: batch.coo,
    cow: batch.cow,
    makeIn: batch.coo,
    originCountry: batch.coo,
    productionDate: batch.dateCode,
  };
}

const EMPTY_BATCH: BatchFields = { dateCode: "", lotCode: "", coo: "", cow: "" };

/** Default builder (linked): one row per shipping box (`carton`) or one row
 *  per package across all items (`item_box` / `item`), then 1-based
 *  page/total/showTailBox over the row set. */

/** True per-box membership (pack-at-verify 2026-11-21): a package's credited
 *  qty can span several boxes via pack_scans, so a box's contents derive from
 *  the scan rows — packages with no scan rows at all (credited before
 *  pack_scans existed) fall back to their shipping_box_id pointer. Returns
 *  (item, package, qty-in-this-box) triples. */
function boxContents(
  order: PickingOrderDetail,
  boxId: string
): { item: PickingItemDetail; pkg: PickingPackageDetail; qty: number }[] {
  const orderScans = order.packScans ?? [];
  const out: { item: PickingItemDetail; pkg: PickingPackageDetail; qty: number }[] = [];
  for (const item of order.items) {
    for (const pkg of item.packages) {
      const scans = orderScans.filter((s) => s.packageId === pkg.id && s.shippingBoxId === boxId);
      if (scans.length > 0) {
        out.push({ item, pkg, qty: scans.reduce((sum, s) => sum + s.qty, 0) });
      } else if (pkg.shippingBoxId === boxId && !orderScans.some((s) => s.packageId === pkg.id)) {
        out.push({ item, pkg, qty: pkg.qty });
      }
    }
  }
  return out;
}

export function buildDefaultLinkedLabelPrintParams(
  labelType: string,
  order: PickingOrderDetail
): LabelPrintParamRow[] {
  const identity = identityFields(order);
  const rows: LabelPrintParamRow[] = [];

  if (labelType === "carton") {
    const boxes = [...order.boxes].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const box of boxes) {
      const boxPkgs = boxContents(order, box.id);
      // Single-part box: expose that part's identity/batch; mixed boxes leave
      // them empty.
      const distinctParts = new Set(boxPkgs.map(({ item }) => item.partNo));
      const single = distinctParts.size === 1 ? boxPkgs[0] : undefined;
      const totalQty = boxPkgs.reduce((sum, { qty }) => sum + qty, 0);
      rows.push({
        shippingBoxId: box.id,
        packageId: null,
        params: {
          ...identity,
          ...partFields(single?.item ?? null),
          ...batchFields(single ? packagePrintBatch(single.pkg) : EMPTY_BATCH),
          qty: str(totalQty),
          quantity: str(totalQty),
          serialNo: box.id,
          boxId: box.id,
          barcodeValue: box.id,
          barCode: box.id,
          extraCode: box.id,
          qrcode: box.id,
          qrPayload: box.id,
          traceCode: box.id,
          midQr: box.id,
          topQr: box.id,
        },
      });
    }
  } else {
    for (const item of order.items) {
      for (const pkg of item.packages) {
        rows.push(defaultItemPackageRow(order, item, pkg));
      }
    }
  }

  const total = rows.length;
  return rows.map((row, i) => ({
    ...row,
    params: {
      ...row.params,
      page: String(i + 1),
      total: String(total),
      showTailBox: true,
    },
  }));
}

/** One default-builder item row (label_type item/item_box): identity +
 *  scanned batch + package qty/trace, linked to the package. Shared by the
 *  sync default builder (item-bound packages) and the linked fallback's
 *  printablePackages walk (which adds reel packages). */
function defaultItemPackageRow(
  order: PickingOrderDetail,
  item: PickingItemDetail,
  pkg: PickingPackageDetail
): LabelPrintParamRow {
  const trace = packageTrace(item, pkg);
  return {
    shippingBoxId: null,
    packageId: pkg.id,
    params: {
      ...identityFields(order),
      ...partFields(item),
      ...batchFields(packagePrintBatch(pkg)),
      qty: str(pkg.qty),
      quantity: str(pkg.qty),
      serialNo: str(pkg.shippingBoxId),
      boxId: str(pkg.shippingBoxId),
      barcodeValue: pkg.id,
      barCode: pkg.id,
      extraCode: str(pkg.shippingBoxId),
      qrcode: trace,
      qrPayload: trace,
      traceCode: trace,
      midQr: trace,
      topQr: trace,
    },
  };
}

export function buildDefaultLabelPrintParams(
  labelType: string,
  order: PickingOrderDetail
): Record<string, unknown>[] {
  return buildDefaultLinkedLabelPrintParams(labelType, order).map((row) => row.params);
}

/** Linked conversion: a rule with a usable `print_params` mapping goes
 *  through the mapping engine (spec 2026-12-02-label-print-field-mapping);
 *  otherwise the per-templateId converter when registered, else the default
 *  builder keyed by label_type (unchanged fallback, D4). */
export async function buildLinkedLabelPrintParams(ctx: LabelPrintContext): Promise<LabelPrintParamRow[]> {
  if (isUsablePrintParams(ctx.match.printParams)) {
    return buildMappedLabelPrintParams(ctx, { chunkBy: ctx.chunkBy, overrides: ctx.overrides });
  }
  const converter = linkedConverters[ctx.match.printTemplateId];
  if (converter) return converter(ctx);
  // Default fallback, item/item_box rows: the plain builder walks
  // order.items[].packages only — unbound reel (aggregate scan-record)
  // packages would get NO row, and the inline print of one 409s
  // label_already_applied (owner 2026-12-15 demo). printablePackages adds
  // them with a resolved pseudo item; with no reel packages the sync path
  // keeps the exact legacy output (tests bind on it).
  if (ctx.match.labelType !== "carton" && (ctx.order.orderScanRecord?.length ?? 0) > 0) {
    const entries = await printablePackages(ctx.db, ctx.order);
    const rows = entries.map((e) => defaultItemPackageRow(ctx.order, e.item, e.pkg));
    const total = rows.length;
    return rows.map((row, i) => ({
      ...row,
      params: { ...row.params, page: String(i + 1), total: String(total), showTailBox: true },
    }));
  }
  return buildDefaultLinkedLabelPrintParams(ctx.match.labelType, ctx.order);
}

export async function buildLabelPrintParams(ctx: LabelPrintContext): Promise<Record<string, unknown>[]> {
  return (await buildLinkedLabelPrintParams(ctx)).map((row) => row.params);
}

// ---------------------------------------------------------------------------
// yhft-ch-01 (永和丰泰_长虹, SZ — 内外箱通用): per-package rows
// (item/item_box) or per-shipping-box rows (carton), supplier name looked up
// from the item's brand, composite QR payloads. Field names follow the
// template's canvas bindings (schema export yhft-ch-01).
// ---------------------------------------------------------------------------

const YHFT_COMPANY = "四川芯智热控技术有限公司";

/** Canonical YYWW → "YYYY/MM/DD" (the Monday of that ISO week — the template
 *  prints a full date, the system stores only year+week). Invalid or
 *  non-4-digit codes pass through unchanged; empty stays empty. Also used by
 *  the mapping engine's slashDate transform. */
export function dateCodeToSlashDate(code: string): string {
  if (code === "") return "";
  const rank = dateCodeRank(code);
  if (rank === null) return code;
  const fullYear = Math.floor(rank / 100);
  const week = rank % 100;
  // ISO week 1 is the week containing Jan 4; anchor to its Monday.
  const jan4 = new Date(Date.UTC(fullYear, 0, 4));
  const jan4Day = (jan4.getUTCDay() + 6) % 7; // Monday = 0
  const monday = new Date(jan4);
  monday.setUTCDate(jan4.getUTCDate() - jan4Day + (week - 1) * 7);
  const m = String(monday.getUTCMonth() + 1).padStart(2, "0");
  const d = String(monday.getUTCDate()).padStart(2, "0");
  return `${monday.getUTCFullYear()}/${m}/${d}`;
}

function yhftCh01Row(
  order: PickingOrderDetail,
  item: PickingItemDetail | null,
  pkg: PickingPackageDetail | null,
  qty: number,
  drawingNo: string
): Record<string, unknown> {
  const batch = pkg ? packageBatch(pkg) : EMPTY_BATCH;
  // 物料型号 prints the WCL item no.
  const mpn = str(item?.wclItemNo) || (item?.partNo ?? "");
  const npm2 = drawingNo;
  const qtyText = `${qty} PCS`;
  const deliveryNum = order.orderNo;
  return {
    company: YHFT_COMPANY,
    // The template's 供应商名称 prints the picking order's customer.
    supplier: str(order.customerCode),
    field: "物料代码:",
    mpn,
    npm2,
    qty: qtyText,
    dateCode: dateCodeToSlashDate(batch.dateCode),
    field3: "ROHS",
    batch: batch.lotCode,
    deliveryNum,
    barcode: npm2,
    partNo: "",
    qrcode1: [npm2, batch.lotCode, deliveryNum].filter((s) => s !== "").join("|"),
    qrcode2: [mpn, qtyText].filter((s) => s !== "").join("|"),
  };
}

async function yhftCh01Linked(ctx: LabelPrintContext): Promise<LabelPrintParamRow[]> {
  const { db, order, match } = ctx;

  // Drawing number (零件图号): only inventory_lots carries drawing_no —
  // packages from other sources (or lots without one) leave npm2 blank.
  const lotIds = [
    ...new Set(
      order.items.flatMap((i) =>
        i.packages.filter((p) => p.sourceType === "inventory_lot").map((p) => p.sourceId)
      )
    ),
  ];
  const lotRows = lotIds.length
    ? await queryAll<{ id: string; drawingNo: string | null }>(
        db,
        sql`SELECT id, drawing_no AS "drawingNo" FROM inventory_lots WHERE ${inArray(sql`id`, lotIds)}`
      )
    : [];
  const drawingByLotId = new Map(lotRows.map((r) => [r.id, r.drawingNo ?? ""]));
  const drawingNoOf = (pkg: PickingPackageDetail | null | undefined): string =>
    pkg?.sourceType === "inventory_lot" ? (drawingByLotId.get(pkg.sourceId) ?? "") : "";

  const entries = await printablePackages(db, order);
  const itemByPackageId = new Map(entries.map((e) => [e.pkg.id, e.item]));

  const rows: LabelPrintParamRow[] = [];
  if (match.labelType === "carton") {
    const boxes = [...order.boxes].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const box of boxes) {
      // Item-bound contents via boxContents; reel (aggregate) packages join
      // via the same box match — they carry the box id / pack scans on the
      // row itself, with the pseudo item from printablePackages.
      const scansInBox = (order.packScans ?? []).filter((s) => s.shippingBoxId === box.id);
      const boxPkgs = [
        ...boxContents(order, box.id).map((c) => ({ pkg: c.pkg, qty: c.qty, item: c.item })),
        // Reel (aggregate) packages packed into this box: a pack-scan row
        // carries the credited qty; a whole-package claim (no scan row) uses
        // the package's own qty.
        ...entries
          .filter(
            (e) =>
              !order.items.some((i) => i.packages.some((bp) => bp.id === e.pkg.id)) &&
              (scansInBox.some((s) => s.packageId === e.pkg.id) ||
                (e.pkg.shippingBoxId === box.id && !scansInBox.some((s) => s.packageId === e.pkg.id)))
          )
          .map((e) => ({
            pkg: e.pkg,
            qty: scansInBox.filter((s) => s.packageId === e.pkg.id).reduce((sum, s) => sum + s.qty, 0) || e.pkg.qty,
            item: e.item,
          })),
      ];
      // Same single-part rule as the default builder: mixed boxes leave the
      // part/batch fields empty.
      const distinctParts = new Set(boxPkgs.map(({ item }) => item.partNo));
      const single = distinctParts.size === 1 ? boxPkgs[0] : undefined;
      const totalQty = boxPkgs.reduce((sum, { qty }) => sum + qty, 0);
      rows.push({
        shippingBoxId: box.id,
        packageId: null,
        params: yhftCh01Row(order, single?.item ?? null, single?.pkg ?? null, totalQty, drawingNoOf(single?.pkg)),
      });
    }
  } else {
    for (const { pkg, item } of entries) {
      rows.push({
        shippingBoxId: null,
        packageId: pkg.id,
        params: yhftCh01Row(order, item, pkg, pkg.qty, drawingNoOf(pkg)),
      });
    }
  }

  const total = rows.length;
  return rows.map((row, i) => ({
    ...row,
    params: { ...row.params, page: String(i + 1), total: String(total) },
  }));
}

// ---------------------------------------------------------------------------
// gd-rfdl-01: item labels repeat by MOQ — a package of qty Q with MOQ M
// prints floor(Q / M) labels, each printing qty = MOQ (PCS/箱), same rule as
// the custom-label CSV utils/customLabelCsv.ts: no usable MOQ or MOQ > qty →
// no labels at all. custPartNo is the customer item number from the same
// custom-label lookup chain as MOQ (orderNo → customer → account_number →
// mtl_cross_references, db/custItemLookup.ts).
// ---------------------------------------------------------------------------

/** Batched MOQ lookup by wcl_item_no (parts.moq, else `MOQ=` parsed from
 *  description via extractMoq). wcl_item_no is NOT unique — DISTINCT ON + id
 *  keeps one stable row, same as the custom-label lookup. */
async function lookupMoqByWcl(
  db: DbOrTx,
  wclItemNos: string[]
): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>();
  const keys = [...new Set(wclItemNos.filter(Boolean))];
  if (keys.length === 0) return out;
  const rows = await queryAll<{ wclItemNo: string; moq: string | number | null; description: string | null }>(
    db,
    sql`SELECT DISTINCT ON (wcl_item_no)
               wcl_item_no AS "wclItemNo", moq AS "moq", description
        FROM parts
        WHERE wcl_item_no IN (${sql.join(keys.map((v) => sql`${v}`), sql`, `)})
        ORDER BY wcl_item_no, id`
  );
  for (const r of rows) out.set(r.wclItemNo, extractMoq(r.moq, r.description));
  return out;
}

function gdRfdl01Row(
  order: PickingOrderDetail,
  moq: number,
  lotCode: string,
  custPartNo: string,
  iqcDate: string
): Record<string, unknown> {
  const qty = String(moq);
  return {
    custPartNo,
    qty,
    // 每箱数量 printed as "<MOQ> PCS/箱".
    mpn: `${qty} PCS/箱`,
    lotNo: lotCode,
    orderNo: order.orderNo,
    iqcDate,
    qrcode1: [custPartNo, "P", lotCode, qty].filter((s) => s !== "").join("#"),
    qrcode2: order.orderNo,
  };
}

async function gdRfdl01Linked(ctx: LabelPrintContext): Promise<LabelPrintParamRow[]> {
  const { db, order, match } = ctx;
  if (match.labelType === "carton") {
    // MOQ repeating is an item-label concern; carton keeps the default rows.
    return buildDefaultLinkedLabelPrintParams(match.labelType, order);
  }

  const entries = await printablePackages(db, order);
  const wclItemNos = entries.map((e) => str(e.item.wclItemNo));
  const moqByWcl = await lookupMoqByWcl(db, wclItemNos);

  // custPartNo via the custom-label chain (batched): (orderNo, wcl_item_no) →
  // custItemNumber. Missing chain hops leave it blank.
  const custResults = await lookupCustItems(
    db,
    [...new Set(wclItemNos.filter(Boolean))].map((wclItemNo) => ({ orderNo: order.orderNo, wclItemNo }))
  );
  const custPartNoByWcl = new Map(custResults.map((r) => [r.wclItemNo, r.custItemNumber ?? ""]));

  const rows: LabelPrintParamRow[] = [];
  // IQC 日期: print day as YYYYMMDD (one stamp for the whole print run).
  const now = new Date();
  const iqcDate =
    `${now.getUTCFullYear()}` +
    `${String(now.getUTCMonth() + 1).padStart(2, "0")}` +
    `${String(now.getUTCDate()).padStart(2, "0")}`;
  // MOQ chunking is CROSS-PACKAGE (product decision 2026-12-01, test-0012
  // UAT): reel picks chunk by the supplier label qty (e.g. 4 × 14,000),
  // which can be smaller than one MOQ (28,000) — per-package flooring
  // printed ZERO labels for such orders. Aggregate each part identity's
  // packages (scan order) and emit one label per full MOQ the order
  // covers; the label attaches to the package that COMPLETES its chunk
  // (apply+verify pairs the printed label with that reel), and the
  // remainder below one MOQ prints no label (plain-credit path, same as
  // the per-package convention).
  const groups = new Map<string, { pkg: PickingPackageDetail; item: PickingItemDetail }[]>();
  for (const entry of entries) {
    const key = str(entry.item.wclItemNo) || entry.item.partNo;
    const members = groups.get(key);
    if (members) members.push(entry);
    else groups.set(key, [entry]);
  }
  for (const [key, members] of groups) {
    const moq = moqByWcl.get(key) ?? null;
    // No usable MOQ → nothing prints for this part (same convention as
    // the custom-label CSV).
    if (!moq || moq <= 0) continue;
    const custPartNo = custPartNoByWcl.get(key) ?? "";
    let accumulated = 0;
    for (const { pkg } of members) {
      accumulated += pkg.qty;
      while (accumulated >= moq) {
        accumulated -= moq;
        rows.push({
          shippingBoxId: null,
          packageId: pkg.id,
          params: gdRfdl01Row(order, moq, packageBatch(pkg).lotCode, custPartNo, iqcDate),
        });
      }
    }
  }

  const total = rows.length;
  return rows.map((row, i) => ({
    ...row,
    params: { ...row.params, page: String(i + 1), total: String(total) },
  }));
}

/** Converted param-row count for one match (the PDA panel shows it before
 *  printing); used by the label-print-rules route handler only. */
export async function labelCountForMatch(
  db: DbOrTx,
  order: PickingOrderDetail,
  match: LabelPrintRuleMatch
): Promise<number> {
  return (await buildLabelPrintParams({ db, order, match })).length;
}

export interface PrintOrderLabelResult {
  jobs: unknown;
  labelCount: number;
}

/** PRINT_STUB_SUCCESS (demo-only, default off): a failed upstream print is
 *  recorded as a stubbed success — the label_prints row (result
 *  {stubbed:true, error}) and the inline apply record still land and the
 *  route answers 200, so the operator's inline print loop keeps going on
 *  demo environments without a matching printer/template. Off = the 502
 *  propagates unchanged. */
async function dynamicPrintOrStub(
  payload: DynamicPrintBody,
  ctx: string
): Promise<{ jobs: unknown }> {
  try {
    const data = (await dynamicPrint(payload)) as { jobs?: unknown };
    return { jobs: data?.jobs ?? [] };
  } catch (e) {
    if (!printStubSuccess()) throw e;
    const error = e instanceof HTTPException ? e.message : String((e as Error)?.message ?? e);
    console.warn(
      `[print] PRINT_STUB_SUCCESS: stubbing failed print as success (${ctx}): ${error}`
    );
    return { jobs: { stubbed: true, error } };
  }
}

export async function printOrderLabel(
  db: DbOrTx,
  input: {
    orderId: string;
    ruleId: string;
    actorId: string;
    scope?: UserScopeEntry[] | null;
    // Caller-picked agent printer (serviceId + deviceKey from
    // GET /print/printers); absent = the template's default printer.
    printer?: { serviceId: string; deviceKey: string };
    // Inline apply mode (spec 2026-11-28-labeling-apply-verify): print ONE
    // label — the package's next un-applied payload row — and record its
    // apply in the same tx (print = apply = verify in this mode).
    inlinePackageId?: string;
    // Print-time chunk mode + MOQ/MPQ overrides (spec
    // 2026-12-02-label-print-field-mapping) — mapped rules only.
    chunkBy?: string | null;
    overrides?: MappedPrintOverride[];
    // Reprint: re-send the last recorded label_prints payload rows for this
    // order + rule verbatim (no re-conversion) so a reprint never silently
    // reverts to (possibly corrected-against) master values.
    reuseLastPayload?: boolean;
  }
): Promise<PrintOrderLabelResult> {
  const rule = await queryGet<{ id: string; active: boolean }>(
    db,
    sql`SELECT id, active FROM label_print_rules WHERE id = ${input.ruleId}`
  );
  if (!rule) throw new HTTPException(404, { message: "label_print_rule_not_found" });
  if (!rule.active) throw new HTTPException(409, { message: "label_print_rule_inactive" });

  // Re-validate against the order (rules may have changed since the client
  // fetched the matches); also 404s unknown orders.
  const { matches } = await resolveLabelPrintRulesForOrder(db, input.orderId);
  const match = matches.find((m) => m.ruleId === input.ruleId);
  if (!match) throw new HTTPException(409, { message: "label_rule_no_longer_matches" });
  // External labels are provided by the customer — nothing to print. Auto
  // machine labels go through POST /picking-orders/:id/auto-labeling-job.
  if (match.labelSource === "external") {
    throw new HTTPException(409, { message: "label_rule_external" });
  }
  if (match.labelSource === "auto_machine") {
    throw new HTTPException(409, { message: "label_rule_auto_machine" });
  }
  // Carton rules print per box at the pack stage (pack-at-verify 2026-11-20) —
  // never through the picking-finish order-level print.
  if (match.labelType === "carton") {
    throw new HTTPException(409, { message: "carton_rule_mismatch" });
  }

  // Reprint mode: re-send the last recorded payload verbatim. Rule
  // active/match/label-source validation above still applies.
  if (input.reuseLastPayload && !input.inlinePackageId) {
    const last = await queryGet<{ payload: LabelPrintParamRow[] } | undefined>(
      db,
      sql`SELECT payload FROM label_prints
          WHERE picking_order_id = ${input.orderId} AND rule_id = ${input.ruleId}
          ORDER BY created_date DESC, id DESC
          LIMIT 1`
    );
    if (!last?.payload?.length) throw new HTTPException(409, { message: "nothing_to_reprint" });
    const { jobs } = await dynamicPrintOrStub(
      {
        templateId: match.printTemplateId,
        printingParams: last.payload.map((row) => row.params),
        copies: 1,
        mode: "auto",
        orientation: "portrait",
        ...(input.printer
          ? { serviceId: input.printer.serviceId, deviceKey: input.printer.deviceKey, printerName: input.printer.deviceKey }
          : {}),
      },
      `reprint ${input.orderId}`
    );
    await db.insert(labelPrints).values({
      id: newId(),
      pickingOrderId: input.orderId,
      ruleId: match.ruleId,
      labelType: match.labelType,
      printTemplateId: match.printTemplateId,
      printMode: "reprint",
      printerName: input.printer?.deviceKey ?? null,
      serviceId: input.printer?.serviceId ?? null,
      deviceKey: input.printer?.deviceKey ?? null,
      expectedLabelCount: last.payload.length,
      payload: last.payload,
      result: jobs,
      printedBy: input.actorId,
      createdDate: now(),
      lastUpdateDate: now(),
    });
    return { jobs, labelCount: last.payload.length };
  }

  const order = await getPickingOrderDetail(db, input.orderId, input.scope);
  const rows = await buildLinkedLabelPrintParams({
    db,
    order,
    match,
    chunkBy: input.chunkBy,
    overrides: input.overrides,
  });
  if (rows.length === 0) {
    throw new HTTPException(400, { message: "printing_params_required" });
  }
  // Inline apply mode: narrow to ONE row — the package's next un-applied
  // payload row — and record its apply (print = apply = verify).
  let inlineRowIndex = -1;
  if (input.inlinePackageId) {
    const { listPrintedLabels } = await import("./labelApply.js");
    const applied = new Set(
      (await listPrintedLabels(db, input.orderId))
        .filter((l) => l.packageId === input.inlinePackageId && l.applied)
        .map((l) => l.rowIndex)
    );
    const idx2 = rows.findIndex((r) => r.packageId === input.inlinePackageId && !applied.has(rows.indexOf(r)));
    if (idx2 < 0) throw new HTTPException(409, { message: "label_already_applied" });
    inlineRowIndex = idx2;
  }
  const printingRows = inlineRowIndex >= 0 ? [rows[inlineRowIndex]] : rows;
  const printingParams = printingRows.map((row) => row.params);

  const { jobs } = await dynamicPrintOrStub(
    {
      templateId: match.printTemplateId,
      printingParams,
      copies: 1,
      mode: "auto",
      orientation: "portrait",
      // deviceKey doubles as printerName for the dynamic-print route (the
      // upstream treats the agent deviceKey as the printer identity).
      ...(input.printer
        ? { serviceId: input.printer.serviceId, deviceKey: input.printer.deviceKey, printerName: input.printer.deviceKey }
        : {}),
    },
    `${input.inlinePackageId ? "inline" : "batch"} ${input.orderId}`
  );

  // Print history (2026-10-30): one row per print action, recording the exact
  // per-label payload linked to its package/box. Only on upstream success.
  // Inline mode records ONLY the printed label's row and its apply record
  // (print = apply = verify, spec 2026-11-28-labeling-apply-verify).
  const printId = newId();
  await db.insert(labelPrints).values({
    id: printId,
    pickingOrderId: input.orderId,
    ruleId: match.ruleId,
    labelType: match.labelType,
    printTemplateId: match.printTemplateId,
    printMode: input.inlinePackageId ? "inline" : "batch",
    printerName: input.printer?.deviceKey ?? null,
    serviceId: input.printer?.serviceId ?? null,
    deviceKey: input.printer?.deviceKey ?? null,
    expectedLabelCount: printingRows.length,
    payload: printingRows,
    result: jobs,
    printedBy: input.actorId,
    createdDate: now(),
    lastUpdateDate: now(),
  });
  if (inlineRowIndex >= 0) {
    const inlinePackageId = printingRows[0].packageId!;
    await db.insert(labelApplyRecords).values({
      id: newId(),
      labelPrintId: printId,
      rowIndex: 0,
      packageId: inlinePackageId,
      productRaw: null,
      appliedBy: input.actorId,
      appliedAt: now(),
      createdDate: now(),
      lastUpdateDate: now(),
    });
    // Package verified when every printed label of the package has an apply
    // record (same rule as the labeling pairing flow).
    const { listPrintedLabels } = await import("./labelApply.js");
    const labels = await listPrintedLabels(db, input.orderId);
    if (labels.filter((l) => l.packageId === inlinePackageId).every((l) => l.applied)) {
      await db.execute(
        sql`UPDATE picking_packages SET label_verified = true, label_verified_at = now(), label_verified_by = ${input.actorId}, last_update_date = now()
            WHERE id = ${inlinePackageId} AND label_verified = false`
      );
    }
  }

  return { jobs, labelCount: printingRows.length };
}
