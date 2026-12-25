// Admin-maintained print-param field mapping (對照表) — expression engine +
// mapped row builder. Spec: docs/superpowers/specs/2026-12-02-label-print-field-mapping-design.md
//
// A rule may carry `print_params` (param name → expression). Expressions are
// literal text with `[field]` substitutions and `[field(transform,arg)]`
// transforms — no arithmetic, no conditionals (product decision D2). Row
// cardinality stays engine-side: `label_type` (carton = per box, item /
// item_box = per package) plus the print-time `chunkBy: "moq"` toggle the
// operator flips on the PDA print page (D3 — NOT a rule column). Rules
// without `print_params` keep the code-converter fallback (D4).

import { sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { queryAll, type DbOrTx } from "./query.js";
import { isDatePatternTransform, formatDatePattern, parseDatePatternWithOffset, shiftDateValue } from "./labelDatePattern.js";
import {
  RESERVED_LOOKUPS_KEY,
  DIRECT_LOOKUP_RE,
  loadLabelMappingContents,
  parseLabelLookups,
  resolveLabelLookup,
  validateLabelLookups,
  type LabelLookupDef,
} from "./labelMapping.js";
import { extractMoq, lookupCustItems } from "./custItemLookup.js";
import { nextSeqValues } from "./sequences.js";
import type { AppDb } from "../db.js";
import { dateCodeRank, dateToDateCode, toWeekConventionDateCode } from "./dateCode.js";
import { dateCodeWeekConvention } from "../config.js";
import {
  printablePackages,
  packageBatch,
  dateCodeToSlashDate,
  type LabelPrintContext,
  type LabelPrintParamRow,
} from "./labelPrintParams.js";
import { getPickingOrderDetail, type PickingItemDetail, type PickingOrderDetail, type PickingPackageDetail } from "./picking.js";
import type { UserScopeEntry } from "./user-scope.js";

// ---------------------------------------------------------------------------
// Field catalog: every source name an expression may reference. Exported for
// the admin field picker (GET /admin/label-print-rules/field-catalog) and for
// save/render-time validation (D7 — unknown fields must never silently
// render blank).
// ---------------------------------------------------------------------------

export interface CatalogField {
  name: string;
  group: "order" | "item" | "package" | "enriched" | "engine" | "custom";
  description: string;
}

export const FIELD_CATALOG: CatalogField[] = [
  { name: "order_no", group: "order", description: "Picking order no" },
  { name: "po_no", group: "order", description: "PO no" },
  { name: "customer_code", group: "order", description: "Customer code" },
  { name: "ship_to", group: "order", description: "Ship-to" },
  { name: "org_id", group: "order", description: "Office id" },
  { name: "sub_inventory_code", group: "order", description: "Sub-inventory code" },
  { name: "delivery_date", group: "order", description: "Delivery date (YYYY-MM-DD)" },
  { name: "part_no", group: "item", description: "Part no (item identity; reel packages resolved via parts master)" },
  { name: "wcl_item_no", group: "item", description: "WCL item no (business key)" },
  { name: "brand", group: "item", description: "Part brand" },
  { name: "qty", group: "package", description: "Package qty (per-row truth; chunked rows print the chunk qty = MOQ or MPQ chunk)" },
  { name: "date_code", group: "package", description: "Batch date code (scanned value preferred)" },
  { name: "lot_code", group: "package", description: "Batch lot code" },
  { name: "coo", group: "package", description: "Country of origin" },
  { name: "cow", group: "package", description: "Country of manufacture" },
  { name: "shipping_box_id", group: "package", description: "Shipping box id (BOX-… label)" },
  { name: "package_id", group: "package", description: "Picking package id" },
  { name: "moq", group: "enriched", description: "MOQ — print-page override → parts.moq / MOQ= in description → empty" },
  { name: "mpq", group: "enriched", description: "MPQ — print-page override → MPQ= in description → empty" },
  { name: "drawing_no", group: "enriched", description: "inventory_lots.drawing_no (inventory-lot packages only)" },
  { name: "cus_item_no", group: "enriched", description: "Customer item no (orderNo → customer → mtl_cross_references)" },
  { name: "print_date", group: "engine", description: "Print day (YYYY-MM-DD)" },
  { name: "page", group: "engine", description: "1-based page (appended by the engine when not mapped)" },
  { name: "total", group: "engine", description: "Row total (appended by the engine when not mapped)" },
  { name: "show_tail_box", group: "engine", description: "Tail-box flag (appended by the engine when not mapped)" },
  // Custom Print Label flow (owner 2026-12-23): rules with label_type
  // custom_inner / custom_outer render from uploaded CSV/TXT rows. Their
  // columns are file-specific, so any field NOT in this catalog resolves
  // from the CSV row by header name — pick this entry as the reminder and
  // type the real column name (e.g. [物料號], [LOTNO]).
  { name: "csv_col", group: "custom", description: "CSV column (custom print label rules) — reference an uploaded file's column header name directly, e.g. [物料號] or [LOTNO]" },
];

const CATALOG_NAMES = new Set(FIELD_CATALOG.map((f) => f.name));
/** Exported for the label_mapping validators (virtual field names must not
 *  shadow catalog fields). */
export const CATALOG_FIELD_NAMES = CATALOG_NAMES;

/** seq(scope): engine counters — in-memory scopes ∈ run | package_id |
 *  box_id; a persistent `counter:<key>` scope draws serials from the
 *  seq_counters table (one contiguous block per print run, lazy daily /
 *  weekly / monthly reset inside nextSeqValues). Optional second arg =
 *  zero-pad digits applied at render time only. */
const SEQ_SCOPES = new Set(["run", "package_id", "box_id"]);
const SEQ_COUNTER_PREFIX = "counter:";
const SEQ_COUNTER_KEY_RE = /^[a-zA-Z0-9_-]{1,64}$/;

// ---------------------------------------------------------------------------
// Grammar: parse + validate + render.
// ---------------------------------------------------------------------------

export interface ExprToken {
  field: string;
  transform: string | null;
  args: { value: string; literal: boolean }[];
  /** Inline label_mapping lookup token: `[@table]` (scalar value) or
   *  `[@table.field]` (one entry of an object value, owner 2026-12-25) —
   *  same resolution as the standalone "@table[.field]" param form, but
   *  mixable with literals/other tokens inside one expression. `field` is
   *  "" for lookup tokens (not a catalog field reference). */
  lookup?: { table: string; field: string | null };
}

/** "[field]" / "[field(transform)]" / "[pipejoin('#',field,'lit',…)]" /
 *  "[slice(field,start[,end])]" tokens plus the literal text between them.
 *  Unknown syntax throws (validated at save time). Paren contents are
 *  interpreted per field: `seq` takes a scope name, `pipejoin` takes a
 *  quoted separator + quoted literals / field names, `slice` takes a field
 *  name + integer indices, every other field takes a transform name (no
 *  args). */
export function tokenizeExpression(expr: string): (ExprToken | string)[] {
  const out: (ExprToken | string)[] = [];
  let literal = "";
  let i = 0;
  while (i < expr.length) {
    const open = expr.indexOf("[", i);
    if (open < 0) {
      literal += expr.slice(i);
      break;
    }
    literal += expr.slice(i, open);
    const close = expr.indexOf("]", open);
    if (close < 0) throw new Error(`unclosed "[" (position ${open})`);
    const inner = expr.slice(open + 1, close).trim();
    if (inner === "") throw new Error(`empty bracket (position ${open})`);
    // Inline label_mapping lookup: `[@table]` / `[@table.field]` — same
    // charset as the standalone direct form (DIRECT_LOOKUP_RE). Resolved
    // per row from the table's key_fields join; miss renders blank.
    const lm = inner.match(/^@([a-zA-Z0-9_-]{1,64})(?:\.([a-zA-Z0-9_]{1,64}))?$/);
    if (lm) {
      out.push(literal);
      out.push({ field: "", transform: null, args: [], lookup: { table: lm[1], field: lm[2] ?? null } });
      literal = "";
      i = close + 1;
      continue;
    }
    // Field names may carry CJK + dash (Custom Print Label CSV column
    // headers are referenced directly, e.g. [物料號], [PART-NO]); ASCII
    // alnum + underscore covers the catalog names.
    const m = inner.match(/^([a-zA-Z0-9_\u4e00-\u9fff-]+)(?:\(([^\(\)]*)\))?$/);
    if (!m) throw new Error(`invalid expression "${inner}" (expected [field] or [field(transform)])`);
    const field = m[1];
    let transform: string | null = null;
    let args: { value: string; literal: boolean }[] = [];
    if (m[2] !== undefined) {
      if (field === "pipejoin") {
        args = m[2].split(",").map((raw) => {
          const t = raw.trim();
          if (t.startsWith("'") && t.endsWith("'") && t.length >= 2) {
            return { value: t.slice(1, -1), literal: true };
          }
          return { value: t, literal: false };
        });
      } else if (field === "seq" || field === "slice") {
        args = m[2].split(",").map((t) => ({ value: t.trim(), literal: false }));
      } else {
        transform = m[2].trim();
      }
    }
    out.push(literal);
    out.push({ field, transform, args });
    literal = "";
    i = close + 1;
  }
  if (literal !== "") out.push(literal);
  return out;
}

export interface PrintParamsValidation {
  ok: boolean;
  errors: string[];
}

/** Save-time validation for one [seq(...)] token: legacy in-memory scopes
 *  (`run` | `package_id` | `box_id`, single arg) or the persistent counter
 *  form `[seq(counter:<key>[,pad])]` — key chars `[a-zA-Z0-9_-]{1,64}`, pad
 *  an integer 1–6 (zero-pad digits; applied at render). Everything else
 *  fails with a param-named error. */
function validateSeqToken(param: string, args: { value: string; literal: boolean }[]): string[] {
  if (
    args.length === 1 &&
    !args[0].literal &&
    SEQ_SCOPES.has(args[0].value)
  ) {
    return [];
  }
  const generic = `${param}: [seq(...)] needs a scope run|package_id|box_id or [seq(counter:<key>[,pad])]`;
  if (args.length === 0 || args.length > 2) return [generic];
  const [scope, pad] = args;
  if (scope.literal) return [generic];
  if (SEQ_SCOPES.has(scope.value)) {
    // run/package_id/box_id take no second argument — pad is a counter option.
    return [`${param}: [seq(...)] needs a scope run|package_id|box_id (pad applies only to counter:<key>)`];
  }
  if (scope.value === "counter") {
    return [`${param}: [seq(counter)] needs a key — [seq(counter:<key>[,pad])]`];
  }
  if (!scope.value.startsWith(SEQ_COUNTER_PREFIX)) return [generic];
  const key = scope.value.slice(SEQ_COUNTER_PREFIX.length);
  if (!SEQ_COUNTER_KEY_RE.test(key)) {
    return [`${param}: seq counter key must match [a-zA-Z0-9_-]{1,64}`];
  }
  if (args.length === 2 && (!/^\d+$/.test(pad.value) || Number(pad.value) < 1 || Number(pad.value) > 6)) {
    return [`${param}: seq counter zero-pad must be an integer 1–6`];
  }
  return [];
}

/** Save-time validation (D7): every param value must be a string expression
 *  referencing catalog fields / known transforms with correct arity.
 *  `opts.customFields` widens the known-field set with the caller's extra
 *  names (the Custom Print Label flow passes the uploaded file's CSV column
 *  headers — no catalog entry can enumerate a file that does not exist yet). */
export function validatePrintParams(
  printParams: unknown,
  opts: { customFields?: Iterable<string>; allowAnyField?: boolean } = {}
): PrintParamsValidation {
  const errors: string[] = [];
  if (printParams === null || printParams === undefined) return { ok: true, errors };
  if (typeof printParams !== "object" || Array.isArray(printParams)) {
    return { ok: false, errors: ["print_params must be an object of param name → expression string"] };
  }
  const entries = Object.entries(printParams as Record<string, unknown>);
  if (entries.length === 0) return { ok: true, errors };
  // Virtual fields declared by the reserved `lookups` block are valid
  // expression fields even though they are not catalog names.
  const rawLookups = (printParams as Record<string, unknown>)[RESERVED_LOOKUPS_KEY];
  const virtualNames = new Set(
    typeof rawLookups === "object" && rawLookups !== null && !Array.isArray(rawLookups)
      ? Object.keys(rawLookups as Record<string, unknown>)
      : []
  );
  const customFields = new Set(opts.customFields ?? []);
  const isKnownField = (field: string): boolean =>
    CATALOG_NAMES.has(field) ||
    virtualNames.has(field) ||
    customFields.has(field) ||
    // Custom Print Label rules (custom_inner / custom_outer) reference the
    // uploaded file's CSV column headers — any field name is accepted at
    // save time and checked against the real header at generate time.
    opts.allowAnyField === true;
  for (const [param, expr] of entries) {
    // Reserved config key: virtual-field lookup definitions (label_mapping
    // tables) — an object, not an expression; validated by shape below.
    if (param === RESERVED_LOOKUPS_KEY) {
      errors.push(...validateLabelLookups(expr).map((e) => `${param}: ${e}`));
      continue;
    }
    // Reserved config key: the custom-label row-chunking mode — a plain
    // enum string, not an expression.
    if (param === RESERVED_CHUNK_MODE_KEY) {
      if (expr !== "mpq" && expr !== "box") {
        errors.push(`${param}: must be "mpq" or "box"`);
      }
      continue;
    }
    if (typeof expr !== "string") {
      errors.push(`${param}: expression must be a string`);
      continue;
    }
    // Direct lookup form: "@table" / "@table.field" stands alone — the
    // engine resolves the whole param from that label_mapping table (no
    // [field] tokens here).
    if (DIRECT_LOOKUP_RE.test(expr.trim())) continue;
    // An expression that LOOKS like an @-lookup (@ followed only by
    // name/dot characters) but failed the direct-form regex is almost
    // certainly a typo (bad table/field charset, double dot, trailing
    // dot) — reject at save time instead of silently rendering the raw
    // text as a literal.
    if (/^@[A-Za-z0-9_.-]+$/.test(expr.trim())) {
      errors.push(
        `${param}: invalid @table[.field] lookup — table must match [a-zA-Z0-9_-]{1,64}, field [a-zA-Z0-9_]{1,64}`
      );
      continue;
    }
    let tokens: (ExprToken | string)[];
    try {
      tokens = tokenizeExpression(expr);
    } catch (e) {
      errors.push(`${param}: ${(e as Error).message}`);
      continue;
    }
    for (const token of tokens) {
      if (typeof token === "string") continue;
      const { field, transform, args } = token;
      // Inline label_mapping lookup ([@table] / [@table.field], owner
      // 2026-12-25): the token's charset was already checked by the
      // tokenizer; the render side resolves it per row (blank on miss).
      if (token.lookup) continue;
      if (field === "seq") {
        errors.push(...validateSeqToken(param, args));
        continue;
      }
      if (field !== "pipejoin" && field !== "slice" && !isKnownField(field)) errors.push(`${param}: unknown field "${field}"`);
      if (field === "pipejoin") {
        // [pipejoin('#',field,'lit',…)] — quoted first arg = the separator;
        // remaining args are field names or quoted literals, joined skipping
        // empty field values.
        if (args.length < 2 || !args[0].literal || args[0].value === "") {
          errors.push(`${param}: [pipejoin(...)] needs a quoted separator + items`);
        }
        for (const a of args.slice(1)) {
          if (!a.literal && !isKnownField(a.value)) {
            errors.push(`${param}: pipejoin: unknown field "${a.value}"`);
          }
        }
        continue;
      }
      if (field === "slice") {
        // [slice(field,start[,end])] — JS String.prototype.slice over a
        // field's value (negative indices count from the tail). The first
        // arg is a field name (catalog / virtual / custom), the remaining
        // one or two args are integer indices; whitespace after the commas
        // is trimmed by the tokenizer.
        if (args.length < 2 || args.length > 3) {
          errors.push(`${param}: [slice(...)] needs a field + integer start (optionally end) — [slice(field,-3)] / [slice(field,2,5)]`);
        } else if (!isKnownField(args[0].value)) {
          errors.push(`${param}: slice: unknown field "${args[0].value}"`);
        } else if (!/^[+-]?\d+$/.test(args[1].value) || (args.length === 3 && !/^[+-]?\d+$/.test(args[2].value))) {
          errors.push(`${param}: [slice(...)] start/end must be integers (negative counts from the tail)`);
        }
        continue;
      }
      // A transform is either a registered named transform or a generic
      // date pattern ([delivery_date(yyyy/mm/dd)] — see labelDatePattern.ts).
      // A date pattern may carry ONE optional integer day-offset argument
      // ("yyyymmdd,364" / "yyyy/mm/dd,-7" — the underlying date shifts by N
      // days before formatting; 2026-12-21). Every other transform takes no
      // argument.
      if (transform !== null) {
        if (transform.includes(",")) {
          const [name, ...rest] = transform.split(",");
          const trimmed = name.trim();
          const args = rest.map((a) => a.trim());
          if (!TRANSFORMS[trimmed] && !isDatePatternTransform(trimmed)) {
            errors.push(`${param}: unknown transform "${trimmed}"`);
          } else if (!isDatePatternTransform(trimmed)) {
            errors.push(`${param}: transform "${trimmed}" takes no argument`);
          } else if (args.length > 1) {
            errors.push(`${param}: transform "${trimmed}" takes at most one offset argument`);
          } else if (!/^[+-]?\d+$/.test(args[0])) {
            errors.push(`${param}: transform "${trimmed}" offset must be an integer day count (364 / +364 / -7)`);
          }
        } else {
          if (!TRANSFORMS[transform] && !isDatePatternTransform(transform)) {
            errors.push(`${param}: unknown transform "${transform}"`);
          }
        }
      }
      if (args.length > 0) errors.push(`${param}: transform "${transform}" takes no argument`);
    }
  }
  return { ok: errors.length === 0, errors };
}

const TRANSFORMS: Record<string, (value: string) => string> = {
  // YYWW → "YYYY/MM/DD" (the Monday of that ISO week); non-dates pass through.
  slashDate: (v) => dateCodeToSlashDate(v),
  // Any date-ish value → YYMMDD: YYYY-MM-DD strings (row contexts carry dates
  // in that shape), YYWW week codes resolve to their Monday.
  yymmdd: (v) => {
    if (/^\d{4}-\d{2}-\d{2}/.test(v)) {
      return `${v.slice(2, 4)}${v.slice(5, 7)}${v.slice(8, 10)}`;
    }
    const rank = dateCodeRank(v);
    if (rank === null) return v;
    const fullYear = Math.floor(rank / 100);
    const week = rank % 100;
    const jan4 = new Date(Date.UTC(fullYear, 0, 4));
    const jan4Day = (jan4.getUTCDay() + 6) % 7;
    const monday = new Date(jan4);
    monday.setUTCDate(jan4.getUTCDate() - jan4Day + (week - 1) * 7);
    return `${String(monday.getUTCFullYear()).slice(2)}${String(monday.getUTCMonth() + 1).padStart(2, "0")}${String(monday.getUTCDate()).padStart(2, "0")}`;
  },
  upper: (v) => v.toUpperCase(),
  // "YYYY-MM-DD" → "YYYYMMDD" (e.g. the gd-rfdl-01 IQC date stamp); other
  // values pass through.
  yyyymmdd: (v) => (/^\d{4}-\d{2}-\d{2}/.test(v) ? v.replaceAll("-", "") : v),
  // Date-ish value → YYWW week code (owner 2026-12-23, kyokuto custom label):
  // "YYYY-MM-DD" row values (delivery_date), compact "YYYYMMDD", or an
  // already-4-digit week code. Reuses the bare [date_code] render path —
  // dateToDateCode (ISO anchor) then toWeekConventionDateCode with the
  // warehouse's week convention (sunday renumbering included, no separate
  // week math); exactDate is not passed (delivery_date is not scan truth).
  // Non-date values pass through (yymmdd convention — never throws).
  yyww: (v) => {
    const iso = /^\d{4}-\d{2}-\d{2}/.test(v)
      ? v.slice(0, 10)
      : /^\d{8}$/.test(v)
        ? `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}`
        : null;
    if (iso) {
      const d = new Date(Date.UTC(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10))));
      // Calendar round-trip: reject rolled-over shapes (20261340 …).
      if (
        Number.isNaN(d.getTime()) ||
        d.getUTCMonth() !== Number(iso.slice(5, 7)) - 1 ||
        d.getUTCDate() !== Number(iso.slice(8, 10))
      ) {
        return v;
      }
      return toWeekConventionDateCode(dateToDateCode(d), { convention: dateCodeWeekConvention() }) ?? v;
    }
    // A 4-digit week code (rank parses — canonical YYWW or label-shape):
    // same render path as the untransformed [date_code].
    if (dateCodeRank(v) !== null) {
      return toWeekConventionDateCode(v, { convention: dateCodeWeekConvention() }) ?? v;
    }
    return v;
  },
};

