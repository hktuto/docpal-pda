# Picking — AI Scope and Remarks

## In scope

- Per-user sub-inventory scope on list + detail reads: when the caller has a
  scope set (`user_profiles`, managed via `GET`/`PUT /auth/me/profile` or
  `/admin/user-profiles`), the list/detail are filtered by a predicate on the
  order's `(org_id, sub_inventory_code)` pair (NULL sub-inventory acts as
  every sub-inventory of its org — visible when the scope covers any
  sub-inventory of that org; out-of-scope detail = 404). Enforcement is server-side
  (`apps/backend/src/db/user-scope.ts`), composes with `allowedOrgIds` by
  AND, reads only — mutations, allocation and SSE events unaffected (spec
  `docs/superpowers/specs/2026-09-11-user-subinventory-scope-design.md`).
  The predicate splits by `picking_order_type`
  (`pickingOrderOrgFilter` in `apps/backend/src/db/picking.ts`): only
  `invoice` orders get the allowedOrgIds + exact-pair scope filter; `tn`
  (transfer) orders are org-aware (spec
  `docs/superpowers/specs/2026-10-27-picking-tn-org-aware-visibility-design.md`)
  — visible when the caller's scope covers ANY sub-inventory of the ORDER's
  org (transfers belong to the org, not to one store; NULL-org transfers stay
  visible to every scoped caller), or ANY sub-inventory of org 143 (NCI keeps
  a global view of all transfers); unscoped callers see all transfers. Orders
  with NULL type (freshly synced, no type yet) are always visible.
- Optional task assignee (spec
  `docs/superpowers/specs/2026-11-01-task-assignee-design.md`):
  `picking_orders.assignee` (nullable username, no FK) additionally filters
  the picking list + detail — NULL = visible to all, set = only that username
  (detail 404s for others; reads only, mutations unaffected). Admin-managed
  via `GET`/`PATCH /admin/task-assignment`; the PDA list badges
  assigned-to-me rows (`useAssignedToMe`).
- Order statuses `allocated` and `skip` (spec
  `docs/superpowers/specs/2026-09-22-picking-allocated-skip-status-design.md`):
  the full lifecycle is `pending → allocated → picking → picking_finished →
  shipped` (the old single `finished` status was split
  by spec
  `docs/superpowers/specs/2026-10-22-picking-status-split-design.md` —
  `picking_finished` = operator Finish; `measuring_finished` was retired
  2026-11-21, migration 0076 flipped remaining rows to `picking_finished`)
  with `issue`/`skip`/`cancelled` as side states (`cancelled` is written by
  the cancel-invoice ingest cron — spec
  `docs/superpowers/specs/2026-11-07-cancel-invoice-putback-design.md`). `allocated` = an admin confirmed the
  order's current allocations via the status override — the allocation engine
  NEVER wipes/rebuilds the order's rows again (it is not in `loadDemands` at
  all; the wipe sets derive from the demands, so both cores leave it
  untouched). Partial allocations may be locked as-is; the repair path for a
  stale lock is admin Re-allocate (`allocateForPickingOrder` accepts
  `allocated` and force-includes the order as a demand). `skip` = never
  allocatable, reference-only; entering it releases all allocations, and the
  admin override back to `pending` (with reason) re-enters allocation. The
  PDA picking list defaults to `allocated`/`picking` (client-side default
  filter in `pages/picking/index.vue` — the finished statuses are reachable
  by ticking them in the filter modal; pending/skip/issue/shipped stay
  admin-only). An
  `allocated` order is fully workable on the PDA: work
  lock acquires, barcode lookup includes it, issue reporting
  is allowed, and the first pick scan moves it to `picking`.
- List picking orders with a status filter and text search (both
  server-side, paged 50 at a time via the shared AppListPage load-more
  footer — `load(reset)`/`refresh()` in `pages/picking/index.vue`, same
  pattern as the receiving list); multi-select batch issue reporting.
- Show picking order detail as one nested read: order (incl. issue fields),
  items → allocations (with lot or receiving-area
  source) and packages. Since pack-at-verify there is no boxing on this page
  (no Boxes section, no box endpoints) — boxing lives in the
  [Pack](../pack/ai-scope.md) flow; the boxes field on the detail DTO is
  read-only and ignored here.
- Internal-transfer-sourced allocations (spec
  `docs/superpowers/specs/2026-11-21-transfer-allocation-source-display-design.md`,
  `2026-11-23-transfer-promise-direct-pick-design.md`):
  a promise on a confirmed transfer item
  (`allocations.internal_transfer_item_id`) surfaces as
  `transfer: { orderId, orderNo, status, shelves, shelfCodes, dateCodes }` — the
  PDA planned section renders "Internal transfer <order_no>" plus the source
  shelves (collapsed chip `IT <orderNo> <shelf>`), the admin tooltip links to
  the transfer order. The scan consumes the promise DIRECTLY from the
  transfer's from-side lot allocations (date/lot-code label match, FIFO) and
  records the qty as picked on the transfer item — the operator fetches the
  goods from the named shelf without finishing the transfer first; the
  transfer finish never materializes diverted qty. Dock-sourced promises (no
  from-side lots) still 409 `transfer_source_pending` naming the transfer
  order, and the reel FIFO falls through a promise it cannot divert so real
  sources still scan. Removing a diverted package restores the transfer's
  reservation and promise. **Adoption (spec
  `docs/superpowers/specs/2026-11-30-transfer-promise-adopt-picked-packages-design.md`):
  when the transfer's OWN picking already consumed the reservation (its
  unshelved `internal_transfer_packages` row exists), the promise scan adopts
  those packages — whole-package takes flip the row's picking_package_id,
  partial takes split it (the remainder still arrives/shelves at finish); the
  transfer item's packaged-qty cap is checked over the final state, so a
  promise that cannot be covered reports `transfer_source_pending` instead of
  a misleading qty error. Removing an adopted package returns the goods to
  the transfer's reservation (pending-pick) state, same as a divert reversal.
- Shelf warnings: an allocation lot carries `shelfWarning` (`shelves.warning`
  of the lot's shelf — admin-editable free text, e.g. outdated-stock shelves;
  spec `docs/superpowers/specs/2026-09-17-shelf-warning-design.md`). Display
  metadata only — the allocator is unaware of it and still picks the shelf.
  Surfaces: ⚠️ icon next to the shelf code on the web detail
  (`PickingItemsSection.vue`), the ⚠️ on the unified page's planned-allocations
  shelf code (`PickingUnifiedItems.vue`, rendered from
  `allocation.lot.shelfWarning`), and the admin picking-order detail allocation cell +
  tooltip row.
- Allocation outdated-stock warning (spec
  `docs/superpowers/specs/2026-10-20-allocation-outdated-stock-warning-design.md`):
  each allocation row carries `outdated: boolean` — the source's date
  code (canonical YYWW lot date code, or the dock invoice-item date code for
  receiving-area sources — label format, canonicalized before ranking)
  is valid and ranks older than the flow-config `outdatedStockYears`
  threshold (default 2, the stock-search outdated-count key). Warning-only —
  no scan hook, no allocation/pick change, no finish blocking. Surfaces: ⚠️
  stock-age warning on the date/lot row of `PickingUnifiedItems.vue` +
  `PickingItemsSection.vue` (OR-merged across client-side lot merging), list
  `hasOutdatedAllocations` → warn-text chip in `pages/picking/index.vue` (ORed
  with the scan-warning chip), admin picking-detail allocation cell +
  `AllocationDetail` tooltip + `AllocationBreakdown`. Distinct from the
  supplier scan warnings below (`outdated_scan_warnings`) — that feature
  blocks finish, this one never blocks anything.
