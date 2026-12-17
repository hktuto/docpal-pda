import type { PartAvailabilityStockRow } from "~/utils/flowApi";
import {
  toBrandDateCodeDisplay,
  toCanonicalDateCode,
  type BrandDateCodeFormat,
  type DateCodeFormat,
  type DateCodeRender,
} from "~/utils/dateCode";

// Stock-lot table helpers shared by the picking/receiving part-availability
// modals: client-side sorting and the combined location column (spec
// docs/superpowers/specs/2026-10-06-admin-availability-dialog-improvements-design.md).

export type StockSortKey = "date-code" | "available-qty" | "shelf";

export const STOCK_SORT_OPTIONS: { value: StockSortKey; labelKey: string }[] = [
  { value: "date-code", labelKey: "admin.pages.pickingOrders.availabilitySortDateCode" },
  { value: "available-qty", labelKey: "admin.pages.pickingOrders.availabilitySortAvailableQty" },
  { value: "shelf", labelKey: "admin.pages.pickingOrders.availabilitySortShelf" },
];

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function sortStockRows(rows: PartAvailabilityStockRow[], key: StockSortKey): PartAvailabilityStockRow[] {
  const sorted = [...rows];
  const shelf = (r: PartAvailabilityStockRow) => (r.shelfDisplayName ?? r.shelfCode ?? "").toLowerCase();
  const byDateCode = (a: PartAvailabilityStockRow, b: PartAvailabilityStockRow) => {
    // Canonical YYWW strings are fixed-width and lexicographic order IS
    // chronological (year-first) — plain string compare is correct.
    if (!a.dateCode) return b.dateCode ? 1 : 0;
    if (!b.dateCode) return -1;
    return cmpStr(a.dateCode, b.dateCode);
  };
  if (key === "available-qty") {
    sorted.sort((a, b) => b.availableQty - a.availableQty || byDateCode(a, b));
  } else if (key === "shelf") {
    sorted.sort((a, b) => cmpStr(shelf(a), shelf(b)) || byDateCode(a, b));
  } else {
    // date-code (default): ascending, empty last; ties by available desc.
    sorted.sort((a, b) => byDateCode(a, b) || b.availableQty - a.availableQty);
  }
  return sorted;
}

// Combined `shelf - date code - coo - cow` cell ("—" when all parts empty).
// Lot date codes are canonical YYWW and render in the row brand's display
// format (per-brand override, spec 2026-11-24) — sorting (sortStockRows
// above) stays on the canonical value. When the brand format differs from
// the warehouse default, the display carries the default-format render in
// parentheses (2026-12-18 owner rule 1).
/** Per-brand display of a dock-stock (receiving-source) row's date code.
 *  Receiving-item date codes are enclave/label format — canonicalize through
 *  the warehouse dateCodeFormat before the display conversion (unlike stock
 *  lots, which are already canonical YYWW). */
export function formatDockDateCode(
  r: { dateCode: string | null; brand?: string | null },
  formatFor: (brand?: string | null) => BrandDateCodeFormat,
  warehouseFormat: DateCodeFormat,
  dateCodeRender?: (exactDate?: string | null) => DateCodeRender
): string | null {
  return toBrandDateCodeDisplay(
    toCanonicalDateCode(r.dateCode, warehouseFormat),
    formatFor(r.brand),
    warehouseFormat,
    dateCodeRender?.()
  );
}

export function formatStockLocation(
  r: PartAvailabilityStockRow,
  resolveFormat: (brand?: string | null) => BrandDateCodeFormat,
  warehouseFormat: BrandDateCodeFormat,
  dateCodeRender?: (exactDate?: string | null) => DateCodeRender
): string {
  const parts = [
    r.shelfDisplayName ?? r.shelfCode,
    toBrandDateCodeDisplay(r.dateCode, resolveFormat(r.brand), warehouseFormat, dateCodeRender?.(r.dateCodeExact)) ?? "",
    r.coo,
    r.cow,
  ].filter((p): p is string => !!p);
  return parts.length > 0 ? parts.join(" - ") : "—";
}
