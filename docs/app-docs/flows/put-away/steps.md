# Put-away Steps

## 1. Open the put-away list

From the home screen, tap **Put-away**. The list shows orders/tasks waiting to be put away.

![Put-away list](./assets/put-away-list.png)

## 2. Select a task

Tap the task to open the detail page. The batch number and receiving status show in the app header; the horizontal-dots menu at the top right holds the supplier and delivery date.

## 3. Review available items

The detail shows receiving-area items waiting to be put away, grouped by part
number — if the order carries the same part on several lines (for example
300 + 20000), they appear as **one card with the combined total**, with total,
scanned, and put-away quantities. Cards are ordered by part number. Expand the
card (the **expand** button) to see
the individual lines with their own remaining quantities and batch values.

Items that are fully put away stay on the list — dimmed, with a green **Done**
chip and no scan buttons — so you can still expand them to review or reverse
the recorded pieces.

## 4. Scan physical pieces

For each item, tap **Scan piece** and scan a physical label. Each scan records one piece with its own quantity, date code, lot code, COO, and COW. Repeat until the scanned quantity reaches the item total.

A camera (OCR) scan opens a review form first: check and correct the parsed values — what you see in the form is what gets saved when you tap **Apply**. Part number is picked from the order's lines (a misread part can be corrected to any line on the order). COO and COW start empty and are picked from a country dropdown; a scanned value that is not in the list stays selectable as-is.

If the label's quantity spans several lines of the same part (one physical
package covering a 300 + 20000 split), just scan it — the app distributes the
quantity across those lines automatically.

**Outdated date code alert:** if a scanned label's date code is older than the
supplier's outdated limit, the scan is still recorded but an alert pops up
naming the supplier, the date code and the limit, and the order gets a warning
chip on the list and detail pages. Keep working — an admin has been notified;
the order just won't clear itself until the warnings are resolved.

With the hardware gun you can also just scan — a label that matches an item on the order is accepted automatically (free-match). For tighter control, tap **Gun scan** on the item you are holding first: the card is highlighted with an "armed" badge, and every following gun scan is accepted only if it matches that item (part number and remaining quantity). The item stays armed for repeated scans; tap the button again (now labelled as cancel) to disarm, or tap **Gun scan** on another item to switch. The armed state clears itself once the item is fully put away.

Scans made before a shelf is chosen wait in the **pending list** (grouped by
part, with each piece's quantity and batch values). From there a mis-scan can
be deleted with **Remove**. **CN flow:** scanning products before any shelf
opens a **pending-scan dialog** — collapsed to one row per part showing the
scanned-piece count and the summed qty (e.g. `item a — 3 件 / 30K`); tap ▾
to expand that part's individual scans (part (date code) / qty / ×) — keep
scanning products to accumulate, then scan the shelf and everything goes
onto it in one go (closing the dialog keeps the pieces for the batch-commit
footer).

**Skip scanning (if enabled):** warehouses that turn on
`steps.put-away.skipScan` in the flow config show a **checkbox on each part
card**. Tick the parts you are holding — the whole remaining quantity of each
ticked part is selected — then scan the shelf barcode. The app asks **"Put
away N part(s), X pcs to shelf Y without scanning?"** and confirming shelves
them all at once, using the batch values declared at receiving. Use this only
when you can see the boxes match the paperwork; there is no label check and
no serial capture.

**Whole-carton scan:** scanning a **supplier carton barcode** (the carton
number printed on the shipping carton, e.g. KOA's `TCX273`) offers to put
away **every order line of that carton** at once — confirm the prompt, then
scan the shelf to place them (with a shelf already selected they go straight
onto it). The quantities and batch values come from the receiving
declaration; no label check and no serial capture, same trade-off as skip
scanning.

**Carton QR — CN flow only:** each shipping carton carries a printed QR
label. Scanning it opens a **box dialog** listing exactly what is inside that
carton (part, qty left, suggested shelf). Scan the physical part's QR code to
select it — the label supplies the real date code, lot code, COO, COW and
drawing no (if any of them differ from the order, a warning shows and the
scanned values are used). Scans ACCUMULATE in the dialog — keep scanning
items without touching a shelf, the pending list at the bottom shows what
has built up, and one shelf scan puts the whole accumulated list onto that
shelf; the box stays open for the next round. A camera capture opens a
confirmation table first (part, quantity, date code, lot code — correct and
confirm), and 手動輸入 lets you pick a line and type the quantity by hand.
Closing or switching boxes moves anything not yet shelved into the pending
list. Wrong-order or unknown boxes show a message and change nothing. (The
app identifies the box from the order data, not from what the QR claims is
inside, so a misprinted label cannot put the wrong stock away.) When one
product sits on several lines of the same box, a scanned label whose
quantity equals one line's remaining quantity goes wholly to that line;
only otherwise is it split across the lines.

**Select box — CN flow only:** cartons without a printed QR can still be
worked box by box — tap the **選箱 (Select box)** button to open the box list,
then tap the carton's row to open the same box dialog (finished cartons are
struck through). While the list is open the scanner stays live: scanning a
carton QR code, or a carton barcode matching one carton number on the order,
opens that box directly.

**Scan products first — CN flow only:** the shelf does not have to come
first. With no shelf scanned yet, every product (or whole-carton) scan
stages into the pending-scan dialog; the shelf scan at the end puts the
whole list onto that shelf at once, and the batch-commit footer stays
available as before.

**Search — all flows:** the detail page has a search bar at the top that
filters the item cards by part number / WCL item no / carton no / PO no.
It only narrows the display — scanning still matches every item on the
order.

## 5. Scan the shelf

Scan the barcode of the shelf where the goods belong. If pieces are pending,
the app asks **"Put N pcs to shelf X?"** — confirming puts them all onto that
shelf at once. A banner shows the selected shelf; tap × to clear it and go
back to pending mode.

## 6. Keep scanning (optional)

While a shelf is selected, every scan goes **straight onto that shelf** — no
further confirmation needed. Switch shelves at any time by scanning another
shelf barcode; the pending list (if any) is offered to the new shelf.

## 7. Finish

When every piece is put away, the order/task completes itself — no close
step. The inventory lots now carry the shelf location and the stock is
available to picking.

Exception: while the order has unresolved outdated date-code warnings (warning
chip on the order), the auto-clear is held — everything is on the shelves, but
the order/task stays open until an admin resolves the warnings (admin console
→ Issues → Outdated warnings); it then clears automatically.
