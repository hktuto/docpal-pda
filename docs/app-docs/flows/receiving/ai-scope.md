# Receiving — AI Scope and Remarks

## In scope

- Per-user sub-inventory scope on list + detail reads: when the caller has a
  scope set (`user_profiles`, managed via `GET`/`PUT /auth/me/profile` or
  `/admin/user-profiles`), the list keeps an order only when it has no items
  or any item in scope — exact `(org_id, sub_inventory_code)` pair, or a NULL
  `sub_inventory_code` item whose org is covered by the scope (NULL acts as
  every sub-inventory of its org; aggregates
  unchanged); the detail 404s when out of scope and filters the returned
  items the same way. Enforcement is server-side
  (`apps/backend/src/db/user-scope.ts`), composes with `allowedOrgIds` by
  AND, reads only — mutations unaffected (spec
  `docs/superpowers/specs/2026-09-11-user-subinventory-scope-design.md`).
- List receiving orders with a status filter
  (`pending` / `provisional_received` / `in_hand` / `clear`) and a pending
  picking-order count badge per order (computed server-side); the list is
  paged server-side (50 per page, Load more) with server-side search.
- Show receiving order detail as one nested read: supplier (+ PDA profile),
  invoices → items (part embedded), each item carrying its flat mismatch
  columns.
- Confirm arrival (flips the order toward `in_hand`, re-stamps each item's
  `sub_inventory_code` from the configured `receivingSubInventoryRules`
  org/po-pattern rules, and awaits the backend's scoped allocation
  recompute (`allocateForReceivingOrder`; failure leaves demand stale until
  the admin re-allocates)).
- Label scanning with **server-side parse/match**: the raw label goes to
  `POST /receiving-orders/:id/scan`; on a 409 `{message, candidates}`
  (`no_match` / `multiple_matches`) the review modal lets the operator pick
  a candidate and resend with an explicit `{partNo, qty}` (the raw rides
  along so label dedup still applies). Templates without a `wclItemNo`
  group derive it as `<brand>/<itemId>` when the order's supplier profile
  covers exactly one brand (e.g. ABLIC → `ABLIC/<mpn>`), and a scanned WCL
  item no that matches any item narrows the match pool to those items
  (part_no is not unique across WCL item numbers). ABLIC/SII YYYYMM month
  date codes decode to the week code anchored on the 15th
  (`date_code_encoding = 'yyyymm_midmonth'`, e.g. `202606` → `2526`; spec
  `docs/superpowers/specs/2026-10-27-scan-single-brand-wcl-item-no-derivation-design.md`).
- NCC 28-digit ITF labels parse as drawing(6) + lot(13) + qty(5) + serial(4).
  The lot is returned in 5–7–2 groups (`6030912801026` → `60309-0128010-26`),
  and its leading `YMMDD` is decoded to the ISO week date code by the backend
  and PDA `ncc_lot_ymmdd` decoders. The one-digit year resolves to the latest
  matching year not after the scan year. Fixed-width assertions prevent the
  28- and 32-digit templates from backtracking into each other; NCC_KTD parsing
  is preserved (spec `docs/superpowers/specs/2026-10-26-ncc-lot-date-code-design.md`).
  The drawing code is not the MPN, so when the normal part_no / wcl_item_no
  match finds nothing the scan resolves it via the externally-managed
  `wcl_part_drawno` table (`lookupPartsByDrawingNo` in
  `apps/backend/src/db/partDrawno.ts` — drawno exact match, then substring;
  NCC-brands orders only) and re-runs the item match with the resolved
  wcl_item_no / part_no; the same resolution powers `POST /scan/decode` (spec
  `docs/superpowers/specs/2026-11-03-ncc-drawno-part-lookup-design.md`).
- COPAL fixed-width reel labels (supplier 19915): the model may be followed by
  an optional numeric spec token and/or a `<n>K ohm(<resCode>)` resistance spec
  (lowercase `ohm` on newer reels); the `resCode` is appended to the itemId by
  the parsers because parts.part_no stores the resistance code
  (`SM-3 TW` + `104` → `SM-3TW 104`). The serial field's 5-digit `YMMDD` prefix
  is the lot code, decoded to the ISO week date code by the `ymmdd` encoding
  (same one-digit-year rule as NCC).
