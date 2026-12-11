# NCC drawno fallback scan — learn the drawing-code mapping from a second barcode (2026-12-11)

Status: implemented
Owner request: 2026-12-11 — when an NCC label scans as `drawno_not_found`,
stop telling the operator to contact an admin; prompt them to scan the
reel's SECOND barcode (the parts name / part number), resolve it against
the parts master, and record the drawing-code ↔ part association.

## Context

`2026-11-24-drawno-not-found-hard-error-design.md` made an unknown NCC
drawing code a hard error: the operator sees which code is missing and was
told to have an admin add it to `wcl_part_drawno`. NCC reels also carry a
second barcode whose content is the parts name / part number — a human can
resolve the identity, so the system can learn the association at scan time.

## Decisions

- **Where the association is recorded: `wcl_part_drawno`** (not a scan
  audit). The whole point is that the NEXT scan of that drawing code
  resolves directly through the normal NCC resolver (`db/partDrawno.ts`) —
  an audit row could not do that. The table is externally managed (upstream
  sync writes it), so a learned row is a *local extension*: the insert is
  idempotent (NOT EXISTS on drawno + wcl_part_no + organization_id, stamped
  with the lookup's `DRAWNO_ORG_ID` = 160) and self-healing — if a re-sync
  removes learned rows, the next scan simply re-learns. The part may be
  stored under several wcl keys: one row per distinct key is recorded.
- **Nothing is made up**: a parts-name scan that matches no master row
  (`part_not_found`), matches several DISTINCT parts with no target
  disambiguation (`ambiguous_part_name`), or resolves to a part outside the
  scanning order's targets (`part_not_on_order`) records NOTHING and
  returns `learned:false` + reason. The fallback stays active so the
  operator can scan again or cancel.
- **The replay trick**: the fallback scan only teaches the DB. On success
  the PDA re-runs the ORIGINAL failed label raw through `deliverScan` — the
  drawing code now resolves, so the normal decode/targets-gate/queue flow
  proceeds with the label's full fields (date code, qty, serial). No
  duplicated scan logic client-side.
- **Scope**: the picking unified page (aggregate AND per-line modes — both
  route through `deliverScan`). Other NCC scan surfaces (receiving,
  put-away, ad-hoc, pack) keep the old contact-admin message for now; the
  composable is reusable there later.

## Backend (`apps/backend/src`)

- `db/drawnoLearn.ts`: `learnDrawnoPart(db, { drawno, partName, targets })`
  — resolves the scanned name via `lookupPartKeyCandidates` (normalized
  equality then ILIKE, TE truncated-MPN style), disambiguates exactly like
  `resolveTeIdentity` (targets pick the candidate; dup rows of the same
  part_no collapse, AMP-wrapped preferred; distinct parts → ambiguous),
  then records one row per distinct wcl key. 42P01 (dev DBs without the
  external table) degrades to `recorded:false`.
- `routes/decode.ts`: `POST /scan/drawno-learn` — body
  `{ drawno, partName, targets? }`, response `{ learned, partNo?,
  wclItemNo?, recorded? }` or `{ learned:false, reason }`. **NOT in the
  public `/scan/*` allowlist** — it WRITES to the externally-managed table,
  so it stays behind the JWT. A `scan_events` audit row (source
  `drawno_learn`, actor id from the token) rides the response
  fire-and-forget.
- `db/partDrawno.ts`: exports `DRAWNO_ORG_ID` for the learner.

## PDA (`apps/pda`)

- `composables/useDrawnoFallback.ts`: state machine — `start()` activates
  on `I18nError('drawno_not_found')` only; `scanPartName()` posts the
  learned name; success returns `{ ok, replay: <original label raw> }` and
  clears the mode; failures keep it active with the `errors.*` reason;
  `cancel()` exits.
- `pages/picking/unified/[id].vue`:
  - `deliverScan` routes scans to the fallback while active, and on catch
    starts the fallback when the error is `drawno_not_found` — the blocking
    dialog then shows 請掃描零件名稱條碼 instead of the contact-admin text.
  - A persistent amber banner (with 取消 button) shows the fallback mode —
    never silent.
  - Hardware symbology is WIDENED while the fallback is active: the
    parts-name barcode (usually Code128) is outside the order's label
    whitelist.
- `services/types.ts` + warehouse interface/adapter: `learnDrawnoPart`
  (POST /scan/drawno-learn).
- i18n: `picking.scanSession.drawnoFallbackPrompt` / `drawnoFallbackBanner`
  / `drawnoLearned` (app locales) + `errors.part_not_found` /
  `ambiguous_part_name` / `part_not_on_order` (shared layers/i18n). The
  shared `errors.drawno_not_found` keeps its contact-admin wording for the
  flows without the fallback.

## Tests

- `db/drawnoLearn.test.ts`: master match records + the drawing code then
  resolves via `lookupPartsByDrawingNo`; idempotent re-learn; truncated
  name; several wcl keys → several rows; master-less / ambiguous /
  not-on-order record nothing.
- `tests/drawnoFallback.test.ts`: start gating on the error code, learned
  replay + mode clear, failure reasons keep the mode, cancel.
