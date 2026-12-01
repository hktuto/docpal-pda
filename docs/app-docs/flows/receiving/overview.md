# Receiving Overview

Receiving is the process of confirming incoming shipments and creating receiving-area inventory.

## When to use it

Use the Receiving flow when a supplier shipment arrives at the warehouse.

## Concept

1. The operator opens the Receiving list.

   ![Receiving list](./assets/receiving-list.png)

2. The operator selects a receiving order.

   ![Receiving detail](./assets/receiving-detail.png)

3. The order detail shows invoices and invoice items — compact rows grouped by carton number when the invoice carries carton numbers; tap a row to expand quantities and mismatch actions.
4. The operator confirms quantities and reports any mismatches.
5. Confirmed items create receiving-area inventory lots.
6. The Receiving list can also show how many picking orders still need stock from each receiving order.

## Views on the detail page

- **Receiving view** — invoices and items.
- **Picking view** — linked picking orders (status, allocated lots, boxes, scanned packages) as read-only info; work on them happens on the picking order page.

## Customer receiving (CN warehouses)

CN warehouses (flow-config `cnReceiving`) run a separate world instead of the flow above. Orders arrive two ways: **manual receiving** (the operator scans every item on the PDA and commits — stock work reflects the physical scan immediately), and **PDF upload** (an admin uploads the customer receiving PDF, DocPal OCR extracts the expected items, and the admin confirms the OCR result).

If a completed PDF workflow has no matching upstream receiving order, the admin list marks the upload **Failed** and shows the reason. The admin can remove failed or cancelled upload records after reviewing them; this removes only the dead tracking entry, never stock or a receiving order.

The PDF path includes a physical verification step before stock work begins:

1. Admin confirms the OCR'd order → the order moves to **scanning** (no quantities received yet, no put-away task).
2. One or more operators open the **收貨掃描 (Receiving scan)** task on the PDA. An unassigned order is a shared pool visible to everyone. Expected items are grouped by part number into one row per part showing **scanned / ordered** totals (batch values are reference only and do not split the group).
3. Each physical label scan—or **手動輸入** box-count/per-box entry—commits immediately and credits the matching part FIFO across its lines. Every PDA sees revision-ordered progress through SSE. Scan history shows the operator, source, serial and per-line credit.
4. An exact raw label is rejected as a duplicate only when a serial was decoded. No-serial/manual entries remain repeatable because the system cannot prove whether identical information represents another box.
5. Group Flag/Reset and individual scan removal are atomic, revision-checked corrections. If another operator changes progress while a review is open, the operator reviews the latest state again.
6. One designated operator confirms that everyone has finished and then **finalizes**. The order becomes in-hand, credited quantities (capped at ordered quantity) become put-away work, and other open PDAs exit cleanly. Parts absent from the order remain rejected.

## Related guides

- [Step-by-step operator guide](./steps.md)
- [Mismatch handling](./mismatch-handling.md)
- [AI scope](./ai-scope.md)
