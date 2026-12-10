# Put-away — AI Scope and Remarks

## In scope

- List put-away candidates (in-hand receiving orders with unboxed received
  pieces) — manual mode.
- Task mode (flow config `steps.put-away.autoCreateTasks`, `warehouse_config`
  row `"flow"`): the list
  page shows the `put_away_tasks` queue instead (`GET /put-away-tasks`) — one
  pending task per receiving order, auto-created in the arrival-confirm tx,
  completed when the order is `clear` AND nothing is left in a staging box
  (2026-12: a picking-driven clear does NOT complete the task while
  staged-but-unassigned scans remain — the operator can still put the goods
  on shelves; the task completes when the scans are committed/deleted). The
  task detail (`GET /put-away-tasks/:id`) is
  the same per-order aggregate plus the task row.
- Optional task assignee (spec
  `docs/superpowers/specs/2026-11-01-task-assignee-design.md`):
  `put_away_tasks.assignee` / `put_away_tasks_cn.assignee` (nullable username,
  no FK) filter the task list + detail (detail 404s for others), and
  `GET /put-away/candidates` hides an order whose task is assigned to another
  user (LEFT JOIN). NULL = visible to all; admin-managed via
  `GET`/`PATCH /admin/task-assignment`.
- CN variant (flow config `cnReceiving`, spec
  `docs/superpowers/specs/2026-10-16-customer-receiving-upload-design.md`):
  CN warehouses work a dedicated CN task queue instead — `GET
  /put-away-cn/tasks(/:id)` + `POST /put-away-cn/tasks/:id/complete`
  (`apps/backend/src/routes/putawayCn.ts` + `src/db/putawayCn.ts`, every
  route 404s while the flag is off). Tasks live in `put_away_tasks_cn`
  (one per CN receiving order — created by the PDA manual-receiving commit,
  or by the receiving-scan finalize on the PDF path, and only when the
  order has ≥1 clean (ok) scanned item; spec
  `docs/superpowers/specs/2026-11-01-cn-receiving-scan-design.md`);
  completion
  writes per-item `put_away_qty` updates + a single PUT_AWAY `on_hand` ledger
  row (no dock row — the CN path has no RECEIVE_TO_DOCK ledger) with no
  `inventory_lot_sources` row (the CN item id lives in the ledger metadata,
  `reference_type 'receiving_order_cn'`); a full put-away flips the order
  `clear`; CN stock takes part in allocation only after put-away completes and
  the admin re-allocates (manual-only).
  The PDA side is the SAME put-away pages branching on the flag, not a
  separate page set: `useFlowSteps.ts` exposes a shared `cnReceiving` ref
  (from `GET /config`), and `pages/put-away/index.vue` / `[id].vue` switch
  their data source to `WarehouseService.listCnPutAwayTasks` /
  `getCnPutAwayTaskDetail` / `completeCnPutAwayTask` (the adapter normalizes
  the `/put-away-cn/*` responses into the standard put-away types; the
  standard flow is byte-identical when the flag is off). Behavioral
  differences vs the standard flow: no server-side staging and no
  `put-away-scans`/`put-away-commit`/shelf-box endpoints — scans stage
  locally on the device (the ad-hoc-put-away staging model), the shelf
  selection is sticky-first, and a sticky footer "Put away N pcs" button
  batch-confirms every staged scan in one
  `POST /put-away-cn/tasks/:id/complete` call. Label matching uses
  `findCnPutAwayTargets` in `utils/putAwayScan.ts` (part keys + `ctnNo`,
  since CN items carry carton numbers).
  **Carton-QR box dialog (spec
  `docs/superpowers/specs/2026-11-18-cn-putaway-box-qr-design.md`)**: a scan
  of the carton's printed QR (`0;INVOICE;boxSeq;totalBoxes;itemCount;…;Made
  In China;`, parsed by `utils/cnBoxQr.ts`) opens a box-scoped dialog on the
  detail page — the invoice's items filtered to the resolved `ctn_no`
  (distinct numeric ctn_no sorted numerically, 1-based boxSeq index; the
  aggregate's items carry `invoiceNo` for per-invoice scoping). Inside the
  dialog a line is selected ONLY by scanning the physical item's QR
  (`scanBoxItem` — spec
  `docs/superpowers/specs/2026-11-22-cn-putaway-box-item-scan-design.md`;
  row taps do nothing). The scanned label is the batch source of truth: the
  staged piece carries the decoded dateCode/lotCode/coo/cow/drawingNo, a
  declaration mismatch toasts a warning but the scanned values win, and the
  batch commit posts them per item — `completeCnPutAwayTx` uses a provided
  field over the receiving declaration (absent falls back), writes the
  effective values onto the lot (incl. `inventory_lots.drawing_no`) and the
  ledger, and stamps them back onto the `receiving_invoice_items_cn` row.
  The next shelf scan stages the selected piece with `boxId = ctn_no`;
  closing the dialog keeps staged pieces for the unchanged batch commit. The
  QR's item tail is never parsed — the DB is authoritative.
  **Batch accumulation (spec
  `docs/superpowers/specs/2026-12-10-cn-putaway-box-batch-review-manual-design.md`)**:
  item scans inside the dialog no longer replace a single selection — they
  APPEND to `boxSelection` (one entry per scanned/confirmed label, its own
  batch fields riding along), the dialog lists the accumulated pending rows
  (part / qty / batch summary / × remove), and ONE shelf scan stages every
  entry onto that shelf in one `addCnPieces` pass, clears the list and
  KEEPS the dialog open on the same box. Dedup (serial / verbatim raw) is
  still applied at scan time; the guards only move into the seen-sets at
  stage time. Closing or switching boxes with pending entries flushes them
  to the page-level pending list as shelf-less scans with the old box's
  ctnNo (the next shelf scan claims them via `selectShelf`).
  **Manual box picker (選箱, spec
  `docs/superpowers/specs/2026-12-04-cn-putaway-box-picker-exact-qty-design.md`)**:
  cartons without a printed QR open the same dialog via the 選箱 button —
  `listCnBoxes` (`utils/cnBoxQr.ts`) lists the task's boxes with the same
  resolveCnBox numbering, `CnBoxPickerDialog.vue` rows are tappable (done
  boxes struck through/disabled), and while the picker is up a carton QR or
  a carton barcode matching exactly one listed ctn opens that box.
  **Exact-qty in-box matching**: inside the dialog the matcher nets the box's
  lines against locally staged pieces and passes `exactQtyFirst` to
  `findCnPutAwayTargets` — a label whose qty equals one line's remaining
  goes wholly to that line (one product on several lines), else the FIFO
  split runs; the free-scan path keeps pure FIFO.
  **Scan-products-first pending dialog (spec
  `docs/superpowers/specs/2026-12-04-cn-putaway-pending-scan-dialog-design.md`)**:
  the free-scan path no longer gates on a sticky shelf — with none set, a
  matched label stages shelf-less (`addCnPieces` reads `selectedShelf`) and
  `CnPendingScanDialog.vue` lists every shelf-less piece (running total,
  per-row remove releasing the client-side `serialNo` dedup on
  `PutAwayScan`); the shelf scan falls through to `selectShelf`, which
  assigns the shelf to all shelf-less pieces and closes the dialog; a
  carton QR opens the box dialog and closes the pending dialog (pieces
  stay staged). The camera/OCR path still requires a shelf first.
  **Box-dialog camera review (spec
  `docs/superpowers/specs/2026-12-10-cn-putaway-box-batch-review-manual-design.md`)**:
  the dialog's camera capture no longer applies directly — the parsed
  result opens `CnBoxScanReviewModal.vue` (multi-item label review pattern,
  one row: part picked from the box's lines with the select value AS the
  scan identity, editable qty / date code / lot code, COO/COW/drawing-no
  read-only chips); confirm routes through `applyBoxScan` (appends to the
  accumulation). QR-only captures keep their verbatim raw for the dedup
  guard. **Manual line entry**: a 手動輸入 toggle in the dialog reveals an
  inline form (SearchableSelect over the box's not-done lines by LINE id,
  typed qty, optional date/lot codes); confirm validates qty against the
  line's remaining (netted by staged AND pending) and appends the same kind
  of pending entry — no dedup, no mismatch warning (the operator's typed
  values are the source of truth).
- Show the put-away detail as **one aggregate read**
  (`GET /receiving-orders/:id/put-away`): expected invoice items (with
  remaining qty and a per-item shelf/box suggestion —
  `suggestedShelfCode` / `suggestedBoxId` / `suggestionReason`, ranked
  within the item's org + sub-inventory (the partition pair lives on
  receiving ITEMS — items with no pair get no suggestion): most recent OPEN
  shelf box containing the same part → shelf of the most recent lot of the
  same part →
  first shelf whose advisory `shelves.sub_inventory_scopes` contain the
  item's org + sub-inventory pair;
  `steps.put-away.suggestShelf=off` suppresses it; advisory only, computed
  at read time, never stored), materialized inventory lots, staging scans,
  and the non-staging shelf boxes with their item rows.
- Scan physical pieces (client-side label validation against supplier QR
  templates). **Shelf-direct flow (spec
  `2026-10-06-put-away-shelf-direct-design.md`)** — the operator never sees a
  box. Commit rule: a scan commits onto the selected shelf iff one is
  selected (banner with × to deselect); otherwise it waits in the pending
  list. A shelf QR scan selects the shelf and — when pieces are pending —
  prompts "Put N pcs to shelf X?": confirming calls
  `POST /receiving-orders/:id/put-away-commit`, which assigns every pending
  scan onto the shelf in ONE backend tx (the order's box there is
  found-or-created invisibly; `shelfCode` on `put-away-scans` does the same
  Pending scans live inside each item's expanded detail (under the matching
  invoice line) alongside the **committed scans** (the aggregate's `scans[]`
  carries every scan of the order — pending ones have `shelfCode: null`,
  committed ones carry their shelf + box): pending rows offer **Add to
  shelf** (enabled with a shelf selected; commits just that row via
  `put-away-commit` with `scanIds`) and **Remove** (hard-delete, mis-scan
  correction); committed rows show their shelf/box and offer **Remove from
  shelf** (`DELETE /shelf-boxes/:boxId/scans/:scanId` — reverses the lot +
  ledger, moving the qty back to pending; 409 `lot_has_pick_allocations` when
  the lot feeds pick allocations). A `BOX-*` scan is rejected with an
  informational toast — boxes are not used in this flow. The detail list is
  grouped by part number — ALL invoice lines of one part render as a
  single card with summed qty (`utils/putAwayGroups.ts`
  `groupPutAwayItems`, spec `2026-10-05-put-away-part-grouping-design`),
  ordered by part number (numeric-aware; CN mode keeps po_line → part_no).
  Fully put-away groups stay on the list — dimmed with a green "Done"
  chip and no scan buttons — instead of disappearing; the scan-match pool
  (`visibleItems`) still excludes them. The Done display is deliberately
  NOT the backend `remainingQty` (which nets out allocations): it checks
  `putAwayQty + stagedQty >= receivedQty − pickedQty`
  (`putAwayGroupComplete`) plus nothing staged, so a part whose stock was
  allocated to picking orders does not read Done while the operator has
  unscanned pieces — such not-done groups carry a warning chip
  "已分配揀貨 {qty} 件" (i18n `putAway.lotsPanel.allocatedChip`) explaining
  the gap; scanning the allocated portion still 409s
  (`scanned_qty_exceeds_remaining`) until the allocation is released.
  Expanding the card lists the member lines with their per-line remaining +
  batch values. One label's qty may span several same-part lines (a 20300
  package against 300 + 20000 lines): every write path splits the qty FIFO
  across the group's lines into one `recordPutAwayScan` per line
  (`utils/putAwayScan.ts` `findPutAwayTargets`) — hardware gun scan, OCR
  review apply (`matchPutAway` matches against the review context's
  `putAwayItems` = all visible order lines, so a part number corrected in
  the review form can re-match any line; an unchanged part still spans only
  its own group's lines), and the multi-item table. The hardware scanner
  is armed on the detail page: a QR/wedge scan parses via the supplier
  templates and applies immediately. Item-first mode (opt-in): the per-card
  "Gun scan" button on `PutAwayLotsPanel.vue` emits `arm-scan`; the page
  holds `armedItemId` as the armed part GROUP's key (toggle to disarm,
  another card re-arms) and the armed card shows a highlighted border + badge
  + hint. Scanner routing: shelf QR (exact shelf-code match, sticky
  `selectedShelf`) → `BOX-*` (toast) → armed group (strict
  `findPutAwayTargets` against that group's lines only, same
  `errors.scanned_part_does_not_match_item` toast on mismatch) → free-match.
  A successful armed scan stays armed; the armed state auto-clears when a
  reload finds the group fully put away (done groups stay on the list but no
  longer accept scans). The per-card camera OCR button opens
  a review step first: a single parsed record pops the
  `LabelScanReviewModal` confirm form (`confirmSingleMatch: true`); a
  multi-item (carton) label pops the shared `ScanMultiItemModal` table and
  rows are applied one by one. All write paths thread the selected shelf
  (`shelfCode`) so reviewed scans follow the same commit rule as gun scans.
  The review form's Apply re-matches the EDITED fields before writing (spec
  `2026-10-07-label-scan-review-edits-and-country-dropdown-design`), and
  `recordPutAwayScan` fills only the batch fields the invoice item still has
  NULL (COALESCE fill — an existing item value always wins over the scanned
  one). Part no in the form is a select over
  the order's visible lines (the review context's `putAwayItems` carries ALL
  visible lines so a corrected part re-matches; matching still splits FIFO
  over the selected part's lines only). COO/COW are country dropdowns
  (`CountrySelect` over the `country_list` master via `useCountryList` →
  `GET /admin/countries`, value = ISO code, names localized client-side via
  the `countryLabels` locale map) and default to EMPTY — the operator picks
  explicitly; OCR-parsed values stay as raw extra options.
- Whole-carton scan (spec
  `docs/superpowers/specs/2026-11-10-put-away-carton-scan-design.md` — the
  put-away port of picking's carton scan): a scan that matches no order line
  as a label is tried against the lines' `ctn_no`
  (`matchPutAwayCarton` in `utils/putAwayScan.ts` — exact, then containment
  since carton barcodes wrap the ctn_no, e.g. KOA `TCX273` → `X273`; ctn_no
  under 4 chars exact-only; order-wide, ignores the armed group). The
  aggregate's expected items carry `ctnNo`
  (`rii.ctn_no AS "ctnNo"` in `getPutAwayAggregate`). Standard mode confirms,
  then writes one `recordPutAwayScan` per carton line at full remaining qty
  (batch from the receiving declaration, serial null, carton barcode as `raw`
  on the first line only to respect the per-order raw dedup); pending pieces
  commit on the next shelf scan as usual. CN mode stages the lines locally —
  shelf-less allowed (the next shelf scan backfills `shelfCode`; `commitCn`
  refuses while a staged piece has none). A session `Set` of scanned carton
  raws rejects repeats (`putAway.carton.duplicate`). Same no-label-check /
  no-serial trade-off as skip-scan.
- Skip-scan shelve-without-scanning (flow config `steps["put-away"].skipScan`,
  default false, spec
  `docs/superpowers/specs/2026-11-04-put-away-skip-scan-design.md`): each
  not-done part-group card renders a checkbox (the `AppListRow` leading slot)
  selecting the group's whole remaining qty. A shelf QR scan while any groups
  are checked takes precedence over the sticky-shelf/pending-commit path and
  shelves the selection after a confirm prompt — standard mode writes one
  `recordPutAwayScan` per member line (`qty = remainingQty`, batch fields from
  the receiving declaration, serial null, shelf attached — no new backend
  endpoint); CN mode stages the lines locally onto that shelf for the batch
  confirm. Selection lives in the page's `selectedKeys` set, is pruned on
  reload (done/disappeared groups drop out), and clears after commit. The
  line selection helper is `skipScanLines` in `utils/putAwayGroups.ts`.
  Trade-off: no physical-label verification and no serial capture.
- Scanner symbology whitelist: while the detail page is open, the hardware
  decoder is restricted to the supplier profile's `barcode_types` (when set),
  but the shelf/box QR symbologies always stay enabled — shelf scanning is
  core to this flow (`useSupplierSymbologyScope(..., { withShelfCodes: true })`,
  xcheng/Movfast + Honeywell); restored on page leave.
- Boxes exist in the data model but are invisible to the operator: every
  commit lands in a `shelf_boxes` row found-or-created per (order, shelf)
  (`ensureOrderShelfBoxTx` — reuse the open box holding the order's items →
  adopt an empty open box on the shelf → create with the order's pair), so
  `inventory_lots`, `inventory_lot_sources`, the PUT_AWAY ledger, allocation
  sources, stock search, and the sync feed keep their exact box-era shape.
  The old operator-facing box UI (box list, scan-box dialog, active box,
  close/cancel, per-scan box dropdowns, staging-box QR) is removed.
- Select a destination shelf by scanning its QR code (the shelf list comes
  from the `/admin/shelves` CRUD read).
- Outdated date-code scan warnings (spec
  `docs/superpowers/specs/2026-10-07-supplier-outdated-datecode-warning-design.md`):
  when a put-away scan's label date code is older than the item part
  brand's `brand_config.outdated_limit_months` (NULL = no check; migrated
  from the order supplier's `supplier_profiles` limit 2026-12-16 — spec
  `docs/superpowers/specs/2026-12-02-brand-config-qr-profiles-design.md`),
  the scan still succeeds but records an `outdated_scan_warnings` row inside
  the scan tx (its `supplier_code` column carries the BRAND key) and the
  `POST /receiving-orders/:id/put-away-scans` response
  carries `outdatedWarning: {supplierCode, dateCode, limitMonths}` — the
  detail page shows the dismissible `components/OutdatedWarningDialog.vue`
  alert and scanning continues. The put-away commit is NOT blocked; instead
  the auto-clear (`tryMarkReceivingOrderClear`, which completes the put-away
  task only when nothing is left in a staging box) is held while the order has unresolved warnings — the order
  stays `in_hand`. `GET /put-away/candidates`, `GET /put-away-tasks` and the
  `GET /receiving-orders/:id/put-away` aggregate carry
  `outdatedWarningCount` (unresolved) → warning chip when > 0. An admin
  resolves the whole order's warnings
  (`POST /admin/outdated-warnings/resolve-order`), which also re-runs the
  held auto-clear (`retryReceivingOrderClear`) so the order clears on
  resolution. SSE: `outdated.warning.created` /
  `outdated.warning.resolved` (topics `/admin/outdated-warnings` +
  `/receiving-orders`). Backend module: `apps/backend/src/db/outdated.ts`
  (shared with the picking flow).

## Out of scope

- Velocity/zone/capacity-aware slotting (the suggestion hint is
  same-part-box / existing-stock / org-affinity only; fixed slots would be a
  new `suggestShelf` strategy). `shelves.sub_inventory_scopes` is advisory — it
  ranks suggestions but is not enforced at scan time. It is a
  jsonb array of `{ orgId, code }` pairs (a shelf can serve several
  sub-inventories, org-scoped since codes repeat across orgs), edited with an
  org-grouped picker in the admin shelves CRUD.
- Forklift or robot integration.
- Multi-step directed put-away with confirmation checkpoints.
- Operator assignment / work locks on put-away tasks; manual
  complete/cancel task endpoints.

## Key files

- `pages/put-away/index.vue` — candidate list.
- `pages/put-away/[id].vue` — detail page (shelf banner, pending panel,
  part-group item cards; title/status badge/supplier info registered into the
  app header via `composables/usePageHeader.ts`; armed hardware scanner +
  camera OCR scan entry with single-record form / multi-item table review).
- `utils/putAwayScan.ts` — `findPutAwayTargets` FIFO split of one scan's qty
  across same-part lines (plus the legacy single-line `findPutAwayTarget`),
  `matchPutAwayCarton` whole-carton `ctn_no` matching (exact → containment),
  and `classifyPutAwayScan` shelf/box/item scan routing (tests in
  `tests/putAwayScan.test.ts`).
- `utils/putAwayGroups.ts` — part-group display model for the detail page:
  `groupPutAwayItems` (summed qty per part, staged qty folded in),
  `putAwayGroupFieldValue` (qty fields summed, batch fields distinct-joined),
  and `skipScanLines` (per-line portions of the skip-scan selection).
- `components/ScanMultiItemModal.vue` — shared multi-item label table (also
  used by the picking scan session).
- `components/OutdatedWarningDialog.vue` — dismissible outdated date-code
  alert shown when a scan response carries `outdatedWarning`.
- `components/put-away/PutAwayLotsPanel.vue` — expected items as part-group
  cards built on the shared `AppListRow` (same config-driven design as the
  receiving/picking detail rows): identity field = title, collapsed meta =
  the configured `putAwayDetail.itemFields` ("Label: value" segments, empty
  omitted — `suggested_shelf` renders the group suggestion) + the carton's
  箱號 segment when any member line carries a `ctnNo` (hard-rendered, not
  config-gated, so pre-box_id configs still see it; `box_id` is also wired
  in `putAwayItemFieldValue` → `item.ctnNo`, so the configured expanded
  `box_id` DetailRow shows it too) + a Total/Scanned/Put-away progress line,
  expanded = the configured `expandedFields` + member lines (each showing its
  per-line carton when present) + the line's pending scans (per-row
  Add-to-shelf / Remove); per-card "Gun scan" button (`arm-scan` emit) +
  armed-card styling driven by the group-key `armedItemId` prop. The detail
  page's app-header title renders through the put-away list's title
  template (`viewListRow("put-away", …)`), same as the list rows.
- `composables/useScanMatchers.ts` — client-side `matchPutAway` validation
  against the reviewed card's part-group member lines (aggregate remaining);
  apply splits FIFO into `WarehouseService.recordPutAwayScan` calls per line,
  threading the selected shelf (`shelfCode`) so reviewed scans follow the
  same commit rule as gun scans.
- `services/adapters/backendWarehouse.ts` — put-away methods
  (`recordPutAwayScan` with `shelfCode`, `commitPutAwayToShelf`,
  `removePutAwayScannedPiece`).
- `apps/backend/src/routes/putaway.ts` + `apps/backend/src/db/putaway.ts` —
  `GET /put-away/candidates`, `GET /receiving-orders/:id/put-away`,
  `POST /receiving-orders/:id/put-away-scans` (optional `shelfCode`/`shelfBoxId`
  = commit straight onto the shelf/box in one tx),
  `POST /receiving-orders/:id/put-away-commit` (all/selected pending scans
  onto a shelf in one tx), `DELETE /put-away-scans/:scanId`,
  `/shelf-boxes*` lifecycle kept for admin/debug (lot materialization +
  receiving-order auto-clear; reversal path for committed stock).
- `apps/backend/src/db/putawaytasks.ts` — task mode: `createPutAwayTaskTx`
  (called from `confirmReceivingArrival` when `autoCreateTasks` is on),
  `completePutAwayTaskTx` (called from `tryMarkReceivingOrderClear`),
  `listPutAwayTasks`, `getPutAwayTaskDetail` (+ shelf suggestion).
- `apps/backend/src/routes/putawayCn.ts` + `apps/backend/src/db/putawayCn.ts`
  — CN put-away variant (`cnReceiving` flag): `GET /put-away-cn/tasks(/:id)`,
  `POST /put-away-cn/tasks/:id/complete` (`completeCnPutAwayTx` — on-hand lot
  upserts + PUT_AWAY `on_hand` ledger rows, `reference_type
  'receiving_order_cn'`).
- `apps/pda/pages/put-away/index.vue` + `apps/pda/pages/put-away/[id].vue` +
  `apps/pda/composables/useFlowSteps.ts` (`cnReceiving` ref) — the same
  put-away pages dual-source: CN mode reads/executes CN tasks via
  `WarehouseService.listCnPutAwayTasks` / `getCnPutAwayTaskDetail` /
  `completeCnPutAwayTask` (adapter-normalized to the standard put-away
  types), stages scans locally (no staging endpoints), and batch-confirms
  from the sticky footer; CN label matching in
  `apps/pda/utils/putAwayScan.ts` `findCnPutAwayTargets` (part keys +
  `ctnNo`).

## Known limitations

- Shelf selection is manual; no validation of shelf capacity or restrictions.
- Scanned pieces are tracked per receiving invoice item. The app does not
  support splitting a single scanned piece across multiple shelves.
- Moving committed stock between shelves is not supported (reverse + re-scan
  instead).
- Put-away scans dedup on the full raw QR string (since migration 0061,
  `shelf_box_items.raw` — unique index; mirrors the receiving raw dedup):
  the PDA sends the scanned label value on the first FIFO-split portion of a
  scan, and a repeat raw on the same receiving order is rejected with 409
  `label_already_scanned` (deleting the scan frees it). Scans without a raw
  (serial-only paths) fall back to the part-scoped `serialNo`, compared only
  against other raw-less rows — KOA reel labels reuse segment-6 serial values
  across parts AND lots of one delivery (observed 2026-10-21: 133J and 563J
  reels both "S603"; 5 part+serial collisions across different lots in the
  96-label KOA sample), so a serial-only key false-rejects different physical
  labels. The skip-scan bulk path (no label) is not deduped; the multi-item
  table modal sends neither raw nor serial.

## Related specs/plans

- `docs/backend/api-design.md` §Put-away
- `docs/superpowers/specs/2026-08-10-put-away-tasks-design.md`
- `docs/superpowers/specs/2026-08-12-put-away-shelf-org-suggestion-design.md`
- `docs/superpowers/specs/2026-08-10-flow-config-design.md`
- `docs/superpowers/specs/2026-07-03-cancel-empty-box-design.md`
- `docs/superpowers/specs/2026-07-06-put-away-scan-first-design.md`
- `docs/superpowers/plans/2026-07-06-put-away-scan-first.md`
- `docs/superpowers/specs/2026-07-20-put-away-scan-box-design.md`
- `docs/superpowers/specs/2026-10-02-put-away-item-first-scan-design.md`
- `docs/superpowers/specs/2026-10-05-put-away-scan-box-shelf-design.md`
- `docs/superpowers/specs/2026-10-05-put-away-part-grouping-design.md`
- `docs/superpowers/specs/2026-10-06-put-away-shelf-direct-design.md`
- `docs/superpowers/specs/2026-11-04-put-away-skip-scan-design.md`
- `docs/superpowers/specs/2026-11-10-put-away-carton-scan-design.md`
- `docs/superpowers/specs/2026-10-07-supplier-outdated-datecode-warning-design.md`
- `docs/superpowers/specs/2026-10-16-customer-receiving-upload-design.md`
