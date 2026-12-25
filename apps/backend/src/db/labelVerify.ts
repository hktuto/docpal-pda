// Label verify template (標籤驗證反推 template) — grammar + parse + compare.
// Spec: docs/superpowers/specs/2026-12-04-label-verify-template-decode-design.md
//
// A rule's `verify_config` declares what a label looks like: an ordered field
// list, a reverse-parse template string, the verify code field and its code
// type. The template is the mirror of the print mapping's expression string:
// literals are anchors, `[...]` are fields; the text between two literals is
// the previous field's value. One engine handles the prefix-marker style
// (`P:[part_no];Q:[qty];DC:[date_code(yyyymmdd)]`) and the delimiter style
// (`[part_no]:[date_code(yyyymmdd)]:[cus_item_no]`).
//
// Pure module — no DB. Comparison against package expected values lives in
// labelApply.ts.

import { dateCodeRank } from "./dateCode.js";
import {
  isDatePatternTransform,
  datePatternToRegexSource,
  parseDatePatternWithOffset,
  unshiftDatePatternValue,
} from "./labelDatePattern.js";

// ---------------------------------------------------------------------------
// Built-in field roles
// ---------------------------------------------------------------------------

/** Built-in field roles. A field row without `role` is the builtin role named
 *  by its key; `role: "custom"` fields are parsed + displayed but never
 *  compared. */
export const VERIFY_ROLES = [
  "part_no",
  "wcl_item_no",
  "cus_item_no",
  "qty",
  "coo",
  "date_code",
  "lot_code",
] as const;
export type VerifyRole = (typeof VERIFY_ROLES)[number];

const VERIFY_ROLE_SET = new Set<string>(VERIFY_ROLES);
/** Part-identity roles — hard gates, they also select the target package. */
export const VERIFY_IDENTITY_ROLES: readonly VerifyRole[] = ["part_no", "wcl_item_no", "cus_item_no"];

export interface VerifyField {
  key: string;
  /** Absent = the builtin role named by `key`; "custom" = informational. */
  role?: string;
}

export interface VerifyConfig {
  fields: VerifyField[];
  template: string;
  /** The field whose code content the operator scans (UI intent; the
   *  template describes that code's content). */
  codeField?: string | null;
  /** Free-form code type entered by the admin (e.g. "qr", "code128",
   *  "datamatrix") — metadata only (keyboard-wedge scanners deliver text
   *  regardless of symbology; no hard symbology check). Stored trimmed;
   *  blank → null; length-capped at MAX_CODE_TYPE_LENGTH (save error, no
   *  silent truncation); the PDA prompt matches "qr" case-insensitively. */
  codeType?: string | null;
  // ---- derive mode (spec 2026-12-06-verify-template-derive-from-qr-param):
  // template ABSENT + source:"derive" = the template derives at resolve time
  // from the rule's print_params[qrParam] expression. Manual template
  // present → this shape is ignored (manual wins). Not stored: the derived
  // fields only. (fieldRoles overrides were removed 2026-12-07 — roles are
  // auto-matched by name; to change a role, use a manual template.)
  source?: string;
  /** The print param carrying the QR value (derive mode only). */
  qrParam?: string;
}

/** Free-form code type length cap (save error, never silent truncation). */
export const MAX_CODE_TYPE_LENGTH = 32;

/** Derive-mode shape: source:"derive" + a designated qr param, with NO
 *  manual template (a non-empty template wins — manual precedence). */
export function isDeriveVerifyConfig(
  config: { source?: unknown; qrParam?: unknown; template?: unknown } | null | undefined
): boolean {
  if (!config || config.source !== "derive") return false;
  if (typeof config.template === "string" && config.template.trim() !== "") return false;
  return typeof config.qrParam === "string" && config.qrParam.trim() !== "";
}

/** Shape guard for a stored/draft verify_config (resolution must not break
 *  on a malformed rule). */
export function isUsableVerifyConfig(config: unknown): config is VerifyConfig {
  if (typeof config !== "object" || config === null || Array.isArray(config)) return false;
  const c = config as VerifyConfig;
  if (typeof c.template !== "string" || c.template.trim() === "") return false;
  if (!Array.isArray(c.fields) || c.fields.length === 0) return false;
  return c.fields.every((f) => f && typeof f.key === "string" && f.key !== "");
}

