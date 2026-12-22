# Code Map

Page and component locations mapped to source files.

## Pages

| Page | Route | Source file |
|------|-------|-------------|
| Login | `/login` | `pages/login.vue` |
| Server picker | `/server` | `pages/server.vue` (backend-only switch via `middleware/00-server-host.global.ts`, backend list/storage `utils/serverHost.ts`, web-host fallback page `public/maintenance.html`) |
| Home / Menu | `/` | `pages/index.vue` |
| Picking list | `/picking` | `pages/picking/index.vue` |
| Picking detail | `/picking/:id` | `pages/picking/[id].vue` or equivalent |
| Picking unified detail + scan (evaluation build; what the picking list currently opens) | `/picking/unified/:id` | `pages/picking/unified/[id].vue` |
| Label-printing list (打印標籤 queue — finished picking orders pending label printing) | `/label-printing` | `pages/label-printing/index.vue` |
| Label-printing detail (rule print list + Finish printing) | `/label-printing/:id` | `pages/label-printing/[id].vue` (embeds `components/picking/LabelPrintRulesPanel.vue`) |
| Print product label (打印產品標籤 — standalone part-label form, scan prefill; print method TBD) | `/print-product-label` | `pages/print-product-label.vue` |
| Labeling list (待貼標籤 queue — finished picking orders pending labels) | `/labeling` | `pages/labeling/index.vue` |
| Labeling detail (rule print list + Finish labeling; template-mode pairing + per-field diff overlay + external qty-budget rows) | `/labeling/:id` | `pages/labeling/[id].vue` (embeds `components/picking/LabelPrintRulesPanel.vue`; verify diff via `components/labeling/VerifyDiffDialog.vue` + `utils/labelVerifyDiff.ts`) |
| Label Check list (檢查 queue — opt-in standalone pairing verify after 貼標) | `/label-check` | `pages/label-check/index.vue` |
| Label Check detail (sticky product scan + per-label pairing; no finish button — auto-clears; template-mode pairing + per-field diff overlay + external qty-budget rows) | `/label-check/:id` | `pages/label-check/[id].vue` (+ `components/labeling/VerifyDiffDialog.vue`, `utils/labelVerifyDiff.ts`) |
| Receiving list | `/receiving` | `pages/receiving/index.vue` |
| Receiving detail | `/receiving/:id` | `pages/receiving/[id].vue` or equivalent |
| CN receiving scan list (收貨掃描 — CN orders at `scanning` with progress; `cnReceiving` flag on) | `/receiving-cn-scan` | `pages/receiving-cn-scan/index.vue` |
| CN receiving scan detail (shared multi-user pool, part-only groups with 已掃描 (N件) scan-count badges, revision-gated detail, idempotent scans + CN manual entry, atomic group corrections, terminal SSE, 掃箱 one-shot box credit) | `/receiving-cn-scan/:id` | `pages/receiving-cn-scan/[id].vue` (+ `utils/cnScanGroups.ts`, `utils/cnReceivingScan.ts`, `utils/clientRequestId.ts`, `utils/commitOutcome.ts`, box scan: `utils/cnScanBox.ts` + `components/receiving-cn-scan/CnScanBoxDialog.vue` over `utils/cnBoxQr.ts`; CN-only retry mode in `components/ManualEntryModal.vue`) |
| Manual receiving (手動收貨 — local staging of order-no chips + scanned labels, one-call commit via `POST /receiving-cn/manual-receipts`; home tile gated by the `cnReceiving` flag) | `/manual-receiving` | `pages/manual-receiving/index.vue` (dedup/qty helpers `utils/manualReceiving.ts`) |
| Put-away list (dual-source: standard tasks, or CN tasks when the `cnReceiving` flag from `useFlowSteps` is on) | `/put-away` | `pages/put-away/index.vue` |
| Put-away detail (dual-source: standard flow, or CN local-staging flow — sticky shelf, sticky-footer batch confirm via `completeCnPutAwayTask`; flag from `useFlowSteps`) | `/put-away/:id` | `pages/put-away/[id].vue` or equivalent |
| Pack queue | `/pack` | `pages/pack/index.vue` (derived order queue with pack progress) |
| Pack order | `/pack/:id` | `pages/pack/[id].vue` (work-lock, current-box switcher, single scan stream → `scanPack` (box-per-item mode toggle posts `newBox`), per-box contents + move, box-per-item selection bar → `boxPerItem`, per-box outer label) |
| Packaging list (打包 — verified orders awaiting the weight/box/pallet confirm; `packaging` step on) | `/packaging` | `pages/packaging/index.vue` (+ `utils/packaging.ts` not pending detector) |
| Packaging detail (weight + boxes/pallets toggle + confirm) | `/packaging/:orderId` | `pages/packaging/[orderId].vue` |
| Goods verify queue | `/goods-verify` | `pages/goods-verify/index.vue` |
| Put-back queue (returned stock of upstream-cancelled orders) | `/put-back` | `pages/put-back/index.vue` |
| Put-back detail (item cards with source shelf; hardware shelf-scan sets the fallback; Complete credits all pending items) | `/put-back/:id` | `pages/put-back/[id].vue` |
| Internal transfer queue (confirmed orders to pick + finished unlinked orders to shelve) | `/internal-transfer` | `pages/internal-transfer/index.vue` |
| Internal transfer detail (one continuous WCL-grouped batch: checkbox remainder + real QR + per-date-code Split quantity, automatic allocated sources, destination-only scans, exact split review, atomic commit + safe retry; no Advanced/legacy operator controls) | `/internal-transfer/:id` | `pages/internal-transfer/[id].vue`, `components/internal-transfer/{TransferGroupList,TransferEntryDialog,TransferBatchConfirmModal}.vue`, `utils/internalTransferBatch.ts` |
| Goods verify detail | `/goods-verify/:id` | `pages/goods-verify/[id].vue` |
| Stock Search | `/stock-search` | `pages/stock-search/index.vue` (filters via `components/FilterChipGroup.vue` chip multi-selects) |
| Ad-hoc Put-away | `/ad-hoc-put-away` | `pages/ad-hoc-put-away/index.vue` (supplier selection, scan, review list, location/shelf selection, confirm) |
| Shelf Exchange | `/shelf-exchange` | `pages/shelf-exchange/index.vue` (step state machine — source shelf → item label → target shelf, confirm via `components/ShelfExchangeConfirmModal.vue`) |
| Print product label (single-label print test) | `/print-product-label` | `pages/print-product-label.vue` (data `GET /labels-data` in `apps/backend/src/routes/labels.ts`) |
| Settings (global text size) | `/settings` | `pages/settings.vue` (sizing state `composables/useFontSize.ts`, applied at startup by `plugins/font-size.client.ts`, persisted per-device in `localStorage` key `warehouse-font-size`; all app CSS sizes in `rem` off the `html` base, default 24px — see `assets/css/main.scss`) |

## Layouts and global UI

| UI element | Source file |
|------------|-------------|
| Default layout | `layouts/default.vue` |
| App header | `components/AppHeader.vue` |
| Language switcher | `layers/i18n/components/LanguageSwitcher.vue` |
| Toast notifications | `components/ToastHost.vue`, `composables/useToast.ts` |
| Auth route guard (restores the stored session on every navigation and redirects to `/login`; `/server` stays reachable logged out) | `middleware/auth.global.ts` |
| Inline spinner | `components/InlineSpinner.vue` |

## Shared detail primitives

