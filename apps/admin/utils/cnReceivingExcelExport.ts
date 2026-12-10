import type { CnOrderDetail, CnOrderItemRow } from "~/utils/flowApi";

/**
 * Rebuilds the 收貨確認及付款通知書 fixed form (the CN receiving Excel —
 * supporting_doc/cn_receiving/TE20261010-2.xls) from a synced CN order so it
 * can be re-downloaded as .xlsx from the admin detail page.
 *
 * Pure: returns an AOA plus merge ranges; the caller does the XLSX.write
 * (aoa_to_sheet / book_append_sheet / writeFile).
 */

/** Merge range shape XLSX expects on ws["!merges"]. */
export interface CnExportMerge {
  s: { r: number; c: number };
  e: { r: number; c: number };
}

export interface CnExportAoa {
  aoa: (string | number)[][];
  merges: CnExportMerge[];
}

function jsonbString(obj: Record<string, unknown> | null | undefined, key: string): string {
  const v = obj?.[key];
  return typeof v === "string" && v.trim() !== "" ? v.trim() : "";
}

/** First non-empty value across the items' jsonb passthroughs (order-level
 *  extras arrive duplicated on each item). Exported for the print-document
 *  builder (utils/documentPrintCn.ts), which mirrors this layout. */
export function firstJsonb(items: CnOrderItemRow[], key: string): string {
  for (const it of items) {
    const v = jsonbString(it.orderData, key) || jsonbString(it.additionalData, key);
    if (v) return v;
  }
  return "";
}

/** Instance office name for the 收貨辦事處 info row, keyed by the backend
 *  /config warehouseCode (WAREHOUSE_CODE env). Only the three live warehouse
 *  instances map to a name — anything else (unknown code / read failure)
 *  stays blank (owner rule 2026-12-10). */
export function cnWarehouseOfficeName(warehouseCode: string | null | undefined): string {
  switch (String(warehouseCode ?? "").toLowerCase()) {
    case "sz":
      return "深圳倉";
    case "sh":
      return "上海倉";
    case "hk":
      return "香港倉";
    default:
      return "";
  }
}

/** Supplier 簡稱 derived from the order's own CN 編號 when the workflow row
 *  carries no supplier (e.g. upstream-synced orders without an upload
 *  workflow). Number shapes: `[WH]-[BRAND]-yyyymmdd-[seq]` (branded uploads,
 *  e.g. HK-TE-20261010-01 → TE) and the legacy `[BRAND]yyyymmdd-[seq]`
 *  (e.g. TE20261010-2 → TE). Manifest orders (`[WH]-[truckRef]`) don't match
 *  either shape — the truck ref is not a supplier — so they stay blank. */
export function cnSupplierFromBatchNo(batchNo: string): string {
  const no = (batchNo ?? "").toUpperCase();
  const branded = no.match(/^[A-Z0-9]+-([A-Z0-9]+)-\d{8}-\d+$/);
  if (branded) return branded[1] ?? "";
  const legacy = no.match(/^([A-Z]+)\d{8}-\d+$/);
  return legacy ? (legacy[1] ?? "") : "";
}

function numeric(value: string | null): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** Digit-run-aware compare ("9" < "10"); empty sorts first. Exported for the
 *  print-document builder (utils/documentPrintCn.ts). */
