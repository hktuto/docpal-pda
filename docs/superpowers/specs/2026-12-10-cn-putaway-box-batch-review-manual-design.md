# CN put-away box dialog: batch scanning, OCR review, manual entry + detail search bar

Date: 2026-12-10 · Owner request 2026-12-09 · Page: `apps/pda/pages/put-away/[id].vue`

## Background

The CN carton-QR box flow (spec 2026-11-18-cn-putaway-box-qr-design.md, amended
2026-11-22 / 2026-12-04) currently forces a per-piece cycle: scan item QR →
select line → scan shelf → `stageBoxSelection` → repeat. Four owner-requested
gaps:

1. The put-away detail page has no search bar — `matchItems` renders directly.
2. Inside the box dialog every item scan must be followed immediately by a
   shelf scan; no accumulation.
3. The box dialog's camera capture (`onBoxCameraScan`) applies the result
   directly — no review/confirm UI (the page-level CN camera scan has one).
4. There is no manual way to select a box line (scan/OCR only).

Scope: CN put-away box flow only; the standard put-away path keeps its
behavior except for the search bar (display-only filter). Backend
stage/commit untouched — batch staging is client-side accumulation of local
`scans[]` rows; the batch commit (`completeCnPutAwayTask`) already accepts
any number of pieces.

## 1. Detail search bar

Plain text input at the top of the put-away detail (same pattern as the
receiving detail's picking-tab search input). Client-side substring filter
over the DISPLAY list only: `partNo` / `wclItemNo` / `ctnNo` / `poNo`
(fields actually rendered on the rows; the expected item has no drawingNo).
Scan matching (`matchItems` / `visibleItems` / `armedGroupItems`) is NOT
filtered — a scan must always match the whole order. Done groups filter like
everything else; clearing the box restores the full list.

## 2. Batch scanning inside the box dialog

`boxSelection` becomes an accumulation list (`BoxSelectionEntry[]`):
one entry per scanned/confirmed label, carrying its own `portions` +
`batch` (the batch fields ride per label — different date codes on the same
part stay separate pieces, same as today).

- Item scan / OCR-review confirm / manual entry APPEND an entry
  (`applyBoxScan` pushes instead of replacing).
- The dialog shows the accumulated pending list: part, qty, batch summary,
  per-row remove; lines with pending qty highlight (softer than the old
  single-selected outline).
- A shelf scan while the dialog is open stages EVERY pending entry onto that
  shelf in one `addCnPieces` pass (`boxId` = dialog ctnNo), clears the
  list, and KEEPS the dialog open on the same box — next shelf scan stages
  the next accumulation.
- Dedup rules unchanged and still applied at scan time: serial / verbatim
  raw checked against the seen-sets in `applyBoxScan`; the guards only move
  into the sets at stage time (`addCnPieces`), so a label scanned twice
  before staging is still rejected (identical raw = same verbatim label).

Closing / switching boxes with pending entries: the pieces are FLUSHED to
the page-level pending list as shelf-less scans with the old box's ctnNo
(`addCnPieces` with `shelfCode: null`) — the pending-scan dialog shows them
and the next shelf scan claims them (existing `selectShelf` behavior).
Discarding silently would lose multi-label work; keeping dialog-only state
that nothing can stage is worse. (Design decision flagged to the owner.)

The shelf-scan toast reports the staged count + shelf; the batch-commit
button at the bottom posts them (unchanged).

## 3. OCR review modal for box-dialog camera captures

New `CnBoxScanReviewModal` (multi-item label review pattern, one row for the
box-dialog capture): the parsed result opens a review table —

- 物料: select over the box's lines (value = `wclItemNo || partNo`, i.e. the
  scan identity the matcher consumes); pre-filled by resolving the parsed
  part/wcl/ctn keys against the box's netted lines, blank when unresolved.
- 數量: editable number.
- 日期碼 / 批次: editable text (optional).
- COO / COW / 圖號 shown read-only when the parse carried them.

Confirm routes through `applyBoxScan` (append to the pending accumulation)
with the row's selected identity as BOTH partNo and wclItemNo — the review
select is authoritative, so a stale parsed key can never match a wrong line.
QR-only captures keep their verbatim raw for the dedup guard; OCR captures
have none (serial fallback, same as today).

## 4. Manual box-line entry

Inline collapsible 手動輸入 form inside `CnBoxDialog` (ManualEntryModal field
style, simplified): pick a LINE (SearchableSelect over the box's not-done
lines, value = item id — same part on two lines is ambiguous by part
alone), type qty, optional date code / lot code. Confirm validates
`1 <= qty <= line remaining` (netted by staged AND pending) and appends the
same kind of pending entry as a scan. No dedup and no batch-mismatch warning
(the operator's typed values are the source of truth; nothing was scanned).
The batch fields default empty — the declaration falls through backend-side
as in the scan path.

## i18n

All new strings under `putAway.detail.*` (search placeholder) and
`putAway.cn.box.*` in `apps/pda/i18n/locales/{zh-HK,zh-CN,en-US}.ts`.

## Testing

Targeted pda vitest only (page + utils); no backend changes. Manual browser
check of the CN box flow by the owner on a dev instance.