| Component | Source file |
|-----------|-------------|
| Detail page title/badge/actions registration | `composables/usePageHeader.ts` |
| DetailRow | `components/DetailRow.vue` |
| Status badge (inline) | `composables/useStatusBadge.ts` |
| EmptyState | `components/EmptyState.vue` |
| ScanFab | `components/ScanFab.vue` |
| FilterChipGroup (tap-to-toggle chip multi-select for filter panels; search box when > 8 options, grouped option headings, scrollable list) | `components/FilterChipGroup.vue` |
| List rows (`.list-panel` / `.list-row` / `.list-toolbar` CSS, incl. expandable rows + group headers) | `assets/css/main.scss` |
| AppListRow (shared list-row component; `mineText` prop renders the `badge--assigned` assigned-to-me badge — driven by `composables/useAssignedToMe.ts` comparing the row's `assignee` to the logged-in username on the eight queue list pages) | `components/AppListRow.vue` (`badge--assigned` style in `assets/css/main.scss`) |

## Modals

| Modal | Source file |
|-------|-------------|
| BugReportModal (report a bug: route-curated category chips + note + optional resized photo, submits with the activity trail) | `components/BugReportModal.vue` (opened from the 🐞 button in `components/AppHeader.vue`; trail buffer `utils/activityLog.ts` fed by `services/apiClient.ts`, `composables/useHardwareScanner.ts`, `composables/useLabelScan.ts`, `layouts/default.vue`) |
| LabelScanReviewModal | `components/LabelScanReviewModal.vue` |
| ReceivingScanReviewModal | `components/receiving/ReceivingScanReviewModal.vue` |
| ReceivingScanMultiItemModal | `components/receiving/ReceivingScanMultiItemModal.vue` |
| PickingScanReviewModal (unified one/many-item full-form OCR review with add/remove and per-item results) | `components/picking/PickingScanReviewModal.vue` |
| ScanMultiItemModal (put-away part/qty table) | `components/ScanMultiItemModal.vue` |
| BoxMeasurementsModal | `components/BoxMeasurementsModal.vue` |
| ReportIssueModal | `components/ReportIssueModal.vue` |
| PickingIssueReportModal | `components/PickingIssueReportModal.vue` |
| SelectShelfDialog | `components/SelectShelfDialog.vue` |
| OutdatedWarningDialog (outdated date-code scan alert; globally mounted in `layouts/default.vue`, fed by the scan responses' `outdatedWarning`) | `components/OutdatedWarningDialog.vue` |

## Put-away

| Component | Source file |
|-----------|-------------|
| Put-away lots panel (part-group cards; pending scans inside each item's expanded detail) | `components/put-away/PutAwayLotsPanel.vue` |
| Part-group model (summed display rows) | `utils/putAwayGroups.ts` (`groupPutAwayItems`, `putAwayGroupFieldValue`) |
| Hardware-scan item matching (free-match + armed group-first, FIFO split across same-part lines; CN variant `findCnPutAwayTargets` matches on part keys + `ctnNo`, optional `exactQtyFirst` — a label whose qty equals one line's remaining goes wholly to that line, box dialog only) | `utils/putAwayScan.ts` (`findPutAwayTargets` / `findCnPutAwayTargets`; armed state `armedItemId` = group key in `pages/put-away/[id].vue`) |
| CN box dialog + manual box picker (carton QR opens the dialog; the picker button lists the task's boxes — same resolveCnBox numbering via `listCnBoxes` — with tappable rows for cartons without a QR, and while open a carton QR/barcode opens that box) | `components/put-away/CnBoxDialog.vue` (accumulated pending rows + 手動輸入 inline form), `components/put-away/CnBoxPickerDialog.vue`, `components/put-away/CnBoxScanReviewModal.vue` (camera-capture review), `utils/cnBoxQr.ts` (`parseCnBoxQr` / `resolveCnBox` / `listCnBoxes`), scan routing + `openBoxDialogManual` + batch-accumulation stage/flush in `pages/put-away/[id].vue` |
| CN scan-products-first pending dialog (no shelf-first gate — shelf-less staging + accumulating list; the shelf scan claims everything via `selectShelf`) | `components/put-away/CnPendingScanDialog.vue`, `handleCnItemScan`/`handleCnCartonScan`/`removeCnPendingScan` in `pages/put-away/[id].vue` |

## Picking

| Component | Source file |
|-----------|-------------|
| Items section | `components/picking/PickingItemsSection.vue` |
| Boxes section | `components/picking/PickingBoxesSection.vue` |
| Choose-box dialog (cross-order box picker, arms scan-into-box) | `components/picking/ChooseBoxDialog.vue` |
| Issue banner | `components/picking/PickingIssueBanner.vue` |
| Unified items list (evaluation — collapsed progress/allocation-chip rows, expanded pending/box/line/allocation views) | `components/picking/PickingUnifiedItems.vue` |
| Unified scan-session routing (queue, sticky shelf context, pick-from-box, carton auto-queue, confirm with re-resolve) | `composables/usePickingScanSession.ts` |
| Pending-scan queue (scan target resolution + COO/COW / date-code / lot reject rules; the per-allocation queued counts the pick-from-box dialog shows) | `composables/usePickingScanQueue.ts` |
| Pick-from-box dialog (shelf-scan off mode — scanning a shelf-box/shelf barcode lists what the order still needs from it, required vs queued per allocation) | `components/picking/PickFromBoxDialog.vue` |
| Picking list filter modal (order status + allocation status multi-select) | `components/picking/PickingFilterModal.vue` |
| Unified collapsed-row format + pending aggregation (pure, unit-tested) | `utils/pickingUnifiedItems.ts` (`unifiedCollapsedMeta`, `allocationChipLabel`, `pendingScanGroups`) |
| Label print prompt modal (picking finish) + shared per-rule print panel (also the label-printing/labeling detail body) | `components/picking/LabelPrintPrompt.vue`, `components/picking/LabelPrintRulesPanel.vue` |

## Measuring / Verify

| Component | Source file |
|-----------|-------------|
| Flow-step config (disabled-step home tiles) | `composables/useFlowSteps.ts` |

## Receiving

| Component | Source file |
|-----------|-------------|
| Items tab | `components/receiving/ReceivingItemsTab.vue` |
| Picking tab | `components/receiving/ReceivingPickingTab.vue` |
| Scan review modal | `components/receiving/ReceivingScanReviewModal.vue` |
| Multi-item scan review modal | `components/receiving/ReceivingScanMultiItemModal.vue` |

## Service layer (web data access)

Pages go through `WarehouseService` / `AuthService`, never the network
directly. There is exactly one adapter: HTTP to `apps/backend` (default
`http://127.0.0.1:3002` (127.0.0.1 not localhost — some device ROM WebViews can't resolve `localhost`), env-overridable via `NUXT_PUBLIC_API_BASE_URL`.
The old `warehouseAdapter` config switch, the PGlite adapter, the `apps/api`
adapter, and `apps/web/db/` were removed in the 2026-07 migration.

| Element | Source file |
|---------|-------------|
| `WarehouseService` interface + `createWarehouseService` | `services/warehouse.ts` |
| `AuthService` interface | `services/auth.ts` |
| Web DTOs (mirror backend responses) | `services/types.ts` |
| HTTP adapter (warehouse) | `services/adapters/backendWarehouse.ts` |
| HTTP adapter (auth) | `services/adapters/apiAuth.ts` |
| HTTP fetch wrapper (error mapping to `I18nError`/`ApiError`) | `services/apiClient.ts` |
| Outdated-scan-warning bus (adapter emits every scan response's `outdatedWarning`; `composables/useOutdatedWarning.ts` registers the handler — module-level wiring keeps the service layer vue-free for the vitest runtime) | `services/scanWarningBus.ts` |
| Composable entry point | `composables/useWarehouse.ts` |

## Scan / OCR flow

| Component / helper | Source file |
|--------------------|-------------|
| Review modal (picking / put-away) | `components/LabelScanReviewModal.vue` |
| Review modal (receiving candidates) | `components/receiving/ReceivingScanReviewModal.vue` |
| Candidate chips UI | `components/CandidateChips.vue` |
| COO/COW country dropdown (country_list master) | `components/CountrySelect.vue` |
| Scan orchestration | `composables/useLabelScan.ts` |
| Native camera streaming auto-capture (decodes while aiming; auto-fires one full-res capture when a candidate is stable — `RectangleDetection.scanLabel({stream:true})`) | native `apps/pda/android/.../StreamingLabelAnalyzer.java` + `StreamingLabelGate.java`, wired in `RectangleCameraActivity` stream mode / `RectangleDetectionPlugin.java` |
| Receiving scan submission (server-side match, 409 → review) | `composables/useReceivingScan.ts` |
| Client-side matchers (picking / put-away) | `composables/useScanMatchers.ts` |
| Country list cache for the review modal's COO/COW dropdowns (`GET /admin/countries`) | `composables/useCountryList.ts` |
| Picking page work lock (acquire/refresh/release + held-by state) | `composables/usePickingWorkLock.ts` |
| Scanner symbology scope (per-supplier whitelist apply/restore) | `composables/useScannerConfig.ts` + native `apps/pda/android/.../ScannerConfigPlugin.java` (xcheng broadcast path) / `HoneywellScannerClient.java` (Honeywell DCS claim path, auto-branched by detected platform) |
| Scanner platform detection (xcheng / honeywell / none) | native `ScannerConfigPlugin.getDeviceInfo()`; JS `getScannerDeviceInfo()` in `composables/useScannerConfig.ts` |
| Picking one/many-item OCR review (full fields, add/remove, per-item results) | `components/picking/PickingScanReviewModal.vue` |
| OCR text heuristics + candidate extraction (picking drafts via `extractPickingScanDrafts`) | `utils/parseOcrScan.ts` |
| Label decode (QR/template) — endpoint-first + heuristic fallback | `utils/labelDecode.ts` → `POST /scan/decode` (backend authority `apps/backend/src/decode/`) |
| Mismatch form validation (pure) | `utils/mismatch.ts` |
| Keyboard-wedge plumbing shared by the two scanner listeners (broadcast-echo suppression windows — a fix landing in only one listener reopens the duplicate-scan race) | `utils/scannerWedge.ts` (`useHardwareScanner.ts` + `useOrderScanNav.ts`) |

- `composables/useLabelScan.ts` — orchestrates native scan; in browsers falls back to `window.prompt()` + JSON. `captureLabel()` requests the streaming auto-capture mode (`{stream:true}`); old native builds ignore the flag and run the manual camera (spec `docs/superpowers/specs/2026-11-18-streaming-label-scan-design.md`).
- `composables/useLabelScan.ts` — validates prompt JSON and converts it to a capture in browser fallback mode; supplier QR templates come from `GET /scan-templates` via `WarehouseService.getSupplierQrTemplates`.
- `composables/useReceivingScan.ts` — sends the raw label to `POST /receiving-orders/:id/scan`; on 409 `{message, candidates}` it opens the review modal, and picking a candidate resends with explicit `{partNo, qty}`. A raw label that parses into 2+ item rows (`extractMultiItemRows`) opens the multi-item table modal instead, and `applyRows` applies one explicit `{partNo, qty}` scan per row.
- `composables/useScanMatchers.ts` — client-side validation for picking (`matchPicking`) and put-away (`matchPutAway`); the apply actions go through `WarehouseService`. (The measuring/verify matcher moved server-side — `apps/backend/src/db/pack.ts`.)

## Admin console (apps/admin)

| Page / component | Route | Source file |
|------------------|-------|-------------|
| Login | `/login` | `apps/admin/pages/login.vue` |
| Home / section cards | `/` | `apps/admin/pages/index.vue` |
| Master-data CRUD lists | `/<entity>` | `apps/admin/pages/<entity>.vue` (thin wrappers over `components/CrudTable.vue` + `utils/entities.ts` configs) |
| Supplier profile (QR scan template) editor | `/suppliers/:code` | `apps/admin/pages/suppliers/[code].vue` + `apps/admin/components/SupplierProfileEditor.vue` |
| Stock search (read-only; multi-value brand/location (exact org/sub-inventory pairs, scope-limited)/shelf + part-no filters — supplier filter hidden for now, group by brand/shelf/zone; per-lot 🕒 opens the lot-history drill-down: origin receiving lines + the full ledger with actor/shelf/box/picking-order/shipping-box per movement; red "清除全部庫存" UAT wipe button in the page head — always rendered for admins (UAT tooling, remove before production), type-"DELETE" confirm) | `/stock-search` | `apps/admin/pages/stock-search.vue` + `apps/admin/components/stock-search/LotHistoryModal.vue` |
| Item ledger (per-part "item angel" view: debounced parts-master picker or type + Enter — the typed value matches part_no OR wcl_item_no; summary card with current totals, current-stock lots table, and the full in/out movement history (dock + on_hand ledger rows only, newest first) with IN/OUT badge, linked receiving batch / picking order no, shelf/box, date code / lot code / COO / COW, actor, reason; deep-linkable via `?partNo=&wclItemNo=`) | `/item-ledger` | `apps/admin/pages/item-ledger.vue` |
| Sub-inventories (+ share-group manager dialog, filter/sort) | `/sub-inventories` | `apps/admin/pages/sub-inventories.vue` |
| Scan part exceptions (manual source-key → target wcl_item_no map for scans that match no parts-master row; parts-master picker backfills target + brand; active soft-off toggle; sort by use_count) | `/scan-part-exceptions` | `apps/admin/pages/scan-part-exceptions.vue`, backend `apps/backend/src/routes/admin/scanPartExceptions.ts` + `src/db/scanPartExceptions.ts` |
| Shelf boxes list / detail (New dialog supports batch create — a qty field creates N boxes via sequential `POST /admin/shelf-boxes` with the same values, and a "create and print labels" switch opens the label print dialog with the new box ids) | `/shelf-boxes`, `/shelf-boxes/:id` | `apps/admin/pages/shelf-boxes/index.vue`, `apps/admin/pages/shelf-boxes/[id].vue` |
| Picking orders list / detail (delivery-date edit, picking-list xlsx download + PNG print, per-item remove-allocation + availability search, status override — single on detail, batch multi-select on list, reset order (wipes picked/boxed progress, keeps allocations), items table By-line / By-part-no view toggle) | `/picking-orders`, `/picking-orders/:id` | `apps/admin/pages/picking-orders/index.vue`, `apps/admin/pages/picking-orders/[id].vue`, `apps/admin/components/picking-orders/StatusOverrideModal.vue` |
| Picking finished-view scan edit (date/lot/COO/COW single+batch on the `picking_finished` scan table; writes the package pick-truth `scanned_*` — clearing falls back to the source snapshot; blocked once the order is shipped/cancelled or the box is stamped shipped; label-format date-code in, canonical YYWW out) | `/picking-orders/:id` (picking_finished view) | `apps/admin/components/picking-orders/PickingFinishedView.vue` (selection + batch bar + ✏️, reuses `components/receiving/ItemEditModal.vue` as `ReceivingItemEditModal` with ctn-no/drawing-no hidden), `apps/admin/utils/flowApi.ts` `updatePickingPackageScan`; backend `PATCH /admin/picking-packages/:id` in `apps/backend/src/routes/admin/flowEdits.ts` + `updatePickingPackageFields` in `apps/backend/src/db/adminedits.ts` |
| Picking finished-view detail fixes (orderScanRecord part-no fallback `scannedWclItemNo ?? scannedPartNo ?? partNo` — no order-no fallback; read-only flat items + allocation table below the scan data, allocation rows via the shared tooltip/dot/detail components; scan-record↔item attachment shared with OrderDetailView) | `/picking-orders/:id` (picking_finished view) | `apps/admin/components/picking-orders/PickingFinishedView.vue`, `apps/admin/utils/pickingItemsDisplay.ts` (`attachOrderScanRecord` + `orderScanPartNo`, vitest `apps/admin/tests/pickingItemsDisplay.test.ts`), OrderDetailView import; `apps/admin/utils/flowApi.ts` package `partNo` (orderScanRecord rows) + allocation-lot `brand` |
| Picking priority reorder | `/picking/reorder` | `apps/admin/pages/picking/reorder.vue` |
| Receiving orders list / detail (delivery-date edit, item detail edit single/batch — date code / lot code / COO / COW / ctn no, invoice filter, confirm in-hand, status override — single on detail, batch multi-select on list, shipper xlsx download + finished-shipper for clear orders; per-item part search + allocate dialog — picking demand (matching org/sub-inventory only) + stock, per-item allocations list with per-allocation remove; select-all toggle across all invoices/groups for batch edit) | `/receiving`, `/receiving/:id` | `apps/admin/pages/receiving/index.vue`, `apps/admin/pages/receiving/[id].vue`, `apps/admin/components/receiving/ItemEditModal.vue`, `apps/admin/components/receiving/PartSearchModal.vue`, `apps/admin/components/receiving/PartDemandTables.vue`, `apps/admin/components/receiving/StatusOverrideModal.vue` |
| Shared allocation-row components used by both order details (dot + `qty × <slot>` + per-row remove; hover tooltip via a body-teleported fixed popup — lot detail for stock rows, order/invoice/item + link for receiving rows; the tooltip body itself is `AllocationDetail.vue`, shared with the picking-detail grouped view) | — | `apps/admin/components/allocations/Dot.vue`, `apps/admin/components/allocations/Tooltip.vue`, `apps/admin/components/allocations/StockAllocationRow.vue`, `apps/admin/components/allocations/ReceivingAllocationRow.vue`, `apps/admin/components/allocations/AllocationDetail.vue` |
| Receiving re-allocation form (final-state qty per picking order + one Confirm; rows the engine would fill differently can be overridden, unplaced pool goes back out by priority) | — | `apps/admin/components/receiving/PartDemandTables.vue` + `apps/admin/components/receiving/PartSearchModal.vue` |
| Shared part-availability modal, picking side (stock lots + inbound receiving rows for a part; read-only without a picking target, a final-state ALLOCATE FORM with one Confirm at the bottom with one — each row's qty is the final total for that source, applied all-or-nothing via `POST /admin/picking-orders/:id/items/:itemId/allocate-form`, or — opened from the grouped items view — via `POST /admin/picking-orders/:id/allocate-group` with each row a group total split across the part's lines, with inline per-row warnings and one override confirmation for rows that reclaim other orders' stock; sort dropdown + combined shelf-date-coo-cow column; the stock table's allocated-qty cell expands into the cross-order `AllocationBreakdown` — per-order holders with Transfer here / Remove, own-order rows and locked orders inert) | — | `apps/admin/components/PartAvailabilityModal.vue` + `apps/admin/components/AllocationBreakdown.vue` (+ `apps/admin/utils/partStock.ts` stock sort/location helpers shared with the receiving-side modal; backend `apps/backend/src/db/pickingAllocateForm.ts`) |
| Shipping order list (ORDER-keyed read-only overview: one row per order with its ready box/cart counts + packaged ✓; row links to the picking-order detail where the packing record, 標記出貨 button and copy summary live) | `/shipping` | `apps/admin/pages/shipping/index.vue`; per-order ship + copy summary on `apps/admin/components/picking-orders/OrderDetailView.vue` (packaging row); the old box-detail page was removed — `GET /shipping-orders/:boxId` stays API-only |
| Packaging queue list / detail (打包 — admin twin of the PDA confirm; `packaging` step on) | `/packaging`, `/packaging/:orderId` | `apps/admin/pages/packaging/index.vue`, `apps/admin/pages/packaging/[id].vue` |
| SearchableSelect (searchable dropdown: type-to-filter; multi-select by default — checkboxes, `v-model: string[]`, empty = "all"; `multiple: false` → single-select, `v-model: string`, `""` = "all". Props `options: {value, label}[]` / `allLabel` / `ariaLabel`) | — | `apps/admin/components/SearchableSelect.vue` (reference usage: `pages/stock-search.vue` filters) |
| Generic CRUD table (search / column sorting / server paging / multi-select) | — | `apps/admin/components/CrudTable.vue` (+ `components/CrudForm.vue`, `components/Pager.vue`) built on `components/DataTable.vue` + `composables/useAdminTable.ts` (TanStack Table v9: sorting, paging, column resize/reorder/visibility persisted to localStorage) |
| Shelf / shelf-box label printing (single + multi-select dialogs, all rendered client-side to PNG and printed via `POST /print/files` — one shared label design in `utils/print.ts`: big text line left-aligned on the left (vertically centered; sized to fit ~7 monospace chars — tall medium/big labels cap the QR at half the label height to leave room for it) + QR on the right (encodes the scannable code); shelf label: QR encodes the code, main text = the shelf code; shelf-box label: QR encodes the box id, main text = box id; every size draws its text line 30% larger (`LABEL_TEXT_SCALE`), rendered in the Roboto Mono webfont bundled with the app (`@fontsource/roboto-mono` latin-700 in `nuxt.config.ts`, forced ready via `document.fonts.load` in `ensureLabelTextFont`) so every machine rasterizes identical glyphs instead of the per-OS monospace stack; every dialog has a label-size dropdown listing the active per-warehouse catalog (`activeLabelSizes` in `utils/print.ts`, set from `warehouseCode` on `GET /config` by `useWarehouseLabelLayout`): SZ = small 53 × 16 mm / medium 68 × 35 mm / big 104 × 35 mm / xl 104 × 40 mm — every size drawn with `renderScale` 1.05 to compensate for the printer's auto-fit shrink, and big/xl pin their layout (text left + QR right, fixed 1mm padding on all four sides, QR ≥ 33 / ≥ 38mm printed, code font ×1.1 — `paddingMm`/`qrMinMm`/`fontScale` in `LABEL_SIZES`, honored in `drawLabelCell`); HK = the die-cut 24-up A4 sheet only (`a4-24`, 70 × 37.125 mm slots tiled flush 3 × 8, no gaps/margins — `flushGrid`, print-scale control hidden for it). A saved pick outside the active catalog falls back to that catalog's default; the pick is remembered in localStorage `label_size` (`composables/useLabelSize.ts`); multi-select / Print all (both pages) renders A4 batch sheets in a size-dependent grid (`shelfBatchGrid`/`shelfBatchCellsPerPage`), one PNG per page, previews re-render on size change; the batch dialogs also carry a print-scale factor (50–200%, `useLabelPrintScale`, localStorage `label_print_scale`) that renders the grid larger to compensate for the printer's auto-fit shrink so the printed label lands at its true physical size — the grid re-fits with fewer cells per page as the scale grows) | `/shelves`, `/shelf-boxes` | `apps/admin/components/PrintLabelsDialog.vue`, `apps/admin/components/ShelfBoxPrintDialog.vue`, `apps/admin/components/ShelfBatchPrintDialog.vue`, `apps/admin/components/ShelfBoxBatchPrintDialog.vue`, `apps/admin/utils/print.ts`, `apps/admin/composables/useLabelSize.ts`, `apps/admin/composables/useLabelPrintScale.ts` |
| Document PNG printing (CR-049 — Print PNG button beside the Excel download on the CN receiving order detail 收貨確認及付款通知書 and picking order detail; the document renders client-side with pure canvas — no html-to-image dep — via the generic `PrintDocument` model in `utils/documentPrint.ts`: A4 **landscape** 3508 × 2480 px @ 300 dpi, ~5 mm margins, slim page header with title + ref + Page x/y on every page, label/value head block + order-link QR top-right on page 1 only, weighted-column table with shaded header row + grid lines, `totals` + `foot` lines on the last page only; `paginate()` is pure with an injected text measurer — greedy row-boundary page fill, header row repeated per page, over-tall rows truncated with "…", fully vitest-covered; `renderDocumentPngs()` draws each page to a canvas at the bundled Roboto Mono webfont (lazy-imports `canvasToPng`/`ensureLabelTextFont` from `utils/print.ts` — static import would pull `vue` into node tests); CN builder `utils/documentPrintCn.ts` mirrors `buildCnReceivingExportAoa` (shares `CN_EXPORT_ITEM_COLUMNS`, `sortCnItemsByPoLine`, `firstJsonb` — a test asserts the print headers equal the Excel export columns); picking builder `utils/documentPrintPicking.ts` adapts the backend `PickingListDocument` JSON from the new `GET /admin/picking-orders/:id/picking-list-document` (keeps the grouping/merge logic single-source server-side; 12-column layout + UNALLOCATED/(no allocation) semantics mirror the xlsx renderer, column weights from its column widths); `components/PrintDocumentDialog.vue` — preview thumbnails (the actual print PNGs, downscaled by the browser), printer picker persisted in localStorage `doc_printer` (separate from `label_printer`), copies, sequential one print job per page via `printFile` + `waitForPrintJob` (the print service's `/print/files` takes exactly one file per job) | `/receiving-cn/:batchNo`, `/picking-orders/:id` | `apps/admin/components/PrintDocumentDialog.vue`, `apps/admin/utils/documentPrint.ts`, `apps/admin/utils/documentPrintCn.ts`, `apps/admin/utils/documentPrintPicking.ts`, print buttons in `apps/admin/pages/receiving-cn/[batchNo].vue` + `apps/admin/pages/picking-orders/[id].vue`, i18n `admin.printDoc.*` |
| Sidebar layout + userbox popover | — | `apps/admin/app.vue` |
| User profiles (per-user sub-inventory scope) | `/user-profiles` | `apps/admin/pages/user-profiles.vue` + `apps/admin/components/SubInventoryScopePicker.vue` (shared org-grouped checkbox picker) + `apps/admin/utils/userScope.ts` |
| Task assignments (per-flow tabs — receiving-cn / picking / label-printing / labeling / put-away / put-away-cn / pack / packaging / put-back — with a SearchableSelect user picker over `GET /admin/users`; reads `GET /admin/task-assignments`, saves via `PATCH /admin/task-assignment`; inline assignee editors also on the picking-order and CN-receiving-order details) | `/task-assignments` | `apps/admin/pages/task-assignments.vue`, assignee editors in `apps/admin/pages/picking-orders/[id].vue` + `apps/admin/pages/receiving-cn/[batchNo].vue`, nav entry in `apps/admin/utils/entities.ts` (Settings) |
| Personal settings (own sub-inventory scope + date format preferences, from the user popover) | `/settings` | `apps/admin/pages/settings.vue`; formatting via `apps/admin/utils/dateFormat.ts` (token formatter) + `apps/admin/utils/datePreferences.ts` (reactive per-user store driving `formatDate`/`formatDateTime`, wired into `utils/format.ts` `formatCell`) |
| Flow API typed wrappers | — | `apps/admin/utils/flowApi.ts` |
| Label print rules (template-selection rules CRUD + Activate/Deactivate; structured AND/OR conditions editor; detail-page edit with draft-condition match preview) | `/label-print-rules`, `/label-print-rules/:id` | `apps/admin/pages/label-print-rules/index.vue`, `apps/admin/pages/label-print-rules/[id].vue` (2fr/1fr edit form + match-preview panel over `POST /admin/label-print-rules/test-match`), `apps/admin/utils/entities.ts` (`entities.labelPrintRules`, `noEdit: true`), `apps/admin/components/RuleConditionsEditor.vue`; reusable CrudForm field types boolean/select/conditions in `apps/admin/components/CrudForm.vue` |
| Custom Print Label (TXT/CSV upload (UTF-8/GB18030 auto-detect) → confirm dialog rules pick + per-part MPQ → engine generate → print; print archive with v2 payload + cell edit) | `/custom-print-label`, history `/custom-label-prints` | `apps/admin/pages/custom-print-label.vue`, `apps/admin/pages/custom-label-prints.vue`, `apps/admin/utils/customLabelCsv.ts` (parse/encoding/delimiter + archive helpers), backend engine `apps/backend/src/db/customLabelEngine.ts` + routes `apps/backend/src/routes/admin/customLabelPrints.ts`, nav entry in `apps/admin/utils/entities.ts` |
| Custom Label Prints history (archived batches: reprint / PDF / delete releases the order-no lock) | `/custom-label-prints` | `apps/admin/pages/custom-label-prints.vue`, backend `apps/backend/src/routes/admin/customLabelPrints.ts` + `apps/backend/src/db/customLabelPrints.ts` (`custom_label_prints`, migration 0103) |
| Outdated date-code scan warnings (pending/resolved lists, whole-order resolve with note; Issues nav section + pending-count badge; warning chip on picking/receiving detail headers; per-supplier "Outdated limit (months)" field) | `/outdated-warnings` | `apps/admin/pages/outdated-warnings.vue` (filters over `GET /admin/outdated-warnings`, resolve dialog → `POST /admin/outdated-warnings/resolve-order`, SSE `/admin/outdated-warnings` topic reload), `apps/admin/components/OutdatedWarningsBadge.vue` (sidebar badge in `app.vue`), `apps/admin/components/OutdatedWarningChip.vue` (picking/receiving detail headers), "Outdated limit (months)" field in `apps/admin/components/SupplierProfileEditor.vue` on `/suppliers/:code` (empty = NULL = no check, default 12 on create) |
| Bug reports triage queue (status + category filters, detail dialog with note/context/activity trail/photo, open→triaged→closed + uat_ref editor; Issues nav section + unread badge) | `/bug-reports` | `apps/admin/pages/bug-reports.vue`, `apps/admin/components/BugReportsBadge.vue`, report dialog `apps/admin/components/BugReportModal.vue` (sidebar 🐞 in `app.vue`; trail buffer `utils/activityLog.ts` fed by `utils/api.ts` + `app.vue`; chips `utils/bugReportCategories.ts`) |
| Ad-hoc put-away admin view (read-only batch list with supplier/shelf/date-range filters + detail view with full item list) | `/ad-hoc-put-aways`, `/ad-hoc-put-aways/:id` | `apps/admin/pages/ad-hoc-put-aways/index.vue`, `apps/admin/pages/ad-hoc-put-aways/[id].vue` |
| Cancel-invoice ingest log (read-only table of `cancel_records`: source, invoice/TN, matched order, outcome, message, put-back count; source/outcome filters, SSE auto-refresh) | `/cancel-records` | `apps/admin/pages/cancel-records.vue`, `flow.listCancelRecords` in `apps/admin/utils/flowApi.ts`, nav entry in `apps/admin/utils/entities.ts` |
| Date-code display template (admin policy for joining a lot's `[date_code]`/`[lot_code]`/`[coo]`/`[cow]` — default `[date_code][coo]` → `3626cn`; flow-config key `dateCodeDisplayTemplate`, edited with a live preview, saved via `PUT /admin/flow-config` merged over the stored row) | `/display-config` | `apps/admin/pages/display-config.vue`, `apps/admin/utils/dateCodeDisplay.ts` (formatter), `apps/admin/composables/useDateCodeDisplay.ts` (shared template fetch); applied in `pages/receiving/[id].vue` (item date-code column), `pages/picking-orders/[id].vue` (allocation `dc:` cells + packages cell), `components/allocations/AllocationDetail.vue` (tooltip date-code rows) |
| Receiving order name template (flow-config key `receivingOrderNameTemplate`, default `[batch_no]`; backend renders `displayName` on the receiving list/detail responses; the receiving list batch-no column and detail h1 render `displayName`) | `/display-config` (editor; list: `/receiving`, detail: `/receiving/:id`) | `apps/admin/pages/display-config.vue` (second card + live preview), `apps/admin/utils/receivingOrderName.ts` (client preview formatter), `apps/admin/pages/receiving/index.vue` (batch-no column accessor), `apps/admin/pages/receiving/[id].vue` (h1); backend `apps/backend/src/receivingOrderName.ts` + `src/routes/receiving.ts` |
| Per-brand date-code display format (flow-config key `dateCodeBrandFormats`, default `{}`; `parts.brand` → `"wwyy"|"yyww"|"yymm"|"yymmdd"` display override, e.g. NCC = yymm; `toBrandDateCode` renders the week's Thursday — lossy, display-only) | `/display-config` | `apps/admin/pages/display-config.vue` (brand→format rows + preview), `apps/admin/utils/dateCode.ts` + `apps/pda/utils/dateCode.ts` (`toBrandDateCode`), `apps/admin/composables/useDateCodeDisplay.ts` + `useDateCodeFormat.ts` (`formatLabel(fields, brand?)` / `formatFor`/`toDisplay`), `apps/pda/composables/useFlowSteps.ts` (`dateCodeFormatFor(brand)`); applied on stock-search (both apps), shelf-exchange confirm, PDA picking views via payload `brand` (`apps/backend/src/db/picking.ts` PickingLotDetail.brand + PickingPackageDetail.partBrand, `internalTransfer.ts`/`internalTransferPicking.ts` allocation+package brand, `putback.ts` item brand, `routes/admin/partAvailability.ts` stock row brand, `routes/receiving.ts` picking-tab lot/package brand), admin PickingFinishedView/AllocationDetail/OrderDetailView/internal-transfer detail, PartAvailabilityModal/PartSearchModal/partStock, pickingScanExcel; backend `apps/backend/src/config.ts` (validation + `GET /config dateCodeBrandFormats`) and `src/db/shelfExchange.ts` (preview `brand`) |
| PDA list-row display templates (flow-config key `pdaListTemplates` — per-list `{title, meta}` for the five PDA list pages, served via `GET /config`; edited with a live preview) | `/pda-view-config` | `apps/admin/pages/pda-view-config.vue` (one section per PDA list/detail page: title/meta inputs, placeholder chips, full + missing-fields preview, single shared save), `apps/admin/utils/listRowTemplate.ts` (preview formatter, mirror of the PDA's); PDA side `apps/pda/utils/listRowTemplate.ts`, `apps/pda/composables/useListTemplates.ts`, `apps/pda/pages/{receiving,picking,put-away,goods-verify,pack,label-printing,labeling,packaging}/index.vue` (the `verify` list key styles the pack queue; the retired `measuring` key is silently skipped) |
| Customer receiving order upload (CN; tracking list + upload with two paths — PDF(s): one step, kicks the DocPal OCR workflow; Excel(s): decoded locally in the browser, format-detected per sheet — TE 收貨確認 sheets: 2-step wizard (verify/edit with inline cell editing, part-no combobox validated against the parts master, per-item excel-row `index`, brand input for the `[brand]-yyyymmdd-seq` numbering), N files create N pending CN orders in one POST, the confirm/PDA-scan chain then matches the pdf path; truck-manifest 車單 sheets: same verify/edit step (auto-create-only was tried and rejected — the manifest editor hides the brand + single-編號 inputs and shows an editable per-row INVOICE NO column instead), ONE order for the whole truck carrying every INVOICE NO on its own invoice row, numbered `[truckRef]-YYYYMMDD(-seq)` from the sheet `Ref :`, created arrived (`in_hand`, `received_qty = line_qty`) with the CN put-away task in the same tx — no confirm/scan step (spec 2026-11-17); list + order detail also show the `scanning` status and per-item receiving-scan outcomes — status, scanned qty vs line qty, reason, note — and the confirm action means "verified — send to PDA scanning"; the detail also carries a Reset order action (clears scan/receive/put-away progress, order → pending, 409 when clear)) | `/receiving-cn`, `/receiving-cn/new`, `/receiving-cn/:batchNo` | `apps/admin/pages/receiving-cn/index.vue`, `apps/admin/pages/receiving-cn/new.vue`, `apps/admin/pages/receiving-cn/[batchNo].vue`, `apps/admin/utils/cnReceivingExcel.ts` (AOA parser + draft entry builder), `apps/admin/components/receiving-cn/CnExcelDraftEditor.vue`, `apps/admin/components/receiving-cn/ReceivingCnPartNoSelect.vue`, wrappers in `apps/admin/utils/flowApi.ts` |
| App download (region dropdown + version metadata + JWT download of the signed release APK served from `apps/backend/public/apk/`; Settings nav) | `/app-download` | `apps/admin/pages/app-download.vue`, backend `apps/backend/src/routes/admin/appDownload.ts` (`GET /admin/app-download(/regions|/file)`) |
| Issue queues (receiving mismatches with per-row Confirm/Cancel; picking `issue` orders with Resolve-note over `POST /picking-orders/:id/resolve-issue`) | `/issues/receiving`, `/issues/picking` | `apps/admin/pages/issues/receiving.vue`, `apps/admin/pages/issues/picking.vue`, backend `apps/backend/src/routes/admin/issues.ts` (`GET /admin/receiving-mismatches` + order logs), `flowApi` wrappers |
| Test picking-order create (manual UAT order form — customer/location/PO/delivery + item rows, JSON template export/import; `POST /admin/picking-orders/test-create`) | `/picking-orders/create` | `apps/admin/pages/picking-orders/create.vue`, backend `apps/backend/src/routes/admin/testPickingOrder.ts` (also `GET /admin/picking-orders/:id/export`, `DELETE /admin/picking-orders/:id/test` for `[TEST]` orders) |
| New VMI Excel upload (decode `VMI_Template_*.xlsx` in the browser — one order per VMI Ref.No, type `vmi`; gate: parts-master Item + Sub Inventory→orgs with per-row `org · SUBINV` dropdowns + apply-to-all picker; `POST /admin/picking-orders/vmi-create` batch tx + per-order allocate, lands back on the list; spec `docs/superpowers/specs/2026-11-09-vmi-picking-excel-upload-design.md`) | `/picking-orders/vmi` | `apps/admin/pages/picking-orders/vmi.vue`, `apps/admin/utils/vmiExcel.ts` (+ `apps/admin/tests/vmiExcel.test.ts`, fixture `supporting_doc/vmi/`), backend `apps/backend/src/routes/admin/vmiPickingOrder.ts` |
| Customer profiles master (accounts + profile-code link manager; profile CrudTable with `customers` multiSelect) | `/customer-profiles`, `/customer-profiles/:partyName`, `/customer-profile-list` | `apps/admin/pages/customer-profiles/index.vue`, `apps/admin/pages/customer-profiles/[partyName].vue`, `apps/admin/pages/customer-profile-list.vue`, `entities.customerProfiles` in `apps/admin/utils/entities.ts`, backend `apps/backend/src/routes/admin/customerProfiles.ts` (`GET|POST|PATCH|DELETE /admin/customer-profiles(/:code)` + `PUT .../:code/customers`) |

| Internal transfer orders (server-paged list + detail with Re-allocate, delegated picking order link, allocation add/remove + availability dialog; 🔗 linked marker) | `/internal-transfer-orders` | `apps/admin/pages/internal-transfer-orders/index.vue`, `apps/admin/pages/internal-transfer-orders/[id].vue`, `apps/admin/components/internal-transfer-orders/TransferAllocateModal.vue`, `flow.*InternalTransfer*` in `apps/admin/utils/flowApi.ts` |

## Warehouse backend (apps/backend)

Hono routes in `apps/backend/src/routes/` over tx-wrapped domain modules in
`apps/backend/src/db/`. Authoritative endpoint reference:
`docs/backend/api-design.md`.

| Endpoint group | Source file |
|----------------|-------------|
| `GET /health` | `apps/backend/src/routes/health.ts` |
| `POST /auth/login`, `POST /auth/logout`, `GET /auth/users/:id` | `apps/backend/src/routes/auth.ts` |
| `GET /auth/me/profile`, `PUT /auth/me/profile` (per-user sub-inventory scope + date format preferences) | `apps/backend/src/routes/auth.ts` |
| `GET /receiving-orders`, `GET /receiving-orders/:id` (+`/picking`, +`/put-away`) | `apps/backend/src/routes/receiving.ts` |
| `POST /receiving-orders/:id/confirm-arrival`, `POST /receiving-orders/:id/scan` | `apps/backend/src/routes/receiving.ts` |
| `GET|POST|PATCH /receiving-invoice-items/:id/mismatch`, `POST .../mismatch/confirm|cancel` | `apps/backend/src/routes/receiving.ts` |
| `GET /picking-orders`, `GET /picking-orders/:id`, `POST /picking-orders/:id/finish`, `POST /picking-orders/report-issues` | `apps/backend/src/routes/picking.ts` |
| `POST /picking-orders/:id/labeling-finish`, `GET /labeling-orders` (labeling stage; `finishLabeling`/`listLabelingOrders`/`advanceAfterPickingFinish` in `src/db/picking.ts`) | `apps/backend/src/routes/picking.ts` |
| `POST /picking-orders/:id/label-printing-finish`, `GET /label-printing-orders` (label-printing stage; `finishLabelPrinting`/`listLabelPrintingOrders` in `src/db/picking.ts`) | `apps/backend/src/routes/picking.ts` |
| `POST /picking-items/:id/scan`, `/packages/:id*` verbs, `/shipping-boxes/:id*` lifecycle | `apps/backend/src/routes/picking.ts` |
| `GET /put-away/candidates`, `GET /put-away-tasks`, `GET /put-away-tasks/:id`, `POST /receiving-orders/:id/put-away-scans`, `DELETE /put-away-scans/:scanId`, `/shelf-boxes*` lifecycle (create / cancel / assign-scan / remove-scan / add-all-unboxed / close) | `apps/backend/src/routes/putaway.ts` |
| `GET /put-away-cn/tasks`, `GET /put-away-cn/tasks/:id`, `POST /put-away-cn/tasks/:id/complete` (CN put-away variant — 404 unless flow-config `cnReceiving` is true) | `apps/backend/src/routes/putawayCn.ts` |
| `GET /pack-orders`, `GET /pack-orders/:id`, `POST /pack-orders/:id/lock`, `POST /pack-orders/:orderId/scan`, `GET /shipping-boxes`, `POST /shipping-boxes`, `DELETE /shipping-boxes/:id`, `POST /packages/:id/move`, `POST /shipping-boxes/:id/print-carton` | `apps/backend/src/routes/pack.ts` |
| `GET /packaging-orders`, `GET /packaging-orders/:orderId`, `POST /packaging-orders/:orderId/confirm` (packaging stage — derived queue + confirm; `listPackagingOrders`/`confirmPackaging`/`packagingPendingWhere` in `src/db/packaging.ts`) | `apps/backend/src/routes/packaging.ts` |
| `GET /shipping-orders`, `GET /shipping-orders/by-order` (order-keyed feed), `GET /shipping-orders/:boxId`, `POST /shipping-orders/:boxId/ship`; per-order ship `POST /picking-orders/:id/ship` | `apps/backend/src/routes/shipping.ts` + `apps/backend/src/routes/picking.ts` |
| `GET /config` (flow config from the `warehouse_config` row `"flow"`, `FLOW_CONFIG` env override, deprecated `FLOW_STEPS_DISABLED` fallback) | `apps/backend/src/routes/config.ts` |
| `POST /goods-verify-tasks/generate`, `GET /goods-verify-tasks`, `GET /goods-verify-tasks/:id`, `POST /goods-verify-tasks/:id/verify` | `apps/backend/src/routes/goodsverify.ts` |
| `GET /stock-search` | `apps/backend/src/routes/stocksearch.ts` |
| `GET /scan-templates`, `GET /date-code-periods` | `apps/backend/src/routes/scantemplates.ts` |
| `POST /scan/decode` (server-side label-decode authority — supplier templates + date-code periods + NCC drawing-code / TE part resolution; PDA scans cut over 2026-11-03, `apps/pda/utils/labelDecode.ts`) | `apps/backend/src/routes/decode.ts` over `apps/backend/src/decode/` (+ `src/db/partDrawno.ts`) |
| `GET /boxes?q=` (box-id substring lookup — shipping + shelf boxes; read-only, blank q = latest 50; no live client today — backed the retired web `/box` QR page) | `apps/backend/src/routes/boxes.ts` (`searchBoxes` in `apps/backend/src/db/boxes.ts`) |
| `/dev/lab*` (dev-only tokenless browser label tool — brand/part, CN-order and picking-order item pickers, real-decoder read-back + supplier-symbology PNG via bwip-js; builders in `src/lab/labelBuilders.ts`, not mounted in production) | `apps/backend/src/routes/devLab.ts` |
| Print proxy: `GET /print/printers`, `POST /print/dynamic`, `POST /print/files`, `GET /print/jobs/:jobId` | `apps/backend/src/routes/print.ts`, `apps/backend/src/print.ts` |
| Upstream sync (outbound `sync_events` table feed; the external service reads the table directly — the `GET /sync-events` endpoint was removed 2026-10 — and writes the business tables directly) | `apps/backend/src/db/schema/events.ts` |
| `POST /dev/allocate` | `apps/backend/src/routes/dev.ts` |
| `/admin/*` master-data CRUD | `apps/backend/src/routes/admin/` |
| `/admin/sub-inventory-share-groups` (share-group membership upsert/remove) | `apps/backend/src/routes/admin/subInventoryShareGroups.ts` |
| `GET /admin/receiving-orders/:id/shipper` (shipper xlsx download; `?mode=finished` for actuals) | `apps/backend/src/routes/admin/receivingShipper.ts` (HTTP only), data + layout in `apps/backend/src/export/shipper/` (`data.ts`, `model.ts`, `render/default.ts`) |
| `GET /admin/picking-orders/:id/picking-list` (picking-list xlsx download, read-only; SZ per-line layout + `?dateCodes=` option + `pickingList.itemOrder` — spec `2026-12-03-sz-picking-per-line-and-picking-list-options-design.md`) | `apps/backend/src/routes/admin/pickingList.ts` (HTTP only), data + layout in `apps/backend/src/export/picking-list/` (`data.ts`, `model.ts`, `render/default.ts`, `render/sz.ts`) |
| `GET /admin/user-profiles`, `PUT /admin/user-profiles/:username` (per-user sub-inventory scope; pre-provisioning allowed) | `apps/backend/src/routes/admin/userProfiles.ts` |
| `POST /admin/picking-orders/:id/reallocate` (manual allocation trigger) | `apps/backend/src/routes/admin/allocation.ts` |
| `POST /admin/receiving-orders/:id/confirm-picking-allocations` (receiving-detail Confirm-all-allocations: every related pending picking order → `allocated`, per-order failures reported) | `apps/backend/src/routes/admin/allocation.ts` (`overridePickingOrderStatus` in `apps/backend/src/db/picking.ts`) |
| `POST /admin/allocation/snapshot`, `POST /admin/allocation/restore` (UAT allocation snapshot capture / latest-batch restore with structured report) | `apps/backend/src/routes/admin/allocation.ts` (`captureAllocationSnapshot` / `restoreLatestAllocationSnapshot` in `apps/backend/src/db/allocationSnapshot.ts`) |
| `DELETE /admin/picking-orders/:id/items/:itemId/allocations/:allocationId` (per-allocation remove, transient) | `apps/backend/src/routes/admin/allocation.ts` (`removePickingAllocation` in `apps/backend/src/db/allocate.ts`) |
| `POST /admin/picking-orders/:id/items/:itemId/allocations` (pinned manual allocation, any location; `allocations.manual`) | `apps/backend/src/routes/admin/allocation.ts` (`addManualPickingAllocation` in `apps/backend/src/db/allocate.ts`) |
| `PATCH /admin/picking-orders/:id/status` (admin status override, any status; lock steal + allocation release on close) | `apps/backend/src/routes/admin/flowEdits.ts` (`overridePickingOrderStatus` in `apps/backend/src/db/picking.ts`) |
| `PATCH /admin/receiving-orders/:id/status` (admin status override, any status; status stamp only — no receipt-data rollback) | `apps/backend/src/routes/admin/flowEdits.ts` (`overrideReceivingOrderStatus` in `apps/backend/src/db/receiving.ts`) |
| `GET /admin/part-availability?partNo=&wclItemNo=&orgId=&subInventoryCode=` (stock lots + receiving orders with the part, all locations; optional context marks each row `matched`, `dockStockAllowed` hides dock stock) | `apps/backend/src/routes/admin/partAvailability.ts` |
| `GET /admin/part-demand?partNo=&wclItemNo=&orgId=&subInventoryCode=&fromReceivingItemId=` (open picking items needing the part: per-order qty / picked / allocated / remaining + `matched`, `fromItemQty`, `locked`) | `apps/backend/src/routes/admin/partAvailability.ts` |
| `GET /admin/part-allocations?partNo=&wclItemNo=` (per-order breakdown of every allocation row holding a part, all orders/statuses: qty, `manual`, source type/location, work-lock flags) | `apps/backend/src/routes/admin/partAvailability.ts` |
| `POST /admin/picking-orders/:id/items/:itemId/allocations/transfer` (cross-order move of qty onto this item as a manual pin, one tx; `locationMatches` in `apps/backend/src/db/locationMatch.ts`) | `apps/backend/src/routes/admin/allocation.ts` (`transferPickingAllocation` in `apps/backend/src/db/allocate.ts`) |
| `GET /admin/part-ledger?partNo=&wclItemNo=` (item ledger: part info + current stock lots + totals + in/out movement history — dock + on_hand ledger rows only, newest first, capped 1000; receiving batch resolved via the receiving_order reference or the row's `receiving_invoice_item_id`) | `apps/backend/src/routes/admin/partLedger.ts`, `apps/backend/src/db/partLedger.ts` |
| `POST /admin/receiving-orders/:id/items/:itemId/reallocate-demand` (all-or-nothing redistribution of one receiving item's dock stock; `qty` = desired final total) | `apps/backend/src/db/receivingReallocate.ts` + `apps/backend/src/routes/admin/allocation.ts` |
| `/admin/label-print-rules` CRUD (picking label-template selection rules; list sorted priority asc) + `POST /admin/label-print-rules/test-match` (draft-condition preview over picking_orders) | `apps/backend/src/routes/admin/index.ts`, `apps/backend/src/routes/admin/labelPrintRules.ts`, `apps/backend/src/db/labelPrint.ts` (evaluator), `apps/backend/src/db/schema/label-print.ts` |
| `GET /admin/outdated-warnings?resolved=&orderKind=`, `POST /admin/outdated-warnings/resolve-order` (whole-order resolution + re-run of the held receiving auto-clear) | `apps/backend/src/routes/admin/outdatedWarnings.ts`, `apps/backend/src/db/outdated.ts`, `apps/backend/src/db/schema/outdated.ts` |
| `GET /admin/ad-hoc-put-aways` (paged list + filters), `GET /admin/ad-hoc-put-aways/:id` (batch detail with items) | `apps/backend/src/routes/admin/adHocPutAway.ts`, `apps/backend/src/db/adhocPutaway.ts` (`listAdHocPutAways` + `getAdHocPutAwayDetail`) |
| `POST /shelf-exchange/preview` (resolve the source-shelf lot for a scanned label), `POST /shelf-exchange` (commit the move) | `apps/backend/src/routes/shelfExchange.ts`, `apps/backend/src/db/shelfExchange.ts` (`previewShelfExchange` + `commitShelfExchange`) |
| `GET /admin/receiving-cn?status=&page=&pageSize=`, `GET /admin/receiving-cn/:id`, `POST /admin/receiving-cn/excel`, `POST /admin/receiving-cn/pdf`, `POST /admin/receiving-cn/orders/:batchNo/confirm`, `POST /receiving-cn/manual-receipts` (CN customer receiving: admin upload — excel = JSON `{files:[{filename,brand,payload}]}` decoded in the admin browser, `createCnExcelUploads` writes pending orders + completed tracking rows directly (no workflow); pdf = DocPal OCR workflow (`variables.pdfFiles`), no verified payload; manual-receipts = PDA 手動收貨 one-call commit of the staged task, no workflow; confirm/workflow-finalize → `scanning` via `startCnReceivingScanTx`, no put-away task) | `apps/backend/src/routes/admin/receivingCn.ts`, `apps/backend/src/routes/receivingCn.ts`, `apps/backend/src/db/receivingCn.ts` (`validateCnPayload` / `createCnExcelUploads` / `createCnUpload` / `nextCnBrandedNo` / `validateCnManualReceipt` / `createCnManualReceipt` / `deriveCnManualOrgSub` / `prepareCnOrderDetail` / `confirmCnOrder` / `startCnReceivingScanTx` / `listCnWorkflows` / `getCnWorkflow` / `finalizeCnOrder` / `markCnWorkflowTerminal`), `apps/backend/src/docpalWorkflow.ts` (DocPal workflow client), `apps/backend/src/jobs/receivingCnSync.ts` (status cron), `apps/backend/src/db/schema/receivingCn.ts`, `apps/pda/pages/manual-receiving/index.vue` + `apps/pda/utils/manualReceiving.ts` (PDA draft) |
| `GET /receiving-cn/scan-tasks(/:id)`, `POST /receiving-cn/scan-tasks/:id/items/:itemId/scan|flag|reset`, `POST /receiving-cn/scan-tasks/:id/finalize` (CN receiving scan 收貨掃描 — PDF-path physical verification; `cnReceiving()`-gated; finalize stamps the order `in_hand`, sets `received_qty = scan_qty` on ok items only, and creates the CN put-away task when ≥1 ok item) | `apps/backend/src/routes/receivingCn.ts` + `apps/backend/src/db/receivingCnScan.ts` |

### Domain modules

| Helper | Source file |
|--------|-------------|
| Receiving reads/writes, scan matching, mismatch lifecycle | `apps/backend/src/db/receiving.ts` |
| Label decoding authority (supplier QR templates, serial extraction, NCC/TE resolution) | `apps/backend/src/decode/` (`codecs.ts` + `POST /scan/decode`; replaces the deleted `db/scanParse.ts`) |
| Picking execution (scan, packages, boxes, finish, issues) | `apps/backend/src/db/picking.ts` |
| Put-away (scans, shelf boxes, lot materialization, auto-clear) | `apps/backend/src/db/putaway.ts` |
| Put-away tasks (create/complete hooks, queue list, detail + shelf suggestion) | `apps/backend/src/db/putawaytasks.ts` |
| CN put-away (`put_away_tasks_cn` queue list/detail, `completeCnPutAwayTx` — on-hand lot upserts + PUT_AWAY `on_hand` ledger rows, `reference_type 'receiving_order_cn'`) | `apps/backend/src/db/putawayCn.ts` |
| Cancel-invoice ingest (cron over the externally-managed `cancel_invoice`/`cancel_invoice_tn` tables; `cancel_records` dedupe/watermark/outcome; order/line cancel + allocation release + put-back task creation) | `apps/backend/src/jobs/cancelInvoiceSync.ts`, `apps/backend/src/db/cancelInvoice.ts`, routes `apps/backend/src/routes/admin/cancelRecords.ts` (`GET /admin/cancel-records`) |
| Put-back queue (list/detail with assignee scoping; complete credits shelf stock via `creditLotTx` + ADJUST rows) | `apps/backend/src/db/putback.ts`, routes `apps/backend/src/routes/putback.ts` (`GET /put-back-tasks(/:id)`, `POST /put-back-tasks/:id/complete`) |
| CN receiving scan (PDF path: per-item scan/flag/reset + finalize — the receipt moment that stamps `in_hand`, fills `received_qty` on ok items only, and creates the CN put-away task; item scan columns on `receiving_invoice_items_cn`) | `apps/backend/src/db/receivingCnScan.ts` (+ `startCnReceivingScanTx` in `apps/backend/src/db/receivingCn.ts`) |
| Pack (derived queue, order detail, the atomic scan — matching, credits, box write, label mode, completion) | `apps/backend/src/db/pack.ts` |
| Shipping feed (per-box list/detail + ship, derives order `shipped`; packaging-gated while the step is on) | `apps/backend/src/db/shipping.ts` |
| Packaging stage (derived order queue, confirm with server-recomputed box count, `packagingPendingWhere` shared with task assignments) | `apps/backend/src/db/packaging.ts` |
| Flow config (`warehouse_config` row `"flow"` + `FLOW_CONFIG` env override, `isStepEnabled`, `allowDockStock`) | `apps/backend/src/config.ts` |
| Per-user sub-inventory scope (`user_profiles` read + filter fragments for receiving/picking list/detail reads) | `apps/backend/src/db/user-scope.ts` |
| Goods verify (generation, queue, confirmation-only verify) | `apps/backend/src/db/goodsverify.ts` |
| Stock search | `apps/backend/src/db/stocksearch.ts` |
| Outdated date-code scan warnings (check / record / resolve / list; canonical YYWW rank helpers) | `apps/backend/src/db/outdated.ts` (+ `apps/backend/src/db/dateCode.ts`) |
| Allocation engine (`allocateAll`, `allocateForReceivingOrder`, `allocateForPickingOrder`) | `apps/backend/src/db/allocate.ts` |
| Internal transfer allocation (order-scoped Re-allocate + manual pin add/remove over `internal_transfer_allocations`; delegated picking order assignment; both-tables availability netting) | `apps/backend/src/db/internalTransferAllocate.ts`, `apps/backend/src/db/internalTransfer.ts`, routes `apps/backend/src/routes/admin/internalTransferOrders.ts` |
| Internal transfer PDA flow (queue + work lock + legacy scan/finish + atomic grouped batch preview/commit + auto-finish + durable retry + native shelving + admin confirm) | `apps/backend/src/db/internalTransferPicking.ts`, `internalTransferBatch.ts`, `internalTransferAvailability.ts`, `internalTransferPutAway.ts`, routes `apps/backend/src/routes/internalTransfer.ts` |
| UAT allocation snapshot/restore (capture/restore + global `allocated_qty` reconciliation; opt-in daily cron via `UAT_ALLOCATION_RECOVERY=on`, `ALLOCATE_BACKUP`/`ALLOCATE_RECOVER` (`HH:mm:ss±HHmm`, defaults 17:45/08:00 +0800)) | `apps/backend/src/db/allocationSnapshot.ts` + `apps/backend/src/jobs/allocationSnapshot.ts` (tables in `apps/backend/src/db/schema/allocationSnapshot.ts`) |
| Demo seed (+ generated real-data artifacts) | `apps/backend/src/db/seed.ts` (+ `seed-parts-data.json`, `seed-subinventories-data.ts`; generator `scripts/gen-seed-real-data.mjs`) |

- Server entry / app wiring: `apps/backend/src/index.ts` (migrations auto-apply on startup; boot seed runs when `warehouse_config` is empty unless `WAREHOUSE_SEED=off` — default is reference data + shelves only (incl. the HK warehouse flow config, `HK_FLOW_CONFIG` in `seed.ts`), masters/orders come from upstream sync and users from DocPal; `WAREHOUSE_SEED_DEMO=1` seeds the full demo world for local dev login).
- All web pages go through `WarehouseService` → these HTTP endpoints.
- The `apps/api` (:3001) and native `apps/android` packages are **retired** (no longer in the working tree; see git history). The live Android shell is Capacitor inside `apps/pda/android`.
