# Pack (裝箱)

## Purpose

Pack is where picked goods get boxed (spec 2026-11-20-pack-at-verify-design).
Since pack-at-verify, picking creates **unboxed** packages and the whole
boxing toolkit lives here: scan-pack into boxes, switch the current box, move
a package between boxes, and print each box's outer (carton) label. The scan
doubles as the old verify pass — a pack scan only credits when it matches
pick truth (part + batch fields, aggregate totals), and it records the box at
the same time.

This flow **replaces** the retired Verify and Measuring flows outright (no
config mode).

## Entry point

Home tile → **Pack / 裝箱** (`/pack`) — the same tile previously opened
Verify. The old Measuring tile is gone.

## Key concepts

- **The queue is derived** — pick-finished orders whose label stages are
  clear and which still have unpackaged or un-re-scanned packages. Progress
  per order is shown (packed / total). An order leaves the queue when every
  picked unit is packed into a box.
- **One session per order** — opening an order's pack page locks it to you
  for 10 minutes (same work-lock as picking). Every scan saves immediately,
  so a dropped session resumes after the lock expires.
- **The current box** — scans go into the box shown on the banner. Switch
  boxes from the on-screen list (any unshipped box, any order — cross-order
  boxes are normal), or tap **New box** for a fresh carton. One carton may
  mix items of several picking orders; one box holds one COO.
- **One scan does everything** — scan the goods label: the app decodes it
  (same decode as everywhere), the server matches it against pick truth,
  credits the re-scan count and writes the box in one step. On inner-label
  orders (the order matched an internal label print rule) the printed inner
  label stuck on the goods IS the scan — one scan checks the label was
  printed (each label only counts once), compares the part/country/date
  code, and packs the item. A damaged inner label falls back to plain
  matching on the goods label itself.
- **Box-per-item mode（每件一箱模式）** — a toggle under the box actions:
  when ON, every scan automatically opens its own fresh box (one scan = one
  box; no current-box needed, and a rejected scan leaves no empty box
  behind). The setting persists across pages. For goods already scanned
  into a shared box, the selection bar above the box list offers
  全選掃描 + 已選逐件分箱 — one new box per selected scan in one go.
- **Corrections before shipping** — per package, move it to another box or
  out of a box (credits are untouched). There is no box close/reopen: a box
  is simply a carton with contents until it ships. Empty boxes can be
  deleted.
- **Outer (carton) label** — when a box is sealed, print its carton label
  from the box card (reprints allowed). The label needs an active carton
  print rule on the box's creator order; nothing prints at picking finish
  anymore.

## Operator flow

1. Pick everything at the shelf, Finish the order (no boxes on the picking
   page). Print/stick labels when prompted.
2. Open **Pack** → the order → the work-lock is yours.
3. Create or pick the current box, then scan each unit/reel label — or flip
   on **每件一箱模式** and just scan: each label opens its own box. Watch the
   per-part progress fill; wrong part, wrong batch fields, a mixed COO, or a
   twice-scanned label is rejected with a message.
4. Fix mistakes with the package move action before shipping.
5. Seal each box and print its outer label.
6. When every line shows packed, the order drops off the queue and the lock
   releases. [Packaging](../packaging/overview.md) (when enabled) and then
   [Shipping](../shipping/overview.md) follow.
