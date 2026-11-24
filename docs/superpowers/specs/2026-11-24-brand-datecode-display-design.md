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

Brand resolution needs `parts.brand` on the rendered row. Coverage:

- **PDA stock-search** — lot rows already carry `brand` → per-brand rendering
  in the batch label.
- **PDA shelf-exchange confirm dialog** — the backend
  `POST /shelf-exchange/preview` response gains `brand` (resolved from the
  parts master) so the confirm modal renders the brand format.
- **PDA picking/receiving views** — lot payloads don't carry brand today;
  they keep the warehouse-wide format (documented limitation). Call sites
  already centralize through `toLabelDateCode`, so threading brand later is a
  payload change + one argument.
- **Admin** — `useDateCodeDisplay.formatLabel(fields, brand?)` gains the
  optional brand argument and resolves the override; existing call sites pass
  no brand and keep today's behavior until payloads carry it.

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
