# Receiving Steps

## 1. Open the receiving list

From the home screen, tap **Receiving**. The list shows receiving orders as compact rows with status and a pending picking-order count badge; the status filters and search bar stay pinned at the top while scrolling. The list loads 50 orders at a time — tap **Load more** at the bottom for the next page, or the refresh button to reload. Search and filters apply to all orders, not just the loaded ones.

![Receiving list](./assets/receiving-list.png)

## 2. Select a receiving order

Tap the order you want to receive. The detail page opens on the Receiving view. The order name and status badge show in the app header; tap the horizontal-dots icon at the top right for the order details (supplier, date code, delivery date, remaining items) and the **Confirm arrived** / **Put away remaining** actions.

![Receiving detail](./assets/receiving-detail.png)

## 3. Review invoices and items

The detail shows each invoice and its line items as compact rows. When the invoice carries carton numbers, items are grouped under a carton (`ctnNo`) header with a trailing **No carton** group for the rest; otherwise the rows are flat. Tap a row to expand its quantities (expected / reserved / picked / put away / available, date/lot/COO/COW) and its actions — mismatch report, confirm, and cancel live inside the expanded row.

## 4. Confirm or adjust quantities

- If the physical quantity matches, confirm the line.
- If the quantity differs, report a mismatch. See [Mismatch handling](./mismatch-handling.md).

## 5. Create receiving-area inventory

Confirmed items become receiving-area inventory lots that can be picked or put away. If the warehouse configures sub-inventory rules (Admin → Flow Config), each item's sub-inventory is assigned automatically at this point from its org and PO number, so the stock can match picking demand right away.

## 6. Switch to Picking view (optional)

Tap **Picking** to see the linked picking orders — each order's status, required/scanned/boxed quantities, allocated lots, and boxes. The tab is read-only; to work on a picking order (scan, box, remove packages), open the picking order itself.

## Scanning labels (optional)

Tap the floating camera button to scan a supplier label instead of confirming lines manually:

- A label that matches exactly one item applies immediately.
- An ambiguous or unknown label opens the candidate review dialog — pick the
  invoice line and quantity to receive.

  ![Scan review](./assets/receiving-scan-review.png)

- A **carton label listing several items** opens the multi-item table: one
  editable row per item (part + quantity). Apply receives every row; failed
  rows stay editable for a retry.

  ![Multi-item scan review](./assets/receiving-scan-multi-item.png)

## CN receiving scan (收貨掃描)

For CN warehouses, orders confirmed from the admin PDF-upload path land in the **Receiving scan** queue instead of going straight to put-away (manual receiving skips this step — it is already a scan). On the admin upload list, a completed workflow with no matching upstream order shows **Failed** and its error. Use **Remove** on a failed or cancelled upload to clear its dead tracking row; running orders and stock are not affected.

### 1. Open the receiving scan list

From the home screen, tap **收貨掃描**. The list shows orders waiting to be scanned with per-order progress (resolved items / total items). An unassigned order is shared and visible to every operator; an assigned order keeps the existing single-assignee visibility.

### 2. Scan the physical items

Tap an order to open its detail. The expected items are grouped by part number — one row per part showing **scanned / ordered** totals, a status badge, the PO numbers behind it, and the distinct batch values for reference (batch fields do not filter matching; the scanned label overwrites them). The header progress is the total scanned vs ordered quantity. Scan each item's label with the hardware scanner or camera; the app parses the label and the server credits the matching part (FIFO across its lines) — no item picking needed, even when several lines share a part:

- The group's scanned total grows with each scan; when it reaches the ordered quantity the group is complete, and an over-received quantity becomes a **warning** (with an over-received toast).
- Multiple operators may work in the same shared order. Hardware/camera scans and **手動輸入** both credit immediately; SSE keeps both screens current. Expand a group's history to see each operator, scan/manual source, serial, raw label and FIFO takes, or remove one scan.
- A decoded serial makes the exact raw label unique on the order, including across PDAs. Without a serial, identical/manual entries remain allowed because two physical boxes can carry the same information.
- If the network/result is uncertain, retry the displayed original request. Its request ID prevents a committed scan from being credited again.
- A label whose part is absent from the order is rejected. A part with no open line is reported as already completed/flagged.
- Use **Flag** for the shared issue reasons or **Reset** to reverse a group. These actions are revision-checked; if another operator updates the group first, review the latest state again.

### 3. Finalize

When the team has stopped scanning, one designated operator taps **Finalize**, confirms that all operators have finished, and optionally marks all remaining quantities as short-shipped. Credited quantities (capped at ordered quantity) become put-away work; the finalizer goes to Put-away and other open PDAs return to the receiving queue. No later scan can write after completion.