/** Per-row value context: every catalog field resolved to a printable string.
 *  values.date_code stays canonical ISO so slashDate/yymmdd transforms keep
 *  their calendar-date semantics; only an UNTRANSFORMED [date_code] renders
 *  the configured customer week convention, using exactDate when available. */
interface MappedRowContext {
  values: Record<string, string>;
  exactDate?: string | null;
}

const str = (v: string | number | null | undefined): string =>
  v === null || v === undefined ? "" : String(v);

/** Render one expression. Unknown field throws a typed 400 carrying the field
 *  name — renders hard-fail (D7), never print blanks. */
export function renderExpression(
  expr: string,
  row: MappedRowContext,
  seq: (scope: string, padArg?: string) => string
): string {
  const tokens = tokenizeExpression(expr);
  let out = "";
  for (const token of tokens) {
    if (typeof token === "string") {
      out += token;
      continue;
    }
    if (token.lookup) {
      // Inline label_mapping lookup ([@table] / [@table.field], owner
      // 2026-12-25): the picking engine precomputes "@inline:<key>" per
      // row; a missing entry renders blank (never-block convention). The
      // Custom Print Label engine does not precompute lookups — inline
      // tokens render blank there.
      const key = token.lookup.field
        ? `@${token.lookup.table}.${token.lookup.field}`
        : `@${token.lookup.table}`;
      out += row.values[`@inline:${key}`] ?? "";
      continue;
    }
    if (token.field === "seq") out += seq(token.args[0].value, token.args[1]?.value);
    else if (token.field === "pipejoin") {
      // [pipejoin('#',field,'lit',…)] — join the listed items with the quoted
      // separator, skipping empty field values: the converters' QR
      // composition convention (empty segments dropped, no stray separators;
      // quoted literals like "P" always render).
      const parts: string[] = [];
      for (const a of token.args.slice(1)) {
        if (a.literal) {
          parts.push(a.value);
          continue;
        }
        if (!(a.value in row.values)) {
          throw new HTTPException(400, { message: `print_params_unknown_field: ${a.value}` });
        }
        const v = row.values[a.value];
        if (v !== "") parts.push(v);
      }
      out += parts.join(token.args[0].value);
    }
    else if (token.field === "slice") {
      // [slice(field,start[,end])] — JS String.prototype.slice semantics:
      // negative indices count from the tail; an empty value or an index
      // past the string length renders "" (never throws).
      const [fieldArg, startArg, endArg] = token.args;
      if (!(fieldArg.value in row.values)) {
        throw new HTTPException(400, { message: `print_params_unknown_field: ${fieldArg.value}` });
      }
      const v = row.values[fieldArg.value];
      const start = Number(startArg.value);
      const end = endArg ? Number(endArg.value) : undefined;
      out += end === undefined ? v.slice(start) : v.slice(start, end);
    }
    else {
      if (!(token.field in row.values)) {
        throw new HTTPException(400, { message: `print_params_unknown_field: ${token.field}` });
      }
      const raw = row.values[token.field];
      if (token.field === "date_code" && !token.transform) {
        out +=
          toWeekConventionDateCode(raw, {
            convention: dateCodeWeekConvention(),
            exactDate: row.exactDate,
          }) ?? "";
      } else if (token.transform) {
        const named = TRANSFORMS[token.transform];
        if (named) {
          out += named(raw);
        } else {
          // A date pattern with an offset arg shifts the underlying date by
          // N days BEFORE the pattern formats it ("yyyymmdd,364" — 2026-12-21).
          // Non-date values never shift (shiftDateValue null → passthrough).
          const shifted = parseDatePatternWithOffset(token.transform);
          const value = shifted ? (shiftDateValue(raw, shifted.offset) ?? raw) : raw;
          out += formatDatePattern(value, shifted ? shifted.pattern : token.transform);
        }
      } else {
        out += raw;
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Per-order enrichment (all lookups batched once per print call).
// ---------------------------------------------------------------------------

/** MPQ from a parts description: `MPQ=14K/BOX` → 14000, `MPQ=500` → 500.
 *  Supports the K multiplier; no match → null. (MOQ parsing stays in
 *  extractMoq — plain digits only.) */
export function parseMpq(description: string | null | undefined): number | null {
  const m = description?.match(/MPQ\s*=\s*([\d.]+)\s*(K)\b|MPQ\s*=\s*([\d.]+)/i);
  if (!m) return null;
  const n = Number(m[2] ? m[1] : m[3]) * (m[2] ? 1000 : 1);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** MPQ resolution (mirrors extractMoq precedence): the upstream-synced
 *  `parts.mpq` column wins, the description `MPQ=` parse is the fallback. */
export function extractMpq(
  mpq: string | number | null | undefined,
  description?: string | null
): number | null {
  if (mpq != null && mpq !== "") {
    const n = Number(mpq);
    if (Number.isFinite(n)) return n;
  }
  return parseMpq(description);
}

export interface MappedPartContext {
  moq: number | null;
  mpq: number | null;
  drawingNo: string;
  cusItemNo: string;
}

/** Override for one part key sent from the PDA print page. */
export interface MappedPrintOverride {
  partKey: string;
  moq?: number | null;
  mpq?: number | null;
}

interface Enrichment {
  byKey: Map<string, MappedPartContext>;
}

async function enrichPartContexts(
  db: DbOrTx,
  order: Pick<PickingOrderDetail, "orderNo">,
  keys: string[]
): Promise<Enrichment> {
  const byKey = new Map<string, MappedPartContext>();
  const unique = [...new Set(keys.filter((k) => k !== ""))];
  if (unique.length === 0) return { byKey };

  const partRows = await queryAll<{
    wclItemNo: string;
    moq: string | number | null;
    mpq: string | number | null;
    description: string | null;
  }>(
    db,
    sql`SELECT DISTINCT ON (wcl_item_no)
               wcl_item_no AS "wclItemNo", moq, mpq, description
        FROM parts
        WHERE wcl_item_no IN (${sql.join(unique.map((k) => sql`${k}`), sql`, `)})
        ORDER BY wcl_item_no, id`
  );
  const partByWcl = new Map(partRows.map((r) => [r.wclItemNo, r]));

  // cus_item_no via the custom-label chain (orderNo → customer →
  // mtl_cross_references), batched — same chain as the custom-label CSV.
  const custResults = await lookupCustItems(
    db,
    unique.map((wclItemNo) => ({ orderNo: order.orderNo, wclItemNo }))
  );
  const custByWcl = new Map(custResults.map((r) => [r.wclItemNo, r.custItemNumber ?? ""]));

  for (const key of unique) {
    const part = partByWcl.get(key);
    byKey.set(key, {
      moq: extractMoq(part?.moq, part?.description),
      mpq: extractMpq(part?.mpq, part?.description),
      drawingNo: "", // filled per package below (inventory-lot source only)
      cusItemNo: custByWcl.get(key) ?? "",
    });
  }
  return { byKey };
}

// ---------------------------------------------------------------------------
// Row building.
// ---------------------------------------------------------------------------

/** Part key for chunking/overrides: wcl_item_no when present, else part_no
 *  (same convention as the converters). */
function partKeyOf(item: PickingItemDetail): string {
  return str(item.wclItemNo) || item.partNo;
}

function orderValues(order: PickingOrderDetail): Record<string, string> {
  // deliveryDate is already a plain "YYYY-MM-DD" string (deliveryDateText
  // select, see db/dates.ts — picking_orders.delivery_date is stored HK
  // wall-clock) — render the parts directly.
  const deliveryDate = order.deliveryDate ? order.deliveryDate.slice(0, 10) : "";
  return {
    order_no: str(order.orderNo),
    po_no: str(order.poNo),
    customer_code: str(order.customerCode),
    ship_to: str(order.shipTo),
    org_id: order.orgId === null || order.orgId === undefined ? "" : String(order.orgId),
    sub_inventory_code: str(order.subInventoryCode),
    delivery_date: deliveryDate,
  };
}

function itemValues(item: PickingItemDetail | null): Record<string, string> {
  return {
    part_no: item?.partNo ?? "",
    wcl_item_no: str(item?.wclItemNo),
    brand: str(item?.brand),
  };
}

function packageValues(pkg: PickingPackageDetail | null, qty: number): Record<string, string> {
  const batch = pkg ? packageBatch(pkg) : { dateCode: "", lotCode: "", coo: "", cow: "" };
  return {
    qty: String(qty),
    date_code: batch.dateCode,
    lot_code: batch.lotCode,
    coo: batch.coo,
    cow: batch.cow,
    shipping_box_id: str(pkg?.shippingBoxId),
    package_id: pkg?.id ?? "",
  };
}

function mergeValues(...parts: Record<string, string>[]): Record<string, string> {
  return Object.assign({}, ...parts);
}

/** Reel (aggregate scan-record) entries in one box: pack-scan credited qty,
 *  else the package's own qty (same membership rule as the converters). */
function reelEntriesInBox(
  order: PickingOrderDetail,
  entries: { pkg: PickingPackageDetail; item: PickingItemDetail }[],
  boxId: string
): { pkg: PickingPackageDetail; item: PickingItemDetail; qty: number }[] {
  const itemBound = new Set(order.items.flatMap((i) => i.packages.map((p) => p.id)));
  const scansInBox = (order.packScans ?? []).filter((s) => s.shippingBoxId === boxId);
  return entries
    .filter(
      (e) =>
        !itemBound.has(e.pkg.id) &&
        (scansInBox.some((s) => s.packageId === e.pkg.id) ||
          (e.pkg.shippingBoxId === boxId && !scansInBox.some((s) => s.packageId === e.pkg.id)))
    )
    .map((e) => ({
      pkg: e.pkg,
      item: e.item,
      qty: scansInBox.filter((s) => s.packageId === e.pkg.id).reduce((sum, s) => sum + s.qty, 0) || e.pkg.qty,
    }));
}

/** Rows for one rendered batch, with engine-appended page/total/show_tail_box
 *  for names the mapping did NOT explicitly set (never clobber an admin's
 *  own mapping of those names). */
function finalizeRows(
  rows: { shippingBoxId: string | null; packageId: string | null; params: Record<string, unknown> }[],
  printParams: Record<string, string>
): LabelPrintParamRow[] {
  const total = rows.length;
  return rows.map((row, i) => ({
    ...row,
    params: {
      ...row.params,
      ...(!("page" in printParams) && { page: String(i + 1) }),
      ...(!("total" in printParams) && { total: String(total) }),
      ...(!("show_tail_box" in printParams) && { show_tail_box: true }),
    },
  }));
}

/** Build the mapped rows for a rule that carries a valid `print_params`
 *  mapping. Overrides (per part key) win over the parts master for MOQ/MPQ;
 *  `chunkBy: "moq"` / `chunkBy: "mpq"` switch item rows to cross-package
 *  MOQ / MPQ chunking (one label per full chunk, attached to the package
 *  completing its chunk, remainder prints none; spec 2026-12-04). */
/** Reserved mapping key carrying the rule's default chunk mode ("moq" or
 *  "mpq"; the migration of the gd-rfdl-01 converter wrote "moq" to match
 *  the converter's always-chunk behavior, later switched to "mpq" by the
 *  2026-12-04 最小包裝 decision). The operator can still flip the toggle
 *  off per print run — D3; the PDA sends chunkBy:"plain" for OFF so the
 *  explicit off beats the rule's stored default (absent = legacy default). */
const RESERVED_CHUNK_KEY = "chunkBy";

/** Reserved mapping key a rule uses to declare its ROW-CHUNKING mode for
 *  the Custom Print Label engine (owner 2026-12-23): "mpq" = per-part MPQ
 *  chunking (inner-box default), "box" = box grouping over the CSV
 *  物品序列 column (outer-box). NOT a printable param — stripped from the
 *  rendered rows in both the custom engine and the picking engine, and
 *  shape-checked at save time by validatePrintParams. */
export const RESERVED_CHUNK_MODE_KEY = "chunkMode";

/** seq_counters keys referenced by a mapping's `[seq(counter:<key>)]`
 *  tokens (the optional zero-pad arg is render-only and not needed here).
 *  Tokenize errors bubble up — the same uncaught syntax failure the render
 *  loop would raise. Exported for the custom-label CSV engine (same counter
 *  infra, owner 2026-12-23). */
export function collectSeqCounterKeys(printParams: Record<string, string>): Set<string> {
  const keys = new Set<string>();
  for (const expr of Object.values(printParams)) {
    for (const token of tokenizeExpression(expr)) {
      if (typeof token === "string" || token.field !== "seq") continue;
      const scope = token.args[0]?.value ?? "";
      if (scope.startsWith(SEQ_COUNTER_PREFIX)) {
        keys.add(scope.slice(SEQ_COUNTER_PREFIX.length));
      }
    }
  }
  return keys;
}

export async function buildMappedLabelPrintParams(
  ctx: LabelPrintContext,
  opts: { chunkBy?: string | null; overrides?: MappedPrintOverride[] } = {}
): Promise<LabelPrintParamRow[]> {
  const { db, order } = ctx;
  const rawParams = ctx.match.printParams as Record<string, string> | null | undefined;
  if (!rawParams || typeof rawParams !== "object") {
    throw new HTTPException(400, { message: "print_params_required" });
  }
  // Reserved key: default chunk mode when the request doesn't send one; not
  // a printable param (stripped from the rendered rows). "moq" and "mpq"
  // both aggregate across packages (one label per full MOQ / MPQ).
  const chunkDefault =
    rawParams[RESERVED_CHUNK_KEY] === "moq" || rawParams[RESERVED_CHUNK_KEY] === "mpq"
      ? (rawParams[RESERVED_CHUNK_KEY] as "moq" | "mpq")
      : null;
  const printParams: Record<string, string> = { ...rawParams };
  delete printParams[RESERVED_CHUNK_KEY];
  // Custom-label reserved key — unknown to the picking engine; never let it
  // leak into the rendered params (owner 2026-12-23 per-side chunking).
  delete printParams[RESERVED_CHUNK_MODE_KEY];
  // Reserved config key: virtual-field lookups against label_mapping rows
  // (owner 2026-12-08). Resolved into row values after the contexts build.
  const lookups = parseLabelLookups(rawParams);
  delete printParams[RESERVED_LOOKUPS_KEY];
  // Persistent counter scan ([seq(counter:<key>),pad)]): collect every
  // referenced seq_counters key up-front so a run that cannot issue counter
  // blocks (a tx-scoped db handle) fails fast with a clean 400 instead of
  // crashing mid-build; rules without counter scopes are untouched.
  const counterKeys = collectSeqCounterKeys(printParams);
  if (counterKeys.size > 0 && typeof (db as AppDb).transaction !== "function") {
    throw new HTTPException(400, {
      message: "print_params_invalid: [seq(counter:…)] needs a database-backed print run",
    });
  }
  // "plain" = the PDA chunk toggle is explicitly OFF (spec 2026-12-04: OFF
  // prints one label per package) — it beats the rule's stored chunkBy
  // default; absent/null keeps the legacy stored default.
  const effectiveChunkBy = opts.chunkBy === "plain"
    ? null
    : opts.chunkBy || chunkDefault;
  const entries = await printablePackages(db, order);
  const keys = entries.map((e) => partKeyOf(e.item));
  const enrichment = await enrichPartContexts(db, order, keys);

  // Drawing no is per package (inventory-lot source), not per part key.
  // Drawing no lookup keyed from ALL printable entries — item-bound packages
  // live under order.items, reel (aggregate scan-record) packages don't; both
  // are unified in `entries`.
  const lotIds = [
    ...new Set(
      entries
        .filter((e) => e.pkg.sourceType === "inventory_lot")
        .map((e) => e.pkg.sourceId)
    ),
  ];
  const lotRows = lotIds.length
    ? await queryAll<{ id: string; drawingNo: string | null }>(
        db,
        sql`SELECT id, drawing_no AS "drawingNo" FROM inventory_lots WHERE id IN (${sql.join(lotIds.map((id) => sql`${id}`), sql`, `)})`
      )
    : [];
  const drawingByLotId = new Map(lotRows.map((r) => [r.id, r.drawingNo ?? ""]));
  const drawingNoOf = (pkg: PickingPackageDetail | null | undefined): string =>
    pkg?.sourceType === "inventory_lot" ? (drawingByLotId.get(pkg.sourceId) ?? "") : "";

  const overridesByKey = new Map(
    (opts.overrides ?? []).filter((o) => o && o.partKey).map((o) => [o.partKey, o])
  );
  const resolvedMoqOf = (key: string): number | null => {
    const override = overridesByKey.get(key)?.moq;
    if (override !== undefined && override !== null) return override;
    return enrichment.byKey.get(key)?.moq ?? null;
  };
  const resolvedMpqOf = (key: string): number | null => {
    const override = overridesByKey.get(key)?.mpq;
    if (override !== undefined && override !== null) return override;
    return enrichment.byKey.get(key)?.mpq ?? null;
  };

  const base: Record<string, string> = {
    ...orderValues(order),
    print_date: new Date().toISOString().slice(0, 10),
    moq: "",
    mpq: "",
    drawing_no: "",
    cus_item_no: "",
  };

  const rowContexts: {
    values: Record<string, string>;
    exactDate?: string | null;
    shippingBoxId: string | null;
    packageId: string | null;
  }[] = [];

  if (ctx.match.labelType === "carton") {
    // One row per shipping box; single-part boxes expose that part's
    // identity/batch, mixed boxes leave them empty (same rule as the
    // converters). Chunking is an item-label concern — ignored for carton.
    const itemBound = new Set(order.items.flatMap((i) => i.packages.map((p) => p.id)));
    const boxIds = [...new Set(order.boxes.map((b) => b.id))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const boxId of boxIds) {
      const boxPkgs = [
        ...entries
          .filter((e) => itemBound.has(e.pkg.id))
          .flatMap((e) => {
            const scans = (order.packScans ?? []).filter(
              (s) => s.packageId === e.pkg.id && s.shippingBoxId === boxId
            );
            if (scans.length > 0) return [{ pkg: e.pkg, item: e.item, qty: scans.reduce((sum, s) => sum + s.qty, 0) }];
            if (e.pkg.shippingBoxId === boxId && !(order.packScans ?? []).some((s) => s.packageId === e.pkg.id)) {
              return [{ pkg: e.pkg, item: e.item, qty: e.pkg.qty }];
            }
            return [];
          }),
        ...reelEntriesInBox(order, entries, boxId),
      ];
      const distinctParts = new Set(boxPkgs.map(({ item }) => item.partNo));
      const single = distinctParts.size === 1 ? boxPkgs[0] : undefined;
      const totalQty = boxPkgs.reduce((sum, { qty }) => sum + qty, 0);
      const key = single ? partKeyOf(single.item) : "";
      const enriched = key ? enrichment.byKey.get(key) : undefined;
      rowContexts.push({
        shippingBoxId: boxId,
        packageId: null,
        exactDate: single?.pkg.dateCodeExact ?? null,
        values: mergeValues(
          base,
          itemValues(single?.item ?? null),
          packageValues(single?.pkg ?? null, totalQty),
          {
            moq: key ? str(resolvedMoqOf(key)) : "",
            mpq: key ? str(resolvedMpqOf(key)) : "",
            drawing_no: single ? drawingNoOf(single.pkg) : "",
            cus_item_no: key ? (enriched?.cusItemNo ?? "") : "",
          }
        ),
      });
    }
  } else {
    // Item / item_box rows.
    const groups = new Map<string, { pkg: PickingPackageDetail; item: PickingItemDetail }[]>();
    for (const entry of entries) {
      const key = partKeyOf(entry.item);
      const members = groups.get(key);
      if (members) members.push(entry);
      else groups.set(key, [entry]);
    }
    for (const [key, members] of groups) {
      const enriched = enrichment.byKey.get(key);
      if (effectiveChunkBy === "moq" || effectiveChunkBy === "mpq") {
        // Cross-package chunking: one label per full MOQ ("moq") or MPQ
        // ("mpq", spec 2026-12-04) the order covers, attached to the
        // package completing its chunk; the remainder prints none. No
        // usable chunk size → nothing prints for this part (same
        // convention as the custom-label CSV and gd-rfdl-01; the PDA
        // hints and the operator can supply an override at print time).
        const chunkSize = effectiveChunkBy === "moq" ? resolvedMoqOf(key) : resolvedMpqOf(key);
        if (!chunkSize || chunkSize <= 0) continue;
        let accumulated = 0;
        for (const { pkg, item } of members) {
          accumulated += pkg.qty;
          while (accumulated >= chunkSize) {
            accumulated -= chunkSize;
            rowContexts.push({
              shippingBoxId: null,
              packageId: pkg.id,
              exactDate: pkg.dateCodeExact,
              values: mergeValues(base, itemValues(item), packageValues(pkg, chunkSize), {
                moq: effectiveChunkBy === "moq" ? String(chunkSize) : str(resolvedMoqOf(key)),
                mpq: effectiveChunkBy === "mpq" ? String(chunkSize) : str(resolvedMpqOf(key)),
                drawing_no: drawingNoOf(pkg),
                cus_item_no: enriched?.cusItemNo ?? "",
              }),
            });
          }
        }
      } else {
        for (const { pkg, item } of members) {
          rowContexts.push({
            shippingBoxId: null,
            packageId: pkg.id,
            exactDate: pkg.dateCodeExact,
            values: mergeValues(base, itemValues(item), packageValues(pkg, pkg.qty), {
              moq: str(resolvedMoqOf(key)),
              mpq: str(resolvedMpqOf(key)),
              drawing_no: drawingNoOf(pkg),
              cus_item_no: enriched?.cusItemNo ?? "",
            }),
          });
        }
      }
    }
  }

  // Virtual lookup fields (print_params `lookups` block): one batched load
  // per referenced table, then a per-row join. The key comes from the
  // table's declared key_fields (composite = values joined with "|") unless
  // the entry overrides with an explicit single `from`. Missing table /
  // key / sub-field renders blank (cus_item_no convention — never block a
  // run over one gap).
  //
  // Direct form: a param whose whole expression is "@table" (scalar value)
  // or "@table.field" (one entry of an object value, owner 2026-12-21)
  // resolves from that table the same way (key from its key_fields) —
  // stored under a private key and emitted verbatim in the render loop.
  const directParams = new Map<string, { table: string; field: string | null }>(); // param → table[.field]
  // Inline lookup tokens ([@table] / [@table.field], owner 2026-12-25):
  // collected from EVERY param expression, keyed by their canonical
  // "@table[.field]" string; resolved per row into "@inline:<key>" values
  // that renderExpression reads back.
  const inlineLookups = new Map<string, { table: string; field: string | null }>();
  for (const expr of Object.values(printParams)) {
    for (const token of tokenizeExpression(expr)) {
      if (typeof token === "string" || !token.lookup) continue;
      const key = token.lookup.field
        ? `@${token.lookup.table}.${token.lookup.field}`
        : `@${token.lookup.table}`;
      if (!inlineLookups.has(key)) inlineLookups.set(key, token.lookup);
    }
  }
  // Warn-once per table when a .field param hits a scalar table value —
  // the value renders blank (never block the run) but the admin must fix
  // the table (value_fields + object content) for the form to work.
  const scalarFieldWarned = new Set<string>();
  for (const [param, expr] of Object.entries(printParams)) {
    const m = DIRECT_LOOKUP_RE.exec(expr.trim());
    if (m) directParams.set(param, { table: m[1], field: m[2] ?? null });
  }
  if (lookups || directParams.size > 0 || inlineLookups.size > 0) {
    const tables = await loadLabelMappingContents(
      db,
      [
        ...Object.values(lookups ?? {}).map((l) => l.table),
        ...[...directParams.values()].map((d) => d.table),
        ...[...inlineLookups.values()].map((d) => d.table),
      ]
    );
    const keyOf = (def: LabelLookupDef, values: Record<string, string>): string => {
      if (def.from) return values[def.from] ?? "";
      const keyFields = tables.get(def.table)?.keyFields;
      if (!keyFields || keyFields.length === 0) return "";
      return keyFields.map((f) => values[f] ?? "").join("|");
    };
    for (const rc of rowContexts) {
      for (const [virtual, def] of Object.entries(lookups ?? {})) {
        rc.values[virtual] = resolveLabelLookup(
          tables.get(def.table)?.content,
          keyOf(def, rc.values),
          def.field
        );
      }
      for (const [param, direct] of directParams) {
        const t = tables.get(direct.table);
        const key = t?.keyFields?.length ? t.keyFields.map((f) => rc.values[f] ?? "").join("|") : "";
        const raw = t?.content?.[key];
        let value: string;
        if (direct.field !== null) {
          // "@table.field": only object-shaped values carry entries (a
          // declared value_fields table). A scalar value — or a missing
          // key / entry — renders BLANK (same never-block convention);
          // a scalar hit warns once per table.
          if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
            const sub = (raw as Record<string, unknown>)[direct.field];
            value = sub === undefined || sub === null ? "" : String(sub);
          } else {
            if (raw !== undefined && raw !== null && !scalarFieldWarned.has(direct.table)) {
              scalarFieldWarned.add(direct.table);
              console.warn(
                `[labelPrintMapping] param "${param}" uses "@${direct.table}.${direct.field}" but the table's value is scalar — declare value_fields and store flat-object content before the .field form works; rendering blank.`
              );
            }
            value = "";
          }
        } else {
          // Bare "@table": scalar values only (an object value has no
          // single string shape — pick an entry via the lookups block or
          // the new .field form instead).
          value = raw === undefined || raw === null || typeof raw === "object" ? "" : String(raw);
        }
        rc.values[`@direct:${param}`] = value;
      }
      for (const [key, inline] of inlineLookups) {
        // Same scalar/object semantics as the standalone direct form.
        const t = tables.get(inline.table);
        const raw = t?.content?.[t.keyFields?.length ? t.keyFields.map((f) => rc.values[f] ?? "").join("|") : ""];
        let value: string;
        if (inline.field !== null) {
          if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
            const sub = (raw as Record<string, unknown>)[inline.field];
            value = sub === undefined || sub === null ? "" : String(sub);
          } else {
            if (raw !== undefined && raw !== null && !scalarFieldWarned.has(inline.table)) {
              scalarFieldWarned.add(inline.table);
              console.warn(
                `[labelPrintMapping] param uses "[@${inline.table}.${inline.field}]" but the table's value is scalar — declare value_fields and store flat-object content before the .field form works; rendering blank.`
              );
            }
            value = "";
          }
        } else {
          value = raw === undefined || raw === null || typeof raw === "object" ? "" : String(raw);
        }
        rc.values[`@inline:${key}`] = value;
      }
    }
  }

  // Render + engine counters: seq(run) advances per row; seq(package_id) /
  // seq(box_id) advance per row within that package / box. Engine fields
  // (page/total/show_tail_box) are appended by finalizeRows only when the
  // mapping does NOT name them; when an expression DOES reference one, the
  // render must resolve it from row values — preload the same engine
  // semantics (1-based row index / row count) or the field validation
  // rejects every row with 400 print_params_unknown_field (owner report
  // 2026-12-15).
  const engineCounterFields = new Set(["page", "total", "show_tail_box"]);
  const referencedEngineFields = new Set<string>();
  for (const [param, expr] of Object.entries(printParams)) {
    if (directParams.has(param)) continue;
    for (const token of tokenizeExpression(expr)) {
      if (typeof token === "string") continue;
      if (engineCounterFields.has(token.field)) referencedEngineFields.add(token.field);
      for (const a of token.args) {
        if (!a.literal && engineCounterFields.has(a.value)) referencedEngineFields.add(a.value);
      }
    }
  }
  let runCounter = 0;
  const pkgCounters = new Map<string, number>();
  const boxCounters = new Map<string, number>();
  // Persistent counters: the row count is final here — reserve ONE
  // contiguous block per referenced key for the whole run (atomic gap-free
  // via nextSeqValues; lazy daily/weekly/monthly reset happens inside).
  // Row i of the render loop draws block.start + i — precomputed per row so
  // two params referencing the same key print the SAME serial (the pad is
  // per-token formatting). The counter never wraps: values past the pad
  // width print at full width (e.g. 4 digits after 999 with pad 3).
  const counterRowNumbers = new Map<string, number[]>();
  if (counterKeys.size > 0 && rowContexts.length > 0) {
    for (const key of counterKeys) {
      const block = await nextSeqValues(db as AppDb, key, rowContexts.length);
      counterRowNumbers.set(key, Array.from({ length: block.count }, (_, i) => block.start + i));
    }
  }
  const rows: { shippingBoxId: string | null; packageId: string | null; params: Record<string, unknown> }[] = [];
  for (const rc of rowContexts) {
    runCounter += 1;
    if (rc.packageId) pkgCounters.set(rc.packageId, (pkgCounters.get(rc.packageId) ?? 0) + 1);
    if (rc.shippingBoxId) boxCounters.set(rc.shippingBoxId, (boxCounters.get(rc.shippingBoxId) ?? 0) + 1);
    const seq = (scope: string, padArg?: string): string => {
      if (scope === "run") return String(runCounter);
      if (scope === "package_id") return String(rc.packageId ? (pkgCounters.get(rc.packageId) ?? 0) : runCounter);
      if (scope.startsWith(SEQ_COUNTER_PREFIX)) {
        const nums = counterRowNumbers.get(scope.slice(SEQ_COUNTER_PREFIX.length));
        if (!nums) throw new HTTPException(400, { message: `print_params_unknown_seq_counter: ${scope.slice(SEQ_COUNTER_PREFIX.length)}` });
        const n = nums[runCounter - 1] ?? 0;
        const pad = padArg ? Number(padArg) : 0;
        return pad > 0 ? String(n).padStart(pad, "0") : String(n);
      }
      return String(rc.shippingBoxId ? (boxCounters.get(rc.shippingBoxId) ?? 0) : runCounter);
    };
    if (referencedEngineFields.has("page") && !("page" in rc.values)) rc.values.page = String(runCounter);
    if (referencedEngineFields.has("total") && !("total" in rc.values)) rc.values.total = String(rowContexts.length);
    if (referencedEngineFields.has("show_tail_box") && !("show_tail_box" in rc.values)) {
      rc.values.show_tail_box = "true";
    }
    const params: Record<string, unknown> = {};
    for (const [param, expr] of Object.entries(printParams)) {
      if (directParams.has(param)) {
        params[param] = rc.values[`@direct:${param}`] ?? "";
        continue;
      }
      params[param] = renderExpression(expr, { values: rc.values, exactDate: rc.exactDate }, seq);
    }
    rows.push({ shippingBoxId: rc.shippingBoxId, packageId: rc.packageId, params });
  }
  return finalizeRows(rows, printParams);
}

// ---------------------------------------------------------------------------
// PDA print-page summary (GET /picking-orders/:id/label-print-preview):
// per-part qty / resolved MOQ / MPQ / label counts under both chunk modes.
// ---------------------------------------------------------------------------

export interface MappedPartSummary {
  partKey: string;
  partNo: string;
  wclItemNo: string;
  brand: string;
  packageCount: number;
  qty: number;
  moq: number | null;
  mpq: number | null;
  /** Label counts: plain (one per package), chunked by MOQ and by MPQ
   *  (one per full MOQ / MPQ). */
  plainCount: number;
  chunkedCount: number;
  chunkedMpqCount: number;
}

/** Part-level summary of a mapped rule against one order — the data the PDA
 *  print page shows for review/edit. MOQ/MPQ here are the master-resolved
 *  values (no overrides — the page's edits are computed client-side and sent
 *  at print time; the server re-validates). */
export async function summarizeMappedRule(
  db: DbOrTx,
  input: {
    orderId: string;
    scope?: UserScopeEntry[] | null;
    username?: string;
  },
  printParams: unknown
): Promise<{ parts: MappedPartSummary[] }> {
  const validation = validatePrintParams(printParams);
  if (!validation.ok) {
    throw new HTTPException(400, { message: `print_params_invalid: ${validation.errors.join("; ")}` });
  }
  const order = await getPickingOrderDetail(db, input.orderId, input.scope, input.username);
  const entries = await printablePackages(db, order);
  const keys = entries.map((e) => partKeyOf(e.item));
  const enrichment = await enrichPartContexts(db, order, keys);

  const groups = new Map<string, MappedPartSummary>();
  for (const entry of entries) {
    const key = partKeyOf(entry.item);
    let group = groups.get(key);
    if (!group) {
      const enriched = enrichment.byKey.get(key);
      group = {
        partKey: key,
        partNo: entry.item.partNo,
        wclItemNo: str(entry.item.wclItemNo),
        brand: str(entry.item.brand),
        packageCount: 0,
        qty: 0,
        moq: enriched?.moq ?? null,
        mpq: enriched?.mpq ?? null,
        plainCount: 0,
        chunkedCount: 0,
        chunkedMpqCount: 0,
      };
      groups.set(key, group);
    }
    group.packageCount += 1;
    group.plainCount += 1;
    group.qty += entry.pkg.qty;
  }
  for (const group of groups.values()) {
    group.chunkedCount = group.moq && group.moq > 0 ? Math.floor(group.qty / group.moq) : 0;
    group.chunkedMpqCount = group.mpq && group.mpq > 0 ? Math.floor(group.qty / group.mpq) : 0;
  }
  return { parts: [...groups.values()] };
}

/** Shape guard used by the dispatch: a mapping that is present must be a
 *  non-empty object of strings. */
export function isUsablePrintParams(printParams: unknown): printParams is Record<string, string> {
  return (
    typeof printParams === "object" &&
    printParams !== null &&
    !Array.isArray(printParams) &&
    Object.keys(printParams).length > 0 &&
    Object.values(printParams).every((v) => typeof v === "string")
  );
}
