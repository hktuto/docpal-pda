import type { PickingOrderDetail } from "~/utils/flowApi";
import { toBrandDateCodeDisplay, type BrandDateCodeFormat, type DateCodeFormat, type DateCodeRender } from "~/utils/dateCode";
import type { CustItemLookupResult } from "~/utils/customLabelCsv";

/**
 * Picked-scan Excel (picking_finished view "download scan excel"): one row
 * per picking_packages row, in SCAN ORDER — the backend returns packages
 * ordered by created_date, id. Pure: returns an AOA; the caller does the
 * XLSX.write (aoa_to_sheet / writeFile).
 */

export const PICKING_SCAN_EXCEL_HEADERS = [
  "#",
  "order_no",
  "po_no",
  "customer_po_no",
  "cus_item_no",
  "wcl_item_no",
  "moq",
  "qty",
  "date_code_yyyymmdd",
  "date_code_original",
  "lot_code",
  "coo",
  "cow",
  "drawing_no",
] as const;

/** YYWW → the Thursday of that ISO week as yyyymmdd (e.g. "2601" → "20260101").
 *  Jan 4 is always in ISO week 1; walk back to its Monday, add (week-1)*7
 *  days, then +3 for the Thursday. Returns null for invalid/absent codes. */
export function canonicalDateCodeToYyyymmdd(code: string | null | undefined): string | null {
  if (!code || !/^\d{4}$/.test(code)) return null;
  const year = 2000 + Number(code.slice(0, 2));
  const week = Number(code.slice(2, 4));
  if (week < 1 || week > 53) return null;
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const jan4Monday = new Date(jan4);
  jan4Monday.setUTCDate(jan4.getUTCDate() - ((jan4.getUTCDay() + 6) % 7));
  const thursday = new Date(jan4Monday);
  thursday.setUTCDate(jan4Monday.getUTCDate() + 7 * (week - 1) + 3);
  const y = thursday.getUTCFullYear();
  if (y !== year) return null; // week 53 that belongs to the next ISO year
  const m = String(thursday.getUTCMonth() + 1).padStart(2, "0");
  const d = String(thursday.getUTCDate()).padStart(2, "0");
  return `${y}${m}${d}`;
}

type PickingPackage = PickingOrderDetail["items"][number]["packages"][number];

/** Exact date ("YYYY-MM-DD") → its ISO-week canonical YYWW — the inverse of
 *  canonicalDateCodeToYyyymmdd so date_code and date_code_yyyymmdd always
 *  describe the same date (walk to the ISO week's Thursday, count weeks from
 *  week 1's Monday). All-UTC math (no local-timezone drift); null when the
 *  exact value is missing/invalid. */
export function dateCodeOfExact(exact: string | null | undefined): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(exact ?? "");
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) return null;
  const thursday = new Date(d);
  thursday.setUTCDate(d.getUTCDate() + 3 - ((d.getUTCDay() + 6) % 7));
  const jan4 = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 4));
  const jan4Monday = new Date(jan4);
  jan4Monday.setUTCDate(jan4.getUTCDate() - ((jan4.getUTCDay() + 6) % 7));
  const week = Math.round((thursday.getTime() - jan4Monday.getTime()) / (7 * 86400000)) + 1;
  if (week < 1 || week > 53) return null;
  return `${String(thursday.getUTCFullYear() % 100).padStart(2, "0")}${String(week).padStart(2, "0")}`;
}

export interface PickingScanExcelInput {
  order: PickingOrderDetail;
  /** Date-code format config (canonical YYWW vs label WWYY) — used to
   *  reconstruct the original label-format date code. */
  dateCodeFormat: DateCodeFormat;
  /** Per-brand display overrides (spec 2026-11-24): parts.brand → format.
   *  The "original" column renders the brand override when the package's
   *  part is configured, else dateCodeFormat. Optional ({} = off). */
  dateCodeBrandFormats?: Record<string, BrandDateCodeFormat>;
  /** Week-convention render context (spec 2026-12-02). */
  dateCodeRender?: (exactDate?: string | null) => DateCodeRender;
  /** Boxes in display order — box_index is "position/total" by this order. */
  /** CUST_ITEM_NUMBER + MOQ per 物料號 (wcl_item_no), pre-resolved by the
   *  caller via POST /admin/cust-item-lookup. Empty/missing key → blank
   *  columns. */
  custItemByWcl?: Record<string, Pick<CustItemLookupResult, "custItemNumber" | "moq">>;
}

/** One row per package, in scan order. Effective date code = pick-time
 *  scanned value when set, else the source snapshot. The yyyymmdd column
 *  prefers the backend's day-precision dateCodeExact (recovered from the
 *  lot code — KOA month counter + day etc., "YYYY-MM-DD"); the YYWW
 *  week-Thursday fallback only applies when no exact date resolves. */
export function buildPickingScanAoa(
  input: PickingScanExcelInput
): (string | number)[][] {
  const { order, dateCodeFormat, dateCodeBrandFormats, dateCodeRender } = input;
  const resolveFormat = (brand: string | null | undefined): BrandDateCodeFormat =>
    (brand && dateCodeBrandFormats?.[brand]) || dateCodeFormat;
  const rows: (string | number)[][] = [[...PICKING_SCAN_EXCEL_HEADERS]];
  let seq = 1;
  const emit = (wcl: string, p: PickingPackage, poNo: string | null | undefined, custPoNo: string | null | undefined) => {
    const canonical = p.scannedDateCode ?? p.dateCode;
    // Scan-truth anchor (2026-12-15 SZ2612-0152): when the backend recovered
    // the day-precision date from the lot (KOA-type brands), the date-code
    // columns show the YYWW derived FROM that exact date — the source
    // snapshot's canonical fallback contradicted the yyyymmdd column
    // (e.g. 2540 vs 20250723). No exact date → legacy canonical fallback
    // (old packages keep their behavior).
    const exactYyww = p.dateCodeExact ? dateCodeOfExact(p.dateCodeExact) : null;
    const anchor = exactYyww ?? canonical;
    const yyyymmdd = (p.dateCodeExact?.replaceAll("-", "")) || canonicalDateCodeToYyyymmdd(canonical) || "";
    const original = anchor ? (toBrandDateCodeDisplay(anchor, resolveFormat(p.partBrand), dateCodeFormat, dateCodeRender?.(p.dateCodeExact)) ?? anchor) : "";
    const cust = wcl ? input.custItemByWcl?.[wcl] : undefined;
    rows.push([
      seq++,
      order.orderNo,
      poNo ?? "",
      custPoNo ?? "",
      cust?.custItemNumber ?? "",
      wcl,
      cust?.moq ?? "",
      p.qty,
      yyyymmdd,
      original,
      p.scannedLotCode ?? p.lotCode ?? "",
      p.scannedCoo ?? p.coo ?? "",
      p.scannedCow ?? p.cow ?? "",
      p.scannedDrawingNo ?? p.drawingNo ?? "",
    ]);
  };
  // Per-item packages first (item-bound rows, legacy + item scans), then the
  // order-level scan record (unbound aggregate rows, 2026-11-19) — the flat
  // one-line-per-scan truth.
  for (const item of order.items ?? []) {
    if (item.status === "cancelled") continue;
    for (const p of item.packages ?? []) emit(item.wclItemNo ?? item.partNo, p, item.itemOrderNo, item.custPoNumber);
  }
  for (const p of order.orderScanRecord ?? []) {
    emit(p.scannedWclItemNo ?? p.scannedPartNo ?? "", p, p.itemOrderNo, p.itemCustPoNumber);
  }
  return rows;
}