export function roleOf(field: VerifyField): string {
  return field.role && field.role !== "" ? field.role : field.key;
}

export function isCustomField(field: VerifyField): boolean {
  return !VERIFY_ROLE_SET.has(roleOf(field));
}

// ---------------------------------------------------------------------------
// Template grammar: tokenize + validate
// ---------------------------------------------------------------------------

export interface TemplateFieldToken {
  kind: "field";
  key: string;
  /** Inline format specifier: `[date_code(yyyymmdd)]` — parse-time value
   *  validation (mismatch = parse failure; optional fields degrade to null). */
  format: string | null;
  /** `?` suffix: the anchor is not found → value null, never an error. */
  optional: boolean;
}

/** Inline label_mapping lookup token (owner 2026-12-25): `[@table]` /
 *  `[@table.field]` — same charset as the print engine's direct form
 *  (table `[a-zA-Z0-9_-]{1,64}`, field `[a-zA-Z0-9_]{1,64}`). Parsed from
 *  the raw like any field slot; the EXPECTED value resolves at compare
 *  time from that label_mapping table keyed by the target package's
 *  `wcl_item_no` (key_fields join); a resolution miss is "skipped", never
 *  a hard gate (never-block convention). Not an identity role — it cannot
 *  satisfy the template's identity requirement or select the target. */
export interface TemplateLookupToken {
  kind: "lookup";
  /** Canonical key the parsed value is stored under: "@table" or
   *  "@table.field" — never collides with a field-list key (the field
   *  charset is `[A-Za-z0-9_]`, no @ / .). */
  key: string;
  table: string;
  /** null = bare `[@table]` (scalar values only). */
  field: string | null;
  optional: boolean;
}

export type TemplateToken = string | TemplateFieldToken | TemplateLookupToken;

/** `[key]` / `[key(format)]` / `[key]?` tokens plus literal text between
 *  them. Unclosed brackets / empty / malformed inner text throw with the
 *  position (the admin editor surfaces the message verbatim). */
export function tokenizeVerifyTemplate(template: string): TemplateToken[] {
  const tokens: TemplateToken[] = [];
  let literal = "";
  let i = 0;
  while (i < template.length) {
    const open = template.indexOf("[", i);
    if (open < 0) {
      literal += template.slice(i);
      break;
    }
    literal += template.slice(i, open);
    const close = template.indexOf("]", open);
    if (close < 0) throw new Error(`unclosed "[" (position ${open})`);
    const inner = template.slice(open + 1, close);
    // Inline label_mapping lookup: `[@table]` / `[@table.field]` (owner
    // 2026-12-25) — same charset as the print engine's direct form. The
    // optional marker rides outside the bracket exactly like fields:
    // `[@tbl.field]?` = a missing ANCHOR tolerates (parse → null); the
    // COMPARE side of a lookup is never a hard gate anyway (resolution
    // miss → "skipped"), so `?` only relaxes the parse step. A bare
    // lookup without `?` parses strictly (missing anchor = parse
    // failure) but still compares loosely.
    const lm = inner.match(/^@([a-zA-Z0-9_-]{1,64})(?:\.([a-zA-Z0-9_]{1,64}))?$/);
    // The optional marker rides OUTSIDE the bracket: `DC:[date_code]?`.
    const optional = template[close + 1] === "?";
    if (lm) {
      const key = lm[2] ? `@${lm[1]}.${lm[2]}` : `@${lm[1]}`;
      if (literal !== "") {
        tokens.push(literal);
        literal = "";
      }
      tokens.push({ kind: "lookup", key, table: lm[1], field: lm[2] ?? null, optional });
      i = close + (optional ? 2 : 1);
      continue;
    }
    // Format charset: named formats ([A-Za-z0-9_]) plus generic date patterns
    // ([date_code(yyyy/mm/dd)] — see labelDatePattern.ts), including an
    // integer day-offset arg ([date_code(yyyymmdd,364)] / ,+364 / ,-7).
    const m = inner.match(/^([A-Za-z0-9_]+)(?:\(([A-Za-z0-9_,+./-]+)\))?$/);
    if (!m) {
      throw new Error(`invalid field "${inner}" (expected [key] or [key(format)] at position ${open})`);
    }
    if (literal !== "") {
      tokens.push(literal);
      literal = "";
    }
    tokens.push({
      kind: "field",
      key: m[1],
      format: m[2] ?? null,
      optional,
    });
    i = close + (optional ? 2 : 1);
  }
  if (literal !== "") tokens.push(literal);
  return tokens;
}

