# Ad-hoc Put-away — AI Scope

## Files

| File | Purpose |
|------|---------|
| `apps/pda/pages/ad-hoc-put-away/index.vue` | Main page — brand selection, scan handling, item list, location/shelf selection, confirm |
| `apps/pda/services/types.ts` | `AdHocPutAwayItem`, `AdHocPutAwayResult`, `AdHocPutAwayLocation` DTOs |
| `apps/pda/services/warehouse.ts` | `getAdHocPutAwayBrands()`, `getAdHocPutAwayLocations()`, `lookupAdHocPutAwayPart()`, `commitAdHocPutAway()` interface methods |
| `apps/pda/services/adapters/backendWarehouse.ts` | HTTP implementation of the above |
| `apps/backend/src/db/adhocPutaway.ts` | Domain logic — `commitAdHocPutAway()`, `listAdHocPutAwayBrands()`, `listAdHocPutAwayLocations()` |
| `apps/backend/src/routes/adhocPutaway.ts` | Route handlers — `GET /ad-hoc-put-away/brands`, `GET /ad-hoc-put-away/locations`, `GET /ad-hoc-put-away/part-lookup`, `POST /ad-hoc-put-away` |
| `apps/backend/src/db/schema/adhocPutaway.ts` | `ad_hoc_put_aways` table schema |
| `apps/backend/src/db/adhocPutaway.test.ts` | Backend tests |

## Data model

- **`ad_hoc_put_aways`** — one row per confirmed batch (audit). Items stored as JSONB.
- **`inventory_lots`** — reused. Find-or-create per item, keyed by `(part_no, shelf_code, date_code, lot_code, coo, cow, org_id, sub_inventory_code)`.
- **`inventory_transactions`** — reused. `txnType: "ADJUST"`, `qtyType: "on_hand"`, positive delta.

## Composables used

- `useWarehouse()` — service layer
- `useToast()` — success/error messages
- `useHardwareScanner()` — hardware scanner input
- `useLabelScan()` — `captureLabel()` camera OCR only (no review modal on this page — parsed labels go straight into the staged list; multi-line OCR text falls back to local `utils/parseOcrScan.ts`, single codes to `POST /scan/decode` via `utils/labelDecode.ts`)
- `useBrandSymbologyScope()` (from `composables/useScannerConfig.ts`, `{withShelfCodes: shelfScanMode}` — reactive flag, BUG-072) — scanner symbology whitelist for the selected brand; the shelf-code symbologies only join it in shelf-scan mode
- `utils/scannerSymbology.ts` — ML Kit format → symbology name + `isUnexpectedSymbology()` gate decision (camera path only)
- `useErrorMessage()` — error display

## Behavior notes

- Duplicate scans are rejected **within the batch** by raw scan string
  (`seenScanKeys`, `raw:<full string>`; camera path degrades to `serial:`).
- Commit is brand+shelf required; unknown parts 404 `part_not_found`; on
  match the master's `part_no`/`wcl_item_no` **replace** the scanned identity.
- Commit is blocked until **every item carries a date code** (owner
  2026-12-31): an empty staged dateCode (a scanned label without a date
  segment / a manual entry left blank) opens
  `components/MissingDateCodeDialog.vue` — one input per missing item,
  values converted through `utils/adHocPutAwayDateCode.ts`
  (`itemsMissingDateCode` pre-filter + `resolveBatchDateCode`). The route
  guards too: `POST /ad-hoc-put-away` 400s `each item requires a dateCode`
  (anti-bypass; `routes/adHocPutAway.test.ts`).
- Shelf selection is scan-only (no dropdown; `SelectShelfDialog.vue` is
  unreferenced dead code). Since BUG-072, shelf scanning is an explicit
  mode: the 掃貨架 button re-enables the shelf symbologies on the decoder
  whitelist for one scan (exits after a shelf scan / cancel / commit), and
  while the mode is on ONLY shelf codes are accepted. During item scanning
  with a locked brand, wrong-symbology labels (e.g. QR in a PDF417-only KOA
  batch) are hardware-ignored by the whitelist itself; the camera path
  blocks them in software via the ML Kit format + the blocking
  ScanBlockDialog (no override).
- Known naming drift: request field / table column / query param are all
  `brand`, while `docs/backend/api-design.md` and the spec prose say
  `supplierCode` — and the admin list page filters by `supplierCode` which
  the backend ignores (see BUG-049).

## i18n keys

- `meta.adHocPutAway` — page title
- `home.menu.adHocPutAway.title` — home tile title
- `adHocPutAway.*` — page-specific strings (supplier, location, shelf, scan, items, confirm, etc.)
