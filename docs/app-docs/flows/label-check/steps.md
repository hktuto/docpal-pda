# Label Check — Operator Steps

## 1. Open Label Check

From the home screen, tap **Label Check / 檢查**. The list shows orders that
finished 貼標 and still have printed inner labels to verify, newest update
first. Search filters by order no / customer; tap **Load more** for older
orders.

## 2. Open the order

Tap a row to open the check detail (`/label-check/:id`). The header shows the
order number, customer, and the check progress (checked / total labels).

## 3. Pair each label with its product

- **Scan the product reel** first — any barcode of the goods sticks as the
  pairing context (shown with a clear button).
- **Scan each printed inner-label QR** (or tap its group row to check the
  next one) — one scan = one label = one MOQ, recorded immediately (row
  strikethrough + ✓, progress counter updates).
- A reel whose qty is not a MOQ multiple raises a display-only warning.
- Mismatches 409 as toasts: the QR is not a printed label of this order
  (`label_not_printed`), already checked (`label_already_applied`), or the
  product doesn't pair with the label's part (`product_mismatch`).

### Customer labels (external rules)

When the order's labels are customer-printed (external label rule), the same
pairing applies and progress shows per PART:

- Scan the **product reel QR** first — its part is marked 待配對 (pending
  pair, amber badge on that part's row).
- Then scan the **customer label QR** — it must be the same item as the held
  product; both sides matching = one pair recorded (已配對 qty / 需要量 per
  part updates).
- A label of a DIFFERENT part is rejected (錯 part toast) and the held
  product stays — scan the matching label next.
- Scanning another product reel re-selects it as the pending product.
- When every part reaches its total, the check completes automatically (see
  step 4).

## 4. Done automatically

There is no finish button — when the order's LAST printed label is paired,
the task clears itself and the order moves to the **Pack (裝箱)** queue. If
another operator finished it while you were on the page, the app returns to
the list with an already-done toast.

## Notes

- Pure customer-label scanning (label QRs without the product reel first)
  still works — the pairing stays optional-friendly; the product scan makes
  the pair explicit.
- Any operator may work the queue — it is a shared task (optional assignee
  via admin task-assignments).
- The 貼標 stage stays available for reprints; this queue is only the pairing
  verify.