- Multi-item labels (e.g. a carton label whose items table lists several
  parts): the client parses the raw capture into one row per item
  (`extractMultiItemRows` in `utils/parseOcrScan.ts`) before posting; 2+
  rows opens the multi-item table modal (per-row part dropdown + qty, row
  remove, per-row ✓/✗ status) and applying loops one explicit
  `{partNo, qty}` scan per row (raw is not resent, so raw dedup never
  trips on the second row; succeeded rows are locked out of retries).
- Label dedup: the full scanned raw QR string is the key, recorded per order
  in `receiving_scan_labels`; a repeat of the same raw is rejected with
  `409 label_already_scanned` (KOA reels reuse segment-6 serial values across
  lots/parts, so serial-only keys false-rejected different labels — raw is
  written for every scan). Manual scans with no raw fall back to the
  part-scoped `serialNo` (partial unique index, `raw IS NULL` rows only).
  Scans carrying neither raw nor serial skip dedup.
- Scanner symbology whitelist: while the detail page is open, the hardware
  decoder is restricted to the supplier profile's `barcode_types` (when set),
  so other symbologies on multi-barcode labels don't decode at all; restored
  on page leave (`useSupplierSymbologyScope`, xcheng/Movfast + Honeywell devices).
- Customer receiving (CN warehouses; spec
  `docs/superpowers/specs/2026-10-16-customer-receiving-upload-design.md`) —
  a separate world from the standard receiving flow, with two intake paths:
  (a) PDA manual receiving 手動收貨 (spec
  `docs/superpowers/specs/2026-10-27-manual-receiving-pda-design.md`) — the
  operator stages order numbers + label-scan items on
  `apps/pda/pages/manual-receiving/index.vue` and commits via
  `POST /receiving-cn/manual-receipts`, which writes `receiving_orders_cn`
  (in_hand) + one invoice per order number + items + the CN put-away task in
  one tx; (b) admin PDF upload (phase 2) on
  `apps/admin/pages/receiving-cn/new.vue` → `POST /admin/receiving-cn/pdf`
  (one upload accepts multiple PDFs — all are kicked under one workflow's
  `pdfFiles`) —
  the backend forwards the file(s) to DocPal
  (`apps/backend/src/docpalWorkflow.ts` — one configured
  `DOCPAL_WORKFLOW_TOKEN` for all workflow/file calls, the real admin sent as
  the workflow creator) and tracks the workflow in `receiving_cn_workflows`
  (list `GET /admin/receiving-cn`, tracking page
  `apps/admin/pages/receiving-cn/index.vue`); (c) admin local Excel upload
  (specs `2026-11-08` + `2026-11-10` + `2026-11-17` + `2026-11-18` +
  `2026-11-24`) on the same page →
  `POST /admin/receiving-cn/excel` — the browser decodes the sheet
  (`apps/admin/utils/cnReceivingExcel.ts`) and posts the verified payload,
  no DocPal. Format-detected per sheet, and **every decode — clean or gated —
  lands on the mandatory step-2 verify/edit screen before anything is
  created** (the gate no longer auto-creates clean sheets, spec `2026-11-18`):
  a TE 收貨確認 sheet becomes one
  **pending** order + one invoice + items (`received_qty` 0) — the confirm →
  scan chain below runs unchanged; a truck-manifest 車單 sheet becomes **ONE order for
  the whole truck** — every INVOICE NO on its own `receiving_invoices_cn`
  row, numbered `[WH]-[truckRef](-seq)` from the sheet `Ref :` — created
  **arrived** (`in_hand` + arrival stamps, `received_qty = line_qty`, the
  sheet is the verification) with the `put_away_tasks_cn` task in the same
  tx: no confirm, no PDA receiving scan, straight to CN put-away; a KOA
  Packlist sheet (spec `2026-11-24`) becomes **ONE pending order for the
  whole file** — each Packlist value its own `receiving_invoices_cn` row
  (invoices[] wire shape of the manifest, `received_qty` 0), branded
  `nextCnBrandedNo` numbering (admin brand or the first item's parts-master
  brand) — and runs the confirm → scan chain like a TE sheet. Gate
  issues (ambiguous part key / invalid qty / anything else) ride the same
  step-2 screen as warning/error banners — the manifest
  variant of the editor hides the brand + single-編號 inputs and shows an
  editable INVOICE NO column per row (the invoice grouping). A status cron
  (`apps/backend/src/jobs/receivingCnSync.ts`, kill-switch
  `RECEIVING_CN_SYNC=off`) polls running workflows; on completion it pulls the
  `receiving_orders_cn` / `receiving_invoices_cn` /
  `receiving_invoice_items_cn` trio from the upstream DB (matched by
  `batch_no` = the CN 編號) and parks the workflow in **`verify`**. A
  definitive remote `not_found` fails immediately (completed workflows must
  have their remote order); pull-off/error retain the one-hour retry fallback.
  The admin list shows failed/cancelled pending rows with their real status
  and error, and Remove deletes only those terminal tracking rows via
  `DELETE /admin/receiving-cn/workflows/:id` (audit + `receiving_cn.updated`
  SSE; spec `2026-12-01-cn-workflow-fail-remove-design.md`). Admin confirm of
  the OCR'd order (`POST /admin/receiving-cn/orders/:batchNo/confirm`,
  `confirmCnOrder`) moves it to **`scanning`** + stamps `arrived_at` (NO
  `received_qty` fill, NO put-away task) via `startCnReceivingScanTx`. The order then waits for the
  PDA **receiving scan** task (收貨掃描; specs
  `docs/superpowers/specs/2026-11-01-cn-receiving-scan-design.md` +
  `docs/superpowers/specs/2026-11-04-cn-receiving-scan-grouping-design.md` +
  `docs/superpowers/specs/2026-12-01-cn-receiving-shared-scan-design.md`): home
  tile (gated by the same `receiving-cn` flow-step flag) →
  `apps/pda/pages/receiving-cn-scan/index.vue` (task list with progress,
  `useVisibleReload` on `/receiving-cn-scan-tasks`) →
  `apps/pda/pages/receiving-cn-scan/[id].vue` (hardware scanner + camera
  OCR, client-side template parse; the expected items render GROUPED by
  part alone via `apps/pda/utils/cnScanGroups.ts` —
  `buildCnScanGroups` — one row per part with summed scanned/ordered
  quantities, status badge, member PO numbers and the distinct batch values
  (dateCode/COO/COW) joined for display; header progress is the
  total scanned vs ordered quantity; an unassigned order is a shared pool for
  multiple PDAs. `applyDetail` ignores lower `scanRevision` snapshots, while SSE
  reloads keep operators current. Normal scans and 手動輸入 both submit a UUID
  `clientScanId`; uncertain network/5xx outcomes retry the exact frozen body.
  Group Flag/Reset and event removal open revision-captured reviews—another
  operator's newer work forces re-review). Scan matching is server-side
  (specs 2026-11-04/2026-11-05): `POST /receiving-cn/scan-tasks/:id/scan-aggregate`
  (`{clientScanId, source:scan|manual, itemId?, wclItemNo?, partNo?, qty,
  dateCode?, lotCode?, coo?, cow?, serialNo?, raw?}`) locks the receiving order
  (`cnScanConcurrency.ts`, `SELECT … FOR UPDATE`), rechecks scanning, then
  matches the task's open lines by normalized part key —
  the label's batch fields never filter candidates — and credits FIFO
  across lines (`po_no,
  po_line, id`; a partial credit leaves the line open with an accumulated
  `scan_qty`), and returns the full refreshed detail plus
  `lastScan {eventId, clientScanId, overQty}` for idempotent reconciliation and
  the over-received toast. Same request ID/hash returns without another credit;
  changed payload → `scan_request_conflict`; removed request →
  `scan_request_removed`. Exact raw + decoded serial is unique per order across
  PDAs (`label_already_scanned`); no-serial/manual repeats and different raw
  strings sharing a serial are allowed. 404 `no_matching_item` means no order
  line has the part; 409 `no_open_matching_item` means it is resolved/flagged.
  Other endpoints: `GET /receiving-cn/scan-tasks(/:id)` (one read-only
  `REPEATABLE READ` order/items/active-events snapshot), `POST
  /receiving-cn/scan-tasks/:id/scan-groups/flag|reset` (`itemIds` +
  `expectedRevision`, one locked group tx returning full detail), `POST
  /receiving-cn/scan-tasks/:id/scan-events/:eventId/remove`
  (`expectedRevision`; reverse one active event once), `POST
  /receiving-cn/scan-tasks/:id/finalize` (`expectedRevision` +
  optional `unresolvedAs:'short_ship'`; 409 `unresolved_items`) in
  `apps/backend/src/routes/receivingCn.ts` over
  `apps/backend/src/db/receivingCnScan.ts` (all `cnReceiving()`-gated).
  `scan_revision` increments once per state-changing mutation, not per line.
  `receiving_cn_scan_events` stores request ID/hash, source, serial, overQty,
  actor and FIFO takes; removal/reset tombstones events instead of deleting
  them, releases active serial dedup, and prevents an old retry/removal from
  reversing newer credit. Batch-field history is still not reconstructed.
  Admin reset shares the same order lock and keeps revisions monotonic; admin
  part/WCL/PO/lineQty edits while scanning → `order_scanning_edit_locked`,
  while non-structural edits bump revision + emit `receiving_cn.updated`.
  Scan state lives in new `receiving_invoice_items_cn` columns
  (`scan_status` NULL/ok/warning/error, `scan_qty`, `scan_reason`
  qty_mismatch/missing/damaged/wrong_part/other, `scan_note`,
  `scanned_by`/`scanned_at`); an over-scan (or a credit on a NULL
  `line_qty` line) is an automatic `warning`, user flags are `error`
  (mirrored into the pre-existing mismatch columns for the admin mismatch
  display), and the credited scan's batch fields **overwrite** the line's
  OCR values (the scanned label is the source of truth — spec
  2026-11-05). **Finalize is the receipt moment**: one tx sets
  `received_qty = min(scan_qty, line_qty)` on any non-error line with
  `scan_qty > 0` (NULL `line_qty` → `scan_qty`; whole-line flagged/untouched
  lines stay 0, while an error line with partial `flag_qty` preserves its
  scanned credit so scanned + shortfall = expected), stamps the order `in_hand`,
  and creates the `put_away_tasks_cn` task (`ON CONFLICT DO NOTHING`)
  only when ≥1 credited line exists; SSE `receiving_cn.scan_started` /
  `receiving_cn_scan.item_updated` / `receiving_cn.completed` /
  `receiving_cn.updated` (admin reset) on topics
  `/receiving-cn-scan-tasks` (+ `/admin/receiving-cn`, `/put-away-tasks`).
  The admin console shows the `scanning` status (list filter +
  `apps/admin/pages/receiving-cn/index.vue` / `[batchNo].vue`) and per-item
  scan outcomes (status, scanned vs line qty, reason, note). Warehouses on this
  flow (flow-config `cnReceiving`) do not use the standard receiving flow;
  CN stock only becomes allocatable after CN put-away completes (no dock
  ledger). Re-admitting a held-back (warning/error) item to stock is
  deliberately out of scope (admin-side correction flow).
- Report, edit, confirm, and cancel receiving item mismatches — **item-keyed**
  (every call addresses the receiving invoice item id; the mismatch is a set
  of flat columns on the item, no separate table, no status/reporter).
  Confirm writes a transition log; cancel clears the flag. The admin console
  lists open mismatches across orders (`GET /admin/receiving-mismatches`,
  `apps/admin/pages/issues/receiving.vue`) and confirms/cancels from there;
  admins can also report a mismatch themselves (Mark issue on the admin
  receiving detail) and remove a not-yet-worked issue item
  (`DELETE /admin/receiving-invoice-items/:id`, 409 `item_work_started`,
  `item_removed` log row against the order). Both admin detail pages render
  the order's `transaction_logs` audit trail
  (`GET /admin/receiving-orders/:id/logs`, server-paged/searchable/sortable
  via `?page=&pageSize=&q=&sort=&dir=`; item-typed rows carry
  partNo/poNo/poLine in `metadata`). The receiving page's audit section also
  renders a Put-away sub-table from the paged response's `putAway[]` — the
  order's PUT_AWAY ledger rows (item → qty → shelf/box → lot → actor) that
  the transition log doesn't cover.
- Show the order's picking section (nested orders with items, allocations,
  packages, and shipping boxes) on the detail's Picking tab — read-only info
  (status, required/scanned/boxed per item, allocated lots, boxes); all
  picking work (scan, box create/add/remove, undo scan) happens on the
  picking order pages, never here. Allocation lots carry `shelfWarning`
  (`shelves.warning`) — shown as a ⚠️ icon next to the shelf code when set.
  Allocation rows also carry `outdated` — the source date code ranks
  older than the flow-config `outdatedStockYears` threshold (default 2);
  lot date codes are canonical YYWW, and dock/receiving-item codes (stored
  in label format — the receiving enclave) are canonicalized before ranking —
  shown as a ⚠️ stock-age warning on the date/lot row; warning-only, no
  blocking (spec
  `docs/superpowers/specs/2026-10-20-allocation-outdated-stock-warning-design.md`,
  distinct from the supplier scan warnings in `outdated_scan_warnings`).
  The tab (and its fetch) is hidden when flow config
  `picking.allocation.allowDockStock=false` — put-away is then a hard gate
  and receiving is decoupled from picking.
