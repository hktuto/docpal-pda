# SZ picking per-line display + picking-list order/date-code options — design

- Date: 2026-12-03
- Status: implemented
- SZ user requests (3): PDA picking 不合拼 parts (admin default order); admin
  picking-list download 不合拼 + admin default order; a download option for
  date-code 同行 vs 分行 rows. SZ only — every change is config-gated, other
  warehouses keep today's behavior.

## Background (current behavior)

- **PDA picking detail** (`PickingItemsSection`): rows merge same-part order
  lines by default (`mergeByPart` session toggle, default ON). Unmerged mode
  already exists (one row per order line, in the backend's item order =
  `ORDER BY pi.part_no, pi.created_date, pi.id` — the same order the admin
  detail flat view shows).
- **PDA picking scan page** (`PickingUnifiedItems`): always groups by part,
  no toggle. Aggregate scan-record mode (SZ runs the default `aggregate`):
  order-level reel records are attached display-only to the part's first
  line (`displayItems` in unified/[id].vue).
- **Admin picking-list download**: the SZ warehouse-scoped renderer
  (`render/sz.ts`) already prints one product row per order line (不合拼),
  but orders rows by `pi.created_date, pi.id` (line entry order) — NOT the
  admin detail order (part no). Allocations merge by location + date code +
  COO, so different date codes are already separate rows (分行).
- **Admin detail flat view** order = `getPickingOrderDetail` item order =
  part_no ASC. This is the "admin default order" the user asked to match.

## Decisions (user-confirmed)

1. "Admin default order" = the admin detail flat view's current order
   (item no / part_no alphabetical). PDA unmerged rows already match; the
   SZ download switches to the same order.
2. 同行 date-code mode = the WHOLE line collapses into one row: all
   locations / date codes / lot codes joined into that single row.
3. PDA: default 不合拼 on SZ but keep the merge toggle (user switchable).

## Design

### Flow config (per warehouse — SZ flips these, others stay default)

```jsonc
{
  "pdaViewConfig": {
    "pickingDetail": { "mergeByPart": false }   // NEW optional boolean, default true
  },
  "pickingList": {                               // NEW top-level key
    "itemOrder": "partNo",        // "line" (default, current) | "partNo" (admin detail order)
    "dateCodeLayoutOption": true  // admin shows the 同行/分行 picker at download (default false)
  }
}
```

- `pdaViewConfig.pickingDetail.mergeByPart` drives BOTH PDA picking views:
  the detail page's merge toggle default and the scan page's initial
  grouping (the scan page also gets a session toggle; guided mode stays
  part-stepped).
- `pickingList.itemOrder` reorders the picking-list document items for the
  download (both xlsx and PNG print); `line` keeps today's created-date
  order, `partNo` matches the admin flat view (`part_no, created_date, id`).
- `pickingList.dateCodeLayoutOption` only shows the admin picker; the
  layout itself is chosen per download.

### Picking-list document + renderers

- `PickingListDocument` gains an optional rendering option
  `dateCodeLayout?: "per-row" | "same-row"` (stamped by the route from the
  `?dateCodes=` query param, default `per-row`; invalid values → 400). It is
  NOT semantic data — data assembly is unchanged by it.
- `?dateCodes=same-row` + SZ renderer: one row per order line — the line's
  allocations collapse into that row, each allocation column carrying an
  element-aligned ", "-joined list (Source: `Shelf` / `Receiving {batch}` /
  trailing `UNALLOCATED (n)`; Location: `shelf / box` or `(dock)`;
  Date Code / Lot Code / COO-COW joined likewise). `per-row` keeps the
  current one-row-per-allocation layout (default, HK unchanged — the
  default renderer ignores the option).
- The admin PNG print (`documentPrintPicking.buildSzRows`) mirrors the same
  branch so print == xlsx.

### PDA

- `PdaDetailViewConfig.mergeByPart?: boolean` (default true) added to the
  backend config, the PDA view-config mirror and the admin mirror.
- `PickingItemsSection`: the toggle's initial state follows the config
  (`null` = follow config until the user toggles, so an async /config load
  still wins).
- `PickingUnifiedItems`: `mergeByPart` prop (default true). Unmerged = one
  row per order line. Order-level aggregate records are distributed
  display-only across the part's lines by remaining demand (water-fill:
  each record attaches whole to the first line with remaining need, its
  excess continues to the next line), so per-line scanned counters read
  naturally without changing any crediting/finish math (completion stays
  part-level). A footer toggle switches merged/unmerged per session,
  initialized from the config.

### Admin UI

- `picking-orders/[id]`: when `pickingList.dateCodeLayoutOption` is on, a
  分行/同行 selector sits next to "Download picking list"; both the xlsx
  fetch and the PNG print document fetch pass `?dateCodes=`.
- `flow-config.vue`: new "Picking list" section (item order select +
  date-code option checkbox).
- `pda-view-config.vue`: checkbox for the picking-detail merge default.
  Both editors merge over the stored flow-config row (existing convention).

## Out of scope

- Guided pick view stays part-stepped (its steps are per part + shelf).
- The default (HK) picking-list renderer ignores `dateCodeLayout`.
- The picking scan Excel (`picking-scan-*.xlsx`) is untouched.

## Follow-up 2026-12-21 — sort pass-through (follow the page's current sort)

Owner report (remote SZ): the page shows an order but the excel / PNG print
came out different. Source of the "page order": the admin detail items
table is a TanStack client-sorted table — its default order is the backend
payload's `part_no, created_date, id` (= `itemOrder: "partNo"` on SZ, so
the config-driven export already matched when nobody clicked a header),
but a user-clicked column sort is client-side only (persisted per browser
in localStorage) and the export never saw it.

Fix: the current column sort rides the export calls.

- Backend: both picking-list endpoints accept `?sort=<key>&dir=asc|desc`
  (whitelist `partNo | custPartNo | line | qty | allocatedQty | pickedQty`
  — the sortable columns whose values are exported; unknown → 400, an
  orphan `dir` without `sort` → 400 too). `loadPickingListDocument` gains a
  `sort` option that replaces the itemOrder-derived ORDER BY entirely
  (ties break `part_no, created_date, id`; DB collation applies to text
  keys — the same convention as the `itemOrder=partNo` branch).
  Merge-by-part grouping and the per-line/allocation merge semantics are
  untouched — the sort applies to the item query, groups follow first-seen
  order.
- Admin: `OrderDetailView` / `PickingFinishedView` expose the items
  table's current first sort entry (`itemsSorting`); `[id].vue` passes it
  to both the xlsx fetch and the PNG print document fetch through
  `utils/pickingListExport.ts` (whitelist mirror + query builder). Columns
  that are display-derived on the page (status, allocation/package counts,
  transfer) are never sent — the export keeps the config default then.

Caveat: a *clicked* text-column sort on the page is TanStack's JS
comparison, while the export sorts in DB collation — punctuation edge
cases (KOA+ vs KOA/) may still differ; the default (unclicked) order
matches exactly.