- The admin picking-order detail renders lot date codes through the
  flow-config `dateCodeDisplayTemplate` (default `[date_code][coo]` →
  `3626cn`) in the allocation source cells (`dc:`), the packages cell, and
  the `AllocationDetail` tooltip rows (spec
  `docs/superpowers/specs/2026-09-17-date-code-display-template-design.md`,
  formatter `apps/admin/utils/dateCodeDisplay.ts` via
  `composables/useDateCodeDisplay.ts`); grouping/merge keys stay raw.
- Scan-to-pick on the unified detail page (`/picking/unified/:id`; the
  deprecated `/picking/scan/:id` page was removed 2026-10-26): the hardware
  scanner is armed on that page; each QR scan is validated client-side (part
  matches an order item, qty fits the aggregated remaining of all same-part
  lines — consumed FIFO across lines and their allocations, minus
  already-queued qty — duplicate raw QR rejected) and appended to the
  transient auto-apply queue — no per-scan confirm/review.
- Date-code targeting (spec
  `docs/superpowers/specs/2026-12-03-picking-scan-datecode-targeting-design.md`,
  「掃到咩就扣咩」): the scanned label's date code picks the consumed source —
  allocations whose source code equals the scanned code are consumed FIRST
  (any scan order), then FIFO. Client: `usePickingScanQueue`
  `dateTargetedAllocations` exact-first ordering (`findTargets` /
  `findTarget`); backend: `scanPickingItem` retargets to the exact-match
  allocation and `scanPickingOrderReel` sorts exact-match allocations first
  (carton `ctnNo` targeting still wins), and the dock-pool branch
  (`consumeAllocationSource` receiving-order lines) consumes the line with
  the scanned code first (either date-code format variant). Guards when the
  scanned code matches NO allocation: a code that exists in in-scope stock
  outside the order → 409 `date_code_not_allocated` (admin re-allocates;
  i18n `errors.date_code_not_allocated`); a code newer than the target →
  409 `date_code_newer` (now server-side too — aggregate mode previously had
  no date check); a code that exists NOWHERE (physical reels may only be
  EARLIER than system data) is tolerated — the oldest allocation is consumed
  but the package + PICK ledger record the SCANNED code (case C, scan
  truth), and the supplier outdated-warning flow still flags it.
  Shelf-scan modes (`pickingShelfScan` require-*) skip targeting entirely —
  the scanned location is the physical truth. QR parsing tries the order-brand-matching supplier
  templates first (`supplier_profiles.brands` vs the items' `parts.brand`,
  rest as fallback), and part matching is space-insensitive and accepts both the
  label's part no (`itemId`) and its WCL item no (template `wclItemNo` group,
  e.g. KOA segment 7) against the item's `part_no`/`wcl_item_no`
  (`normalizePartNo` in `apps/pda/utils/text.ts`; spec
  `docs/superpowers/specs/2026-09-29-picking-scan-wcl-item-no-matching-design.md`).
  Templates without a `wclItemNo` group derive it as `<brand>/<itemId>` when
  the matched profile covers exactly one brand (ABLIC labels print only the
  bare MPN; parts are stored as `ABLIC/<mpn>`), and a scanned WCL item no that
  matches any line narrows the candidate pool to those lines (part_no is not
  unique across WCL item numbers) — `filterScannedPartMatches` in
  `apps/pda/utils/text.ts`; spec
  `docs/superpowers/specs/2026-10-27-scan-single-brand-wcl-item-no-derivation-design.md`).
  The page also restricts the hardware decoder to the order brands'
  `barcode_types` union (`useBrandSymbologyScope`; any unmapped brand = no
  restriction, full set restored on page leave), but the shelf/box QR
  symbologies always stay enabled so shelf scans and the pick-from-box dialog
  keep working (`{ withShelfCodes: true }`). The old "All barcode types"
  toggle is REPLACED by the carton-picker dialog (spec
  `2026-11-28-picking-carton-picker-dialog-design.md`): while the dialog is
  open the brand list is emptied (no decoder restriction — carton barcodes
  differ from the item-label types) and the dialog owns the scan routing
  (carton → queue + close, `warehouse://` order-link → navigate, else
  no_match with the dialog kept open); closing the dialog restores the
  brand whitelist via the same scope. Cartons without a barcode are covered
  by tapping their dialog row (`queueCartonByRow`).
  Each progress row covers one part — same-part lines are merged with their
  required/scanned/queued totals, joined line/shipment numbers, and the
  allocation source chips (`allocationChipLabel` in
  `apps/pda/utils/pickingUnifiedItems.ts` — `CTN <boxId>` for a carton,
  `<lotCode>-<shelf>-<labelDateCode>-<coo>-<cow>` for a lot, or the
  receiving-area label) so the operator knows what/where to scan. A raw scan that matches no
  supplier QR template is treated as a location barcode, with two behaviors:
  a **receiving carton** (`ctn_no` — `matchCartonAllocations`, exact match
  first, then containment so a barcode wrapping the ctn_no in extra wording
  still hits, e.g. KOA carton `X273` scans as `TCX273`; containment is
  exact-only for ctn_no values under 4 chars) auto-queues
  everything the order still needs from that carton (`addCartonScan`, one
  row per allocation at its full remaining; re-scan = duplicate), because a
  supplier carton's contents are known and sealed; a **shelf box id or shelf
  code** (`lot.boxId` / `lot.shelfCode` — `matchBoxAllocations`) opens the
  "pick from box" dialog (`PickFromBoxDialog`) listing what the order
  still needs from it, and part-label scans while it is open are queued
  against that box's allocations only (`addAllocationScan` — part must
  match, label qty must fit the allocation's remaining; distinct
  `part_not_in_box` / `qty_exceeds` toasts). Scanning another box/shelf
  barcode switches the dialog to it; scanning a carton closes it and queues
  the carton. The OCR button captures a label with the camera and always opens
  `PickingScanReviewModal`: one list of full-form item cards for one or many
  items (part, qty, date/lot, COO/COW + candidate chips), with Add item,
  Remove, Retake and per-item apply results. `extractPickingScanDrafts` uses
  whole-label parsing for fewer than two strong (score ≥80) line matches;
  substring-only score-50 matches do not create extra rows. For multi-item
  labels it parses full defaults per line and appends whole-label values as
  candidates without copying them blindly to every item. Operators can add
  same-part rows; raw duplicate keys include a stable draft row id that does
  not change when another row is removed. The queue
  aggregates scans of the same part + batch fields (lot/date/coo/cow) into one
  row with the total qty — a label may legitimately span several same-part
  lines (e.g. 25000 against lines of 10000 + 20000); the queue keeps one row
  per (line, allocation) portion and auto-apply sends each portion individually
  via `POST /picking-items/:id/scan {allocationId, qty, ...batch overrides}`,
  so the backend's per-line cap holds. Failed rows stay in the list with their
  error. Hardware-scan (QR) rows also
  send the raw scan string as `barcode`, which the backend stores verbatim as
  `picking_packages.label_barcode` on every portion row the scan creates —
  since the 2026-10-03 aggregate-verify design this string is
  traceability/display only (shown on the detail page's package rows) and no
  longer drives verify matching (OCR rows omit it → NULL; spec
  `docs/superpowers/specs/2026-10-02-picking-scan-label-record-design.md`).
  Since 2026-10-14 every queued label scan is also **batch-validated against
  its allocation source** and the label's parsed batch fields are stored on
  the package: COO/COW must match when the source carries them, the date code
  must be equal or earlier than the source's (canonical YYWW compare via
  `utils/dateCode.ts`, the scanned label code canonicalized per the
  `dateCodeFormat` config first — codes in another on-label convention are
  skipped, never mis-rejected), and the lot code is a hard match whenever the source
  has one (rejects with `lot_code_mismatch`, including the label-vs-upstream
  vocabulary mismatch; amendment 2026-11-06: a label WITHOUT a lot code passes —
  only a differing scanned lot code rejects). The scanned values ride the Confirm POST as
  `scannedDateCode/scannedLotCode/scannedCoo/scannedCow` and land on
  `picking_packages.scanned_*`, which the verify/measuring re-scan match
  anchors to (spec
  `docs/superpowers/specs/2026-10-14-picking-scan-batch-validation-design.md`).
  Whole-carton scans carry no parsed label → `scanned_*` stay NULL and the
  re-scan falls back to the stored source snapshot.
  The scan-session completion card is **progress-based** (2026-10-03): a
  computed that is true when the queue has no queued rows and every part
  group has scannedQty ≥ requiredQty (scanned = Σ packages from the last
  order fetch), independent of confirm failure history; the hardware onScan
  wraps the async parse/presence-check so rejections surface as a toast
  instead of a silently dropped scan.
  Shelf-scan modes (flow config `pickingShelfScan`, spec
  `docs/superpowers/specs/2026-10-02-picking-shelf-scan-config-design.md`):
  `"off"` (default) = the behavior above. In `"require-match"` /
  `"require-any"` one sticky shelf/box scan sets a location **banner above the
  list** (current shelf/box + clear button — one scan per location visit, NOT
  one per item, and NO pick-from-box dialog opens on a shelf scan in these
  modes); item-label scans are rejected with a "scan shelf first" toast while
  it is empty, and every Confirm POST carries `shelfCode`/`boxId`. Item
  matching is the normal unfiltered picking flow in both modes — the
  allocation candidates are NOT filtered by shelf. The backend enforces the
  context on lot-sourced allocations (409 `shelf_scan_required`) and both
  modes resolve+deduct the physically-scanned shelf's lot when it differs
  from the allocation lot's (the item's effective source scope — order
  org/sub-inventory widened by share members, converted to the
  `from_subinventory` source location for transfer (`tn`) items exactly like
  the allocator does; label batch fields must match, FIFO by date_code; 409
  `no_stock_at_location`) — package
  source + PICK ledger point at that lot, the original allocation is still
  reduced. The modes differ only in check strictness: require-match
  pre-checks at scan time (cached `GET /picking-shelf-stock` with the order
  id — the backend resolves the scope server-side; zero stock on
  the pending shelf → "item not on this shelf" toast, scan dropped), while
  require-any accepts the scan and lets the auto-apply 409 catch it. OCR
  capture is not pre-blocked: after review, each item requires the sticky shelf
  context only when its matched source is lot-sourced; dock/receiving sources
  need no shelf. Every applied scan POST carries the shelf/box context. When
  the queue has drained and every part group is fully scanned, the page plays
  the completion cue; saving is already complete and finishing stays manual.
  Mode edited on the admin flow-config page.
  Launched from the picking
  detail page (the receiving order's picking tab is read-only and no longer
  launches it).
