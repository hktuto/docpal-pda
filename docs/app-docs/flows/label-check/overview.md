# Label Check (檢查)

## Purpose

Label Check is an **opt-in standalone stage between 貼標 (labeling) and pack
(裝箱)** for orders with printed inner labels (細標籤). When a warehouse
enables the `label-check` flow step, the piece-by-piece label↔product pairing
verify moves OUT of the labeling stage (spec 2026-11-28) into its own queue:
貼標 becomes print + confirm only, and the operator verifies the pairing here,
one label at a time. Warehouses without the step keep the old shape (pairing
inside 貼標) — spec `docs/superpowers/specs/2026-12-01-label-check-step-design.md`.

## Entry point

Home tile → **Label Check / 檢查** (`/label-check`). Hidden unless the
`label-check` flow step is enabled (admin flow-config, default off).

## Key concepts

- **When an order enters the queue** — at labeling (貼標) finish, when the
  order has printed inner labels (item/item_box print rows). Nothing printed →
  the 貼標 confirm goes straight to pack.
- **One scan = one label = one MOQ** — scan the product reel first (sticky
  context), then each printed inner-label QR. The pairing engine and endpoints
  (`GET /labeling/:id/apply-list`, `POST /labeling/verify-label`) are shared
  with the labeling stage's 貼標 apply — same 409s (`label_not_printed`,
  `label_already_applied`, `product_mismatch`), same MOQ-multiple warning.
- **Completion is automatic** — the last paired label clears the order's
  `label_check_pending` in the same transaction; no finish button. The order
  surfaces in the pack queue via SSE. Tapping a group row checks its next
  un-checked label (manual fallback for unscannable QRs).
- **Pack gate unchanged** — pack scans 409 (`labeling_pending` + unapplied
  count) until every printed label of the order is checked, regardless of the
  mode. The pack page toast points here when the step is on.
- **Assignee** — optional via admin task-assignments (`label-check` step,
  `picking_tasks` side rows, same as labeling).

## Related

- [Labeling](../labeling/overview.md) — the 貼標 stage (print + confirm under
  this mode).
- [Pack](../pack/overview.md) — the destination queue after 檢查 completes.