- The admin console's receiving detail (`apps/admin/pages/receiving/[id].vue`)
  can confirm arrival itself (Confirm In-hand button while `pending` /
  `provisional_received`, same `confirm-arrival` endpoint), edit item batch
  details (date code / lot code / COO / COW / ctn no / drawing no via
  `PATCH /admin/receiving-invoice-items/:id` — drawing no persists in
  `additional_data.drawing_no`; per-row edit modal or
  multi-select batch edit where blank fields keep each item's current value
  and each field's Clear checkbox batch-clears that value;
  per-group header checkboxes select one invoice/group, and a Select-all
  toggle next to the group-by selector selects every visible invoice's items
  at once;
  `apps/admin/components/receiving/ItemEditModal.vue`), and download the
  shipper xlsx (`GET /admin/receiving-orders/:id/shipper`,
  `apps/backend/src/routes/admin/receivingShipper.ts`): receipts grouped
  by part, each group one merged block (one bottom-aligned
  `invoice_no ctn_no` item row per carton; live mode: one slot column
  per distinct picking order — all customers on the block's first row,
  all order refs on the second, each carton's allocation qty in its
  order's column on its own row, repeat same-order allocations summed;
  live slots also include internal-transfer reservations
  (`internal_transfer_allocations` — same loader as the detail tooltip:
  diverted slices slot under the picking order's number and merge with
  its direct slots, pure reservations slot under the transfer order's
  own number);
  finished mode overlays customers/refs/qtys on the block's last three
  rows)
  with per-block slots, per-group Total/Balance, and a group header cell
  showing the related-order allocated breakdown by source lot
  (`[shelf]-[date_code]/[qty]` entries, date_code omitted when NULL; Σ
  allocations of the part on the picking orders tracing back to this
  receiving order, SHELF STOCK only — receiving/dock sources are
  excluded, which also covers the own-order exclusion since those are
  already the block's slot columns; stock lots stay even when
  lot-traced to this batch; spec
  `docs/superpowers/specs/2026-09-16-admin-receiving-shipper-related-allocated-design.md`,
  stock-only scope + format refined by the split spec).
  The download always splits by receiving-office location (spec
  `docs/superpowers/specs/2026-09-21-shipper-split-by-location-design.md`),
  grouped by share group (spec
  `docs/superpowers/specs/2026-09-30-shipper-group-by-share-group-design.md`):
  one xlsx per section of the order's items — items whose
  `(org_id, sub_inventory_code)` is a `sub_inventory_share_members` member
  merge into one section keyed by the `share_group` string (mirroring
  allocate.ts, case-insensitive code match), the section keeping the lowest
  member pair for naming/ordering; ungrouped pairs and NULL
  `sub_inventory_code` each stay their own section. A zip of per-section
  files when the order spans more than one section, the plain xlsx
  otherwise; whole-order / package slots attribute by the picking order's
  pair, related rows by the source lot's own pair — both widened to
  share-group equivalence and falling back to the part's first section.
  The
  download is read-only; a separate Re-allocate button (`in_hand` only)
  awaits `POST /admin/receiving-orders/:id/reallocate` (same scoped core as
  confirm-arrival; 404 `receiving_order_not_found`, 409
  `order_not_in_hand`) to recompute the order's allocations first if stale;
  a Confirm-all-allocations button (no status gate) posts
  `POST /admin/receiving-orders/:id/confirm-picking-allocations`, which
  flips every related pending picking order (allocations sourced from this
  receiving order, whole-order or per invoice item) to `allocated` —
  per-order failures ride the response `failed` list, not an HTTP error;
  whole-order (no `ctn_no`) allocations close each group on a closing
  `(order-level)` block. Completed (`clear`) orders get
  `?mode=finished` instead — same layout, slots from actual
  `picking_packages` (direct + lot-traced via `inventory_lot_sources`).
