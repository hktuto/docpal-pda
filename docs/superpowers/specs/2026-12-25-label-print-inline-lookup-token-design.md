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
