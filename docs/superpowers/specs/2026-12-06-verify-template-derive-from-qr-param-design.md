# Verify template derived from the mapping's QR param (驗證 template 由對照表 QR param 派生)

- Date: 2026-12-06 · Status: draft — owner sign-off pending (decision points at the end)
- Scope (owner, 2026-12-06): also carries the **codeType 碼制 free-text change**
  (Part 7) — a previously started task was stopped mid-flight and left uncommitted
  half-done work on branch `feat/label-code-type-free-text` (see Part 7 for the
  absorb list). This spec is the single implementation brief for both changes.
- Follows up: the deferred item in
  `2026-12-04-label-verify-template-decode-design.md` 迁移与兼容 ("auto-derive a
  `verify_config` template from an internal rule's `print_params` QR expression …
  a one-click「從對照表生成」button, evaluated after the manual editor stabilizes")
- Builds on: `2026-12-04-label-verify-template-decode-design.md` (verify template
  engine — grammar, roles, compare, pairing), `2026-12-02-label-print-field-mapping-design.md`
  (print_params 對照表 expression engine, D3 reserved-key precedent, full-reprint
  convention), `2026-12-02-datecode-week-convention-design.md` (render-side date-code
  conversion)

## Background

The implemented label verify (spec 2026-12-04) requires the admin to maintain the
verify template **by hand**: on each rule they type the reverse template
(`P:[part_no];Q:[qty];DC:[date_code(yyyymmdd)]`), rebuild the fields list, and
run a sample trial parse before saving. For rules that also carry a
`print_params` mapping (對照表), this is duplicated work — the mapping's QR
param expression **is** the forward direction of the same string.

Owner's intent (2026-12-06): don't repeat the setup. Three moves:

1. An **explicit setting for which print param is the QR value** — replacing the
   `labelRawOf` heuristic (`qrcode1`/`qrcode2`/`barcodeValue`/`raw` known keys,
   then longest-string; `labelApply.ts:46-58` — jsonb re-orders keys by length,
   so positional order is meaningless).
2. **Derive the verify template from that param's expression** — split all
   `[...]` tokens out of `P:[part_no];Q:[qty];DC:[date_code(yyyymmdd)];C:[extra]`
   and the remainder is a parseable field set.
3. **Format transforms carry over** — the expression's `(transform)` becomes the
   template's inline format specifier, so the parse validates the same shapes the
   print renders.

External labels (no mapping, customer prints) keep the manual flow unchanged.

## Goal

For an internal rule with a `print_params` mapping whose QR param is a **flat,
invertible** expression, opting into derivation produces template + fields with
**zero manual typing**; verify behavior (pairing, compare, gates) is exactly the
2026-12-04 engine. Manual-template rules and no-verify rules are untouched.

## Part 1 — where the "QR value param" setting lives

**Recommendation: inside `verify_config`, as a derive-mode shape** (not a
`print_params` reserved key, not a new column):

```jsonc
// label_print_rules.verify_config — derive mode (template ABSENT = derived):
{
  "source": "derive",
  "qrParam": "qrcode1",                    // which print param carries the QR value
  "fieldRoles": { "batch_ref": "custom" }, // optional role overrides (key → role)
  "codeField": "cus_item_no",              // optional, same semantics as manual mode
  "codeType": "qr"                         // optional — free-form text, see Part 7
}
```

Reasons:

- **The mode switch stays one column.** Today `verify_config` presence =
  template mode and its absence = legacy raw-exact-match
  (`isUsableVerifyConfig` / `resolveVerifyRule`, `labelApply.ts:147-216`). A
  derive shape inside the same column keeps that dispatch untouched: template
  present → manual; template absent + `source: "derive"` + usable
  `print_params` → derive; else legacy.
- The designation's only consumer today is verify. `print_params` reserved keys
  (`chunkBy`) exist for **engine behavior**, not data pointers; a cross-column
  pointer invites dangling references when the mapping is edited.
- No schema/migration change at all — it is a new shape inside the existing
  jsonb.

Save-time validation (rule CRUD): derive mode requires a non-empty `qrParam`
that names a param present in the rule's own `print_params` (minus the reserved
`chunkBy`), and `fieldRoles` values must be valid roles on keys the derivation
actually produces.

## Part 2 — derivation rules

