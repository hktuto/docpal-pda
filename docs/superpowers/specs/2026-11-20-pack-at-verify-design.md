# Pack-at-verify (deferred boxing) — design spec

Date: 2026-11-20
Status: **decisions locked (2026-11-20, with user); implementation plan pending — write `docs/superpowers/plans/2026-11-20-pack-at-verify.md` in a follow-up session before coding.**

## Context

Today the operator must decide box assignments **while picking**: every scanned
package lands unboxed and the picking page carries the whole boxing toolkit
(choose box, scan-into-box, box-each-unboxed, close box, one-COO-per-box
guards). Physically the picker gathering goods at the shelf cannot know the
cartonization — box composition is only known at the packing bench. The verify
pass (per-box re-scan) then double-checks the boxed result.

This spec moves boxing to the bench: **pick everything without boxes, then
scan-pack into boxes at the (reworked) verify stage**. The verify scan keeps
its double-check property — a pack scan only credits when it matches pick
truth (part + batch fields, aggregate totals) — it additionally records which
box the unit went into.

The change replaces the current flow outright. **No flow-config mode**: the
project is at UAT stage and the old behavior is not kept
(multi-warehouse differences stay config-driven, but this is one flow for all
warehouses).

## Locked decisions (user, 2026-11-20)

1. **Pick without boxes.** No box creation, no box UI on the picking page.
   Finish already only checks per-part picked qty (`finishPickingOrder`,
   message `not_all_items_fully_boxed` is a legacy name) — boxing is not
   required to finish.
2. **Cross-order boxes are required.** One carton may mix items of several
   picking orders. The "New Box" action offers **new OR existing** box,
   chosen from an on-screen list by box number. **No box-QR scanning** — the
   customer has too many QR varieties; the list is the only switch mechanism.
3. **Whole-box claim is removed entirely.** It only works when inventory
   carries box ids; the customer rejected adding box ids to inventory, so the
   feature has no data to work with. Delete the "Use whole box" banner/claim
   endpoint (`source_shelf_box_id`, `prefillShippingBoxFromSources`). Shelf
   boxes as loose-stock storage (pick-from-box dialog, put-away box scan) are
   a separate feature and stay.
4. **No measuring task.** Box size/weight entry disappears completely — the
   outer (carton) label carries no size/weight, so nobody consumes per-box
   figures. Order-level shipment figures stay in the (existing, optional)
   packaging step. Measuring code/step removal is **phase 2** (separate spec
   immediately after this one); phase 1 leaves the `measuring` step key
   accepted-but-inert and never creates measuring entries.
5. **No open/close status.** A box is "a carton with contents" until shipped.
   No close, no reopen. Corrections = move a package to another box (or out
   of a box) before shipping. Empty boxes are deletable.
6. **Pick scan count ≠ pack scan count is fine.** The rule is aggregate
   totals per part + batch fields (existing matcher semantics, FIFO partial
   credits). One scan never spans two boxes.
7. **Cross-order scans only touch pick-finished orders.** A scan resolving to
   an order that is not `picking_finished` (incl. its label stages cleared)
   is rejected.
8. **Inner-label orders simplify to one scan.** When the order matched an
   internal label rule, the operator scans the printed inner label stuck on
   the goods — one scan does label-verify (dedupe against `label_prints`
   payload values) + batch hard-compare + pack into the current box. No more
   two-section (labels-to-verify / items-to-re-scan) page.
9. **One-COO-per-box rule kept** (`box_coo_mismatch` on box composition).
10. **Outer (carton) label:** printed per box from the pack page when the
    operator seals it (optional, reprint allowed); no size/weight fields, no
    box QR. Carton rules no longer print at picking finish (they have no
    boxes to print for). Today's carton-label verify scan
    (`carton_label_verified`, `GET /verify-tasks/lookup-by-label`) is removed
    with it.
11. **Pack completes in one session.** Opening an order's pack page holds the
    same work-lock as picking (`working_by`/`working_at`, 10-min expiry);
    the order leaves the pack queue only when every picked unit is packed.
    Scans write immediately, so an interrupted session (app killed) is
    resumed by anyone after lock expiry.

