// Picking-list export query helpers (owner request 2026-12-21): the admin
// detail page's 下載揀貨清單 (xlsx) and 列印 (PNG document JSON) must follow
// the items table's current column sort. The TanStack sorting state rides
// ?sort=&dir= alongside ?dateCodes=; the backend falls back to the flow
// config pickingList.itemOrder default when the params are absent.

/** Sort keys the backend whitelist accepts (routes/admin/pickingList.ts).
 *  Display-derived columns — status, allocation/package counts, transfer —
 *  stay client-side and are never sent. */
export const PICKING_LIST_EXPORT_SORTS = new Set([
  "partNo",
  "custPartNo",
  "line",
  "qty",
  "allocatedQty",
  "pickedQty",
]);

export interface PickingListExportSort {
  id: string;
  desc: boolean;
}

export interface PickingListExportParams {
  dateCodes: "per-row" | "same-row";
  sort?: string;
  dir?: "asc" | "desc";
}

/** Query params for getPickingListDocument (utils/flowApi.ts). */
export function pickingListExportParams(
  dateCodeLayout: "per-row" | "same-row",
  itemsSorting?: PickingListExportSort | null
): PickingListExportParams {
  return {
    dateCodes: dateCodeLayout,
    sort: itemsSorting && PICKING_LIST_EXPORT_SORTS.has(itemsSorting.id) ? itemsSorting.id : undefined,
    dir: itemsSorting?.desc ? "desc" : "asc",
  };
}

/** Query string for the xlsx fetch URL ("" when nothing to send). */
export function pickingListExportQuery(
  dateCodeLayout: "per-row" | "same-row",
  itemsSorting?: PickingListExportSort | null
): string {
  const { dateCodes, sort, dir } = pickingListExportParams(dateCodeLayout, itemsSorting);
  const p = new URLSearchParams();
  if (dateCodes === "same-row") p.set("dateCodes", "same-row");
  if (sort) {
    p.set("sort", sort);
    p.set("dir", dir ?? "asc");
  }
  const qs = p.toString();
  return qs ? `?${qs}` : "";
}