`deriveVerifyTemplateFromExpression(expr)` — a **pure function** beside
`labelVerify.ts` (no DB), mirroring the mapping grammar:

1. Tokenize with the existing `tokenizeExpression` (`labelPrintMapping.ts`) —
   bad syntax throws the mapping's own error.
2. Map tokens:

   | Expression token | Verify template token | Notes |
   |---|---|---|
   | literal text | literal text (anchor) | unchanged |
   | `[field]` | `[field]` | |
   | `[field(transform)]` | `[field(format)]` | transform → format table below |
   | `[date_code]` (no transform) | `[date_code(yyww)]` | auto-filled — see below |
   | `[pipejoin(…)]` | **reject derivation** | empty segments are dropped at render → the same raw round-trips ambiguously; not statically provable |
   | `[seq(scope)]` | **reject derivation** | engine counter per print run — no stable expected value to compare |
   | same field twice | **reject derivation** | verify template keys must be unique per rule |
   | zero `[field]` tokens (pure literal) | **reject derivation** | nothing parseable |

   Transform → format (both grammars share the names, `labelVerify.ts`
   `FORMAT_PATTERNS` vs `labelPrintMapping.ts` `TRANSFORMS`):
   `yymmdd→yymmdd`, `yyyymmdd→yyyymmdd`, `slashDate→slashDate`, `upper→upper`.

3. Output: `{ template, fields }` — template = literals + mapped tokens in
   order; fields = the token fields in token order.

**Untransformed `[date_code]` — auto-fill `yyww` (recommended), not "force
explicit".** The render side is deterministic about the *shape*:
`renderExpression` for an untransformed `[date_code]` emits
`toWeekConventionDateCode(raw, {convention, exactDate})` — always a 4-digit
YYWW-shaped code (the iso convention passes the canonical code through, the
sunday convention renumbers it; neither changes the shape — `dateCode.ts`,
`labelPrintMapping.ts` render branch). So the derived template carries
`[date_code(yyww)]` and the format specifier validates exactly what prints. The
week **convention** (iso/sunday) affects the value, not the shape; compare-side
reconciliation through `dateCodeCompareKey` is the same for manual templates
today (a sunday-convention printed code comparing against ISO storage is a
pre-existing limitation, not a regression). Forcing an explicit transform would
break the zero-setup goal for the single most common field.

**Ambiguity is not derivable away.** An expression whose fields can render
empty (missing coo / lot) produces adjacent literals in the raw — the same
front convention the 2026-12-04 spec documents (§ cut line). Derivation does
not detect this statically; the trial-parse preview is where the admin catches
it, exactly as in manual mode. A QR param whose identity + qty fields are
always present derives cleanly; the admin picks which param to designate.

## Part 3 — derived fields & roles

Role assignment at derivation (mirrors the 2026-12-04 role table):

- Builtin auto-match, same-name role: `part_no`, `wcl_item_no`, `cus_item_no`,
  `qty`, `date_code`, `coo`, `lot_code` — all in the mapping FIELD_CATALOG.
- **Everything else → role `custom`** (parsed, shown in the per-field diff,
  never compared): `order_no`, `po_no`, `brand`, `moq`, `mpq`, `drawing_no`,
  `cow`, `package_id`, `shipping_box_id`, `delivery_date`, … This covers
  "未對應嘅 field 預設 custom 只顯示唔比對" directly.
- **Admin can override roles afterwards (recommended: yes).** In derive mode
  the editor keeps the fields table with role pickers; overrides persist in
  `verify_config.fieldRoles` (`key → role`) and are applied **on top of** the
  derivation at resolve time. A `custom` field can be promoted to a builtin
  role and vice versa; validation requires the key to exist in the derived set
  and the role to be a valid one. Note: promoting a field to an identity role
  only takes effect if it also appears in the (derived) template — the
  identity-gate check of `validateVerifyConfig` runs on the derived template
  after overrides.

The **derived fields list itself is not stored** — it is re-derived with the
template at resolve time (Part 6), so a mapping edit that adds/removes a field
flows into verify without a second save. `fieldRoles` keys that no longer
derive are ignored (logged), not errors — the mapping is the truth source.

## Part 4 — mode precedence & external labels

Resolution ladder in `resolveVerifyRule` (per matched item/item_box rule):

