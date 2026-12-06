# Label verify via template reverse-decode (標籤驗證統一走 template 反推)

- Date: 2026-12-04 · Status: implemented (2026-12-05) — direction approved by Sean
  2026-12-05 with two corrections (qty is a hard compare; external labels support
  multiple per package), all three decisions below adopted. Implementation note:
  an external rule whose template has NO qty field falls back to one apply per
  package (budget = 1) so completion is still well-defined.
- Supersedes (partially): the "truth source = registered raw exact match" part of
  `2026-11-28-labeling-apply-verify-design.md` + `2026-12-01-label-check-step-design.md`
- Builds on: `2026-10-30-label-source-and-label-verify-design.md` (label source + verify
  stages), `2026-12-02-label-print-field-mapping-design.md` (print_params mapping engine,
  field catalog), `2026-12-02-brand-config-qr-profiles-design.md` (product QR templates at
  brand level), `2026-12-01-label-check-step-design.md` (standalone 檢查 step),
  `2026-12-04-label-print-mpq-chunking-design.md` (`chunkBy: "moq" | "mpq"` —
  a package can legitimately carry MULTIPLE labels, each with its own qty)

## Background

Today's label verify (labeling apply + standalone 檢查, both through
`verifyLabelApply` in `src/db/labelApply.ts`) is an **exact match against the
registered raw**: a printed label's QR content is recorded in `label_prints.payload`
at print time, and the pairing scan must equal one un-applied payload row's raw
(`labelRawOf`).

That works only for **internal** labels — labels we printed and therefore
registered. **External (customer-supplied) labels have no system-level verify at
all**: the 2026-10-30 spec deliberately left them to human confirmation plus the
aggregate re-scan, because their content was never recorded anywhere.

Product decision (Sean, 2026-12-04): external labels must get the same
system-level pairing verify, and **both** internal and external labels verify
through a **label rule template reverse-parse** — no longer depending on
"registered raw" as the truth source. The rule declares what the label looks
like (`[part_no]:[datecode(yyyymmdd)]:[cus_item_no]` or prefix-marker style
`P:[part_no];Q:[qty];DC:[datecode]`); a scan is parsed by that template into
fields and compared against the package's expected values.

A useful coincidence makes this cheap for internal labels too: internal labels
are already rendered from a per-rule mapping (`print_params`, same `[field]`
grammar family), so "parse the label" and "render the label" share one mental
model — the admin already maintains a mapping; now they maintain the reverse of
it for verify.

## Goals

1. `label_print_rules` gains **verify settings**: the label's field list, a
   field-mapping template string (reverse-parse grammar), the verify code field
   (which code on the label the operator scans) and its code type (QR / Code128).
2. Verify truth source changes from "registered raw exact match" to "rule
   template parse + expected-value comparison against the package" — one engine
   for internal **and** external labels.
3. Rules **without** verify settings keep today's exact-match behavior
   byte-for-byte (zero-migration fallback).
4. Both verify stages (貼標 apply and standalone label-check) follow the admin
   setting automatically — same engine, same call, stage-agnostic (unchanged
   from 2026-12-01).

## Part 1 — label rule verify settings

### Schema

`label_print_rules` new column (migration via `db:generate`), one jsonb blob,
NULL = legacy behavior:

```ts
verifyConfig: jsonb("verify_config"), // NULL = raw-exact-match fallback
```

```jsonc
{
  "fields": [
    { "key": "part_no" },                    // builtin role
    { "key": "date_code" },
    { "key": "cus_item_no" },
    { "key": "batch_ref", "role": "custom" } // custom/informational field
  ],
  "template": "P:[part_no];Q:[qty];DC:[date_code(yyyymmdd)];C:[cus_item_no]",
  "codeField": "cus_item_no",   // which field's code the operator scans
  "codeType": "qr"              // free-form text (e.g. qr / code128 / datamatrix) — metadata only
}
```

- `fields` — the ordered field list defining "what fields this label has"
  (admin can add/remove rows). `key` must be unique per rule.
- `role` — omitted (builtin) for the built-in field roles below; `custom` for
  any other key. Custom fields are parsed and displayed (per-field diff) but
  **never compared**.
- `template` — the reverse-parse template (grammar below). Must reference only
  keys in `fields`; required at least when `verify_config` is present.