## Phase-1 amendments — operator feedback, 2026-11-21 (locked, same authority as above)

Amendments decided with the user during SIT on warehouse_sz. Where they
contradict the original locked decisions below, these win.

**A1. Pack scans are first-class records (`pack_scans` table, migration
0074).** One row per credited scan portion: raw, the **scanned** batch fields
(date/lot/COO/COW — may differ from the pick-time anchor), qty, the credited
package, the box. Unique `(picking_order_id, raw)`.

**A2. Duplicate guard.** The same raw scans **once per order** — a repeat is
409 `pack_scan_duplicate` even while aggregate remaining exists. Removing a
scan frees the raw for a re-scan.

**A3. Part-level matching.** The scan's batch fields are RECORDED but never
a rejection reason — pack-time date/lot/COO may legitimately differ from pick
truth. Matching is by part (WCL-item-no preference) with FIFO credits capped
at remaining. The raw-equality physical-label gate still attributes the exact
package when the scanned raw equals a package's stored pick-time
`label_barcode`. Label-mode hard-compare reduced to part keys only. The COO
box rule is judged by the scan's COO. (Supersedes the batch-anchor mismatch
rejection implied by decisions 6/§business-rules.)

**A4. Box contents display + corrections are scan-row based.** Each box card
shows a grouped summary (part — total pcs / scan count, scanned batch line)
with **one row per pack scan** below; scans are the movable/removable unit
(`POST /pack-scans/:id/move`, `DELETE /pack-scans/:id` — credit rollback,
package box follows its latest remaining scan). Package-level move still
moves the package's scan rows. Box delete requires zero packages AND zero
scans.

**A5. Operator-confirmed completion (migration 0075: `pack_confirmed_at/by`).**
All units packed is only READY: the pack queue keeps unconfirmed orders
listed (`pack_confirmed_at IS NULL`), the work-lock holds, and the page shows
a confirm action (`POST /pack-orders/:id/complete`) that stamps the
confirmation and releases the lock. The scan response field is `orderReady`.
Removing a scan after confirmation re-opens the order. (Supersedes decision
11's "the completing scan releases the lock" and the pack-completion
derivation in §target-flow step 3.)

**A6. Box contents = scans ∪ packages — everywhere.** A package's qty may
span boxes via different scans (package-level `shipping_box_id` is
last-write-wins), so EVERY box-content derivation uses
`pack_scans.shipping_box_id` UNION `picking_packages.shipping_box_id`:
packaging queue/detail/auto-count, admin picking-order detail box table
(packageCount), shipping feed + readiness gates + ship actions + box detail,
carton-label param builders (per-box rows + totals; `PickingOrderDetail`
gains `packScans[]`), the pack page's `box_empty` guard, cancel-invoice
empty-box detection (the cancelled packages' own `pack_scans` rows are
deleted with them), and admin Reset order (deletes the order's + its boxes'
scan rows, clears `pack_confirmed_*` — leftover rows would FK-fail the box
delete and duplicate-guard the re-test).

**A7. Pack-page box UX.** No top banner; the order's boxes are the working
list (tap to select = current, highlighted + badge). Two entry buttons: New
box (auto-selects; session-created/imported boxes tracked locally until the
server list sees them) and Import box from other order (cross-order list,
no QR — spec decision 2 kept). Move targets are restricted to this order's
boxes.

## Target flow (phase 1)

1. **Picking** (unified page, no Boxes section): scan everything for the
   order → Finish. Work-lock, allocations, shelf-scan modes, OCR, issue
   reporting unchanged.
2. **Label print prompt at finish**: `item` / `item_box` rules only (carton
   filtered out) → **Label printing** queue → **Labeling** queue (unchanged
   mechanics; `labeling_pending` still gates pack-readiness).
3. **Pack queue** (new, order-scoped, replaces the verify list): derived, no
   task table — orders with `status='picking_finished'`, label stages
   cleared, and remaining pack work. Progress per order shown.
