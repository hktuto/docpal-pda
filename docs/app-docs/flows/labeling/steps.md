# Labeling — Operator Steps

## 1. Open Labeling

From the home screen, tap **Labeling / 待貼標籤**. The list shows picking
orders that were finished and still need their labels stuck, newest update
first — orders arrive here after [Label Printing](../label-printing/steps.md)
is finished (or straight from picking finish when the printing step does not
apply). Use the search box to filter by order no / customer / ship-to; tap
**Load more** for older orders.

Each row shows the order number, customer/ship-to, and a chip with how many
labels the order's rules currently match.

## 2. Open the order

Tap a row to open the labeling detail (`/labeling/:id`). The header shows the
order number, customer, ship-to, and status.

## 3. Check / re-print the labels

The labels should already be printed in the **Label Printing** stage. This
page lists the order's matched label rules (one row per rule: rule name,
label type, template) for reprints and external-label info:

- **Print** per row — prints that label with the template's default printer;
  a spinner tracks the print job and errors show as toasts.
- **Print all** in the panel header prints every internal rule in one go
  (external info rows are skipped).
- Labels are re-printable as many times as needed — every print (reprints
  included) is recorded server-side and later checked in Verify.
- A rule marked **external** shows an info row ("label provided by customer")
  with no Print button — the customer supplies those labels; just stick them
  when they arrive.

If the rules were edited since the order finished and no longer match, an
info line says so in place of the print rows — the finish action stays
available.

## 3a. 貼標 apply + verify (spec 2026-11-28-labeling-apply-verify)

> **Warehouse with the standalone 檢查 step enabled** (spec
> 2026-12-01-label-check-step-design.md): this section does NOT appear —
> 貼標 is print + confirm only, and the piece-by-piece pairing runs in the
> separate [Label Check](../label-check/steps.md) queue after you finish.

When the order printed inner labels (細標籤, e.g. gd-rfdl-01 — MOQ-qty labels),
the labeling stage gains an **apply & verify** section before Finish:

- **Scan the product reel** first (any barcode type) — it sticks as the
  pairing context (shown with a clear button).
- **Scan each printed inner-label QR** (or tap its row) — one scan = one
  label = one MOQ credit, recorded immediately (row strikethrough + ✓).
- When every label of a package is applied the package is
  `label_verified`; the reel's qty not being a MOQ multiple raises a
  warning (display-only).
- Finish stays available but a rule with un-applied labels rejects it
  (`labeling_apply_incomplete`) — 貼標未完成就去唔到 pack: the pack page
  rejects scans with `labeling_pending` until this stage completes.

### Customer labels (external rules)

When the order's labels are customer-printed (external label rule), the same
product-first pairing applies and progress shows per PART:

- Scan the **product reel QR** first — its part is marked 待配對 (pending
  pair, amber badge on that part's row).
- Then scan the **customer label QR** — it must be the same item as the held
  product; both sides matching = one pair recorded (已配對 qty / 需要量 per
  part updates).
- A label of a DIFFERENT part is rejected (錯 part toast) and the held
  product stays — scan the matching label next.
- Scanning another product reel re-selects it as the pending product.
- Pure label scanning (without the product reel first) still works — the
  qty budget settles package by package as before.

## 4. Finish labeling

Tap **Finish labeling** and confirm. The order leaves the queue and its boxes
become eligible for Measuring (or get their verify tasks when the measuring
step is off). You return to the labeling list.

If another operator already finished the order, the app treats the
"not pending" response as already-done and returns to the list.

## Notes

- Any operator may finish labeling — it is a shared packing-bench task, not
  tied to the picker who finished the order.
- The immediate print prompt at picking finish still appears; routine printing
  belongs to the Label Printing queue — this queue is the
  verify-the-labels-are-stuck path.