- `codeField` — the field whose **code content** the operator scans during
  verify. A label can carry several codes (a QR with everything, a separate
  Code128 with only the customer part number, …); the template describes the
  content of the code carrying `codeField`. UI hint + admin intent record.
- `codeType` — free-form admin-entered text (e.g. `qr` / `code128` /
  `datamatrix`; stored trimmed, blank → null; 2026-12: was the `qr` |
  `code128` enum, now a free-text input — no data migration needed).
  **Metadata only**: the scanner gun (keyboard wedge) delivers text regardless
  of symbology, so no hard symbology check is possible; the PDA prompt shows
  「請掃 QR」 only for `qr`, everything else (including unknown values) falls
  back to the generic scan prompt.

### Template grammar (reverse-parse)

The template is the mirror of the print mapping's expression string: **literals
are anchors, `[...]` are fields; the text between two literals is the previous
field's value**. One engine handles both styles:

| Style | Template | Parsed from `P:640385-8;Q:2000;DC:20251204` |
|---|---|---|
| Prefix-marker | `P:[part_no];Q:[qty];DC:[date_code(yyyymmdd)]` | `part_no=640385-8, qty=2000, date_code=20251204` |
| Delimiter | `[part_no]:[date_code(yyyymmdd)]:[cus_item_no]` | `part_no=640385-8, date_code=20251204, cus_item_no=...` |

Parse algorithm (pure function, no DB):

1. Tokenize the template into `lit₀ F₁ lit₁ F₂ lit₂ … Fn litₙ` (literals may be
   empty — the delimiter style's first field has no preceding anchor).
2. Walk the raw left-to-right with a cursor. For each field `Fi`, find its
   **preceding literal** `litᵢ₋₁` in the remaining raw:
   - found → consume it; `Fi`'s value = raw text up to the **next literal**
     `litᵢ` (first occurrence at/after the cursor) or end of string;
   - not found → required field = parse failure; **optional field** (`?`
     suffix, e.g. `DC:[date_code(yyyymmdd)]?`) = value `null`, cursor
     unchanged, continue (never an error).
3. A field with an **inline format specifier** — `[date_code(yyyymmdd)]` —
   validates the captured value against the format at parse time (mismatch =
   parse failure, or `null` when the field is optional). Formats: the
   `print_params` transform set (`yymmdd`, `yymm`, `yyww`/`wwyy`, `slashDate`,
   `upper`) — same validation source as the mapping engine.
4. Trailing literal is asserted (must still be present) unless empty.

**Front convention (documented, not system-enforced — cut line §6):** a field
value must not contain a later field's anchor string. If it does, that is a QR
design problem on the label; the trial-parse preview is where the admin catches
it (ambiguity is surfaced there).

### Built-in field roles (recommended list)

| Role | Expected value source | Compare |
|---|---|---|
| `part_no` | package part identity (`partIdentitySelect`: scanned → master → pick) | `normalizePartNo` on both sides (decode module, `src/decode/codecs.ts`) |
| `wcl_item_no` | package wcl identity / `partsMasterByWcl` | `normalizePartNo` |
| `cus_item_no` | `lookupCustItems` chain (order_no → customer → `mtl_cross_references`, `src/db/custItemLookup.ts`) → resolves back to our part too | trim + case-insensitive; a hit cross-checks the package's part identity |
| `qty` | the qty unit the label is applied as (below) | **Hard compare** — mismatch → 409 per-field diff. The existing `moqWarning` (reel qty % MOQ ≠ 0) stays as a display-only data alert on top |
| `coo` | package/product batch snapshot (scanned value preferred — the same anchor source the pack re-scan compare uses) | both-present string equality |
| `date_code` | same snapshot | both-present; canonicalized through the existing date-code helpers where both sides are recognizable (brand `date_code_format`), else plain string equality |
| `lot_code` | same snapshot | both-present string equality |

Part-identity roles (`part_no` / `wcl_item_no` / `cus_item_no`) are **hard
gates** — a mismatch rejects the scan. Batch roles (`coo` / `date_code` /
`lot_code`) reject only when **both** sides carry a value (missing values never
block — same soft-compare semantics as the pack hard-compare). `qty` is a hard
gate too (decided Sean 2026-12-05): the label code's qty always equals what the
label is applied as.

**qty semantics across chunking** (reconciled with
`2026-12-04-label-print-mpq-chunking-design.md` — a package can carry several
chunk labels, each printing a chunk size, not the package qty):

- **Internal (payload rows known):** the parsed qty hard-compares against the
  **payload row's `qty`** (chunk size or package qty — the row IS the label it
  is being applied as), not against the package qty. Per-row equality plus the
  row model gives the cumulative guarantee for free (row qtys sum to the
  package qty).