- Package and shipping-box operations: remove (undo-scan) / verify packages,
  create / cancel / close boxes, add/remove packages, add-all-unboxed;
  box sizes and weights in kilograms (decimals, 3 dp — see the measuring
  flow for the kg convention and the formula-based net-weight pre-fill).
  Cross-order packing: a box accepts any open order's unboxed packages, and
  the boxes section's **Scan item into box** mode (`POST
  /shipping-boxes/:id/scan`) resolves a scanned part barcode across ALL open
  orders (404 `no_matching_picking_item`, 409 `ambiguous_picking_item`) and
  picks it straight into the box — `shipping_boxes.picking_order_id` stays
  as the informational creator order only. One COO per box (2026-10-16):
  add-to-box / scan-into-box reject a package whose non-null COO differs
  from the box's existing non-null COO set (409 `box_coo_mismatch`; null COO
  never conflicts); add-all-unboxed is exempt — the box card then shows a ⚠
  Mixed-COO chip listing the distinct COOs. Each box card has a per-box
  expandable **Contents** list (part, qty, date/lot/COO/COW per package)
  with a **Move out** button on open boxes
  (`DELETE /shipping-boxes/:id/packages/:packageId`).
  Box operations redesign (2026-11-01, spec
  `docs/superpowers/specs/2026-11-01-picking-box-operations-design.md`):
  the boxes-section header has **Choose box** (a dialog over `GET
  /shipping-boxes` — every open box in the warehouse with creator order no +
  package count — arms it for cross-order scan-into-box; an armed banner at
  the top of the page shows the target box with a Stop button, and the
  reload-disarm logic keeps a cross-order armed box armed) and **Box each
  unboxed** (`POST /picking-orders/:id/box-each-unboxed` — one new box per
  scanned-but-unboxed package of the order, packed in one tx). When the
  measuring flow step is disabled, each open non-empty box card has a
  **Close** button (`POST /shipping-boxes/:id/close`) — measuring-off
  `closeShippingBox` skips the `all_packages_must_be_verified` and
  box-size/weights guards (no measuring re-scan exists; the measuring-off
  verify completion closes boxes the same way).
  Boxing NEVER finishes the order (2026-10-16): the order stays `picking`
  until the operator presses the explicit **Finish** button — a bottom-bar
  button that appears the moment every item is fully boxed (2026-10-20: the
  finish action lives ONLY in that bottom bar, not the header menu;
  `POST /picking-orders/:id/finish`).
- Box labels + pre-printed box ids: REMOVED 2026-11-01 (spec
  `docs/superpowers/specs/2026-11-01-picking-box-operations-design.md`) —
  users never print box labels, so the "Scan box id" button and the
  hardware-scanner scan-to-create-box fallback on the picking detail page are
  gone; boxes are always created with a server-generated id
  (`BOX-S-<YYYYMMDD>-<seq>`, per-day seq, `nextBoxId` in
  `apps/backend/src/db/boxes.ts`). Server side, `createShippingBox` still
  accepts an optional `boxId` (409 `box_id_exists` on duplicates — the id is
  the global PK) for API callers.
  The per-box Print button on the picking detail was removed (2026-07), as
  was the receiving picking tab's placeholder Print button — the receiving
  picking tab is read-only info now; real printing will be added
  backend-side later.
- Finish a picking order manually (the only finisher since 2026-10-16) —
  finish flips the order to `picking_finished` and nothing spawns
  (pack-at-verify 2026-11-20); the order enters the derived pack queue and
  the PDA navigates straight to `/pack`.
  **Label stages** (specs
  `docs/superpowers/specs/2026-11-02-label-printing-step-design.md`,
  `docs/superpowers/specs/2026-10-28-picking-labeling-step-design.md`): two
  consecutive stages between picking finish and measuring/verify —
  **label printing** first (internal rules only), then **labeling** (any
  source). When the `label-printing` flow step is enabled and the order
  matches ≥ 1 active INTERNAL `label_print_rules` row at finish, the finish
  sets `label_printing_pending = true`, returns `labelPrintingPending: true`,
  and DEFERS the measuring-off verify-task spawn — the order queues on the PDA
  `/label-printing` pages (see
  [Label Printing](../label-printing/ai-scope.md)) until `POST
  /picking-orders/:id/label-printing-finish` clears the flag and moves the
  order to labeling. When the printing stage does not apply but the `labeling`
  flow step is enabled and the order matches ≥ 1 active
  `label_print_rules` row at finish, the finish instead sets
  `labeling_pending = true`, returns `labelingPending: true`, and DEFERS the
  measuring-off verify-task spawn — the order queues on the PDA `/labeling`
  pages (see [Labeling](../labeling/ai-scope.md)) and its boxes stay out of
  measuring/verify until `POST /picking-orders/:id/labeling-finish` clears
  the flag (or an admin status override clears it). The PDA finish keeps the
  immediate print prompt, then navigates to `/label-printing/[id]` or
  `/labeling/[id]` instead of
  `/verify` (`resolvePickingFinishRoute`: printing wins over labeling).
- Label print prompt after finish (spec
  `docs/superpowers/specs/2026-10-27-picking-finish-label-print-prompt-design.md`):
  a successful finish fetches `GET /picking-orders/:id/label-print-rules`
  (`resolveLabelPrintRulesForOrder` — active rules, priority asc, first match
  per `label_type`) and, on matches, opens
  `components/picking/LabelPrintPrompt.vue` (per-rule Print + job polling /
  Print all / Skip — the per-rule rows are the shared
  `components/picking/LabelPrintRulesPanel.vue`, also embedded by the
  labeling detail page; the deferred `/verify` / `/labeling/[id]` navigation
  waits for the prompt to close; fetch/print errors only toast). Params are
  built backend-side (spec
  `docs/superpowers/specs/2026-10-29-backend-label-print-conversion-design.md`):
  the panel calls `POST /picking-orders/:id/label-print` `{ruleId}` and the
  backend converts (`src/db/labelPrintParams.ts` — per-templateId converter
  registry, default per-label-type superset builder, pick-time scanned batch
  values preferred) and proxies the print service. The panel carries a printer
  dropdown (`GET /print/printers` agent printers, the choice remembered in the
  `label_printer` localStorage key, sent as `{serviceId, deviceKey}` — the
  backend forwards both plus `printerName = deviceKey`); the empty option
  prints with the template's default printer. Job polling via `utils/print.ts`.
  Reprint: "Print labels" header action
  on `pages/picking/[id].vue` for `picking_finished`/
  `shipped` orders.
- Supplier outdated date-code scan warnings (spec
  `docs/superpowers/specs/2026-10-07-supplier-outdated-datecode-warning-design.md`):
  when a scan's label date code (post decode — label format, WWYY for
  `dateCodeFormat=wwyy` warehouses, canonicalized to YYWW for the check) is older than the
  part brand's `brand_config.outdated_limit_months` (NULL = no check;
  migrated from `supplier_profiles` 2026-12-16 — spec
  `docs/superpowers/specs/2026-12-02-brand-config-qr-profiles-design.md`),
  the scan still succeeds but records an `outdated_scan_warnings` row inside
  the scan tx (its `supplier_code` column carries the BRAND key) and the
  response carries
  `outdatedWarning: {supplierCode, dateCode, limitMonths}` — the scan page
  shows a dismissible alert dialog (`components/OutdatedWarningDialog.vue`,
  brand + date code + limit) and scanning continues; the brand is
  resolved from the item's part key via `partsMasterByWcl`
  (`checkPartScanOutdated` in `apps/backend/src/db/outdated.ts`; the
  `shipping-boxes/:id/scan` path takes an optional `dateCode` body field
  because the barcode alone lacks the decoded date code). Order completion
  is blocked while the order has unresolved warnings: the explicit
  `POST /picking-orders/:id/finish` 409s `unresolved_outdated_warnings`
  with a JSON body `{error, count}` (the PDA toasts it with the count) — and
  since 2026-10-16 that explicit finish is the ONLY finisher (boxing never
  auto-finishes); the put-away commit is NOT blocked — the receiving
  auto-clear is held instead (see the put-away flow). The picking
  list rows + detail carry `outdatedWarningCount` (unresolved) → warning
  chip when > 0. An admin resolves the whole order's warnings
  (`POST /admin/outdated-warnings/resolve-order`), which also re-runs the
  held receiving auto-clear; the operator then presses Finish again.
  Admin status overrides are NOT blocked. SSE:
  `outdated.warning.created` / `outdated.warning.resolved` (topics
  `/admin/outdated-warnings` + `/picking-orders`).
- Per-order issue reporting (`POST /picking-orders/report-issues`). An issued
  order is frozen (scan/unpack 409, excluded from `allocateAll`) until an
  admin resolves it — `POST /picking-orders/:id/resolve-issue` returns it to
  `pending` and clears the `issue_*` columns; the order re-enters demand at the
  next recompute (admin Issues page
  `apps/admin/pages/issues/picking.vue` + picking order detail). The full
  history (report, resolve, and all other transitions) is visible on the
  admin detail's audit-log table (`GET /admin/picking-orders/:id/logs`,
  server-paged/searchable/sortable via `?page=&pageSize=&q=&sort=&dir=`;
  item-typed rows carry partNo in `metadata`).
- Page work lock: opening the picking detail or unified page acquires
  the server-side work lock on the order (`POST /picking-orders/:id/work-lock`,
  refreshed every 3 min while open, keepalive release on leave, expires 10 min
  after `working_at`). A locked order's allocations are never wiped by
  `allocateAll`. A second user opening the same order gets 409 `lock_held` and
  a read-only page with a "held by <name>" banner.
- Allocation priority: `picking_orders.priority_seq` (lower = allocated
  first) drives both `allocateAll` demand order and the picking list order;
  `POST /picking-orders/reorder` rewrites it; the new order applies at the next
  recompute (allocation is manual-only).
- Admin manual allocation triggers (spec
  `docs/superpowers/specs/2026-09-14-admin-allocation-buttons-design.md`; the
  fleet-wide "Allocate all" button and `POST /admin/allocation/run` were removed
  by `docs/superpowers/specs/2026-11-03-allocation-manual-only-design.md`):
  "Re-allocate" on the admin
  picking-order detail page (visible while pending/picking/allocated) awaits
  `POST /admin/picking-orders/:id/reallocate` — a recompute scoped to that
  order's part keys (`allocateForPickingOrder`), which also rebuilds sibling
  orders sharing a part and 409s on a live work lock (`lock_held` with the
  holder's name) or a non-open order (`order_not_open`).
- Admin picking-item actions (spec
  `docs/superpowers/specs/2026-09-15-admin-picking-item-actions-design.md`):
  each allocation row in the items table of the admin picking-order detail
  page has an (x) remove button
  (`DELETE /admin/picking-orders/:id/items/:itemId/allocations/:allocationId`
  → `removePickingAllocation`) that deletes that one allocation row,
  releases the lot's `allocated_qty`, and logs an audit row — deliberately
  transient, so the next `allocateAll`/scoped recompute may re-allocate the
  item (404 `picking_order_not_found`/`picking_item_not_found`/
  `allocation_not_found`, 409 `lock_held`; NO order-status check). Each row
  is a shared component (`apps/admin/components/allocations/` —
  `StockAllocationRow` green dot for lot-sourced, `ReceivingAllocationRow`
  blue dot for receiving-sourced) with a hover tooltip: lot rows show the
  lot's shelf/box/date code/lot code/COO/COW and total/allocated/available
  qtys; receiving rows show the source receiving order (link), invoice,
  part, PO, received qty and date code — the order/invoice/item fields are
  embedded on each allocation of `getPickingOrderDetail` as `receiving`
  (null for lot allocations). The tooltip popup teleports to `<body>` +
  fixed positioning (`allocations/Tooltip.vue`) because DataTable cells clip
  overflow; and the
  part-no cell has a search icon opening a modal over
  `GET /admin/part-availability?partNo=&wclItemNo=&orgId=&subInventoryCode=`
  listing every stock lot and receiving order containing the part across ALL
  org/sub-inventory locations. Rows the allocation engine could not use for
  this order are hidden: the modal keeps only rows the backend flags
  `matched` (same org, and the same sub-inventory or a sibling in the same
  share group); rows matching the order's exact pair are highlighted. The
  "Receiving sources" table lists only `in_hand` receiving orders —
  pending / `provisional_received` / clear rows are hidden (they are never
  submitted, so any allocation the item already holds from them is left
  untouched server-side) — and the whole table is hidden when the warehouse
  config disallows allocation from receiving dock stock (`dockStockAllowed`). The stock table
  has a client-side sort dropdown (date code asc + available-qty tiebreak by
  default, or available qty / shelf — `apps/admin/utils/partStock.ts` shared
  with the receiving-side modal) and a combined `shelf - date code - coo -
  cow` column. The modal is a final-state FORM: each row's qty input states
  the TOTAL this picking item should hold from that source afterwards, and
  ONE 確認分配 button at the bottom (next to 取消) applies every row at once
  (`POST /admin/picking-orders/:id/items/:itemId/allocate-form`,
  `apps/backend/src/db/pickingAllocateForm.ts`) in a single all-or-nothing
  transaction — releases run before growth, and the item's over-allocation
  guard is checked once against the final total. Row inputs are never
  disabled; an impossible value (over the source's max, or over the item's
  open demand) is flagged inline and blocks the Confirm. Sources left out of
  the payload keep their current qty, so the date-code / `matched` filters
  can never silently release stock the admin cannot see. Growing a row
  amends its existing allocation line rather than adding a second one. A row
  whose growth exceeds the source's availability is flagged and, when
  confirmed, posts `override: true` — the backend reclaims the shortfall from
  OTHER items' non-manual allocations on that source (oldest first; locked
  victim orders skipped, manual pins never stolen — spec
  `docs/superpowers/specs/2026-10-06-admin-availability-dialog-improvements-design.md`).
  The older single-row `POST .../items/:itemId/allocations` route still
  exists for the same thing one row at a time.
  In the GROUPED items view (lines merged by `wclItemNo ?? partNo`) the same
  🔍 icon opens the same modal scoped to the whole part group (spec
  `docs/superpowers/specs/2026-10-14-admin-picking-group-allocate-design.md`):
  each row's qty states the final GROUP total from that source and one
  Confirm posts `POST /admin/picking-orders/:id/allocate-group`
  (`allocatePickingGroupFromSources` in the same module), which splits each
  source total into per-line allocation rows — growth fills the group's lines
  in line order up to each line's remaining headroom (`qty − Σ packages −
  already-planned finals`), shrink releases from the last line backwards —
  with the same all-or-nothing validation (group-sum `over_allocation`,
  per-row `allocate_rejected`, `lock_held`) and `manual = true` pins.
  Override steals never take the group's own lines
  (`stealAllocationsOnSource`'s `excludeItemIds`). The per-allocation remove
  buttons stay flat-mode-only.
  Lots whose `shelf_code` is missing from `shelves` (upstream sync can write
  them past the FK) cannot take new pins: both routes reject growth with
  409 `shelf_not_found` (per-row in the form's `allocate_rejected`), the
  modal flags such rows via the stock row's `shelfKnown` flag, and release-
  side ledger writes (form releases, remove-allocation, wipe/rebuild
  reversals, override steals) null the shelf code so a legacy pin stays
  removable.
  Manual rows
  (`allocations.manual = true`) are pinned: `allocateAll` /
  `runScopedAllocation` never wipe them and subtract their qty from the
  item's auto-allocation demand.
- Admin picking-list download (spec
  `docs/superpowers/specs/2026-09-14-admin-picking-list-download-design.md`):
  "Download picking list" on the admin picking-order detail page fetches
  `GET /admin/picking-orders/:id/picking-list`
  (`apps/backend/src/routes/admin/pickingList.ts`) — a read-only xlsx with an
  order-info block and one flat row per allocation (shelf / box / date code /
  lot / source org+sub-inventory / qty for lot sources, `Receiving {batchNo}`
  / `(dock)` for dock sources, `UNALLOCATED` shortfall rows, `(no allocation)`
  for unallocated items). Items sharing a part number are merged into ONE
  block — summed Item/Allocated/Picked Qty columns, allocation rows from all
  lines concatenated, one blank separator between part blocks. It never
  recomputes allocations — the operator uses
  the explicit Re-allocate action first if the sheet might be stale.
  Warehouse scoping (spec
  `docs/superpowers/specs/2026-12-03-sz-picking-per-line-and-picking-list-options-design.md`):
  the SZ instance renders a per-line layout instead (one product row per
  order line, cust PO/part refs — `render/sz.ts`), and the flow-config
  `pickingList` key adds `itemOrder` (`"line"` created-date order default |
  `"partNo"` = the admin detail flat view's item-no order) plus
  `dateCodeLayoutOption` — when on, the download button gains a 分行/同行
  date-code picker whose choice rides `?dateCodes=per-row|same-row` on both
  picking-list endpoints (xlsx + the PNG print document;
  `same-row` = one collapsed row per line, allocation cells comma-joined).
  Sort pass-through (spec follow-up 2026-12-21): the detail page's current
  items-table column sort rides `?sort=&dir=` on both endpoints
  (whitelist partNo/custPartNo/line/qty/allocatedQty/pickedQty, backend
  400 on unknown; admin side `utils/pickingListExport.ts`) — with no
  active column sort the flow-config `itemOrder` default applies.
- Admin picking-detail items table view toggle: the items table has two
  modes — "By line" (the original one row per order line, with the per-row
  availability search + per-allocation remove actions) and "By part no"
  (lines sharing the same item no `wclItemNo ?? partNo` merge into one row:
  summed qty/allocated/picked, joined `line / shipment` labels; allocations
  from the same location + date code + COO merge into one row with a summed
  qty — lot sources keyed by shelf+box/dateCode/coo, receiving sources by
  source order + carton + date code — rendered read-only without the remove
  buttons; the modal and remove actions stay in By-line mode since they
  target a specific line). Grouping is client-side in
  `apps/admin/pages/picking-orders/[id].vue` (`groupedItems`,
  `mergeAllocations` / `itemsViewRows`).
- Admin order-field edits: the admin picking-order detail page inline-edits
  the delivery date, the ship-to (single-select dropdown over
  `GET /admin/countries` — shows the `country_list` name, stores the code),
  (delivery date AUTO-SAVES on change — `composables/useDeliveryDateAutoSave.ts`,
  owner request 2026-12-19: date edits used to be lost when the info section's
  Save button was forgotten; ship-to / location pair keep the manual Save),
  and the ship-from location pair
  (org + sub-inventory, chosen from `GET /admin/sub-inventories`; the pair is
  a composite FK to `org_info` so both must be set together, both empty
  clears it) via `PATCH /admin/picking-orders/:id`
  (`apps/backend/src/db/adminedits.ts` `updatePickingDeliveryDate` /
  `updatePickingOrderFields`). Each change writes a `transaction_logs`
  `admin_edit` audit row (metadata field/from/to); a location change leaves
  location-matched allocations stale until the admin re-allocates. The detail grid also shows the read-only `picking_order_type`
  and `remark` (also list columns; the list filters type client-side,
  invoice/tn).
- Admin status override (spec
  `docs/superpowers/specs/2026-09-17-admin-picking-status-override-design.md`):
  "Override status" on the admin picking-order detail page, and a batch
  "Set status" over the multi-selectable list page, both driving
  `PATCH /admin/picking-orders/:id/status` (`overridePickingOrderStatus` in
  `apps/backend/src/db/picking.ts`). The status can be set to any of
  pending/allocated/skip/picking/issue/picking_finished/shipped/cancelled
  with NO transition guards; a live PDA work lock is force-cleared (the override "steals" it),
  leaving an allocation-holding status (pending/picking/allocated) for a
  non-holding one releases ALL the order's leftover allocations (incl.
  manual pins) with RESERVE-release ledger rows and zeroes
  `picking_items.allocated_qty` (moving between holding statuses — e.g.
  `pending → allocated`, the lock action — preserves them),
  leaving `shipped` clears `shipped_at`/`shipped_by` (entering stamps them),
  leaving `issue` clears the issue fields. Same-status calls are no-ops
  (`changed: false`, no audit row). On change: one tx writes the status +
  `transaction_logs` transition (`metadata.override = true`, optional
  `reason`) + `picking_order.updated` SSE, and the route schedules no
  recompute (allocation is manual-only — reopening re-enters demand at the
  next Re-allocate). The batch action
  (`flow.overridePickingOrdersStatus`) loops the route per id with
  per-order failure aggregation, same contract as `shipShippingBoxes`; both
  pages share `apps/admin/components/picking-orders/StatusOverrideModal.vue`
  (target status + optional reason + a reopen warning when any selected
  order is finished/shipped and the target is open).
- Admin "Reset order" (spec
  `docs/superpowers/specs/2026-11-07-admin-order-reset-design.md`): the
  picking-order detail's Reset order button calls
  `POST /admin/picking-orders/:id/reset` (`resetPickingOrderProgress` in
  `apps/backend/src/db/picking.ts`) — every package is reversed like a scan
  removal (shared `reverseScannedPackageTx`, no boxed/verified guards), the
  order's boxes + verify tasks are deleted, picked_qty zeroed, order →
  pending with lock/labeling/shipped/issue columns cleared; allocations are
  KEPT (restored to the pre-scan qty by the per-package bumps). 409
  `picking_order_shipped` when shipped. The CN mirror
  (`POST /admin/receiving-cn/orders/:batchNo/reset`, `resetCnOrder`) clears
  scan state + received/picked/put-away qty, deletes scan events + the CN
  put-away task; 409 `order_already_clear`.
- Picking finished-view scan edit (spec
  `docs/superpowers/specs/2026-12-01-picking-finished-scan-edit-design.md`):
  the `picking_finished` stage view's 實際揀貨掃描數據 table
  (`apps/admin/components/picking-orders/PickingFinishedView.vue`) gains
  row selection (checkbox column + batch bar) and a per-row ✏️, both opening
  the shared receiving edit modal (`components/receiving/ItemEditModal.vue`
  auto-imported as `ReceivingItemEditModal`, ctn-no/drawing-no fields hidden)
  to edit date code / lot code / COO / COW on the package's pick-truth
  `scanned_*` columns via `PATCH /admin/picking-packages/:id`
  (`updatePickingPackageFields` in `apps/backend/src/db/adminedits.ts`).
  Effective value everywhere is `COALESCE(scanned_*, source snapshot)` —
  clearing a scanned field falls back to the source snapshot; the source
  snapshot columns are never touched (stock identity is corrected via the
  stock-search lot edit instead). The modal pre-fills the per-brand label
  format and the save converts back to canonical YYWW. One `transaction_logs`
  audit row per effective change (from = the effective value the admin saw)
  + `picking_package.edited` SSE on `/picking-orders`. 409
  `picking_order_not_editable` when the order is shipped/cancelled and 409
  `box_already_shipped` when the package's box is stamped shipped (goods out
  the door are immutable). Pack-scan copies and the PICK ledger stay as the
  historical record.
- Allocation location matching: a picking order's `(org_id,
  sub_inventory_code)` pair must match the stock source's pair (pair-less
  orders are org-agnostic), widened by `sub_inventory_share_members` —
  sources whose sub-inventory shares the demand order's `share_group` (same
  org) also match. Groups are configured per warehouse on the admin
  sub-inventories page (`/admin/sub-inventory-share-groups`); the seed ships
  a demo group (org 2 STORE1 + WSTORE1 in `HK`). Customer-segregated stores
  keep their customer restriction even inside a share group. Transfer orders
  are the exception: items carrying `additional_data.from_subinventory` name
  their source there (the order's pair is the destination) — `allocateAll`
  converts the demand's pair via flow-config `pickingFromSubinventoryOrgs`
  (from_subinventory → org), taking the sub-inventory from
  `receivingSubInventoryRules` over the item's `additional_data.order_no`
  (fallback: `additional_data.po_no`, else the group default; no rule match →
  the from_subinventory code itself; no org group → order pair unchanged). Pure
  lookup at allocation time, nothing is written back (spec
  `docs/superpowers/specs/2026-09-03-picking-from-subinventory-orgs-design.md`).
- Allocation sources: shelf lots first, then in-hand receiving (dock) stock —
  a picking order can allocate straight off the receiving dock before
  put-away (cross-dock). Shelf lots whose `shelf_code` is missing from
  `shelves` (upstream sync can write them past the FK) are excluded as
  sources and never counter-updated — any UPDATE on such a row fails the FK
  check. When the flow config (`warehouse_config` row
  `"flow"`) sets
  `steps.picking.allocation.allowDockStock=false`, dock stock is skipped and
  only put-away lots allocate — put-away becomes a hard gate and uncovered
  orders stay `unallocated`/`partial` until put-away happens (spec
  `docs/superpowers/specs/2026-08-10-flow-config-design.md`).
- Whole-box exact-match claim: when a shelf box's current contents
  (`inventory_lots`, never the `shelf_box_items` put-away manifest) exactly
  equal the order's full remaining demand and no other order reserves any
  piece of it, the detail page shows a hint banner (`suggestedBox` on
  `GET /picking-orders/:id`) with a "Use whole box" action —
  `POST /picking-orders/:id/claim-shelf-box` reuses the carton as the
  shipping box in one tx: prefilled with box size/net/gross weight from the
  source receiving lines' `additional_data` (`{boxSize, netWeight,
  grossWeight, weightUnit}`, g→kg, default kg), one boxed package per
  (item, lot) portion, the order's allocations released, `source_shelf_box_id`
  recorded on the shipping box. Boxing never finishes the order (2026-10-16)
  — the operator confirms with the explicit finish (409 `box_not_exact_match`
  / `box_not_fully_available`).
- Shipping-box prefill on the pack path: when a package lands in a shipping
  box (`addPackageToBox` / `add-all-unboxed`), the box's still-NULL box
  size/net/gross are filled from the receiving lines behind the box's
  packages (`receiving_invoice_item` sources directly, lot sources via
  `inventory_lot_sources`; order-level receiving sources record no line and
  stay manual). COALESCE only — operator edits are never clobbered. This is
  what carries a picked carton's `additional_data` into measuring.
- Unified detail + scan page (evaluation build, spec
  `docs/superpowers/specs/2026-10-12-picking-unified-detail-scan-design.md`):
  `pages/picking/unified/[id].vue` merges the detail and the scan session
  into one route — a single item list (collapsed rows with inline progress +
  allocation chips, expanded rows with pending scans, box assignment, line
  breakdown and planned allocations), the Boxes section below the list, a
  sticky OCR footer (NO Confirm button), and all scan routing (label →
  carton → shelf/box, armed scan-into-box, pick-from-box) driven by
  `composables/usePickingScanSession.ts` (the scan-session mechanics
  extracted from the old scan page). Scans auto-apply (amendment spec
  `docs/superpowers/specs/2026-10-14-picking-unified-scan-auto-apply-design.md`):
  a `watch(queuedCount)` drains the queue via `session.confirm` on every scan
  — `usePickingScanQueue.applyAll` loops over snapshot batches so scans
  arriving mid-drain apply exactly once, and the scanner is not gated on
  `applying`; undo a mis-scan via the package's Remove scan. The picking list row,
  `utils/orderScanRoute.ts` and the work-lock keep-lock check currently
  resolve to `/picking/unified/:id`; the legacy `pages/picking/[id].vue`
  remains during evaluation, while the deprecated separate scan page is
  removed. The collapsed-row line 2 format is selected by
  `pdaViewConfig.pickingDetail.collapsedStyle` (`allocations` — the new
  chips format, default — or `fields` — the old itemFields meta line),
  validated only on `pickingDetail`.

### NCC drawno fallback scan (owner 2026-12-11)

When a label scan hard-fails with `drawno_not_found` (NCC drawing code with
no row in the parts-master map), the unified page no longer dead-ends on the
contact-admin message: it activates a fallback mode (amber banner + blocking
prompt 請掃描零件名稱條碼, hardware symbology widened) where the next scan is
the reel's second barcode (parts name / part number). That scan is posted to
`POST /scan/drawno-learn` with the original drawing code — a unique
parts-master resolution records the association into `wcl_part_drawno`
(server-side, `db/drawnoLearn.ts`) and the page replays the ORIGINAL label
raw through the normal scan flow. Master-less / ambiguous / not-on-order
scans record nothing and keep the mode active with an `errors.*` message.
State machine in `composables/useDrawnoFallback.ts`; applies to both
aggregate and per-line modes (both route through `deliverScan`). Other NCC
scan surfaces (receiving / put-away) keep the old contact-admin message.

### Admin picking_finished detail fixes (owner 2026-12-13)

Two admin order-detail fixes on the `picking_finished` stage view
(`apps/admin/components/picking-orders/PickingFinishedView.vue`):

- **Part-no fallback in the 實際揀貨掃描數據 table:** order-level scan rows
  (unbound reel-scan packages, `picking_item_id` NULL) used to fall back to
  the ORDER NO when the legacy scans carry NULL `scanned_part_no` /
  `scanned_wcl_item_no` — e.g. HK order 01M9A34DJP8NBMGNBX2PWQGSZ6 showed
  SH-26120029 in the part column. The fallback is now
  `scannedWclItemNo ?? scannedPartNo ?? partNo` (`orderScanPartNo` in
  `apps/admin/utils/pickingItemsDisplay.ts`); `partNo` is the package's own
  `picking_packages.picking_part_no` (backend orderScanRecord query carries
  it as `partNo`; item-bound rows don't have it). No order-no fallback — an
  unknown part stays blank.
- **Read-only items + allocation table:** `picking_finished` previously
  rendered only scan data + boxes. The view now also shows the flat
  per-line detail table (same columns as OrderDetailView's flat mode) with
  each line's allocation rows rendered read-only via the shared
  `AllocationsTooltip`/`Dot`/`AllocationDetail` components (no availability
  search / allocation remove / grouped toggle). The scan-record attachment
  logic is shared with OrderDetailView through `attachOrderScanRecord` in
  `apps/admin/utils/pickingItemsDisplay.ts` (vitest:
  `apps/admin/tests/pickingItemsDisplay.test.ts`).

## Out of scope

- Real camera barcode scanning (typed input / Android native rectangle detection only).
- Wave picking or batch picking across multiple orders.
- Pick-to-light or voice picking.
- Integration with external WMS/ERP.
- Server-side picking-scan matching — the scan session matches client-side
  (part + allocation fit), so client-side template validation is sufficient.
- Server-side picking serial dedup — the scan queue dedups by raw QR value
  within the session only; the same label scanned in two sessions can still
  double-pick (the server qty guard is the backstop).

## Key files

- `pages/picking/index.vue` — list page (compact rows grouped into
  delivery-date sections — earliest first, orders without a date last, each
  with a count; server-sorted via `?sort=deliveryDate&dir=asc` with the
  priority_seq tiebreak; paged 50 at a time with the AppListPage
  load-more footer; default status
  filter allocated+picking, the finished statuses via the filter modal;
  sticky search,
  status filter, batch issue report dialog; refresh button, debounced
  server-side search and multi-status/allocation filters).
- `pages/picking/[id].vue` — legacy detail page (items/allocations/packages,
  boxes, logs; title, status badge and order info rows in the app header via
  `composables/usePageHeader.ts`; the Scan action is the `ScanFab`
  floating button navigating to the unified page, shown only while the
  order is actionable; the Finish button is the sticky bottom-bar
  confirmation shown once every item is fully boxed).
- `pages/picking/unified/[id].vue` — evaluation unified page: header via
  `usePageHeader` (title/badge/info rows), issue + work-lock +
  whole-box + shelf-context banners, the scan router (`deliverScan` — armed
  scan-into-box → pick-from-box → session routing, kinds mapped to
  beeps/toasts), OCR capture (QR passthrough / unified one-or-many full-form
  review), auto-apply drain (`watch(queuedCount)` → `confirm()`) with
  `allocation_changed` re-resolve + `unresolved_outdated_warnings` handling,
  `completed` success cue, leave guard. The **Finish picking** button lives
  in the fixed bottom bar (`unified-footer`) next to the OCR button and
  appears the moment every item is picked into a box.
- `components/picking/PickingUnifiedItems.vue` — the single item list:
  one row per part no (same-part lines merged) or one row per order line
  (`mergeByPart` prop — default follows `pdaViewConfig.pickingDetail.
  mergeByPart`, footer toggle per session; spec
  `2026-12-03-sz-picking-per-line-and-picking-list-options-design.md` — the
  page water-fills order-level aggregate records across the part's lines
  display-only when unmerged), collapsed meta line +
  expanded pending/line-breakdown/unboxed/boxed/planned-allocation views;
  collapsed fields and allocation rows gated by `pdaViewConfig.pickingDetail`.
- `composables/usePickingScanSession.ts` — extracted scan-session state +
  routing (batch queue, sticky shelf context + require-match stock probe —
  gated per matched source: only lot-sourced matches need the shelf, so
  dock/receiving-carton picks queue without one —, pick-from-box dialog,
  carton auto-queue, confirm-with-re-resolve;
  tests in `tests/usePickingScanSession.test.ts`).
- `utils/pickingUnifiedItems.ts` — pure collapsed-row format + pending
  aggregation (`unifiedCollapsedMeta`, `allocationChipLabel`,
  `pendingScanGroups`; tests in `tests/pickingUnifiedItems.test.ts`).
- `components/picking/PickingScanReviewModal.vue` — unified one/many-item OCR
  review: full-form item cards, candidate chips, add/remove, retake and
  per-item apply results.
- `components/ScanMultiItemModal.vue` — put-away multi-item OCR label table
  (part select + qty per row, per-row add results; no longer used by picking).
- `composables/usePickingScanQueue.ts` — the session queue + client-side
  validation (tests in `tests/usePickingScanQueue.test.ts`).
- `composables/usePickingWorkLock.ts` — page work lock acquire/3-min
  refresh/keepalive release + `heldByOther` state (tests in
  `tests/usePickingWorkLock.test.ts`).
- `components/picking/PickingItemsSection.vue` — items sub-view: compact
  per-row-expand rows (status badge + required/scanned at a glance).
  Scanned packages are the primary truth inside the expanded row (qty +
  batch fields + `labelBarcode` + box id, boxed and unboxed alike, with the
  box actions); the allocations render in a collapsed "planned" `<details>`
  subsection (plan, not truth). Rows are
  merged by part no by default — same-part lines aggregate into one row
  (totals; expanded detail lists every line as a summary and merges the
  allocations, summing rows fed by the same source, plus the unboxed/boxed
  package lists) and the **Merge part no** toggle (`mergeByPart`, session
  state only) switches back to per-line — the toggle's DEFAULT follows
  `pdaViewConfig.pickingDetail.mergeByPart` (spec
  `2026-12-03-sz-picking-per-line-and-picking-list-options-design.md`; SZ
  sets `false` = 不合拼),
  `components/picking/PickingBoxesSection.vue` (incl. the per-box
  **Scan item into box** cross-order toggle),
  `components/picking/PickingIssueBanner.vue` — detail sub-views.
- `components/PickingIssueReportModal.vue` — batch issue report dialog.
- `composables/useLabelScan.ts` + `utils/labelDecode.ts` + `utils/parseOcrScan.ts` —
  label parsing (raw value → `POST /scan/decode` server-side decode; OCR-text
  heuristics stay local on `matched:false`).
- `components/OutdatedWarningDialog.vue` — dismissible outdated date-code
  alert shown when a scan response carries `outdatedWarning` (picking scan
  page + put-away detail page).
- `composables/useScanMatchers.ts` — client-side matchers for put-away and
  measuring (`matchPicking` remains but picking no longer routes through it —
  the scan session validates in `usePickingScanQueue` instead).
- `services/adapters/backendWarehouse.ts` — picking + shipping-box methods.
- `apps/backend/src/routes/picking.ts` + `apps/backend/src/db/picking.ts` —
  `GET /picking-orders`, `GET /picking-orders/:id`,
  `POST /picking-items/:id/scan`, `POST /picking-orders/:id/claim-shelf-box`,
  `/packages/:id` verbs,
  `/shipping-boxes/:id*` lifecycle (incl. `POST /shipping-boxes/:id/scan`
  cross-order scan-to-box), `POST /picking-orders/:id/finish`
  (→ `{id, status, labelingPending, labelPrintingPending}`), `POST /picking-orders/report-issues`,
  `POST /picking-orders/:id/resolve-issue`,
  `POST /picking-orders/:id/label-printing-finish` + `GET
  /label-printing-orders` (the label-printing stage — see
  [Label Printing](../label-printing/ai-scope.md)),
  `POST /picking-orders/:id/labeling-finish` + `GET /labeling-orders` (the
  labeling stage — see [Labeling](../labeling/ai-scope.md)),
  `POST`/`DELETE /picking-orders/:id/work-lock`, `POST /picking-orders/reorder`.
- `apps/backend/src/db/outdated.ts` — supplier outdated date-code warnings:
  `checkPartScanOutdated` (brand→profile lookup + age check on the
  canonicalized YYWW code),
  `recordOutdatedWarning` (in-tx insert + `outdated.warning.created`),
  `unresolvedOutdatedWarningCount`, `assertNoUnresolvedOutdatedWarnings`
  (finish 409), `resolveOrderOutdatedWarnings`, `listOutdatedWarnings`;
  shared canonical YYWW rank helpers in `apps/backend/src/db/dateCode.ts`; admin
  routes in `apps/backend/src/routes/admin/outdatedWarnings.ts`
  (`GET /admin/outdated-warnings`, `POST /admin/outdated-warnings/resolve-order`
  — also re-runs the held receiving auto-clear `retryReceivingOrderClear`).
- `apps/backend/src/db/allocate.ts` — allocation engine: demands in
  `priority_seq` order, skips work-locked orders, open qty = `qty − Σ
  picking_packages`.
- `apps/backend/src/db/allocationSnapshot.ts` +
  `apps/backend/src/jobs/allocationSnapshot.ts` — UAT-only allocation
  snapshot/restore (spec
  `docs/superpowers/specs/2026-10-26-uat-allocation-snapshot-restore-design.md`):
  opt-in via `UAT_ALLOCATION_RECOVERY=on`, daily capture at `ALLOCATE_BACKUP`
  (default `17:45:00+0800`) / restore at `ALLOCATE_RECOVER` (default
  `08:00:00+0800`; both `HH:mm:ss±HHmm`) into the FK-free `allocation_snapshot_*` tables
  after the nightly upstream wipe; restore re-resolves by original id then
  business keys, re-inserts under the original allocation UUID (idempotent),
  releases conflicting automatic allocations with ledger rows, reports
  manual-pin conflicts, and reconciles ALL `allocated_qty` counters +
  `refreshAllocationStatus` afterwards (no `allocateAll`). Manual triggers:
  `POST /admin/allocation/snapshot` / `POST /admin/allocation/restore` in
  `apps/backend/src/routes/admin/allocation.ts`; restore persists the
  structured per-row report on the batch.
- Upstream picking-order sync is performed by an **external service** writing
  `picking_orders`/`picking_items` directly (the retired `PUT
  /picking-orders/:id` ingest route and ElectricSQL consumer are gone — see
  AGENTS.md "Upstream sync"); a synced change never auto-recomputes
  allocation — admins Re-allocate.

## Known limitations

- **Work lock is best-effort:** page leave releases via keepalive fetch, but
  an app kill/crash relies on the 10-min expiry — an abandoned order can hold
  its allocations for up to 10 minutes. No force-release yet (admin console
  revamp); no lock stealing.
- **Allocation ids are unstable between scan and boxing:** a recompute
  (manual Re-allocate / confirm-arrival) rebuilds an item's allocation rows
  with new ids until its
  packages are boxed, so the detail page re-fetches after every scan/box
  mutation instead of caching allocation ids (documented in
  `docs/backend/README.md`).
- Typed input simulates scanning; the Android native
  `RectangleDetection.scanLabel()` path is used in some camera flows but
  not all.
- The admin picking-list xlsx embeds an order-link QR
  (`warehouse://picking/<id>`); scanning it on the PDA opens the order's
  unified page directly (`/picking/unified/<id>` —
  `utils/orderScanRoute.ts` routes picking links there unconditionally;
  CN put-away links (`putaway-cn`) land on `/put-away/cn?task=`). Navigation is global —
  `useOrderScanNav` mounted in `app.vue` handles it from every page; the
  page-level `useHardwareScanner` only skips the value in its page handler.
  It must be scanned from a page without a symbology whitelist (home /
  picking list) — the unified page restricts the decoder to the item brands'
  barcode types, which may exclude QR.