4. **Pack page** (per order): scan stream — every accepted scan credits
   `rescanned_qty` on the matching package(s) **and** writes
   `shipping_box_id = current box`. Current box switchable via the box list
   (existing boxes, any finished order) or "New Box". Each scan: client
   decodes via `POST /scan/decode` (decode authority unchanged), server
   matches + credits + boxes atomically.
5. **Outer label**: per-box print action on the pack page (Step 4 of the
   original ask — contents per box are known exactly).
6. **Packaging step** (optional, unchanged UX): derivation switches from
   "every package boxed in closed (+verified) boxes" to "every package has a
   `shipping_box_id` AND `rescanned_qty >= qty`".
7. **Shipping feed**: unshipped boxes **with ≥1 package** (was
   `status='closed'`). Box size/weight columns stop being populated.

**Pack completion** = every package of the order (non-cancelled lines, same
set as the finish check) has `rescanned_qty >= qty` AND
`shipping_box_id IS NOT NULL`. No finish endpoint — the completing scan
releases the lock and the order drops off the queue.

## Backend changes (`apps/backend`)

### Removals

- `src/routes/verify.ts`, `src/db/verify.ts` — entire box-scoped verify
  task flow (`verify_tasks` table dropped, `POST /packages/:id/verify`,
  `completeVerifyTask`, label-scan endpoints). The re-scan credit primitive
  is absorbed into the pack scan.
- `src/routes/measuring.ts`, `src/db/measuring.ts` — phase 1 deletes the
  routes/pages consumers; step key stays inert (phase 2 removes the key,
  columns and pages).
- `closeShippingBox` / `reopenShippingBox` and the verify-task spawn inside
  them; `shipping_boxes.status` (migration drops the column).
- Whole-box claim: claim endpoint, banner data, `source_shelf_box_id` writes
  (column dropped in phase 2).
- Carton-label verify: `carton_label_verified*` columns, carton rows in
  label-mode verify, `lookup-by-label` box entry.
- Picking-time boxing endpoints no longer consumed by the PDA:
  `box-each-unboxed`, scan-into-box, add-all-unboxed. (Decide at plan time:
  delete outright or keep for admin corrections; the package **move**
  endpoint below is the operator correction path.)

### Schema (one migration)

- Drop `verify_tasks` (+ its unique index).
- Drop `shipping_boxes.status`, `shipping_boxes.carton_label_verified`,
  `carton_label_verified_at`, `carton_label_verified_by`.
- Keep `picking_packages.rescanned_qty` / `verify_verified` / `label_verified`
  — reused as the pack credit + flags (reset semantics: no close/reopen
  resets; monotonic within a pack session).
- No data migration: UAT databases are re-seeded / upstream-synced.

### New pack domain (`src/db/pack.ts`) + routes (`src/routes/pack.ts`)

- `GET /pack-orders` — derived queue (above), with progress
  (picked/packed totals), work-lock holder, and assignee via `picking_tasks`
  side rows (`step='pack'`, same pattern as `step='packaging'`).
- `POST /pack-orders/:id/lock` — acquire/release the order work-lock
  (same mechanism/expiry as picking).
- `GET /pack-orders/:id` — order header, pick-truth groups per
  part + batch anchor (totals, rescanned, boxed, remaining, per-package box
  ids), the order's boxes with contents, and print-rule match info
  (label-mode on/off).
- `POST /pack-orders/:orderId/scan` — body `{ raw, boxId, identity, qty? }`
  (`identity` = the client-side `POST /scan/decode` result; `raw` kept for
  label dedupe). One transaction:
  1. Assert pack work-lock + box exists (and is unshipped).
  2. Match candidates: this order's packages with remaining credit first
     (part + batch anchor = `scanned_*` fallback source snapshot); on no
     match, other **pack-ready** orders' packages (finished + label stages
     cleared); ambiguous across orders → 409 with an explanation.
  3. Label mode (matched order has ≥1 active internal rule): `raw` must
     equal a param value of that order's `label_prints` payload rows
     (already-used raws rejected) → stamp `label_verified` on the credited
     package + hard-compare part/COO/date code (`label_item_mismatch`).
     Non-label raws fall back to plain aggregate matching (damaged/missing
     inner label path), same as today's unprinted-package fallback.
  4. Credit FIFO across the group's packages, capped at remaining
     (`qty` default = label qty). Every credited package gets
     `shipping_box_id = boxId`.
  5. One-COO-per-box check over the box's resulting composition
     (`box_coo_mismatch` 409 rolls back).
  6. On completion (all packages credited + boxed): clear the work-lock.
  7. Emit `packing.scan_credited` (topics `/pack-orders`, `/shipping-orders`).