- **External (no payload rows):** qty is budget-driven — the label's qty must
  be > 0 and **≤ the package's remaining qty budget** (package qty − cumulative
  applied); the pairing for a package completes when the cumulative applied qty
  **equals** the package qty. Same one-scan-per-label discipline as internal,
  same cumulative-total guarantee, no assumed label count.

### Rule validity (trial parse)

A rule with a non-empty `verify_config.template` is only considered valid after
a **sample trial parse passes** — see Admin changes for the「貼樣本 QR 內容試
parse」preview and the save gate. Server-side validation (syntax, field keys,
format names) runs at save regardless; the sample run is the ambiguity check.

## Part 2 — verify engine rework (`src/db/labelApply.ts`)

### Truth source

`verifyLabelApply` gains a template branch. Per order, resolve the **verify
rule** = first active matched rule (`resolveLabelPrintRulesForOrder`,
labelType `item`/`item_box`) carrying `verify_config` — internal matches
preferred, then external (an order stuck with our printed labels verifies
against the internal rule; a customer-label order verifies against the external
rule). No `verify_config` on any match → **fallback**: today's `labelRawOf`
exact-match flow, untouched.

Template branch, per scan:

1. **Parse the label** — run the rule template against the scanned raw →
   `{part_no, wcl_item_no, cus_item_no, coo, date_code, qty, lot_code, …}`
   (parse failure → 409 `label_unparsable` with the template position/field
   that failed).
2. **Resolve the target package** — part identity from the parsed fields
   (`cus_item_no` resolved through `lookupCustItems` to our part when it is the
   only identity present) matched against the order's packages via
   `normalizePartNo`. No identity field parsed at all → `label_unparsable`.
3. **Compare** — the field table above; any hard-gate mismatch → 409
   `label_verify_mismatch` with the per-field diff (below).
4. **Record** — same writes as today: `label_apply_records` row, package
   `label_verified` flip when its labels are all applied, `labeling.applied`
   SSE, label-check task clear on the last pairing.

### Target resolution: internal vs external

Internal and external differ in **who prints the label** — nothing else. The
pairing model is symmetric: both support multiple labels per package (internal
via MOQ/MPQ chunked payload rows, external via the operator sticking several
labels per reel), and both are gated by the same qty discipline above.

- **Internal rule** (printed labels exist): the pairing list is unchanged
  (`listPrintedLabels`), but the **row is not chosen by raw equality** — the
  parsed part identity selects the package, and the applied row is the
  package's **first un-applied payload row** (row order = `row_index`). The
  apply record still carries `label_print_id` + `row_index` (provenance
  preserved). The parsed qty hard-compares against that row's qty. The
  recorded raw is displayed but no longer the gate.
- **External rule** (no print rows): the pairing list derives **one target per
  package** with a qty budget (package qty), and the package consumes it label
  by label — each scan hard-compares qty against the remaining budget and
  writes one apply record; N labels per package are supported exactly like
  chunked internal labels. `label_apply_records.label_print_id` / `row_index`
  become **nullable** (migration), a NULL pair = an external apply row; a
  package may hold **several** external rows, so no unique-per-package index —
  completion per package is the cumulative qty reaching the package qty.
  `unappliedLabelCount` extends: packages of the external verify rule with
  remaining qty budget count as un-applied (pack gate unchanged).

### Comparison set (auto-generated)

The comparable set is **never manually configured** — it is the intersection of
the label rule's template fields and what the package/product side can produce:

- **Product QR template** (brand-level `qr_code_profiles` — the product QR is
  independent of the customer; one brand = one QR structure) decodes the
  product scan through the existing decode pipeline (`decodeScan` with order
  targets). Its fields are the product-side expectations.
- **Label rule template** fields are the label-side values.
- **Comparable set = rule fields ∩ resolvable expected fields**; a field is
  compared only when **both sides have a value** — missing COO / date code
  (label without it, or unscannable product reel) never blocks.