// ---------------------------------------------------------------------------
// Format specifiers (parse-time value validation)
// ---------------------------------------------------------------------------

/** Named value formats. Generic date patterns ([key(yyyy/mm/dd)] …) are
 *  valid too — they are recognised by shape, not listed here (see
 *  labelDatePattern.ts). */
const FORMAT_PATTERNS: Record<string, RegExp> = {
  yyyymmdd: /^\d{8}$/,
  yymmdd: /^\d{6}$/,
  yymm: /^\d{4}$/,
  yyww: /^\d{4}$/,
  wwyy: /^\d{4}$/,
  // "YYYY/MM/DD" — the slashDate render transform's output shape.
  slashDate: /^\d{4}\/\d{2}\/\d{2}$/,
  upper: /^.*$/,
};

export const VERIFY_FORMATS = Object.keys(FORMAT_PATTERNS);

/** Value must match the format; label date codes compare through
 *  dateCodeCompareKey afterwards (week codes vs exact dates reconcile).
 *  A generic date pattern (yyyy/mm/dd …) compiles to its digit-class regex.
 */
function formatMatches(format: string, value: string): boolean {
  // A date pattern may carry an integer day offset — the offset does not
  // change the parsed value's shape (the un-shift to the underlying date
  // happens in the apply path, unshiftOffsetPatternValues).
  const pattern = parseDatePatternWithOffset(format)?.pattern ?? format;
  if (isDatePatternTransform(pattern)) {
    return new RegExp(`^${datePatternToRegexSource(pattern)}$`).test(value);
  }
  const named = FORMAT_PATTERNS[format];
  if (!named) return false;
  if (!named.test(value)) return false;
  // Week formats validate the week range (dateCodeRank rejects week > 53).
  if ((format === "yyww" || format === "wwyy") && dateCodeRank(value) === null) return false;
  return true;
}

// ---------------------------------------------------------------------------
// validateVerifyConfig — save-time + validate-verify endpoint
// ---------------------------------------------------------------------------

export interface Validation {
  ok: boolean;
  errors: string[];
}

export function validateVerifyConfig(config: unknown): Validation {
  const errors: string[] = [];
  if (config === null || config === undefined) return { ok: true, errors };
  if (!isUsableVerifyConfig(config)) {
    return { ok: false, errors: ["verify_config must carry a non-empty fields list and template"] };
  }
  const c = config as VerifyConfig;
  const keys = new Set<string>();
  for (const f of c.fields) {
    if (keys.has(f.key)) errors.push(`fields: duplicate key "${f.key}"`);
    keys.add(f.key);
    const role = roleOf(f);
    if (role !== "custom" && !VERIFY_ROLE_SET.has(role)) {
      errors.push(`fields.${f.key}: unknown role "${role}"`);
    }
  }
  let tokens: TemplateToken[];
  try {
    tokens = tokenizeVerifyTemplate(c.template);
  } catch (e) {
    return { ok: false, errors: [`template: ${(e as Error).message}`] };
  }
  for (const token of tokens) {
    if (typeof token === "string") continue;
    // Inline label_mapping lookup tokens (owner 2026-12-25) are
    // self-describing: not in the field list, no format, never an
    // identity gate — the compare resolves their expected value from the
    // named table (miss → "skipped").
    if (token.kind === "lookup") continue;
    if (!keys.has(token.key)) errors.push(`template: field "[${token.key}]" is not in the field list`);
    if (token.format) {
      // A date pattern's optional offset arg ("yyyymmdd,364") rides inside
      // the format — only the pattern part is a format name.
      const pattern = parseDatePatternWithOffset(token.format)?.pattern ?? token.format;
      if (!FORMAT_PATTERNS[pattern] && !isDatePatternTransform(pattern)) {
        errors.push(`template: unknown format "${token.format}" on [${token.key}]`);
      }
    }
  }
  const fieldTokens = tokens.filter(
    (t): t is TemplateFieldToken => typeof t !== "string" && t.kind === "field"
  );
  const lookupTokenCount = tokens.filter(
    (t) => typeof t !== "string" && t.kind === "lookup"
  ).length;
  // Lookup tokens alone CAN satisfy the identity requirement (reverse-mapped
  // through the table) — a lookup-only template is valid.
  if (fieldTokens.length === 0 && lookupTokenCount === 0) {
    errors.push("template: no [field] tokens");
  }
  if (
    fieldTokens.length > 0 &&
    !fieldTokens.some((t) => {
      const f = c.fields.find((x) => x.key === t.key);
      return f && VERIFY_IDENTITY_ROLES.includes(roleOf(f) as VerifyRole);
    }) &&
    !tokens.some((t) => typeof t !== "string" && t.kind === "lookup")
  ) {
    errors.push(
      "template: at least one identity field (part_no / wcl_item_no / cus_item_no) is required — an inline [@table.field] lookup token may stand in as the identity (the scan value is reverse-mapped through the table)"
    );
  }
  if (c.codeField != null && !keys.has(c.codeField)) {
    errors.push(`codeField: "${c.codeField}" is not in the field list`);
  }
  // codeType is free-form admin-entered metadata (2026-12: was the enum
  // qr|code128 — any non-empty string is accepted; blank is stored as null;
  // length-capped at MAX_CODE_TYPE_LENGTH, a save error — no silent
  // truncation).
  if (c.codeType != null && c.codeType !== "" && typeof c.codeType !== "string") {
    errors.push("codeType: must be a string");
  }
  if (typeof c.codeType === "string" && c.codeType.length > MAX_CODE_TYPE_LENGTH) {
    errors.push(`codeType: must be at most ${MAX_CODE_TYPE_LENGTH} characters`);
  }
  return { ok: errors.length === 0, errors };
}

