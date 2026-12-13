# Pack (裝箱) — boxing at the reworked verify stage

> Rewritten for pack-at-verify (spec `docs/superpowers/specs/2026-11-20-pack-at-verify-design.md`,
> 2026-11-21). This document previously described the retired box-scoped
> verify/measuring re-scan flow; only the pack flow below is live.

`picking_packages.rescanned_qty` is the pack credit — completion everywhere is
`rescanned_qty >= qty` AND `shipping_box_id IS NOT NULL`. Pick scans create
UNBOXED packages (boxing moved off the picking page entirely); the pack stage
is one scan stream where every accepted scan credits the aggregate re-scan
AND writes the current box in one transaction. Matching is the aggregate
matcher moved server-side (`src/db/pack.ts` `matchCandidates`, a port of the
retired client `measuringAggregateMatch`):

- **Part identity** — scanned partNo/wclItemNo (space-insensitive normalize,
  TE `AMP(...)` unwrap) against the package's pick-truth keys
  `COALESCE(scanned_part_no, item part_no, picking_part_no)` /
  `COALESCE(scanned_wcl_item_no, parts-master wcl_item_no, picking_part_no)`.
  A scanned WCL item no narrows the pool first (part_no is not unique across
  WCL item numbers).
- **Batch anchor** — pick-time `scanned_*` values falling back to the stored
  source snapshot (legacy NULL rows). Scan values constrain only when BOTH
  sides carry one; the scanned date code is canonicalized (label format →
  YYWW per flow-config `dateCodeFormat`) before the compare.
- **Exact-label gate** — a raw equal to a package's `label_barcode` credits
  only that package (one physical reel) and hard-compares the decoded batch
  fields against the anchored values (409 `label_item_mismatch` with a
  `fields` array — the 2026-11-19 rule).
- **FIFO partial credits** capped at the remaining; a scan qty beyond the
  remaining rejects the whole scan (the client never sends more than the
  label's physical qty). The candidate pool includes fully-credited packages
  so a re-scan of a completed part reports 409 `pack_already_done` (distinct
  from `no_pack_match`).
- **Cross-order** — the page order matches first; on no match every other
  pack-ready order (`picking_finished` + both label stages clear) is tried.
  One match credits into the current box (cross-order boxes are required);
  matches in ≥ 2 orders 409 `ambiguous_pack_match`; an unfinished/label-
  pending order is never a candidate. One scan never spans two boxes.

**Label mode (2026-10-30 semantics, folded into the one scan):** when the
credited order matches ≥ 1 active INTERNAL `label_print_rules` row, a raw
equal to any string param value of the order's recorded `label_prints`
item/item_box payload rows pins the credit to that row's linked package (the
physical inner label identifies exactly one package — no FIFO spanning),
stamps `label_verified`, and hard-compares the decoded part/COO/date code
against the package anchors (409 `label_item_mismatch`). A raw matching no
print row falls back to plain aggregate matching (damaged/missing inner
label path). A re-scan of an already-used label 409s `label_already_used`
(checked before the generic `pack_already_done`).

**One COO per box** (`assertBoxCooCompatible`, 2026-10-16 rule): a scan (or a
package move) whose non-null COO differs from the box's existing non-null COO
set 409s `box_coo_mismatch` and rolls back.

**Pack completion** = every non-cancelled package (same set as the picking
finish check) `rescanned_qty >= qty AND shipping_box_id IS NOT NULL`. The
completing scan releases the order work-lock; the order drops off the derived
pack queue; a correction (move a package out of its box) re-queues it.
`rescanned_qty` is monotonic within a pack session — no close/reopen resets.

