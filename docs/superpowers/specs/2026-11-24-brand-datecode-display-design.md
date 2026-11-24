# Per-brand date-code display format — design spec

Date: 2026-11-24
Status: implemented
Related: `2026-10-22-datecode-format-config-design.md`, `2026-09-17-date-code-display-template-design.md`

## Problem

Canonical stored date codes are YYWW (`2646` = ISO week 46 of 2026) and every
operator-facing display converts them to the warehouse-wide label format
(`dateCodeFormat`, HK default `wwyy` → `4626`). Some suppliers print their
production dates in **YYMM** on physical labels — NCC reels, for example, so
an operator comparing the shelf label with a PDA/admin row sees `4626`
where the reel says `2611`. The conversion exists only in the operators'
heads today.

## Solution — `dateCodeBrandFormats` flow-config knob

New top-level flow-config key (per warehouse instance, so "NCC in HK" is
automatic — config is per warehouse):

```json
"dateCodeBrandFormats": { "NCC": "yymm" }
```

- **Keys**: brand names as stored in `parts.brand` (trimmed, case-insensitive
  match at lookup time).
- **Values**: `"wwyy" | "yyww" | "yymm" | "yymmdd"`.
- **Default**: `{}` — every brand falls back to the warehouse-wide
  `dateCodeFormat`. Empty/absent key deletes the override.

### Display conversion chain

Canonical YYWW → resolved brand format → rendered text:

| format  | `2646` renders as | rule |
|---------|-------------------|------|
| `wwyy`  | `4626`            | pair swap (existing) |
| `yyww`  | `2646`            | identity (existing) |
| `yymm`  | `2611`            | the week's Thursday month (inverse of `dateToDateCode`) |
| `yymmdd`| `261126`          | the week's Thursday date |

YYMM/YYMMDD are **display-only and lossy** (one month = 4–5 weeks; the exact
day is not recoverable from a week code). All compare/validation rules stay
canonical YYWW — the batch-field rules, ranking, outdated thresholds and scan
validation do not change. Clients still POST canonical/label codes exactly as
before; only rendering changes.

Implemented as `toBrandDateCode(code, format)` in `apps/pda/utils/dateCode.ts`
and `apps/admin/utils/dateCode.ts` (mirrored, same convention as
`toLabelDateCode`).

### Brand availability at display sites

Brand resolution needs `parts.brand` on the rendered row. Coverage (full
rollout, 2026-11-24 follow-up):

- **PDA stock-search** — lot rows carry `brand` → per-brand batch label.
- **PDA shelf-exchange confirm dialog** — preview response `brand`.
- **Picking order detail payload** (`GET /picking-orders/:id` — used by both
  the PDA picking views and the admin picking/transfer detail):
  `PickingLotDetail.brand` (allocation lots) + `PickingPackageDetail.partBrand`
  (packages + order-level scan record). Applied on the PDA unified picking
  chips/batch cells, guided view, pick-from-box dialog, receiving picking
  tab, and the admin allocation/package/dc cells + PickingFinishedView.
- **Part availability** (`GET /admin/part-availability`): stock rows carry
  `brand` — the availability dialogs + receiving part search render it.
- **Put-back task items** (`GET /put-back-tasks/:id`): item `brand`.
- **Internal transfer**: allocation lots + detail packages carry `brand`.
- **Receiving enclave sites** (order header, CN scan chips, manual receiving)
  and the editable scan-review inputs stay as-scanned: those values are the
  physical label's own code (or operator-entered), not a canonical lot value
  — converting them away from the label would mislead operators.
- **Picking scan-queue rows** (`usePickingScanQueue`) keep the label-format
  conversion: their `dateCode` is POSTED verbatim and re-canonicalized
  server-side — a brand-format value would corrupt the posted code.
- **Admin picking scan Excel** (`pickingScanExcel.ts`): the "original"
  column resolves the package's `partBrand` through the override map.

## Backend changes

1. `src/config.ts`: `FlowConfig.dateCodeBrandFormats:
   Record<string, "wwyy" | "yyww" | "yymm" | "yymmdd">`, default `{}`;
   validation — object of non-empty brand keys with allowed format values
   (reject unknown formats, reject empty brand keys); accessor
   `dateCodeBrandFormats()`.
2. `routes/config.ts` `GET /config`: expose `dateCodeBrandFormats` so both
   clients resolve overrides client-side (no payload changes anywhere else).
3. `db/shelfExchange.ts` preview response: add `brand` (resolved via the
   parts master, reusing `lookupAdHocPutAwayPart`).
4. Docs: `docs/backend/flow-config.md` knob reference updated.

## Admin changes

1. `utils/dateCode.ts`: `toBrandDateCode` + type.
2. `composables/useDateCodeDisplay.ts`: fetch `/config` once (shared with the
   existing flow-config fetch), resolve
   `formatLabel(fields, brand?)` through the override map.
3. `pages/display-config.vue`: new **per-brand date-code format** card —
   rows of brand → format (`<select>` of the four formats + "remove"),
   add-row form, live preview rendering a sample canonical week code
   (`2646`) in each configured brand's format. Saves through the same
   `GET/PUT /admin/flow-config` merge.
4. i18n keys under `admin.pages.displayConfig.*` (en-US / zh-CN / zh-HK).

## PDA changes

1. `utils/dateCode.ts`: `toBrandDateCode` + `BrandDateCodeFormat` type.
2. `composables/useFlowSteps.ts`: expose `dateCodeBrandFormats` ref (from
   `GET /config`, `{}` default) and a `dateCodeFormatFor(brand?)` resolver.
3. `pages/stock-search/index.vue` batch label → `dateCodeFormatFor(lot.brand)`.
4. `components/ShelfExchangeConfirmModal.vue` →
   `dateCodeFormatFor(preview.brand)`.

## Tests

- Backend: config validation accepts/rejects `dateCodeBrandFormats` shapes.
- PDA vitest: `toBrandDateCode` conversions + idempotent label/canonical
  round-trips unchanged; `useFlowSteps` resolves the map from `/config`.