Expected values resolve per field in priority order: product-QR decoded value →
package stored batch snapshot (the anchor the pack re-scan compare already
uses) → lookup chains (`cus_item_no`). When the product raw fails decode
entirely, only part-identity pairing remains (today's `productRaw` behavior)
and batch comparisons skip — degrade, not block.

### Identical package ambiguity

Same part + lot + qty across several packages: the first scan hit satisfies the
**first un-satisfied** package; the second scan of identical content falls to
the next (the existing duplicate-raw logic generalized from raw equality to
identity matching — SZ test-0012 finding). Same for internal rows: first
un-applied row of the matched package.

### Fallback

Rules without `verify_config` (all existing rows, and rules admins never touch):
`labelRawOf()` exact-match, `label_not_printed` / `label_already_applied`,
productRaw part-key pairing — byte-for-byte today. Zero migration risk; the two
engines live in one function with a single dispatch point.

## Part 3 — verify stage integration

Both stages follow the admin setting with no per-stage configuration:

- **貼標 apply** (apply inside the labeling stage, per
  `2026-11-28-labeling-apply-verify-design.md`): `verifyLabelApply` with the
  template branch replaces exact match.
- **Standalone 檢查** (`label-check` step, `2026-12-01`): the same endpoint and
  engine are reused as-is — the pairing engine stays stage-agnostic, so the
  switch is automatic.

**Scan order unified: product first, then label.** The backend call already
takes both inputs in one shot — `POST /labeling/verify-label {orderId, raw,
productRaw}` where `raw` = the label, `productRaw` = the product reel. This is
a UI orchestration concern only: the PDA keeps the sticky product scan
(「請先掃產品」) before accepting the label scan, in both stages. Backend
accepts them in either arrival order (label-only pairing remains allowed for
unscannable reels — the 2026-11-28 tests depend on it).

## Part 4 — pack gate / `label_verified` semantics

Unchanged by design — only the **trigger inside the stage** changes:

- Pairing position is unchanged: apply records are written during 貼標 (or 檢查
  when the standalone step is on); pack stays gated until the pairing
  completes (`labelingApplyGate` counts un-applied targets the same way, now
  including external per-package targets).
- **Write timing in template mode**: every stage's scan that parses and
  compares successfully writes `label_apply_records` **at that moment** (per
  scan, as today) — not deferred to a stage's finish button. Package
  `label_verified` flips when the package's last label is applied;
  `label_check_pending` clears on the order's last pairing; the pack gate and
  `reopenShippingBox` resets consume the same records. No new timing semantics —
  only the *matching condition* that produces a write changed (template parse
  instead of raw equality).

## API changes

- `POST /labeling/verify-label {orderId, raw, productRaw?}` — signature
  unchanged. Response gains `parsed` (the template-parsed fields) and
  `compared` (per-field `{field, labelValue, expected, status}`) for the UI
  diff. New 409s:
  - `label_unparsable` — template parse failed / no identity field parsed
    (body: `{field?, position?, template}`).
  - `label_verify_mismatch` — hard-gate field mismatch (body: `{fields:
    [{field, labelValue, expected}]}` — the same per-field shape as
    `label_item_mismatch`).
  - Legacy errors kept for the fallback branch (`label_not_printed`,
    `label_already_applied`, `product_mismatch`).
- `GET /labeling/:id/apply-list` — entries gain `mode: "template" | "raw"` and,
  for external template rules, per-package target rows (no print linkage).
- `GET /admin/label-print-rules/validate-verify` → `POST` — body:
  `{verifyConfig, sample?}` → `{ok, errors, parsed?}` — template syntax +
  field/format validation always; with `sample` it returns the trial-parse
  field table (the preview's engine, one implementation).
- Admin rule CRUD (`/admin/label-print-rules`) accepts/returns
  `verify_config`; save-time validation as above.

## Schema changes

- `label_print_rules.verify_config jsonb NULL` (migration via `db:generate`).
- `label_apply_records.label_print_id` / `row_index` → nullable (a NULL pair =
  an external apply row; several NULL-pair rows per package allowed). Existing
  rows untouched (both columns stay set for internal applies).

## Admin changes (`apps/admin`)

- **Label rule edit page** (`pages/label-print-rules/[id].vue`) gains a
  「標籤驗證 (Verify)」section:
  - **Field list editor** — add/remove/reorder field rows; builtin role picker
    + free custom key (role `custom`).
  - **Template input** — single text input; live syntax validation via
    `validate-verify` (no sample).
  - **「貼樣本 QR 內容試 parse」preview** — paste/scan a sample label content →
    the parsed result renders as a **per-field table** (field / parsed value /
    status). Parse failure or ambiguity → inline error naming the field and
    position. **A passing sample trial is required before a rule with a
    template can be saved** (the editor gates the save button; the server
    still re-validates syntax on save).
  - **Verify code field** select (from the field list) + **code type** select
    (QR / Code128).
- **Product QR template management** — already brand-level at
  `pages/qr-code-profiles.vue` (+ `brand-configs`); **no new UI**. The spec's
  dependency: the product-side expectations come from the brand profile that
  the product scan decodes with (the existing try-in-order chain). Documented
  in the rule editor as a hint, not a setting.
- Rule list: a small "verify" badge for rules carrying `verify_config`.

## PDA changes (`apps/pda`)

- `pages/labeling/[id].vue` (apply section) and `pages/label-check/[id].vue` —
  **product-first orchestration** (already the sticky-scan behavior; kept and
  made the stated rule for both pages) + code-type prompt from the rule
  (「請掃 QR」) when `codeType` is set.
- **Per-field diff on failure** — a `label_verify_mismatch` / `label_unparsable`
  response renders the same per-field diff style the pack page uses for
  `label_item_mismatch` (field name + label value vs expected value rows; i18n
  via `pack.labelFields.*` keys extended with the new roles).
- Pairing list rows for external template rules show the package identity +
  its qty progress (applied / remaining budget — one row per package, several
  scans may complete it; no raw column — nothing registered to show).
- Fallback orders (rules without verify settings) render exactly today's UI.

## 迁移与兼容 (Migration & compatibility)

- **No data migration.** All existing rules have `verify_config = NULL` →
  fallback branch → behavior identical to today. Admins opt rules in one by one
  through the editor (with the mandatory sample trial).
- `label_apply_records` columns become nullable — no backfill; internal apply
  rows keep both values, so existing queries (`listPrintedLabels`, pack gate)
  behave unchanged. No per-package unique constraint is added (external
  packages may carry several apply rows).
- A follow-up convenience (not this spec): auto-derive a `verify_config`
  template from an internal rule's `print_params` QR expression (the mapping is
  the forward direction; the template is its reverse) — a one-click「從對照表生成」
  button, evaluated after the manual editor stabilizes.
- Tests asserting raw-exact-match semantics keep passing against the fallback
  branch; new template-branch tests are additive.

## Cut line (明确不做)

- **No symbology hard validation** — scanner guns are keyboard-wedge text
  providers; `codeType` is metadata/UI hint only.
- **No tolerance for field values containing a later anchor** — documented
  front convention; such QR content is a label design problem, surfaced by the
  trial-parse preview.
- **No admin manual override forcing a specific field to hard-compare** — the
  comparison set is auto-generated; per-field manual override is post-MVP.
- No auto-deriving the verify template from `print_params` in this spec
  (follow-up, above).
- No carton (box) label template verify — carton labels keep today's
  lookup-by-registered-raw flow; this spec scopes item/item_box pairing only.
- No OCR / camera-side template parsing — the parse runs server-side on the
  scanned text.

## Testing

- Backend (node:test): template grammar unit cases (prefix/delimiter/optional/
  format/validation); verify-label template happy path (internal + external);
  `label_unparsable` / `label_verify_mismatch` diffs (incl. qty: internal row
  equality, external budget overflow); identical-package sequencing; fallback
  branch regression (raw match unchanged); external multi-label per package
  (cumulative budget reaches the package qty → package verified, pack gate
  clears) + reopen resets; label-check clearing on the last template pairing.
- PDA (vitest): product-first dispatch, per-field diff rendering, external
  target rows, code-type hint.
- Manual: HK — an internal rule migrated to template mode (pairing identical
  to today), and an external customer label order verified end-to-end
  (貼標/檢查 → pack gate).

## Decisions taken

1. **Verify-rule selection (adopted 2026-12-05):** first matched item/item_box
   rule carrying `verify_config` — internal preferred over external.
2. **qty is a hard compare** (Sean 2026-12-05, correcting the v1 draft): row
   equality for internal labels, cumulative-budget equality for external ones;
   the MOQ-multiple `moqWarning` stays display-only on top.
3. **External labels support multiple per package** (Sean 2026-12-05): internal
   and external are symmetric — the only difference is who prints; the external
   pairing is qty-budget-driven per package, no one-label-per-package
   assumption.
