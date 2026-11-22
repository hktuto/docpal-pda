# CN put-away box dialog — require a physical item scan before shelving

Date: 2026-11-22 · App: pda + backend · Function: PDA-013 (put-away)
Builds on: `2026-11-18-cn-putaway-box-qr-design.md` (the box dialog)

## Problem

The CN carton-QR box dialog (`components/put-away/CnBoxDialog.vue`) opened a
box and let the operator **tap a row** to select it — the piece staged with
the receiving declaration's date code / lot code / COO / COW, so a whole box
could be put away without ever scanning a physical item. Worse, even when an
item *was* scanned, the scanned batch fields never reached the backend:
`POST /put-away-cn/tasks/:id/complete` only carried `{itemId, qty, shelfCode,
boxId}` and the created `inventory_lots` row always took the declaration
values.

Warehouse feedback: after opening the carton (scan carton QR), the operator
must still scan the physical item's QR code to capture the real date code,
COO, COW, drawing no etc., and put away with **those** values.

## Decision

1. **Tap-to-select removed.** Box dialog rows are display-only (part no, WCL
   item no, suggested shelf, remaining/line qty, done strike-through). The
   only way to select a line is scanning the physical item's QR
   (`scanBoxItem` in `pages/put-away/[id].vue` — decode via `parseRawValue` →
   backend `POST /scan/decode`, which also resolves NCC drawing codes). The
   selected row highlights and shows the scanned batch identity (date code /
   lot code / COO / COW / drawing no) for verification before the shelf scan.
2. **Label is the source of truth.** The staged batch fields ride on
   `POST /put-away-cn/tasks/:id/complete` (per-item optional `dateCode`,
   `lotCode`, `coo`, `cow`, `drawingNo`). Backend-side
   (`completeCnPutAwayTx`, `apps/backend/src/db/putawayCn.ts`): a provided
   field (even null) wins over the receiving declaration; an absent field
   falls back to it. The effective values drive the lot upsert key, the lot
   insert (now also writing `inventory_lots.drawing_no`), and the PUT_AWAY
   ledger row, and are stamped back onto the `receiving_invoice_items_cn`
   row — the same overwrite convention as `scanCnTaskAggregate`
   (`receivingCnScan.ts`). The date code is canonicalized with
   `toCanonicalDateCode` exactly as before (scanned values are label-format,
   same as the declaration).
3. **Warn-and-accept on mismatch.** The CN scan paths' COO/COW guard no
   longer blocks: when the declaration has a value and the scan differs, the
   operator gets a warning toast (`putAway.cn.batchMismatchWarn`) listing the
   mismatches and the scanned values are used. Applies to both CN scan entry
   points (`scanBoxItem` in the dialog and `handleCnItemScan` at page level);
   the standard (non-CN) put-away path keeps its blocking guard.

## Out of scope / untouched

- The supplier-carton whole-box staging (`handleCnCartonScan`) and the
  config-gated skip-scan still stage with declaration batch fields without a
  physical scan (business decision — only the box dialog changes).
- The standard (non-CN) put-away flow.
- `inventory_lots`' unique-lot index is unchanged — `drawing_no` is not a key
  column (it correlates with the part key, which is in the key).

## Files

- `apps/pda/components/put-away/CnBoxDialog.vue` — rows display-only, scanned
  batch display on the selected row, `selectedBatch` prop, `select` emit
  removed.
- `apps/pda/pages/put-away/[id].vue` — `onBoxLineTap` removed; `scanBoxItem`
  is the only selection path (warn-and-accept + `drawingNo`); `addCnPieces` /
  `boxSelection.batch` carry `drawingNo`; `commitCn` posts the staged batch
  fields; `handleCnItemScan` warn-and-accept.
- `apps/pda/services/types.ts` — `CnPutAwayCompleteItem` + `PutAwayScan`
  batch fields.
- `apps/backend/src/db/putawayCn.ts` — `CompleteCnPutAwayItemInput` batch
  fields, effective-value rule, lot/ledger/item-row writes.
- `layers/i18n/i18n/locales/{en-US,zh-CN,zh-HK}.ts` — new hint / selectFirst
  / `batchMismatchWarn` / scanned-field labels.

## Verification

- `apps/backend/src/db/putawayCn.test.ts` — new cases: scanned batch fields
  win and are stamped back; absent fields fall back; a scanned null clears.
- `pnpm --filter @warehouse/backend test`, `pnpm --filter @warehouse/pda test`.
- Manual against warehouse_sz: open a CN put-away task, scan the carton QR →
  dialog lists lines; tapping does nothing; scan an item QR → row highlights
  with the scanned batch; scan a shelf → staged; commit; verify the created
  `inventory_lots` row carries the scanned date_code/coo/cow/drawing_no.
