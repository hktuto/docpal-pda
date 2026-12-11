# External label-check pair flow (external 客戶標籤: 產品先掃, 標籤後掃)

Date: 2026-12-11 · Owner decision 2026-12-11 (SZ 中車 label-check report)

## Problem

External (customer-printed) label rules verify per package against a qty
budget (`externalTargets`, spec 2026-12-04). The PDA external flow sent EVERY
scan to the verify endpoint as a LABEL raw — scanning the product reel QR
first 409'd `label_unparsable`, because the reel QR does not parse against the
rule template (rule 0ca236f19b00… is external; `label_prints` never has its
labels).

## Owner decision

The external check pairs like the internal one:

1. **Scan the product reel QR first** (KOA colon format etc.) — the part is
   marked 待配對 (pending pair).
2. **Then scan the customer label QR** — decoded by the rule template
   (`|[date_code]?|[order_no]?|[wcl_item_no]|[qty]|` shape); the label's part
   must agree with the held product's part.
3. Track the TOTAL per part (已配對 qty / 需要量 — the need comes from the
   order's packages/pick qty).
4. When every part is fully paired, the existing finalize runs (check task
   clears, order surfaces in the pack queue) — unchanged.

## Backend — already capable (no functional change)

`verifyLabelApplyTemplate` (`apps/backend/src/db/labelApply.ts`) already
accepts `{raw, productRaw}` for BOTH sources:

- the label raw parses by the rule template and SELECTS the target package
  (identity fields + remaining budget);
- `productRaw`, when present, must decode to the target's part keys
  (delimiter-segment heuristic → real template decode fallback), else 409
  `product_mismatch`;
- the parsed qty credits the package's budget (`label_apply_records`
  NULL-pair rows, qty = the label's parsed qty).

The budget semantics are kept as-is: budget = package qty; per-part totals =
the packages of that part summed (display only). No conflict with the pair
flow — the PDA now always sends the held product as `productRaw`. Locked by a
new engine test (product+label pair for an external rule; wrong part rejects
`product_mismatch`).

## PDA — scan order state machine

`composables/useExternalPairScan.ts` (shared by `/labeling/[id]` and
`/label-check/[id]`; all side effects injected so the machine unit-tests
without the Nuxt runtime):

- **No pending product** → the scan is tried as a LABEL first (pure budget
  flow keeps working); a `label_unparsable` 409 means it is not a label →
  decode it via `POST /scan/decode` (`targets` = the order's part keys, so a
  template match only wins for order parts) and hold it as the pending
  product (待配對). A decode that lands on a part not on the order toasts the
  same 錯 part signal; an unrecognized scan toasts a "scan the product reel"
  hint.
- **Pending product** → the scan is the LABEL: `verify(raw, pendingProduct)`.
- **Another product reel while pending** (label_unparsable) → re-selected as
  the pending product.
- **`product_mismatch` 409** → toast 錯 part and KEEP the pending product (the
  operator scans the matching label next). The I18nError/ApiError shapes both
  match (the engine throws the plain-message form).
- Success → the pending product clears, the lists reload, per-part progress
  updates from `externalTargets`.

UI: the external section now shows one row per PART (part key =
`normalizePartNo(wclItemNo || partNo)`), with 已配對 {done}/{total} 件
(`externalTargets` summed over the part's packages), a 待配對 badge on the
held part row, and ✓ when done. The pending-product banner shows the decoded
part + the raw with a clear button.

Internal-template and raw modes keep their existing flows untouched.

## Files

- `apps/pda/composables/useExternalPairScan.ts` (new)
- `apps/pda/pages/label-check/[id].vue`, `apps/pda/pages/labeling/[id].vue`
  (external pair machine + per-part groups; `verifyMode` now read from the
  apply list)
- `apps/pda/i18n/locales/{zh-HK,zh-CN,en-US}.ts`
  (`externalPairHint` / `externalPartMeta` / `pendingBadge` / `productPending`
  / `productSet` / `partMismatch` / `productUnknown` + `errors.product_mismatch`)
- `apps/backend/src/db/labelVerifyEngine.test.ts` (external pair test)

## Tests

- Backend targeted: `labelVerifyEngine.test.ts` 39/39 (new external pair
  case), backend `tsc` clean.
- PDA: `tests/externalPairScan.test.ts` (9 state-machine cases), full PDA
  vitest 595/595, `i18nParity` green, `nuxt prepare` clean; `vue-tsc` shows
  the same 66 pre-existing project errors with and without the change.
