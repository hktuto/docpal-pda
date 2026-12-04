# CN put-away — manual box picker dialog + exact-qty in-box scan matching

Date: 2026-12-04 · App: pda only (no backend change) · Function: PDA-013 (put-away)
Builds on: `2026-11-18-cn-putaway-box-qr-design.md` (the carton-QR box dialog),
`2026-11-22-cn-putaway-box-item-scan-design.md` (scan-to-select inside the box),
`2026-11-28-picking-carton-picker-dialog` (the picking pattern being ported).

## Problem

1. The CN put-away box dialog (`components/put-away/CnBoxDialog.vue`) opens
   **only** by scanning a printed carton QR (`parseCnBoxQr`). Cartons that
   carry no QR (or a damaged one) can never be box-targeted — the operator
   falls back to free scans and loses the box-by-box workflow.
2. Inside the box dialog, `findCnPutAwayTargets` matches the scanned label
   FIFO across the box's lines. When one product sits on **multiple lines**
   of the same box (e.g. PO line 3 = 300 pcs, line 7 = 500 pcs), a 500-pcs
   reel gets split 300 + 200 across the two lines even though it obviously
   belongs to line 7 — the piece lands on the wrong receiving line.

Warehouse feedback: picking already solved (1) with the carton picker dialog
(`components/picking/CartonPickerDialog.vue`, spec 2026-11-28) — a button
opens a tappable box list that doubles as the scan target. Port that pattern
to CN put-away, and make in-box scan matching qty-aware.

## Decisions (confirmed with the user 2026-12-04)

- **In-box matching = exact-qty first, FIFO fallback.** When the scanned
  label's qty equals one matching line's remaining qty exactly, the whole
  label goes to that line (one-to-one). Only when no line's remaining qty
  equals the scanned qty does the matcher fall back to today's FIFO split.
  Scope: **box dialog only** — the free-scan CN path (`handleCnItemScan`)
  keeps pure FIFO.
- **Manual box picker = picking's carton picker pattern.** A button on the
  CN put-away detail opens a dialog listing the task's boxes; rows are
  tappable (covers cartons without a barcode); while the dialog is open the
  scanner stays live and a carton identity (carton QR or a carton barcode
  matching one box's `ctn_no`) selects that box.

## A. Box picker dialog (client-side over the existing CN task aggregate)

The CN task detail already carries every item with `ctnNo` + `invoiceNo`
(added by the 2026-11-18 spec) — no backend change.

1. **`listCnBoxes`** (new, `utils/cnBoxQr.ts`): derives the task's box list
   from the item rows with the **same rule as `resolveCnBox`** — group items
   by `invoiceNo` (first-appearance order), distinct numeric `ctn_no` values
   sorted numerically per invoice, 1-based `boxSeq`. Each entry carries
   `{invoiceNo, ctnNo, boxSeq, totalBoxes, lines}` so tapping can open the
   existing box dialog without re-resolving. Lines without an invoice no or
   a numeric ctn are not box-targetable and are simply not listed (same
   ceiling as carton-QR targeting). Fully-put-away boxes stay listed so the
   numbering keeps matching the printed QRs.
2. **`components/put-away/CnBoxPickerDialog.vue`** (new, mirror of
   `CartonPickerDialog`): title 「選箱」, one tappable row per box — box no
   (ctn), `seq/total`, invoice no (only when the task has >1 invoice),
   distinct part count, `remaining/total` pcs net of locally staged pieces.
   Boxes with nothing remaining render struck-through with a ✓ and are
   disabled (same as picking's done cartons). Footer hint: cartons without a
   barcode can be picked by tapping the row.
3. **Page button** (`pages/put-away/[id].vue`, cnMode): a small 「選箱 (N)」
   toggle button rendered with the CN toolbar (hidden when the task has no
   boxable boxes — same rule as picking hiding the picker for shelf-lot
   orders). Primary highlight while the picker is open.
4. **Scan routing while the picker is open** (the picker owns the scan, like
   picking):
   - a **carton QR** (`parseCnBoxQr`) → `openBoxDialog` (existing) and the
     picker closes; a `box_wrong_order`/`box_not_found` toast keeps the
     picker open;
   - otherwise a **carton barcode** whose raw matches (exact or ≥4-char
     containment, `matchPutAwayCarton` rule) the `ctn_no` of exactly one
     listed box → that box opens and the picker closes; zero or >1 matches
     → "not a box" toast, picker stays open;
   - anything else (item labels, shelf codes) → "not a box" toast, picker
     stays open — no staging happens from inside the picker.

## B. Exact-qty in-box scan matching (box dialog only)

`findCnPutAwayTargets` (`utils/putAwayScan.ts`) gains an options param
`{ exactQtyFirst?: boolean }`. When set, after the part-key match it first
looks for a matching line whose **net remaining qty === the scanned qty**
and returns that single line as the whole portion; only when no line
matches exactly does it run the existing FIFO split. Net remaining = server
`remainingQty` minus locally staged pieces (same netting the dialog lines
already display).

Caller change: `applyBoxScan` (the box dialog's scan matcher) now (a) nets
the box's lines against `stagedQtyByItem` before matching — previously it
matched against raw server rows, so two 500-pcs reels for one 1000-pcs line
were matched against a stale 1000 remaining — and (b) passes
`exactQtyFirst: true`. With one product on two lines (300 + 500), a 500-pcs
label now goes wholly to the 500-line instead of splitting 300 + 200.

Ties (two lines with equal remaining qty, same part) resolve FIFO — the
lines are interchangeable for the same product and qty.

## Out of scope / untouched

- The free-scan CN path (`handleCnItemScan`), whole-carton scan staging,
  skip-scan, commit semantics — unchanged.
- The standard (non-CN) put-away flow — unchanged.
- Backend routes/schema — unchanged (picker + matcher are client-side over
  the existing aggregate).

## Files

- `apps/pda/utils/cnBoxQr.ts` — add `listCnBoxes` (+ `CnBoxEntry`).
- `apps/pda/utils/putAwayScan.ts` — `findCnPutAwayTargets` options param
  with exact-qty-first pass.
- `apps/pda/components/put-away/CnBoxPickerDialog.vue` — new picker dialog.
- `apps/pda/pages/put-away/[id].vue` — picker button + state, scan routing
  while the picker is open, `applyBoxScan` netting + `exactQtyFirst`.
- `layers/i18n/i18n/locales/{en-US,zh-CN,zh-HK}.ts` — `putAway.cn.boxPicker.*`.

## Verification

- `apps/pda/tests/cnBoxQr.test.ts` — `listCnBoxes`: multi-invoice grouping,
  numeric sort, seq/total numbering identical to `resolveCnBox`, skip of
  non-numeric/unknown-invoice lines, done boxes stay listed.
- `apps/pda/tests/putAwayScan.test.ts` (or its current home) — exact-qty
  pass: single-line exact hit wins over FIFO split; no exact hit → FIFO;
  netted remaining respected.
- `pnpm --filter @warehouse/pda test`, `pnpm --filter @warehouse/pda build`
  (+ `pnpm nuxt prepare`), `pnpm --filter @warehouse/backend build` untouched
  but run as regression.
- Manual against a CN task: open the task, tap 選箱 → pick a box → its dialog
  opens with the right lines; scan the same box's carton barcode inside the
  picker → selects; scan a reel whose qty equals one of two same-part lines'
  remaining → the whole label lands on that line.