1. `verify_config.template` non-empty → **manual template mode**
   (2026-12-04 engine as-is, byte-for-byte).
2. else `verify_config.source === "derive"` with a usable derivation (rule has
   `print_params`; designated param exists; derivation produces a valid
   template) → **derive mode**.
3. else → legacy `labelRawOf` raw-exact-match fallback.

**Manual template wins** over the derive designation when both are present:
hand-written template is the more specific admin intent, and a rule that
started manual never silently changes meaning when someone later adds a
mapping. The editor shows the derive section as "已用手動 template" in that
case.

**External labels coexist unchanged.** External rules have no `print_params`
(nothing to designate, nothing to derive) — their only path is the manual
template flow of 2026-12-04, untouched. The two paths cannot fight: derivation
is keyed off the rule's own `print_params`, which external rules structurally
lack, and the ladder above already prefers an explicit template when one
exists.

## Part 5 — trial parse gate (unchanged, extended)

Derivation does **not** bypass the 2026-12-04 save gate — the derived template
must pass the same checks as a hand-typed one:

- `POST /admin/label-print-rules/validate-verify` body gains
  `printParams?: Record<string,string>`. When the draft `verify_config` is
  derive mode, the endpoint derives from **the draft's** `printParams[qrParam]`
  (not the stored rule — the editor may have unsaved mapping edits), then runs
  the existing template validation + sample trial parse and returns
  `{ok, errors, derivedTemplate?, parsed?}`. `derivedTemplate` is display-only
  (read-only preview in the editor) — see Part 6 for why it is not persisted.
