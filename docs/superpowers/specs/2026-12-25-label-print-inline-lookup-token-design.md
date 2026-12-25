# Label print inline lookup token `[@table.field]` — design (2026-12-25)

## Ask

The mapped-rule 對照表 expressions support `[@table]` / `[@table.field]` only as a
WHOLE param expression (the standalone direct form, `DIRECT_LOOKUP_RE`, owner
2026-12-08 / 2026-12-21). The owner wants the lookup MIXED inside one
expression, e.g. the 江西昌大 QrCode param:

```
"QrCode": "[@CHANGDA-01-desc.customer_item_no]$E7$[qty]$[print_date(yymmdd)]$E7-[print_date(yymmdd)]-[seq(counter:changda_daily_serial, 3)]$[date_code(yymmdd)]$[date_code(yymmdd, +729)]"
```

Today a bracket starting with `@` fails the `[field(transform)]` grammar →
save-time 400; in an unvalidated path it renders literally.

## Grammar

- New bracket token: inner matches `^@([a-zA-Z0-9_-]{1,64})(?:\.([a-zA-Z0-9_]{1,64}))?$`
  (same charset as the standalone direct form — table `[a-zA-Z0-9_-]{1,64}`,
  field `[a-zA-Z0-9_]{1,64}`). `tokenizeExpression` pushes an
  `ExprToken.lookup { table, field }` (field `""`, no args/transform).
- Malformed inner (`[@bad..x]`, `[@t.bad-field]`) keeps the tokenizer's
  "invalid expression" throw → save-time error (validatePrintParams).
- validatePrintParams skips the field/transform checks for lookup tokens.

## Render (picking mapped engine, `buildMappedLabelPrintParams`)

- Inline lookup keys are collected from EVERY param expression (canonical
  key `"@table"` or `"@table.field"`), added to the SAME batched
  `loadLabelMappingContents` call as the lookups block + direct form.
- Per rowContext the value resolves with the direct form's exact semantics:
  key = the table's `key_fields` joined `"|"` (row values); `@table` = scalar
  values only (object → blank); `@table.field` = one entry of an object
  value (scalar hit → blank + the same warn-once per table).
- Stored under `@inline:<key>` in the row values; `renderExpression` reads
  it back. Miss (unknown table / key / entry) → `""`, never blocks the run.

## Compatibility

- Standalone `"@table[.field]"` whole-param form: unchanged (params bypass
  the tokenizer; existing engine tests stay green).
- Reserved `lookups` block: unchanged.
- Custom Print Label engine: lookup tokens are accepted by the grammar but
  render BLANK there (the CSV engine does not precompute label_mapping
  loads) — document, don't block.
- Verify-template derive (`labelVerifyDerive`): an inline lookup token is
  NOT derivable — rejected with an actionable message (switch to a manual
  template), like pipejoin/seq.

## Tests (labelMapping.test.ts)

- Tokenizer: `[@CHANGDA-01-desc.customer_item_no]$E7$[qty]` splits into
  lookup + literal + `[qty]`; bare `[@tbl]` (field null).
- Save-time: mixed token OK; bad charsets rejected.
- Engine render: mixed literal + `[qty]` values; miss / scalar-table / bare
  object / unknown table → blanks; standalone `@table.field` + `[qty]`
  unchanged.

---

# Part 2 — verify engine inline lookup tokens (owner decision 2026-12-25)

The verify template engine (`labelVerify.ts` / `labelApply.ts`) gains the same
inline `[@table]` / `[@table.field]` tokens, so a verify template can compare a
scanned slot against a `label_mapping` value instead of walking the
`mtl_cross_references` reverse chain (cus_item_no → wcl).

## Grammar (`tokenizeVerifyTemplate`)

- Bracket inner matching `^@([a-zA-Z0-9_-]{1,64})(?:\.([a-zA-Z0-9_]{1,64}))?$`
  (same charset as the print engine) → `TemplateLookupToken`
  `{ kind: "lookup", key: "@table[.field]", table, field, optional }`. No
  format specifier (a paren inner fails the generic field regex → save-time
  throw).
- The token is parsed from the raw like ANY field slot: preceding literal
  anchor, capture up to the next anchor, format checks skipped.

## `?` semantics (optional marker)

The compare side of a lookup is NEVER a hard gate for resolution misses
(unknown table / key not joined / `.field` on a scalar value → "skipped"), so
`?` only relaxes the PARSE step: `[@tbl.field]?` with a missing anchor parses
null (never a parse failure); without `?` a missing anchor is a parse failure.
Either way the compare then sees an empty/null parsed slot → "skipped"
(nothing asserted).

## Compare (`compareLabelFields`)

- Input gains `tokens`; lookup tokens are collected from the template (they
  are NOT in `config.fields` — no field-list entry needed, and they cannot
  collide: field keys are `[A-Za-z0-9_]` only).