**Pack scans are records (2026-11-21 operator feedback):** every credited scan
portion inserts a `pack_scans` row (raw + the SCANNED batch fields + qty +
credited package + box). The box card shows a grouped summary (part + total
pcs / scan count) with one row per scan below — scans are the movable/
removable unit (`POST /pack-scans/:id/move`, `DELETE /pack-scans/:id`).
Consequences: (1) the same raw scans **once per order** for serial-bearing
labels — a repeat is 409 `pack_scan_duplicate` even while aggregate remaining
exists (owner rule 2026-12-13: serial-less labels — OKAYA — are exempt, the
aggregate matcher + remaining qty protect; `pack_scans.serial_no` records the
decoded serial and the (order, package, raw) unique index is
serial-conditional); (2) matching is
**part-level** — the scan's date/lot/COO/COW may legitimately differ from the
pick-time anchor (they are recorded as scanned, never a rejection reason); the
raw-equality physical-label gate still attributes the exact package when the
stored pick-time raw matches; (3) the box's COO is judged by what the scan

carries.

**Box per item (2026-12 operator request) — two entrances:** (a) the
**mode** (`每件一箱模式`, persisted in localStorage): scans post
`{newBox: true}` and `scanPack` creates a fresh box per scan inside the same
transaction — no current box needed, mutually exclusive with `boxId` (400
`box_id_not_allowed_with_new_box`), and a rejected match leaves no orphan
empty box; (b) a **batch split** for already-scanned rows:
`POST /pack-orders/:id/box-per-item {scanIds}` — one new box per selected
scan, one transaction, credits untouched, the package pointer follows its
scan (same last-write-wins as a scan move).

**Completion is operator-confirmed (2026-11-21):** all units packed is only
READY — the page shows a confirm action (`POST /pack-orders/:id/complete`)
that stamps `pack_confirmed_at/by` and releases the work-lock. The pack queue
lists unconfirmed orders even when nothing remains; removing a scan after
confirmation re-opens the order.

**Work lock:** the pack page holds the picking work-lock
(`working_by/working_at`, 10-min expiry) via `POST /pack-orders/:id/lock`
(`acquireWorkLock` with `openStatuses` accepting finished orders). Scans
assert the caller holds it (409 `pack_lock_required` / `lock_held`). Every
scan persists in its own tx, so an interrupted session (app killed) is
resumed by anyone after lock expiry.

**Boxes:** no open/close status, no measuring size/weight entry (migration
0073 dropped `shipping_boxes.status` + the `carton_label_verified*` columns;
phase 2 drops the inert size/weight/destination/`source_shelf_box_id`/
`assignee` columns). A box is "a carton with contents" until shipped. Empty
unshipped boxes are deletable; `listShippingBoxes` (the pack-page switcher)
lists only unshipped boxes with ≥1 package. The outer (carton) label prints
per box from the pack page (`POST /shipping-boxes/:id/print-carton`, reprints
allowed, recorded in `label_prints` with the `shippingBoxId` link) — carton
rules are filtered out of the picking-finish print prompt and 409
(`carton_rule_mismatch`) through the order-level print endpoint.

**Box contents truth (2026-11-21):** every box-content derivation — packaging
queue/detail/auto-count, admin picking-order detail box table, shipping
feed/readiness gates/ship actions/box detail, carton-label param rows, the
pack `box_empty` guard, cancel-invoice empty-box detection — reads
`pack_scans.shipping_box_id` UNION `picking_packages.shipping_box_id`,
because a package's credited qty can span several boxes and the package-level
pointer alone is last-write-wins. Cancel-invoice and admin Reset order also
delete the affected `pack_scans` rows (leftovers would FK-fail box deletes
and duplicate-guard re-tests); Reset clears `pack_confirmed_*` too.

**Order status:** nothing flips at pack completion — orders stay
`picking_finished` (`measuring_finished` was retired in phase 2, 2026-11-21 —
migration 0076 flipped any remaining rows to `picking_finished`). The packaging queue
predicate is the per-package pack completion above; the shipping feed is
unshipped boxes with ≥1 package (+ the packaging gate when that step is on).

**Put-back (cancel invoice)** is unchanged in spirit: boxes emptied by a
cancel are deleted; boxed packages of a cancelled order become
`put_back_tasks` while the box keeps other orders' items.