- The item table's date-code column renders through the flow-config
  `dateCodeDisplayTemplate` (default `[date_code][coo]` → `3626cn`; spec
  `docs/superpowers/specs/2026-09-17-date-code-display-template-design.md`,
  formatter `apps/admin/utils/dateCodeDisplay.ts` via
  `composables/useDateCodeDisplay.ts`).
- The order NAME (PDA receiving list row title + detail app-header title,
  admin receiving
  list batch-no column + detail h1) renders the backend-computed `displayName`
  from the flow-config `receivingOrderNameTemplate` (default `[batch_no]`;
  placeholders `[batch_no]`/`[invoice_no]`/`[supplier_code]`/`[supplier_name]`/
  `[delivery_date]`/`[date_code]`, all-empty falls back to batch_no; spec
  `docs/superpowers/specs/2026-09-21-receiving-order-name-template-design.md`,
  backend formatter `apps/backend/src/receivingOrderName.ts`). Clients fall
  back to `batchNo` when `displayName` is absent (older backends).
- Admin receiving detail per-item actions (spec
  `docs/superpowers/specs/2026-09-15-admin-picking-item-actions-design.md`):
  a search icon on the part-no cell opens the part-search + allocate dialog
  (`apps/admin/components/receiving/PartSearchModal.vue`): the part's open
  **re-allocation form** (spec
  `docs/superpowers/specs/2026-10-12-admin-receiving-reallocate-form-design.md`):
  the dialog is a final-state form, not a per-row allocate. Each input is the
  **desired total this item should hold on that picking order** (0 releases it),
  and one "Confirm re-allocation" button posts the whole set to
  `POST /admin/receiving-orders/:id/items/:itemId/reallocate-demand`
  (`reallocateReceivingItemDemand` in `apps/backend/src/db/receivingReallocate.ts`).
  Releasing the shrinking rows before growing the others is what lets an admin
  raise a row the engine had already fully allocated — the per-item
  over-allocation guard can never be hit. All-or-nothing: any invalid row
  (work-locked, not open, over its own requirement) rejects the batch with
  per-row reasons. Rows are filtered to the `matched` flag — the allocation
  engine's location rule: the item's org plus the same sub-inventory or a
  share-group sibling — and rows whose order is open on a PDA are read-only
  and badged (`locked`/`workingByName` from `GET /admin/part-demand`). Inputs
  are never disabled; over-subscribing the pool or a row's own requirement
  warns inline. **The form moves stock, it does not withhold it**: manual pins
  survive the recompute but the engine hands any unplaced pool back out by
  priority, so to take qty from an order you must place it on another order in
  the same submit. A read-only related-stock table (`GET /admin/part-availability`
  stock only, likewise filtered to the `matched` rows) sits below it with the
  shared sort dropdown + combined `shelf - date code - coo - cow` column
  (`apps/admin/utils/partStock.ts`);
  `GET /receiving-orders/:id` embeds each item's `orgId`/`subInventoryCode`
  and `allocations` (qty, manual flag, picking order no/status), rendered in
  the allocated-qty cell (shared `apps/admin/components/allocations/`
  `ReceivingAllocationRow`, blue dot) with a per-allocation (x) →
  `DELETE /admin/picking-orders/:id/items/:itemId/allocations/:allocationId`;
  a hover tooltip on each row shows the target picking order (link to the
  admin picking-order detail), its status and the allocated qty.
