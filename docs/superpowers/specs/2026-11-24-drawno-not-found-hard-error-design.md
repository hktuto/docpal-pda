# Drawno not found — hard scan error (2026-11-24)

## Problem

NCC reel labels carry a numeric drawing code as `itemId`; `wcl_part_drawno`
resolves it to the real `wcl_item_no` (`apps/backend/src/db/partDrawno.ts`).
When the code has no row in that table, the NCC brand resolver simply fails,
`/scan/decode` replies `matched:false` **without a reason**, and the PDA's
`decodeLabel` falls through to the local no-DB OCR heuristics — which cannot
resolve a numeric drawing code meaningfully. The operator sees a vague
no-match (or nothing) instead of the real cause: the drawing no is missing
from the parts master.

## Decision

An unknown drawing code is a **hard error**. The operator is told which
drawing code is missing and asked to have an admin add it to
`wcl_part_drawno`. Deliberate exception: when the externally-managed
`wcl_part_drawno` **table itself is missing** (dev provisioning), the old
soft behavior applies — no reason, OCR fallback — because a missing table is
a provisioning problem, not a scan problem.

## Backend (`apps/backend/src`)

- `decode/template.ts`: `DecodedScan` gains an optional top-level
  `reason?: string` (surfaced verbatim by `POST /scan/decode`).
- `db/partDrawno.ts`: exports `isDrawnoTableMissing()` so resolvers can
  distinguish missing-table (soft) from unknown-code (hard).
- `decode/brands/index.ts`: resolver contract now takes the full
  `ResolvedScan` (= `DecodedScan`) instead of just `parsed`; a resolver may
  hard-fail by setting `scan.reason` (gated pass: return false; normal pass:
  also set `scan.matched = false`).
- `decode/brands/ncc.ts`: empty lookup + table present → `scan.reason =
  "drawno_not_found"`, hard-fail per the contract.
- `decode/brands/te.ts`: signature-only update (no behavior change).
- `decode/service.ts`: on a rejected ungated rerun, the gated result
  inherits `ungated.reason` and `parsed.drawingNo` — the reason belongs to
  the label, not to the discarded rerun.
- Tests: `decode.test.ts` hard-fail cases with and without targets.

## PDA (`apps/pda`)

- `services/types.ts`: `ScanDecodeResult.reason?` + `parsed.drawingNo?`.
- `utils/labelDecode.ts`: `matched:false` with `reason ===
  "drawno_not_found"` throws `I18nError("drawno_not_found", { drawingNo })`
  instead of the OCR fallback — every decode consumer (receiving, put-away,
  pack, ad-hoc put-away, shelf-exchange, print-product-label) already
  surfaces thrown scan errors as toasts, so they all get the message for
  free.
- `layers/i18n`: `errors.drawno_not_found` in en-US / zh-CN / zh-HK.

## Server-side receiving match unchanged

The receiving commit path (`db/receiving.ts`) still does its own drawno
retry and ends in `no_match` — unchanged second line of defense for scans
that bypass `/scan/decode`.