- `GET /shipping-boxes` (rewrite of `listOpenShippingBoxes`) — unshipped
  boxes with ≥1 package: id, creator order no, package count, distinct COO,
  last activity. Feeds the box switcher list.
- `POST /shipping-boxes` — create empty box (creator order = pack order; no
  status transitions, no prefill).
- `DELETE /shipping-boxes/:id` — new; only when empty + unshipped.
- `POST /packages/:id/move { boxId | null }` — correction path: set
  `shipping_box_id` without touching credits; COO rule enforced when boxing.
  Replaces today's move-out-only action.
- `POST /shipping-boxes/:id/print-carton { ruleId, printer? }` — the
  optional outer label (Step 4): box must have ≥1 package; rule active,
  `label_type='carton'`, matches the box's creator order; params =
  per-box rows (existing `buildLabelPrintParams` carton branch, filtered to
  this box); print via the `/print/*` proxy; record `label_prints` with the
  `shippingBoxId` link; reprints allowed. Emits a `packing.*` event.

### Adjustments

- `finishPickingOrder`: stop spawning verify tasks on the order's boxes
  (measuring-off path) — nothing spawns at finish; the order becomes
  pack-ready when its label stages clear. Label-stage mechanics unchanged.
- Label print rules at finish: filter `label_type='carton'` out of
  `GET /picking-orders/:id/label-print-rules`; `POST
  /picking-orders/:id/label-print` 409s on a carton ruleId.