- Admin receiving-order status override (spec
  `docs/superpowers/specs/2026-09-22-admin-receiving-status-override-design.md`):
  `PATCH /admin/receiving-orders/:id/status` (`overrideReceivingOrderStatus`
  in `apps/backend/src/db/receiving.ts`) — any of
  pending/provisional_received/in_hand/clear, no transition guards; a status
  stamp ONLY (received qty, dock ledger rows, allocations, and put-away
  tasks are never touched); `arrived_at`/`arrived_by` are stamped when
  entering `in_hand`, cleared when moving back below it, preserved on
  `in_hand → clear`; same-status no-op; audit transition log
  (`metadata.override`) + `receiving_order.upserted` SSE + a synchronous scoped
  recompute (`allocateForReceivingOrder`) on change. UI: "Override status" on the admin receiving
  detail and a batch "Override status (n)" over the multi-selectable admin
  receiving list, both via the shared
  `apps/admin/components/receiving/StatusOverrideModal.vue` (reopen/backward
  warnings); `flow.overrideReceivingOrderStatus` /
  `overrideReceivingOrdersStatus` (per-id loop, `failed` aggregation) in
  `apps/admin/utils/flowApi.ts`.

## Out of scope

- ASN (advance shipping notice) import.
- Supplier label printing.
- Integration with carrier tracking.
- Quality inspection hold statuses.
- Client-side scan candidate search (`getScanCandidates` /
  `/scan-candidates`) — removed; matching is server-side now.