// ---------------------------------------------------------------------------
// Parse a scanned label raw against a template
// ---------------------------------------------------------------------------

export interface ParsedLabel {
  /** Parsed field values by key; optional-but-absent fields are null. */
  values: Record<string, string | null>;
  /** The builtin role each parsed key resolves to (for the compare step). */
  roles: Record<string, string>;
}

export interface ParseFailure {
  field?: string;
  position?: number;
  message: string;
}

export type ParseResult = { ok: true; parsed: ParsedLabel } | { ok: false; error: ParseFailure };

/** Reverse-parse one scanned code. Algorithm (spec Part 1): walk the raw with
 *  a cursor; each field consumes its preceding literal anchor, then captures
 *  up to the next literal anchor (first occurrence at/after the cursor) or
 *  end of string. Optional fields whose anchor is missing parse as null;
 *  required misses are parse failures. */
export function parseLabelWithTemplate(tokens: TemplateToken[], raw: string): ParseResult {
  const values: Record<string, string | null> = {};
  const roles: Record<string, string> = {};
  // Field / lookup tokens with their preceding literal (the anchor to find
  // in the raw) — both consume a slot the same way.
  const steps: { token: TemplateFieldToken | TemplateLookupToken; anchor: string }[] = [];
  let pendingAnchor = "";
  for (const token of tokens) {
    if (typeof token === "string") {
      pendingAnchor = token;
      continue;
    }
    steps.push({ token, anchor: pendingAnchor });
    pendingAnchor = "";
  }
  // A trailing literal after the last field is asserted at the end.
  const tailAnchor = pendingAnchor;

  let cursor = 0;
  for (let i = 0; i < steps.length; i++) {
    const { token, anchor } = steps[i];
    if (anchor !== "") {
      const at = raw.indexOf(anchor, cursor);
      if (at < 0) {
        if (token.optional) {
          values[token.key] = null;
          roles[token.key] = token.key;
          continue;
        }
        return { ok: false, error: { field: token.key, position: cursor, message: `anchor "${anchor}" not found` } };
      }
      cursor = at + anchor.length;
    }
    // Value = text up to the next field's anchor (first occurrence at/after
    // the cursor) or end of string. For the LAST field that "next anchor" is
    // the template's trailing literal — the capture must stop before it, or
    // every template ending in a delimiter (customer-printed formats e.g.
    // `...@D[date_code(yymmdd)]@`) bakes the delimiter into the value. A
    // missing next anchor is NOT an error here — the field greedily takes the
    // rest (an empty required capture fails its own checks downstream; a
    // later required anchor missing surfaces on that field; the trailing
    // literal itself is asserted after the loop).
    let nextAnchor = steps[i + 1]?.anchor ?? tailAnchor;
    let end = raw.length;
    if (nextAnchor !== "") {
      const at = raw.indexOf(nextAnchor, cursor);
      if (at >= 0) end = at;
    }
    const value = raw.slice(cursor, end);
    cursor = end;
    if (token.kind === "field" && token.format && !formatMatches(token.format, value)) {
      if (token.optional) {
        values[token.key] = null;
        roles[token.key] = token.key;
        continue;
      }
      return {
        ok: false,
        error: { field: token.key, position: cursor - value.length, message: `value "${value}" does not match format ${token.format}` },
      };
    }
    values[token.key] = value;
    roles[token.key] = token.key;
  }
  if (tailAnchor !== "" && !raw.endsWith(tailAnchor)) {
    // Trailing literal: tolerate it missing only when the raw ended exactly
    // at the previous capture and the anchor is the raw's own tail is absent —
    // strict per spec: a present-but-unmatched tail is a parse failure.
    return { ok: false, error: { position: cursor, message: `tail anchor "${tailAnchor}" not found` } };
  }
  return { ok: true, parsed: { values, roles } };
}

