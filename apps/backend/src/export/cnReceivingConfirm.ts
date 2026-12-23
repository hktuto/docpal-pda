// CN receiving confirm export (收貨確認及付款通知書) — the backend twin of the
// admin's utils/cnReceivingExcelExport.ts builder (kept byte-identical in
// layout; the admin copy stays untouched to avoid regress). Used by the CN
// GIT confirm feature (owner decision 2026-12-23): when a CN order finishes
// receiving (PDA scan finalize or admin confirm), the backend renders this
// fixed form as an .xlsx attachment and kicks the DocPal workflow with it so
// the user can hand-verify the batch.
//
// Pure AOA builder + an ExcelJS render step (same write pattern as
// src/export/picking-list/render/default.ts). The structural input types
// mirror the admin's CnOrderDetail so the backend's own CN order detail
// queries feed it directly.

import ExcelJS from "exceljs";

export interface CnConfirmExportItem {
  invoiceNo: string | null;
  partNo: string;
  wclItemNo: string | null;
  poNo: string | null;
  poLine: string | null;
  lineQty: number | null;
  receivedQty: number;
  ctnNo: string | null;
  packingListNum: string | null;
  dateCode: string | null;
  subInventoryCode: string | null;
  suggestedShelf: string | null;
  /** Item-level upstream extras jsonb passthrough (发货項 orderNo etc.). */
  additionalData: Record<string, unknown> | null;
  /** Order-level upstream extras jsonb passthrough. */
  orderData: Record<string, unknown> | null;
  /** PDA receiving-scan outcome: null = unresolved, else ok | warning | error. */
  scanStatus?: string | null;
  /** Physically scanned qty (null until scanned). */
  scanQty?: number | null;
  scanReason?: string | null;
  scanNote?: string | null;
}

export interface CnConfirmExportDetail {
  order: {
    batchNo: string;
    /** Date-only YYYY-MM-DD (or null). */
    deliveryDate: string | null;
    /** Comma-joined display names of the scanning operators (null until scanned). */
    scannedByNames?: string | null;
    /** Assigned username (fallback for the 收貨人 line). */
    assignee?: string | null;
  };
  items: CnConfirmExportItem[];
  /** Matched upload workflow header fields — fallbacks the _cn tables lack. */
  workflow: {
    supplier: string | null;
    receivedOffice: string | null;
    receiptNo: string | null;
    invoiceNo: string | null;
    receivedDate: string | null;
  } | null;
}

export interface CnConfirmExportMerge {
  s: { r: number; c: number };
  e: { r: number; c: number };
}

export interface CnConfirmExportAoa {
  aoa: (string | number)[][];
  merges: CnConfirmExportMerge[];
}

function jsonbString(obj: Record<string, unknown> | null | undefined, key: string): string {
  const v = obj?.[key];
  return typeof v === "string" && v.trim() !== "" ? v.trim() : "";
}

/** First non-empty value across the items' jsonb passthroughs (order-level
 *  extras arrive duplicated on each item). */
function firstJsonb(items: CnConfirmExportItem[], key: string): string {
  for (const it of items) {
    const v = jsonbString(it.orderData, key) || jsonbString(it.additionalData, key);
    if (v) return v;
  }
  return "";
}

/** Instance office name for the 收貨辦事處 info row, keyed by WAREHOUSE_CODE.
 *  Only the three live warehouse instances map to a name — anything else
 *  (unknown code) stays blank (owner rule 2026-12-10). */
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
 *  carries no supplier. Number shapes: `[WH]-[BRAND]-yyyymmdd-[seq]` (branded
 *  uploads, e.g. HK-TE-20261010-01 → TE) and the legacy
 *  `[BRAND]yyyymmdd-[seq]` (e.g. TE20261010-2 → TE). Manifest orders
 *  (`[WH]-[truckRef]`) match neither shape and stay blank. */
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

/** Digit-run-aware compare ("9" < "10"); empty sorts first. */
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

/** 備註 short codes from the PDA scan outcome: the mismatch reason (warning
 *  qty_mismatch, flag reasons like short_ship/wrong_part…) plus the operator
 *  note. Empty when the line was scanned clean. */
function cnScanRemark(it: CnConfirmExportItem): string {
  const parts: string[] = [];
  if (it.scanStatus === "warning") parts.push(it.scanReason ?? "qty_mismatch");
  else if (it.scanStatus === "error" && it.scanReason) parts.push(it.scanReason);
  if (it.scanNote) parts.push(it.scanNote);
  return parts.join(" / ");
}

/** Item table column mapping for the Excel download (2026-12 revision) —
 *  identical to the admin's CN_EXCEL_ITEM_COLUMNS. */
export const CN_CONFIRM_ITEM_COLUMNS: { header: string; value: (it: CnConfirmExportItem) => string | number }[] = [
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

/** Item order shared with the admin export: sorted by po_line (the sheet's
 *  row index; blanks trail, digit-run-aware). Non-mutating. */
export function sortCnConfirmItemsByPoLine(items: CnConfirmExportItem[]): CnConfirmExportItem[] {
  return [...items].sort((a, b) => {
    const al = a.poLine?.trim() ?? "";
    const bl = b.poLine?.trim() ?? "";
    if (!al && !bl) return 0;
    if (!al) return 1;
    if (!bl) return -1;
    return compareNumericAware(al, bl);
  });
}

export interface CnConfirmExportOptions {
  /** The instance's WAREHOUSE_CODE — drives the 收貨辦事處 info row
   *  (SZ=深圳, SH=上海, HK=香港); blank/unknown = blank row. */
  warehouseCode?: string | null;
}

/** Build the sheet AOA for a CN order detail, mirroring the original form.
 *  Item rows are emitted sorted by po_line so a re-imported file preserves
 *  the intended order. */
export function buildCnReceivingConfirmAoa(
  detail: CnConfirmExportDetail,
  opts: CnConfirmExportOptions = {}
): CnConfirmExportAoa {
  const items = sortCnConfirmItemsByPoLine(detail.items);
  const aoa: (string | number)[][] = [];

  // Title (merged A-E) and the 編號 row.
  aoa.push(["收貨確認及付款通知書", "", "", "", ""]);
  const refRow: (string | number)[] = Array(9).fill("");
  refRow[7] = "編    號:";
  refRow[8] = detail.order.batchNo;
  aoa.push(refRow);
  aoa.push([]);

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
  aoa.push(["收貨人:", detail.order.scannedByNames || detail.order.assignee || ""]);

  aoa.push(CN_CONFIRM_ITEM_COLUMNS.map((c) => c.header));
  for (const it of items) {
    aoa.push(CN_CONFIRM_ITEM_COLUMNS.map((c) => c.value(it)));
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

/** Render the confirm form as .xlsx bytes (ExcelJS — same write pattern as
 *  the other backend export renderers). */
export async function buildCnReceivingConfirmXlsx(
  detail: CnConfirmExportDetail,
  opts: CnConfirmExportOptions = {}
): Promise<Uint8Array> {
  const { aoa, merges } = buildCnReceivingConfirmAoa(detail, opts);
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("收貨確認及付款通知書");
  ws.addRows(aoa);
  for (const m of merges) {
    ws.mergeCells(m.s.r + 1, m.s.c + 1, m.e.r + 1, m.e.c + 1);
  }
  const buf = Buffer.from(await wb.xlsx.writeBuffer());
  return new Uint8Array(buf);
}
