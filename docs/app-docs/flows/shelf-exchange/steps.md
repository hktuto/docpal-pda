# Shelf Exchange — Operator Steps

## 1. Open Shelf Exchange

From the home screen, tap **Shelf Exchange**.

## 2. Scan the source shelf

Scan the shelf QR code of the shelf the stock is currently on. The shelf is shown in a banner at the top with a **Clear** button. Scanning a different shelf QR at this point re-selects the source.

## 3. Scan the item labels

Scan each item's label (hardware scanner or the camera Scan button, or **Manual entry** for a label without a QR). The quantity to move comes from the label — there is no qty entry. Each matched lot is resolved on the source shelf and appended to the **scanned-items list** (part no, batch fields, qty).

Scanning the same lot again merges its qty into the existing list row (capped at the lot's unallocated quantity). A ✕ button on a row removes it from the list before confirming.

If a label does not match stock on the shelf, or the qty exceeds the unallocated quantity, an error toast explains why — fix the issue and scan again.

## 4. Scan the target shelf

Once the list has at least one item, scanning a shelf QR sets the destination shelf. Scanning the source shelf again is rejected (same shelf).

## 5. Confirm

A confirm dialog shows every queued lot, each qty, the total qty, and the source → target route. Tap **Move** to commit — the whole list moves in one atomic batch (all-or-nothing: if any row fails validation nothing moves, the list stays and the offending row can be removed and retried) — or **Cancel** to keep the list and retry the target scan.

## 6. Repeat

After a confirmed move the source shelf stays selected — scan the next item label (step 3) to keep moving stock from the same shelf. Tap **Clear** on the source banner to start over with a different source shelf.
