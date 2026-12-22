// Server-side column sort params for the internal-transfer detail page's
// item table. The DB collation and a JS localeCompare can disagree on
// ordering, so the column sort rides on the detail fetch (?sort=&dir=,
// same pattern as the picking-list ?sort= override) — no client-side
// comparison anymore. Nested cells (allocations) and the actions column
// are never sortable.
/** Sortable item-table column ids — must match the backend whitelist
 *  (TRANSFER_ITEM_SORT_KEYS, apps/backend/src/db/internalTransfer.ts). */
export const TRANSFER_ITEM_SORT_KEYS = [
  "lineNumber",
  "partNo",
  "wclItemNo",
  "qty",
  "pickedQty",
  "allocatedQty",
  "status",
  "poNo",
] as const;

export type TransferItemSortKey = (typeof TRANSFER_ITEM_SORT_KEYS)[number];
export type TransferSortDir = "asc" | "desc";

/** allocations / actions are nested-cell or button columns — never sortable. */
export function isTransferSortableKey(key: string): key is TransferItemSortKey {
  return (TRANSFER_ITEM_SORT_KEYS as readonly string[]).includes(key);
}

/**
 * Click cycle on one header: default (payload order) → asc → desc → default.
 */
export function nextTransferSortDir(current: TransferSortDir | null): TransferSortDir | null {
  if (current === null) return "asc";
  if (current === "asc") return "desc";
  return null;
}

/**
 * Query string for getInternalTransferOrder ("" when unsorted — the
 * payload default). dir only rides along with a sort key.
 */
export function internalTransferSortQuery(
  key: TransferItemSortKey | null,
  dir: TransferSortDir
): string {
  if (!key || !isTransferSortableKey(key)) return "";
  const p = new URLSearchParams({ sort: key, dir });
  return `?${p.toString()}`;
}