## Key files

- `pages/receiving/index.vue` — list page (compact rows, sticky status
  filter + search, picking badge; server-side paging — 50-row pages with
  Load more, refresh button, debounced server-side search).
- `pages/receiving/[id].vue` — detail page (items + picking tabs; title,
  status badge, supplier/date-code info rows and the Confirm arrived / Put
  away remaining actions are registered into the app header via
  `composables/usePageHeader.ts`; scan entry points).
- `components/receiving/ReceivingItemsTab.vue` — items sub-view: compact
  per-row-expand rows grouped by carton number (`ctnNo`, trailing "no
  carton" group; flat when no carton numbers exist), mismatch actions
  inside the expanded row.
- `components/receiving/ReceivingPickingTab.vue` — read-only picking
  sub-view (linked orders, allocations, boxes, packages).
- `components/receiving/ReceivingScanReviewModal.vue` — candidate review
  dialog for scan 409s.
- `components/receiving/ReceivingScanMultiItemModal.vue` — multi-item label
  review table (row per parsed item, editable part/qty, per-row apply
  status).
- `composables/useReceivingScan.ts` — scan submission, multi-item pre-check,
  409 → review flow, and the per-row `applyRows` loop.
- `components/ReportIssueModal.vue` + `utils/mismatch.ts`
  (`validateMismatchInputs`) — mismatch dialog and its pure validation.
- `services/adapters/backendWarehouse.ts` — receiving + mismatch methods.
- `apps/backend/src/routes/receiving.ts` + `apps/backend/src/db/receiving.ts` —
  `GET /receiving-orders?status=`, `GET /receiving-orders/:id` (+`/picking`),
  `POST .../confirm-arrival`, `POST .../scan` (with serial dedup), and the
  item-keyed mismatch CRUD: `GET|POST|PATCH
  /receiving-invoice-items/:id/mismatch`, `POST .../mismatch/confirm|cancel`.
- Upstream receiving-order sync is performed by an **external service** that
  writes `receiving_orders`/`receiving_invoices`/`receiving_invoice_items`
  directly (there is no in-repo ingest module; the retired `PUT
  /receiving-orders/:batchNo` route and ElectricSQL consumer are gone — see
  AGENTS.md "Upstream sync").
- `apps/backend/src/db/allocate.ts` — manual-only allocation: confirm-arrival
  and the admin Re-allocate buttons run the scoped recompute; `allocateAll` is
  dev/test-only (`POST /dev/allocate`).
- `apps/backend/src/routes/admin/receivingCn.ts` +
  `apps/backend/src/db/receivingCn.ts` + `apps/backend/src/docpalWorkflow.ts`
  + `apps/backend/src/jobs/receivingCnSync.ts` — CN customer receiving
  upload: tracking list/detail, PDF upload → DocPal workflow kick (batch_no
  `TE-yyyymmdd-seq`), status cron + finalize, and the local Excel create
  `POST /admin/receiving-cn/excel` (`createCnExcelUploads` — one tx,
  all-or-nothing: confirmation files → pending orders on the scan chain;
  `mode: "manifest"` files → one arrived order per truck, N invoices,
  `put_away_tasks_cn` in the same tx, `nextCnTruckNo` numbering;
  `mode: "packlist"` files (KOA) → one pending order, N Packlist invoices,
  `nextCnBrandedNo` numbering, no put-away task); schema
  `apps/backend/src/db/schema/receivingCn.ts`.
- `apps/admin/pages/receiving-cn/index.vue` +
  `apps/admin/pages/receiving-cn/new.vue` +
  `apps/admin/utils/cnReceivingExcel.ts` +
  `apps/admin/components/receiving-cn/ReceivingCnPartNoSelect.vue` — admin CN
  tracking list and the local-decoding upload page (per-sheet format
  detection: confirmation sheets, truck manifests and KOA Packlists all
  build drafts and ride the same verify/edit wizard with inline cell
  editing — each item carries a 1-based `index` = its excel row order; a
  manifest is ONE whole-truck draft, and its editor variant hides the brand
  + single-編號 inputs for an editable per-row INVOICE NO column; a KOA
  packlist draft shows the same per-row Packlist column but keeps the brand
  input (its order number is branded).
- `apps/pda/pages/receiving-cn-scan/index.vue` +
  `apps/pda/pages/receiving-cn-scan/[id].vue` +
  `apps/pda/utils/cnScanGroups.ts` (+ `utils/cnReceivingScan.ts` —
  shared part-key normalization only) — PDA 收貨掃描 receiving scan task
  (PDF path): task list with progress, scan detail grouped by
  part (server-side aggregate scan matching, group flag/reset,
  finalize).
- `apps/backend/src/db/receivingCnScan.ts` — CN receiving scan domain
  module (`startCnReceivingScanTx`, server-side aggregate scan matching
  (`scanCnTaskAggregate`, FIFO credit across lines), per-item flag/reset,
  finalize tx); routes in `apps/backend/src/routes/receivingCn.ts`.

## Known limitations

- Demo-only data; no real supplier integration.
- Mismatch resolution rules are simplified (flat columns; confirm/cancel
  only — no approval chain).
- Allocation runs are best-effort: a failure never rolls back the committed
  write.
- The admin shipper xlsx embeds an order-link QR (`warehouse://receiving/<id>`);
  scanning it on the PDA opens this order (global `useOrderScanNav` in
  `app.vue`). It must be scanned from a page without a symbology whitelist
  (home / receiving list) — this page restricts the decoder to the supplier's
  barcode types, which may exclude QR.

## Related specs/plans

- `docs/backend/api-design.md` §Receiving
- `docs/superpowers/specs/2026-07-01-receiving-list-picking-order-count-design.md`
- `docs/superpowers/specs/2026-07-03-receiving-mismatch-design.md`
- `docs/superpowers/specs/2026-07-27-admin-issue-handling-design.md`
- `docs/superpowers/specs/2026-07-27-admin-item-removal-and-audit-logs-design.md`
- `docs/superpowers/specs/2026-09-02-receiving-subinventory-rules-design.md`
- `docs/superpowers/specs/2026-09-14-admin-receiving-shipper-download-design.md`
- `docs/superpowers/specs/2026-09-30-shipper-group-by-share-group-design.md`
- `docs/superpowers/specs/2026-09-11-user-subinventory-scope-design.md`
- `docs/superpowers/specs/2026-09-22-admin-receiving-status-override-design.md`
- `docs/superpowers/specs/2026-10-02-excel-order-barcode-scan-to-open-design.md`
- `docs/superpowers/specs/2026-10-16-customer-receiving-upload-design.md`
- `docs/superpowers/specs/2026-10-27-manual-receiving-pda-design.md`
- `docs/superpowers/specs/2026-11-01-cn-receiving-scan-design.md`
- `docs/superpowers/specs/2026-11-04-cn-receiving-scan-grouping-design.md`