export function compareNumericAware(a: string, b: string): number {
  const ra = a.match(/(\d+|\D+)/g) ?? [];
  const rb = b.match(/(\d+|\D+)/g) ?? [];
  const n = Math.max(ra.length, rb.length);
  for (let i = 0; i < n; i++) {
    const x = ra[i];
    const y = rb[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const cmp = /^\d+$/.test(x) && /^\d+$/.test(y) ? Number(x) - Number(y) : x.localeCompare(y, undefined, { sensitivity: "base" });
    if (cmp !== 0) return cmp;
  }
  return 0;
}

/**
 * Item table column mapping for the PRINT document (unchanged paper-form
 * layout). CENTRALIZED here — the wire contract swaps orderNo/poNo relative
 * to the paper form (訂單號 carries the PO number, 发货项 carries the order
 * no), so adjust after visual verification against a real regenerated file.
 * The Excel download uses CN_EXCEL_ITEM_COLUMNS below instead.
 */
export const CN_EXPORT_ITEM_COLUMNS: { header: string; value: (it: CnOrderItemRow) => string | number }[] = [
  { header: "訂單號", value: (it) => it.poNo ?? "" },
  { header: "箱数", value: (it) => it.ctnNo ?? "" },
  { header: "型號", value: (it) => it.partNo },
  { header: "摘要(D/C)", value: (it) => it.dateCode ?? "" },
  { header: "數量(PCS)", value: (it) => it.receivedQty },
  { header: "重量（KG)", value: () => "" },
  { header: "辦事處", value: (it) => it.subInventoryCode ?? "" },
  { header: "发货项", value: (it) => jsonbString(it.orderData, "orderNo") || jsonbString(it.additionalData, "orderNo") },
  { header: "備註", value: () => "" },
  { header: "建議貨架", value: (it) => it.suggestedShelf ?? "" },
];

/** 備註 short codes from the PDA scan outcome: the mismatch reason (warning
 *  qty_mismatch, flag reasons like short_ship/wrong_part…) plus the operator
 *  note. Empty when the line was scanned clean. */
function cnScanRemark(it: CnOrderItemRow): string {
  const parts: string[] = [];
  if (it.scanStatus === "warning") parts.push(it.scanReason ?? "qty_mismatch");
  else if (it.scanStatus === "error" && it.scanReason) parts.push(it.scanReason);
  if (it.scanNote) parts.push(it.scanNote);
  return parts.join(" / ");
}

/** Item table column mapping for the EXCEL download (2026-12 revision):
 *  型號 uses wcl_item_no, a 發票號碼 column joins the invoice no, the weight
 *  column is gone, 數量 splits into 訂單數 (ordered) / 實貨數 (actually
 *  scanned), and 備註 carries the scan mismatch reason. The print document
 *  keeps CN_EXPORT_ITEM_COLUMNS above. */
export const CN_EXCEL_ITEM_COLUMNS: { header: string; value: (it: CnOrderItemRow) => string | number }[] = [
  { header: "訂單號", value: (it) => it.poNo ?? "" },
  { header: "發票號碼", value: (it) => it.invoiceNo ?? "" },
  { header: "箱数", value: (it) => it.ctnNo ?? "" },
  { header: "型號", value: (it) => it.wclItemNo || it.partNo },
  { header: "摘要(D/C)", value: (it) => it.dateCode ?? "" },
  { header: "訂單數", value: (it) => it.lineQty ?? "" },
  { header: "實貨數", value: (it) => it.scanQty ?? "" },
  { header: "辦事處", value: (it) => it.subInventoryCode ?? "" },
  // 发货项 = the item's 裝箱單號 (owner 2026-12-10 — the jsonb orderNo is
  // nearly always empty, the packing-list number is the real content).
  { header: "发货项", value: (it) => it.packingListNum ?? "" },
  { header: "備註", value: cnScanRemark },
  { header: "建議貨架", value: (it) => it.suggestedShelf ?? "" },
];

/** Item order shared by the Excel export and the print document: sorted by
 *  po_line (the sheet's row index; blanks trail, digit-run-aware) so a
 *  re-imported file preserves the intended order. Non-mutating. */
export function sortCnItemsByPoLine(items: CnOrderItemRow[]): CnOrderItemRow[] {
  return [...items].sort((a, b) => {
    const al = a.poLine?.trim() ?? "";
    const bl = b.poLine?.trim() ?? "";
    if (!al && !bl) return 0;
    if (!al) return 1;
    if (!bl) return -1;
    return compareNumericAware(al, bl);
  });
}

export interface CnExportOptions {
  /** The instance's warehouseCode from GET /config (WAREHOUSE_CODE env) —
   *  drives the 收貨辦事處 info row (SZ=深圳, SH=上海, HK=香港). The caller
   *  (pages/receiving-cn/[batchNo].vue downloadExcel) fetches /config and
   *  passes it; blank/unknown = blank row. */
  warehouseCode?: string | null;
}

/** Build the sheet AOA for a CN order detail, mirroring the original form.
 * Item rows are emitted sorted by po_line (the sheet's row index; blanks
 * trail) so a re-imported file preserves the intended order. */
export function buildCnReceivingExportAoa(detail: CnOrderDetail, opts: CnExportOptions = {}): CnExportAoa {
  const items = sortCnItemsByPoLine(detail.items);
  const aoa: (string | number)[][] = [];

  // Title (merged A-E) and the 編號 row, exactly where the parser looks.
  aoa.push(["收貨確認及付款通知書", "", "", "", ""]);
  const refRow: (string | number)[] = Array(9).fill("");
  refRow[7] = "編    號:";
  refRow[8] = detail.order.batchNo;
  aoa.push(refRow);
  aoa.push([]);

  // Label/value header rows (owner rules 2026-12-10 — the info region used
  // to come out empty because the jsonb/workflow sources rarely carry the
  // values):
  // - 收貨辦事處: the INSTANCE's warehouseCode (SZ=深圳, SH=上海, HK=香港),
  //   never the sheet's own header value.
  // - 供應商: the upload template's supplier — items' jsonb passthrough,
  //   then the matched upload workflow row, then the brand segment of the
  //   CN 編號 (covers synced orders with no workflow row).
  // - 發票號碼: the order's batchNo (the CN 編號), per the owner's rule.
  const wf = detail.workflow;
  aoa.push([
    "收貨辦事處:  ",
    cnWarehouseOfficeName(opts.warehouseCode),
    "",
    "",
    "",
    "",
    "",
    "收貨日期:",
    detail.order.deliveryDate ?? wf?.receivedDate ?? "",
  ]);
  aoa.push(["供應商:", firstJsonb(items, "supplier") || wf?.supplier || cnSupplierFromBatchNo(detail.order.batchNo)]);
  aoa.push(["發票號碼:", detail.order.batchNo]);
  // 收貨人: the PDA operators who actually scanned the items (display names),
  // falling back to the order assignee (username) when nothing is scanned yet.
  aoa.push(["收貨人:", detail.order.scannedByNames || detail.order.assignee || ""]);

  aoa.push(CN_EXCEL_ITEM_COLUMNS.map((c) => c.header));
  for (const it of items) {
    aoa.push(CN_EXCEL_ITEM_COLUMNS.map((c) => c.value(it)));
  }

  // 合計: 箱数 (col 2) and 實貨數 (col 6) totals.
  const totals: (string | number)[] = ["合计："];
  totals[2] = items.reduce((s, it) => s + numeric(it.ctnNo), 0);
  totals[6] = items.reduce((s, it) => s + (it.scanQty ?? 0), 0);
  aoa.push(totals);
  aoa.push(["收貨注意事項:"]);
  aoa.push(["1. 收到以上貨品型號與實物一致嗎?     是_____or否_____(請在備註加以說明)"]);
  aoa.push(["2. 收到以上數量與實數量一致嗎?       是_____or否_____(請在備註加以說明)"]);
  aoa.push(["通知人(簽名):", "", "核對人(簽名):________________", "", "核數人(簽名): ", "", "確認付款通知人(簽名):"]);

  return { aoa, merges: [{ s: { r: 0, c: 0 }, e: { r: 0, c: 4 } }] };
}

/** QR payload for the exported sheet: scanning it on the PDA jumps straight
 *  into this order's put-away task. Uses the shared `warehouse://` order-link
 *  scheme (spec 2026-10-02-excel-order-barcode-scan-to-open-design.md) so the
 *  PDA's global scan navigation resolves it from any page. Null when no task
 *  exists yet. */
export function cnPutAwayQrPayload(detail: CnOrderDetail): string | null {
  return detail.putAway ? `warehouse://putaway-cn/${detail.putAway.id}` : null;
}
