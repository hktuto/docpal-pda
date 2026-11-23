# Receiving CN — KOA Packlist Excel upload (2026-11-24)

## Background

The CN receiving Excel upload currently decodes two sheet formats client-side:

1. **Confirmation (TE) sheet** — 收貨確認及付款通知書, one pending order + one invoice (spec 2026-11-08).
2. **Truck manifest (車單)** — English-headed multi-invoice sheet, ONE arrived order + N invoices + put-away task (specs 2026-11-10 / 2026-11-17).

KOA (科博达) ships a third format: an English-headed **Packlist** export (sample
`金领导-科博达 11-05.xlsx`, 537 rows, 13 distinct Packlist numbers). It matches
neither existing decoder:

- No 收貨確認 label/value header, item table headers are English (`Packlist |
  Invoice | U8 Invoice Date | Carton | Cus Po | ... | MPN | ... | Ship
  Quantity | ... | Ship Date | ... | COO | ...`).
- No `C/No.` col-0 + `INVOICE NO` column — the manifest probe misses too.

## Business decisions (confirmed with the user 2026-11-24)

- **One file = ONE pending receiving order**; each **Packlist value becomes one
  invoice row** on that order (13 Packlists → 13 invoices).
- The order lands **`pending`** and runs the existing admin confirm → PDA
  receiving-scan → finalize chain (TE-style), unlike the manifest's arrived
  mode. The CN scan chain is order-centric (joins through
  `receiving_invoices_cn`), so a multi-invoice pending order needs no scan
  changes.
- Part key = the **MPN column** (`SR732ATTDR300F`), resolved against the parts
  master like every other upload.
- Order number: branded `[WH]-[BRAND]-YYYYMMDD-seq` via `nextCnBrandedNo` —
  brand entered by the admin (e.g. `KOA`) or derived from the first item's
  parts-master brand, same rule as the TE path.

## Sheet format

| Sheet column | Maps to |
|---|---|
| `Packlist` | invoice group key → `item.invoiceNo` |
| `Carton` | `ctnNo` (repeated rows = one physical carton; merge-aware distinct count per Packlist, same rule as manifest) |
| `Cus Po` | `orderNo` (wire swap → `poNo`, org/sub derivation) |
| `MPN` | `partNo` |
| `Ship Quantity` | `qty` |
| `Ship Date` | header `receivedDate` (Excel serial → YYYY-MM-DD; first non-empty per group) |
| `Net Weight (KG)` | `weight` |
| `Invoice` / `U8 Invoice Date` | all blank in practice — ignored |
| trailing `430箱` summary row | no Packlist → skipped |

## Changes

### Admin decoder (`apps/admin/utils/cnReceivingExcel.ts`)

- `parseCnKoaPacklistAoa(aoa)`: header row = col 0 normalizes to `PACKLIST`;
  one `CnReceivingParseResult` per Packlist group, items stamped with
  `invoiceNo`; carton counting mirrors the manifest (each distinct carton
  counts once, repeats merge-marked).
- New draft mode `"packlist"`: one draft per file, flat items, verify/edit
  screen shows the Packlist grouping column (editable, like manifest) AND the
  brand field (needed for the order number).
- `cnDraftToEntry` packlist branch: same `invoices[]` payload shape as
  manifest + optional `brand`; wire `mode: "packlist"`.
- `checkCnDraft`: packlist rows require their Packlist value (no single 編號).

### Backend (`apps/backend/src/db/receivingCn.ts`, route)

- `CnExcelFileInput` gains `{ mode: "packlist", brand?, payload:
  CnManifestPayload }` (same payload shape as manifest; reused validator).
- `insertCnPacklistOrderTx`: N invoices with `received_qty = 0`, order
  `pending`, NO put-away task, branded batch number.
- Tracking row `source: "excel-packlist"`; SSE unchanged (`receiving_cn.updated`).

### Wizard detection (`apps/admin/pages/receiving-cn/new.vue`)

Per-sheet probe chain: confirmation parse → manifest parse → KOA packlist
parse; the first decoder that yields items wins.

## Out of scope / notes

- `Invoice`/`U8 Invoice Date`/`COO` columns have no wire home — dropped, same
  call as the manifest's Size/產品/Description/產地.
- The gate's ambiguous-part reminder and invalid-qty handling work unchanged.