- Admin rule editor (`pages/label-print-rules/[id].vue`) verify section gains a
  mode toggle: 手動 (default, today's editor) / 從對照表派生 (enabled only when
  the rule carries `print_params`). Derive mode: `qrParam` select (from the
  mapping's param keys, `chunkBy` excluded), read-only derived-template
  preview, derived fields table with role pickers (defaults pre-filled,
  overridable), `codeField`/`codeType` as today, and the same
  「貼樣本 QR 內容試 parse」box — **a passing sample trial is required before
  save**, same gate, one implementation.
- Rule CRUD save re-validates server-side with the rule's own `print_params`;
  a derive config whose `qrParam` is missing from `print_params` is a save
  error.

## Part 6 — runtime behavior: stored vs derived, and the raw heuristic

**Runtime derivation, not stored (recommended).** The engine derives
template + fields inside `resolveVerifyRule` (pure function, string work only —
the mapping engine's tokenize + map, no DB). Reasons:

- **No drift.** A stored snapshot silently diverges from the mapping after any
  mapping edit; verify then rejects labels whose printed content matches the
  *current* mapping — the worst kind of confusing failure. Runtime derivation
  keeps the template a pure projection of the mapping.
- **The full-reprint convention already covers the semantics.**
  `2026-12-02-label-print-field-mapping-design.md` (risks/notes, "QR content
  changes") + D5: after a mapping change, new prints differ from previously
  printed labels of the same order and a **full reprint is the documented
  remedy**; reprints reuse the recorded payload (`reuseLastPayload`) so they
  stay byte-identical. Under runtime derivation the verify template follows
  the mapping exactly when the operator reprints — old labels fail parse and
  the fix is the same reprint the mapping convention already mandates. A stored
  snapshot would instead keep accepting old labels against a mapping that no
  longer describes them.
- The derived template is still **fully validated at save time** (Part 5), so
  "derived" never means "unvalidated"; it only means not-frozen.

Pairing/compare behavior is unchanged from 2026-12-04: internal = first
un-applied payload row, parsed qty hard-compares against the row's qty;
external budget mode does not apply (derive rules are internal-only).

**`labelRawOf` heuristic — keep, narrowed (recommended).** In derive mode the
designation replaces the heuristic where the raw matters:

- `labelRawOf(row, qrParam?)` — when a designated param is known, read
  `params[qrParam]` directly; the known-keys/longest-string heuristic remains
  the fallback when the param is absent from a payload row (legacy prints made
  before the designation) and for every caller without one.
- `listPrintedLabels` resolves the order's verify rule once per call and passes
  `qrParam` when the rule is derive mode. In internal template mode the raw is
  display/pairing-list only (not the gate), so this is a correctness
  improvement for the shown content, not a behavior switch.
- The pack verify dialog's own `qrcode1`-first pick (`pack.ts:355`) stays on
  the heuristic for now (display only; can adopt the same helper later).

**Derivation breakage at runtime degrades, never blocks (recommended).** If a
later mapping edit makes the designated param non-derivable (pipejoin added,
param deleted, expression emptied), `resolveVerifyRule` treats the rule as not
usable → the ladder falls through to the next matched rule or the legacy
raw-exact-match — the same "degrade, not block" pattern the product-QR decode
uses. A warning shows in the rule editor when reopened (derivation preview
fails), and the mapping editor's existing full-reprint note covers the
operator side.

## Part 7 — codeType 碼制：dropdown enum → 自由文字

Today `verify_config.codeType` is validated against the enum `qr | code128`
(the pre-change state of `labelVerify.ts` `validateVerifyConfig`). The owner
decided (2026-12-06) it should be a **free-text input** — the value is pure
metadata (keyboard-wedge scanners deliver text regardless of symbology; the
only consumer is the PDA prompt wording), so the enum is artificial.

Rules:

1. **Validation** — `validateVerifyConfig` accepts any non-empty string;
   only a non-string type is an error. Blank string is accepted at validate
   and normalized to `null` at save (below).
2. **Normalization at save** — the rule CRUD normalizer trims the value;
   blank → `null` (stored, inert). No other rewriting (see the decision point
   on lowercase/length).
3. **PDA prompt fallback** — 「請掃 QR」 renders only for `qr`; everything else
   (code128, datamatrix, unknown/future values) falls back to the generic
   「請掃描標籤」prompt. No other PDA behavior depends on the value.
4. **Compatibility** — existing rows carrying `"qr"` / `"code128"` are valid
   free-text values already; **no data migration**. `isUsableVerifyConfig`
   never looked at `codeType`, so the mode dispatch is untouched.
5. **Admin UI** — the rule editor's 碼制 select becomes a text input with a
   placeholder hint (`例如 qr / code128 / datamatrix，自由輸入`), plus one new
   i18n key per locale (`verifyCodeTypePlaceholder`).

**Half-done work to absorb (implementation note).** The stopped task left 9
uncommitted files on branch `feat/label-code-type-free-text` in the main
checkout (`D:/work/docpal/warehouse-pda`) — reviewed 2026-12-06 and the diff
already matches this section's intent:

- `apps/backend/src/db/labelVerify.ts` + `labelVerify.test.ts` — free-text
  validation (any non-empty string ok; only non-strings fail).
- `apps/backend/src/routes/admin/labelPrintRules.ts` + test —
  `normalizeCodeType` (trim; blank → null).
- `apps/admin/pages/label-print-rules/[id].vue` — select → text input +
  placeholder.
- `layers/i18n/i18n/locales/{en-US,zh-CN,zh-HK}.ts` — the placeholder key.
- `docs/superpowers/specs/2026-12-04-label-verify-template-decode-design.md`
  — the schema/field-list wording updated to free text.

The implementation task must **review and absorb or rewrite this batch** (it is
functionally complete per the diff; main gaps = the decision-point items below,
e.g. a length cap and case policy are not yet implemented). Do not treat the
branch as a separate feature anymore — it folds into this spec's delivery; the
2026-12-04 spec edits in the batch stay (they document the same change).

## API changes

- `POST /admin/label-print-rules/validate-verify` — body gains
  `printParams?`; derive drafts derive + validate + trial-parse as above.
- Rule CRUD accepts/returns the derive-mode `verify_config` shape; save-time
  validation per Parts 1/5.
- No PDA-facing API change — `POST /labeling/verify-label` is untouched
  (template mode already serves it); pairing-list responses carry the same
  shapes, with `raw` read from the designated param for derive rules.

## Schema changes

None. `verify_config` jsonb (2026-12-04 migration) already exists; derive mode
is a new shape inside it. `isUsableVerifyConfig` extends to accept the derive
shape (template present **or** `source:"derive"` + non-empty `qrParam`).

## 迁移与兼容 (Migration & compatibility)

- **No data migration.** Existing rules with a filled
  `verify_config.template` → manual mode, precedence rule 1, untouched. Rules
  without `verify_config` → legacy raw-exact-match unchanged **even if they
  carry `print_params`** — derivation is opt-in per rule.
- `labelRawOf` heuristic retained (fallback branch, non-derive contexts,
  legacy payload rows).
- Mapping-edit-after-opt-in: runtime derivation follows automatically; the
  documented full-reprint convention is the operator remedy; derivation
  breakage degrades per Part 6.

## Cut line (明确不做)

- No derivation **from** `[pipejoin(...)]` / `[seq(...)]` — reject with a
  named error + UI hint to switch that rule to a manual template. Note:
  `gd-rfdl-01`'s `qrcode1` is a pipejoin expression — that rule stays manual
  unless its expression is restructured into flat form.
- No derive-side `?` optional fields — the print side renders every mapped
  field (empty string at worst); optionality stays a manual-template feature.
- No cross-param derivation (only the one designated param), no deriving from
  legacy code-converters (rules without `print_params` stay manual), no
  deriving carton/box label verify.
- No auto-activation: adding `print_params` alone never flips a rule into
  template verify.
- No persisted derived template and no mapping→verify write-back job.

## Testing

- Unit (`labelVerify` / new derive module): flat happy path (prefix-marker +
  delimiter styles), transform→format table, untransformed `[date_code]` →
  `yyww`, rejections (pipejoin / seq / duplicate field / no-field / unknown
  qrParam), `fieldRoles` override validation, `isUsableVerifyConfig` derive
  shape.
- Engine: derive-mode internal pairing equals the manual-template path
  (row selection, qty equality, per-field diff); legacy rules untouched
  (regression); ladder precedence (manual > derive > legacy); derivation
  breakage → legacy fallback + next-rule fall-through.
- Admin: validate-verify with derive drafts (derivedTemplate + parsed), save
  gate requires a passing sample, role-override round-trip.
- codeType: free-text acceptance (any string / blank → null / non-string
  rejected / length cap), save normalization, existing qr/code128 rows pass
  through — absorbing the half-done branch tests.
- Manual: take a real `print_params` rule (flat QR param), derive, verify an
  order end-to-end (貼標 → pack gate) with prints from before/after a mapping
  edit (full-reprint path).

## 需要 owner 拍板嘅決定點

1. **設定位置** — `verify_config` 內嘅 derive shape（`{source, qrParam,
   fieldRoles}`；推薦：單欄 mode switch 唔使改、無跨欄 dangling）vs
   `print_params` reserved key（似 `chunkBy` 前例，但指針意義唔同）。
2. **Derived template 儲存定 runtime 派生** — 推薦 runtime 派生（唔凍結，
   mapping 改動自動跟，配合既有 full-reprint 約定）；template 只喺 save 時
   validate，唔持久化。
3. **`[date_code]` 無 transform** — 推薦自動補 `[date_code(yyww)]`
   （render 端 untransformed 輸出永遠係 4 位 YYWW 形狀，shape 唔受
   iso/sunday convention 影響）vs 強制 admin 寫 explicit transform。
4. **唔可逆結構（pipejoin / seq / 重複 field / 純字面）** — 推薦明確拒絕
   派生 + UI 提示轉手動 template（注意：gd-rfdl-01 嘅 qrcode1 正正係
   pipejoin，該 rule 會留喺手動模式）。
5. **派生欄位嘅 role** — 推薦內建 7 個 role 自動對號、其餘一律 custom
   （只顯示唔比對），並允許 admin 之後用 `fieldRoles` override。
6. **手動 template vs 派生優先序** — 推薦手動 template 優先（ explicit
   admin 意圖行先）。
7. **派生喺 runtime 爛咗（mapping 之後改到不可派生 / param 冇咗）** — 推薦
   degrade 返 legacy raw-exact-match + editor 警告，唔好 hard fail 個 scan。
8. **labelRawOf heuristic 去留** — 推薦保留做 fallback；derive 模式先用
   指定 param 直讀（`labelRawOf(row, qrParam?)`）。
9. **codeType 自由文字嘅長度上限／正規化** — 推薦：save 時 trim、空白存
   null、**只限長度 ≤ 32 字元**（超標係 save error，唔靜默截斷）；**唔做
   lowercase 正規化**（純 metadata，保留 admin 原字面）；唯一值依賴
   係 PDA 嘅「請掃 QR」判斷，建議該判斷做 case-insensitive（`toLowerCase()
   === "qr"`）等 admin 打 `QR` 都出 QR 提示。
