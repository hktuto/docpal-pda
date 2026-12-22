// Client-side column sorting for the internal-transfer detail page's item
// table. The detail payload arrives fully ordered from the backend
// (line_number NULLS LAST, part_no), so sorting is a pure client transform
// over the loaded rows — no backend change, no extra fetch.
// Nested cells (allocations) and the actions column are never sortable.
import type { InternalTransferItemRow } from "~/utils/flowApi";

export type TransferItemSortKey =
  | "lineNumber"
  | "partNo"
  | "wclItemNo"
  | "qty"
  | "pickedQty"
  | "allocatedQty"
  | "status"
  | "poNo";

export type TransferSortDir = "asc" | "desc";

/** Header keys that show the sort affordance, in table order. */
export const TRANSFER_SORTABLE_KEYS: readonly TransferItemSortKey[] = [
  "lineNumber",
  "partNo",
  "wclItemNo",
  "qty",
  "pickedQty",
  "allocatedQty",
  "status",
  "poNo",
];

/** allocations / actions are nested-cell or button columns — never sortable. */
export function isTransferSortableKey(key: string): key is TransferItemSortKey {
  return (TRANSFER_SORTABLE_KEYS as readonly string[]).includes(key);
}

const NUMERIC_KEYS: ReadonlySet<TransferItemSortKey> = new Set(["lineNumber", "qty", "pickedQty", "allocatedQty"]);

function isEmpty(value: unknown): boolean {
  return value === null || value === undefined || value === "";
}

/**
 * Click cycle on one header: null (payload order) → asc → desc → null.
 */
export function nextTransferSortDir(current: TransferSortDir | null): TransferSortDir | null {
  if (current === null) return "asc";
  if (current === "asc") return "desc";
  return null;
}

/**
 * Sort a copy of the item rows by one column. null key (or an unknown key)
 * returns the input order untouched — the payload's original order.
 * Numbers compare numerically, text locale-aware (case-insensitive);
 * empty values (null / "") always sort last, mirroring the backend's
 * NULLS LAST, in both directions.
 */
export function sortInternalTransferItems(
  items: InternalTransferItemRow[],
  key: TransferItemSortKey | null,
  dir: TransferSortDir
): InternalTransferItemRow[] {
  if (!key || !isTransferSortableKey(key)) return items;
  const dirMul = dir === "desc" ? -1 : 1;
  const numeric = NUMERIC_KEYS.has(key);
  return [...items].sort((a, b) => {
    const av = a[key] as unknown;
    const bv = b[key] as unknown;
    const aEmpty = isEmpty(av);
    const bEmpty = isEmpty(bv);
    if (aEmpty || bEmpty) return aEmpty === bEmpty ? 0 : aEmpty ? 1 : -1;
    if (numeric) return (Number(av) - Number(bv)) * dirMul;
    return String(av).localeCompare(String(bv), undefined, { sensitivity: "base", numeric: true }) * dirMul;
  });
}