- Packaging derivation (`src/db/packaging.ts`): "no box holding its packages
  with `status <> 'closed'`" → per-package check (`shipping_box_id IS NOT
  NULL AND rescanned_qty >= qty` for all packages).
- Shipping feed (`src/db/shipping.ts`): `status='closed'` → "has ≥1 package,
  `shipped_at IS NULL`".
- Put-back (cancel invoice): behavior preserved — boxes emptied by a cancel
  are deleted; boxed packages of a cancelled order become `put_back_tasks`
  while the box keeps other orders' items.
- Internal transfer picking: untouched (its finish creates put-away tasks,
  not boxes).
- Events (event-catalog): add `packing.scan_credited`,
  `packing.box_created`, `packing.box_updated`, `packing.carton_printed` on
  `/pack-orders` (+`/shipping-orders` where box contents matter); remove
  verify/measuring event types with their emitters.

## PDA changes (`apps/pda`)

- `pages/picking/unified/[id].vue` (+ legacy `pages/picking/[id].vue`):
  remove the whole Boxes section, `ChooseBoxDialog`, scan-into-box toggle,
  armed-box banner, close-box, box-each-unboxed, and the "Use whole box"
  banner + claim call.
- **New `pages/pack/`** (list + `[id]` order page) replacing
  `pages/verify/`: list = derived queue with progress; order page = current
  box banner, box switcher dialog (list, no QR), New Box, single scan stream
  (label-mode handled server-side per scan), per-box contents with
  move-out/move-to, per-box "Print outer label" action, progress header.
  `useVisibleReload` on `/pack-orders` topics.
- `pages/measuring/`: unreachable in phase 1 (nothing lists); deleted in
  phase 2. Home tile for `measuring` hidden; `verify` tile now opens the
  pack queue (step key kept, label becomes Pack/裝箱).
- Retired client code: `utils/measuringAggregateMatch.ts`,
  `matchMeasuring`, `verifyDisplayGroups.ts`, `MeasureBox.vue`,
  label-first dispatch — matching moves server-side (the client keeps only
  `/scan/decode` + review).
- `pdaViewConfig`: the list config key `verify` now styles the pack queue
  (chip catalog gains pack progress fields); `measuring` key accepted but
  inert.
- i18n: new `pack.*` keys; remove `verify.*`/`measuring.*` at
  implementation.

## Admin changes (`apps/admin`)

- Shipping page/feed per the derivation above (box size/weight columns stop
  populating; delivery-summary block uses packaging's order-level figures).
- Task assignments: verify/measuring rows → `step='pack'` side rows.
- `functions.json`: keep the stable PDA id, rename the verify function to
  the pack queue (per UAT README, ids stay stable).
- No nav changes otherwise.

## Business rules (restated for implementation)

- Pack credit/matching: aggregate per part + batch anchor; FIFO partial
  credits; qty ≤ remaining caps. Pick-scan count and pack-scan count may
  differ; totals + batch fields must agree.
- Rejections (409): order not pick-finished (cross-order), box not found /
  shipped, COO mix, label already used / `label_item_mismatch`, nothing
  matched / nothing remaining (distinct messages), ambiguous cross-order
  match.
- Corrections before shipping: move package between boxes / out of a box
  (credits untouched). No reopen, no re-scan resets.
- One session per order: work-lock until completion; recoverable after
  expiry since every scan persists.

## Phase 2 (separate spec, immediately after)

Remove the `measuring` step key, PDA measuring pages, `listMeasuringBoxes`
remnants, `shipping_boxes` size/weight/destination columns, net-weight
prefill, box-size dependencies, and the inert code left by phase 1.

## Tests

Backend (`node:test`, per house setup):

- Pack scan: aggregate credit + box write; partial/FIFO spanning; cap by
  remaining; batch-anchor mismatch rejection.
- Label mode: inner-label dedupe (second scan of same raw rejected), hard
  compare, fallback for non-label raws on label-matched orders.
- Cross-order: credit to another finished order's package; reject
  unfinished / label-pending orders; ambiguity rejection.
- COO mix rejection; box creation; empty-box delete guard; package move
  (credits unchanged).
- Completion: order leaves queue + lock released on the completing scan;
  re-enters when a package is moved out of its box.
- Carton rules filtered at finish; per-box carton print recorded in
  `label_prints` (reprint allowed).
- Packaging + shipping derivations on the new definitions.

Web (vitest): scan-dispatch + page-state unit tests mirroring the above at
the client boundary.

## Verification

`pnpm --filter @warehouse/backend build` + `test`; `pnpm --filter
@warehouse/pda test` + `nuxt prepare`; manual browser pass of the full flow
(pick → labels → pack with box switching + cross-order + outer label →
packaging → shipping) per the manual check list in AGENTS.md.

## Docs to update at implementation

- `docs/app-docs/flows/`: replace `verify/` with `pack/` (overview, steps,
  ai-scope), rewrite `picking/` (no boxing), touch `packaging/`,
  `label-printing/`, `measuring/`; `ai/feature-registry.md`,
  `ai/code-map.md`.
- `docs/backend/`: rewrite `verify-measuring.md` → pack flow; update
  `label-printing.md`, `flow-config.md`, `event-catalog.md`,
  `schema-tables.md` (drop `verify_tasks`, box status).
- `AGENTS.md` verify/measuring summary line; `docs/dev-guide-zh/` picking +
  verify chapters.

## Operator decision 2026-11-22 — cross-order scan fallback removed

The cross-order fallback (scan credits another finished order's package) is
gone. A pack scan matches THIS order's packages only. Scanning a label/part
that belongs to another pack-ready order returns
409 `label_belongs_to_other_order` with the owning order's `orderNo` in the
JSON body — the operator opens that order's pack page instead. Combined
boxes still work through the explicit "use box in other order" flow.

Reasons: the operator's workflow is one-order-per-scan-page; a wrong-label
scan should fail loudly rather than silently credit another order; and the
fallback was the N+1 slow path plus the only way two users could
concurrently credit the same package.