- Expected value: batched `loadLabelMappingContents` (reused from
  labelMapping.ts); the key is the table's declared `key_fields` joined `"|"`
  over the TARGET package's values (`wcl_item_no`, `part_no`, `qty`,
  `date_code`, `lot_code`, `coo` — wcl_item_no is the common case).
- `@table` = scalar values only (object → miss); `@table.field` = one entry
  of an object value (scalar hit → miss, same as the print engine's
  warn-once convention).
- Outcome: empty/null parsed slot → skipped; resolution miss → skipped;
  otherwise `looseEqual(labelValue, expected)` → match / mismatch (a present
  wrong value IS a mismatch — same as the batch roles).
- NOT an identity role: runs after target selection, cannot satisfy the
  template's identity requirement, never enters candidate selection
  (`fieldKeysByRole` / the serial-field detection read `config.fields`
  only — lookup keys are out of scope there by construction).
- Diff shape unchanged: `{field: "@table.field", labelValue, expected,
  status}` — the PDA diff dialog and the admin sample-parse table render the
  key verbatim (generic fallback), no PDA change needed.

## Compatibility

- Templates without lookup tokens: byte-identical behavior (existing
  suites green).
- `labelVerifyDerive`: an inline lookup token stays NOT derivable
  (actionable reject → manual template).
- Admin editor: the template input is free-text; validation + the sample
  parse run server-side (`POST /admin/label-print-rules/validate-verify`) —
  a hint line documents the syntax (i18n ×3).

## Tests

- `labelVerify.test.ts`: tokenizer shapes + malformed throws; parse slot;
  validate (no field-list entry needed; lookup-only template rejected).
- `labelVerifyEngine.test.ts`: internal rule — match + wrong-value mismatch
  (diff carries the expected); key miss / scalar `.field` / unknown table →
  skipped (never-block); bare `[@table]` scalar compare.
- `labelVerifyDerive.test.ts`: admin draft validator accepts the new token.

---

# Part 3 — lookup-as-identity via the mapping table (owner decision 2026-12-25)

The 江西昌大 QR prints `[@CHANGDA-01-desc.customer_item_no]` (mapping-table
value) as its ONLY identity-bearing segment; the `[cus_item_no]` role compares
against the mtl_cross_references chain — a different source. A verify template
must therefore accept a lookup token AS the identity.

## Validator

- A lookup token satisfies the "at least one identity field" requirement; a
  lookup-ONLY template is valid (the fields list stays non-empty and its
  other rules unchanged — lookups never need a field-list entry).
- Save-time key_fields check: NOT possible — `validateVerifyConfig` is pure
  (no DB) and cannot see the table's `key_fields`. Runtime instead: only
  identity-capable tables contribute identity (below); a lookup on a table
  without `wcl_item_no`/`part_no` in key_fields contributes NO identity
  (forward compare only), and a lookup-only template against such a table
  409s `label_unparsable` ("no identity field parsed") at scan time.

## Identity reverse-lookup (`verifyLabelApplyTemplate`)

- ONE batched `loadLabelMappingContents` per run, loaded at the identity
  step and SHARED with `compareLabelFields` (never loaded twice).
- Per lookup token with a parsed, non-empty scan value: the table content is
  walked and every entry whose field value equals the scan value (trim +
  case-insensitive) contributes the identity component of its key —
  `key_fields.indexOf("wcl_item_no")` (preferred) or `part_no` (fallback);
  composite keys split on `"|"` and take the identity position. The result
  may be MULTIPLE wcl/part values (the same printed value on several rows) —
  the existing multiple-candidate selection applies (first matched candidate
  with an un-applied payload row / remaining budget wins).
- Priority semantics: when a builtin slot (part_no / wcl_item_no /
  cus-resolved) supplied a working identity, a lookup reverse-miss does NOT
  hijack the selection — the builtin identities pick the target and the
  forward compare reports the lookup mismatch with the expected value
  filled. Only when the lookup is the ONLY identity source does a reverse
  MISS stay a hard failure: `label_verify_mismatch` with the lookup field in
  the diff (`labelValue` = scan value, `expected` = null — owner semantics;
  the mapping is the identity source of truth, this is deliberately NOT
  never-block). An empty/absent lookup slot claims no identity.
- `buildReelIdentity` part component: first non-empty builtin entry, else
  the first lookup identity's scanned slot value.

## Forward compare unchanged

`compareLabelFields` keeps its forward join (table key_fields over the
target's values; miss → skipped; wrong value → mismatch) — now consuming the
shared preloaded table map.

## Tests

- `labelVerify.test.ts`: lookup-only template validates; a non-identity
  field token without any lookup still requires identity.
- `labelVerifyEngine.test.ts`: reverse hit selects the target (template with
  NO other identity slot); reverse miss → 409 mismatch (expected null); one
  value mapping to two wcls → first candidate with an un-applied row applies;
  non-identity-capable table + lookup-only template → label_unparsable;
  builtin-identity templates keep the forward-compare diff (expected filled).