- Matching depends on normalized text and may require manual review.

## Related specs/plans

- `docs/backend/api-design.md` §Picking
- `docs/superpowers/specs/2026-08-11-box-scoped-measuring-verify-design.md`
- `docs/superpowers/specs/2026-07-01-ocr-assisted-picking-design.md`
- `docs/superpowers/specs/2026-07-03-picking-issue-reporting-design.md`
- `docs/superpowers/specs/2026-07-27-admin-issue-handling-design.md`
- `docs/superpowers/specs/2026-07-27-admin-item-removal-and-audit-logs-design.md`
- `docs/superpowers/specs/2026-07-03-package-level-picking-design.md`
- `docs/superpowers/specs/2026-07-10-allocation-box-remark-design.md`
- `docs/superpowers/specs/2026-07-18-picking-scan-session-design.md`
- `docs/superpowers/specs/2026-10-12-picking-unified-detail-scan-design.md`
- `docs/superpowers/specs/2026-10-14-picking-scan-batch-validation-design.md`
- `docs/superpowers/specs/2026-10-26-picking-ocr-unified-review-design.md`
- `docs/superpowers/specs/2026-07-19-box-label-print-preprinted-id-design.md`
- `docs/superpowers/specs/2026-07-23-picking-priority-allocation-design.md`
- `docs/superpowers/specs/2026-07-29-whole-box-picking-claim-design.md`
- `docs/superpowers/specs/2026-09-11-user-subinventory-scope-design.md`
- `docs/superpowers/specs/2026-09-22-picking-allocated-skip-status-design.md`
- `docs/superpowers/specs/2026-09-30-picking-scan-cross-line-split-design.md`
- `docs/superpowers/specs/2026-10-02-picking-scan-label-record-design.md`
- `docs/superpowers/specs/2026-10-03-picking-scan-truth-and-aggregate-verify-design.md`
- `docs/superpowers/specs/2026-10-02-excel-order-barcode-scan-to-open-design.md`
- `docs/superpowers/specs/2026-10-07-supplier-outdated-datecode-warning-design.md`
- `docs/superpowers/specs/2026-10-26-uat-allocation-snapshot-restore-design.md`
- `docs/superpowers/specs/2026-10-27-picking-finish-label-print-prompt-design.md`
- `docs/superpowers/specs/2026-10-28-picking-labeling-step-design.md` (+ [Labeling AI scope](../labeling/ai-scope.md))
- `docs/superpowers/specs/2026-11-02-label-printing-step-design.md` (+ [Label Printing AI scope](../label-printing/ai-scope.md))
- `docs/superpowers/plans/2026-07-23-picking-priority-allocation.md`
- `docs/superpowers/plans/2026-07-12-picking-execution.md`
- `docs/superpowers/plans/2026-07-18-picking-scan-session.md`
- `docs/superpowers/plans/2026-07-19-box-label-print-preprinted-id.md`
