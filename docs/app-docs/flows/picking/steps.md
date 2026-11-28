# Picking Steps

## 1. Open the picking list

From the home screen, tap **Picking**. The list shows the picking orders released for work — those confirmed by the office (`allocated`) plus orders already being picked — as compact rows with status and summary information; the search bar and filter button stay pinned at the top while scrolling (finished orders appear when you tick **Picking finished** in the filter). The list is grouped into sections by delivery date — the earliest date first, orders without a delivery date last — each with a count badge, and loads 50 orders at a time — tap **Load more** at the bottom for the next page, or the refresh button to reload. Search and filters apply to all orders, not just the loaded ones.

![Picking list](./assets/picking-list.png)

## 2. Select a picking order

Tap the order you want to work on. The **unified picking page** opens — one screen that combines the order detail and the scan session. The order number and status badge show in the app header; the horizontal-dots menu at the top right holds the order details (customer, delivery date, PO, ship-to, …). Everything — reviewing lines, scanning, confirming — happens on this page; there is no separate scan page to open. Boxing moved to the [Pack](../pack/overview.md) stage (pack-at-verify): picking scans stay unboxed.

Opening an order locks it to you: while your page is open, the system will not re-shuffle that order's allocations. The lock releases when you leave the page (or expires after 10 minutes if the app is closed). If a banner says the order is "being picked by" a coworker, the page is read-only — pick a different order or ask them to leave it.

The list order is the priority order set by the office — work from the top.

![Picking detail](./assets/picking-detail.png)

## 3. Review the item list

The page lists the order's parts as one row per part number — order lines sharing a part are always merged into one row (totals across the lines; there is no merge toggle). A collapsed row shows the part name on the first line and the progress on the second line: how much is picked out of what is required (`2K/3K`), any scanned-but-not-yet-confirmed quantity (`+1K pending`), and one chip per source the remaining stock comes from — e.g. `3K(1K SZA01-2626-CN-CN, 2K SZB02A-2631-CN)` for stock lots, `CTN C3001` for a receiving carton, or a receiving-area label. Which fields appear on this line is admin-configurable. A fully picked row greys out.

Tap a row to expand it. From top to bottom the expanded row shows:

- **Pending scans** — scans being applied right now, plus any scan that failed to apply (stays listed with its error message and a **Remove** button).
- **Line breakdown** (merged rows only) — the required and scanned quantity of each contributing order line.
- **Picked packages** — each picked package with a **Remove scan** button (asks for confirmation) that undoes a mis-scan: the scanned stock is returned, the allocation reopens, and the item can be scanned again. (Packages boxed at the Pack stage cannot be removed here — move them out of the box there first.)
- **Planned allocations** (behind a collapsible summary, shown while the part is not fully picked) — where the remaining stock is allocated from: location, batch (date / lot / COO / COW) and allocated quantity. For allocations against a receiving order the recorded box id appears with the source so you know which boxes to pick from. If the allocated shelf carries a warning (set by an admin on the shelf, e.g. outdated-stock shelves), a ⚠️ icon appears next to the shelf code — hover/long-press shows the warning text; the stock is still pickable. If an allocation's source date code is older than the warehouse's outdated-stock threshold (flow config, default 2 years), a ⚠️ stock-age warning appears on the date/lot row — display-only, picking is unaffected.

## 4. Pick each line

The hardware scanner is live whenever the order is open — aim and scan. The **OCR / camera** button in the sticky footer captures a label photo instead. Every capture opens the same review list, whether one or several items are detected. Each item has the full editable form (part number, quantity, date code, lot code, COO and COW) with OCR candidates where available. Use **Add item** for a missing line or **Remove** for an unwanted line, then apply the reviewed items. Each successful scan is **recorded immediately** — there is no separate Confirm button: the picked quantity is recorded, the allocation is reduced or removed, and the new package appears under the part's **Picked packages**:

- The app re-resolves what is still left to pick after each scan — the office's allocations may shift between scans.
- A scan that fails to apply stays listed in the part's **Pending scans** section with its error message — **Remove** it (or fix the cause) and scan again.
- Scanned the wrong label? Use **Remove scan** on the package (in the part's expanded row) to undo it — the stock is returned and the item can be scanned again.

### Box / shelf / carton barcode scanning

Each item row shows where its remaining qty is allocated from (the collapsed line's chips, e.g. `CTN C3001`, and the expanded **Planned allocations**, e.g. `BOX-H-20260701-0003 @ A-02-01`) — go to that location and scan its barcode. When the order has several lines of the same part, they appear as one merged row (totals across the lines), and a scanned package may span those lines: a label qty that exceeds one line but fits the part's total is split across the lines automatically.

**Receiving carton** (known, sealed contents): scanning the carton barcode queues everything the order still needs from that carton in one go — no per-part scans. The barcode only has to *contain* the carton number — extra wording around it is fine (e.g. a KOA carton `X273` scans as `TCX273`); carton numbers shorter than 4 characters must match exactly. Re-scanning the same carton is rejected as a duplicate.

**Carton picker (揀箱)** (spec 2026-11-28): the footer **揀箱 (N)** button — shown only when the order still needs cartons — opens a dialog listing every carton (parts count, remaining / total; fully queued cartons dimmed). While the dialog is open the scanner accepts **any barcode type**, so a carton scan selects it directly without any mode switch; each row is also tappable, which covers cartons without a barcode. Selecting a carton (scan or tap) queues its contents and closes the dialog. An order-link QR (`warehouse://…`) scanned inside the dialog still navigates to that order.

**Shelf box / shelf code** (loose stock): a **Pick from box** dialog opens listing what the order still needs from that box/shelf. Keep scanning the part labels inside the box — each scan queues that item against the box's allocation (a part that isn't in the box, or a label qty beyond what the box still needs, is rejected with a message). Scanning another box/shelf barcode switches the dialog to it.

**Shelf scan required first:** when the warehouse is configured to require a shelf scan before picking, a banner at the top of the page shows the current location — scan the shelf/box barcode to set it (it stays until you scan another one or tap clear). Part-label scans that would be picked from a shelf or box lot are rejected until it is set; labels that match only receiving-carton (docked) stock queue with no shelf scan at all, and the banner disappears once no shelf-sourced picking remains.

Carton and box picks are recorded immediately, just like label scans.

**Outdated date code alert:** if a scanned label's date code is older than the supplier's outdated limit, the scan still applies but an alert pops up naming the supplier, the date code and the limit, and the order gets a warning chip on the list and detail pages. Keep working — an admin has been notified. The order cannot be finished while such warnings are unresolved.



**One COO per box:** a box should hold items of a single country of origin. Adding an item whose COO differs from what is already in the box is rejected with a message (an item without a COO is always allowed). **Add all** is the exception — it packs everything at once; if the result mixes COOs, the box card shows a ⚠ **Mixed COO** chip listing the origins.

**Box contents:** each box card can be expanded (**Show contents**) to list what is inside — part, quantity, date code, lot code, COO and COW — with a **Move out** button per line to take an item back out of the box (open boxes only).

## 5. Handle issues

If the quantity is wrong, the item is damaged, or stock cannot be found, use the issue-reporting flow. See [Issue reporting](./issue-reporting.md).

## 6. Finish the order

Picking items does **not** finish the order by itself — the moment every line is fully picked, a **Finish picking** button appears at the bottom of the page (boxing is not required — pack happens at the Pack stage). Tap it to confirm the task is complete: the order turns picking-finished and becomes pack-ready once its label stages clear — nothing is created at finish and the app does not navigate anywhere.

If any label print rules match the order (admin console → Label print rules), a **Print labels** prompt appears right after finishing: tap **Print** per rule (or **Print all**) to print the labels on the rule's template printer, or **Skip**. The order also joins the **Label Printing (打印標籤)** queue when internal rules matched (then the **Labeling (待貼標籤)** queue after printing is finished — or directly when the printing step does not apply) — after closing the prompt the app opens the order's label-printing/labeling page so you can keep printing there; the order stays out of the Pack queue until someone taps **Finish printing** and **Finish labeling** on those pages (see [Label Printing](../label-printing/overview.md) and [Labeling](../labeling/overview.md)). You can re-print later from the order page's **Print labels** header action (visible once the order is finished). 
If the order has unresolved outdated date-code warnings (warning chip on the order), the **Finish picking** action is refused with the number of unresolved warnings. Ask an admin to resolve the order's warnings (admin console → Issues → Outdated warnings), then press **Finish picking** again.