// ---------------------------------------------------------------------------
// Comparison helpers (normalizePartNo lives in decode/codecs — the caller
// passes its own comparators; only date-code canonicalization is here).
// ---------------------------------------------------------------------------

/** Comparable date-code key: exact dates ("YYYY-MM-DD", "YYYYMMDD") compact
 *  to YYYYMMDD; a recognizable 4-digit week code maps to its week's Monday
 *  (both sides then compare day-precision); anything else passes through
 *  trimmed + uppercased. */
export function dateCodeCompareKey(value: string | null | undefined): string | null {
  if (value == null) return null;
  const v = String(value).trim();
  if (v === "") return null;
  let m = /^(\d{4})[-/.](\d{2})[-/.](\d{2})/.exec(v);
  if (m) return `${m[1]}${m[2]}${m[3]}`;
  if (/^\d{8}$/.test(v)) return v;
  if (/^\d{4}$/.test(v)) {
    const rank = dateCodeRank(v);
    if (rank === null) return v.toUpperCase();
    const fullYear = Math.floor(rank / 100);
    const week = rank % 100;
    const jan4 = new Date(Date.UTC(fullYear, 0, 4));
    const jan4Day = (jan4.getUTCDay() + 6) % 7;
    const monday = new Date(jan4);
    monday.setUTCDate(jan4.getUTCDate() - jan4Day + (week - 1) * 7);
    return `${monday.getUTCFullYear()}${String(monday.getUTCMonth() + 1).padStart(2, "0")}${String(monday.getUTCDate()).padStart(2, "0")}`;
  }
  return v.toUpperCase();
}

/** Loose string compare for coo / lot_code / cus_item_no: trim +
 *  case-insensitive. */
export function looseEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  const va = (a ?? "").trim().toUpperCase();
  const vb = (b ?? "").trim().toUpperCase();
  return va !== "" && vb !== "" && va === vb;
}

/** Un-shift parsed values whose template format is a date pattern with an
 *  integer day offset (the verify-side mirror of the print render: the
 *  printed value was the underlying date shifted by +N days, so the parsed
 *  value is rewound to the underlying date before any compare — 2026-12-21).
 *  Mutates `values` in place; values that do not re-parse under the pattern
 *  (non-date passthroughs) are left as-is. */
export function unshiftOffsetPatternValues(
  tokens: TemplateToken[],
  values: Record<string, string | null>
): void {
  for (const token of tokens) {
    if (typeof token === "string") continue;
    // Lookup tokens carry no format — nothing to un-shift.
    if (token.kind === "lookup") continue;
    const shifted = token.format ? parseDatePatternWithOffset(token.format) : null;
    if (!shifted || shifted.offset === 0) continue;
    const v = values[token.key];
    if (v == null) continue;
    const base = unshiftDatePatternValue(v, shifted.pattern, shifted.offset);
    if (base !== null) values[token.key] = base;
  }
}
