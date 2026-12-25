// Verify template derivation from a print_params QR expression (spec
// 2026-12-06-verify-template-derive-from-qr-param-design.md).
//
// A rule's verify_config may carry a derive shape ({source:"derive",
// qrParam}) instead of a hand-typed template: the verify template derives
// at RESOLVE TIME from the designated param's expression — never stored
// (a stored snapshot drifts from the mapping; the 2026-12-02 full-reprint
// convention covers the semantics of mapping edits). This module is the
// pure engine: expression → {template, fields}, and the draft validator
// the admin editor + save path use (a derived template passes the SAME
// checks as a hand-typed one). Field roles are auto-matched by name —
// fieldRoles overrides were removed 2026-12-07.
//
// Pure module — no DB (imports labelPrintMapping for the expression
// tokenizer only).

import { tokenizeExpression } from "./labelPrintMapping.js";
import {
  MAX_CODE_TYPE_LENGTH,
  VERIFY_ROLES,
  isDeriveVerifyConfig,
  validateVerifyConfig,
  type VerifyConfig,
  type VerifyField,
  type Validation,
} from "./labelVerify.js";

import { isDatePatternTransform, parseDatePatternWithOffset } from "./labelDatePattern.js";

/** Expression transform → verify inline format specifier. Both grammars
 *  validate the same value shapes, so the names carry over directly
 *  (labelVerify FORMAT_PATTERNS vs labelPrintMapping TRANSFORMS). Generic
 *  date patterns ([field(yyyy/mm/dd)] …) mirror to themselves — the verify
 *  grammar recognises them by shape (labelDatePattern.ts). */
export const TRANSFORM_TO_FORMAT: Record<string, string> = {
  yymmdd: "yymmdd",
  yyyymmdd: "yyyymmdd",
  slashDate: "slashDate",
  upper: "upper",
  // YYWW week-code render (owner 2026-12-23) — the verify FORMAT_PATTERNS
  // yyww entry + dateCodeCompareKey already cover the shape and compare.
  yyww: "yyww",
};

export interface DerivedVerifyTemplate {
  template: string;
  fields: VerifyField[];
}

export type DeriveResult = { ok: true; derived: DerivedVerifyTemplate } | { ok: false; error: string };

/** Derive the verify template from one flat mapping expression. Literals
 *  stay anchors; `[field]` / `[field(transform)]` map to `[key]` /
 *  `[key(format)]`; an untransformed `[date_code]` auto-fills `yyww` (the
 *  render side emits a 4-digit YYWW-shaped code through
 *  toWeekConventionDateCode — the iso convention passes through, the sunday
 *  convention renumbers, neither changes the shape). Non-invertible
 *  structures (pipejoin drops empty segments; seq is a per-run engine
 *  counter), duplicated fields and pure-literal expressions are REJECTED —
 *  the admin switches that rule to a manual template (never a silent
 *  wrong parse). */
export function deriveVerifyTemplateFromExpression(expr: string): DeriveResult {
  let tokens: ReturnType<typeof tokenizeExpression>;
  try {
    tokens = tokenizeExpression(expr);
  } catch (e) {
    return { ok: false, error: `expression: ${(e as Error).message}` };
  }
  const templateParts: string[] = [];
  const fields: VerifyField[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    if (typeof token === "string") {
      templateParts.push(token);
      continue;
    }
    const { field, transform } = token;
    if (token.lookup) {
      return {
        ok: false,
        error: "[@table.field] inline lookup is not derivable — a label_mapping value has no verify format; switch this rule to a manual template",
      };
    }
    if (field === "pipejoin") {
      return {
        ok: false,
        error: "[pipejoin(...)] is not derivable — empty segments are dropped at render; switch this rule to a manual template",
      };
    }
    if (field === "seq") {
      return {
        ok: false,
        error: "[seq(...)] is not derivable — engine counters have no stable expected value; switch this rule to a manual template",
      };
    }
    if (field === "slice") {
      return {
        ok: false,
        error: "[slice(...)] is not derivable — a substring cut has no inverse a template parse could restore; switch this rule to a manual template",
      };
    }
    if (seen.has(field)) {
      return { ok: false, error: `field [${field}] appears twice — template field keys must be unique` };
    }
    seen.add(field);
    let format: string | null = null;
    if (transform) {
      // Named transforms map through TRANSFORM_TO_FORMAT; a generic date
      // pattern (yyyy/mm/dd …) is its own verify format — the verify grammar
      // compiles the same digit-class regex (labelDatePattern.ts). A date
      // pattern with an integer day offset carries the offset into the
      // format specifier ("yyyymmdd,364") so the verify side un-shifts the
      // scanned value back to the underlying date before compare.
      const shifted = parseDatePatternWithOffset(transform);
      if (shifted) {
        format = `${shifted.pattern},${shifted.offset}`;
      } else {
        format = TRANSFORM_TO_FORMAT[transform] ?? (isDatePatternTransform(transform) ? transform : null);
      }
      if (!format) {
        return {
          ok: false,
          error: `transform "${transform}" has no verify format; switch this rule to a manual template`,
        };
      }
    } else if (field === "date_code") {
      format = "yyww";
    }
    templateParts.push(format ? `[${field}(${format})]` : `[${field}]`);
    // Builtin roles auto-match by name (part_no/wcl_item_no/cus_item_no/
    // qty/coo/date_code/lot_code); everything else derives as custom —
    // parsed + displayed, never compared (no overrides; to change a role,
    // switch the rule to a manual template).
    fields.push((VERIFY_ROLES as readonly string[]).includes(field) ? { key: field } : { key: field, role: "custom" });
  }
  if (fields.length === 0) {
    return { ok: false, error: "expression has no [field] tokens — nothing to parse" };
  }
  return { ok: true, derived: { template: templateParts.join(""), fields } };
}

/** The effective manual-shape VerifyConfig a derive-mode rule resolves to
 *  (derived template + fields with role overrides + the admin's code
 *  field/type). Null when the derivation or the resulting template fails
 *  validation — the caller degrades (next matched rule / legacy raw
 *  match), never blocks the scan. */
export function effectiveDeriveConfig(
  config: VerifyConfig,
  printParams: Record<string, string> | null | undefined
): { config: VerifyConfig; template: string } | { error: string } {
  const expr = printParams?.[config.qrParam!.trim()];
  if (typeof expr !== "string" || expr.trim() === "") {
    return { error: `print param "${config.qrParam}" is missing from print_params` };
  }
  const derived = deriveVerifyTemplateFromExpression(expr);
  if (!derived.ok) return { error: derived.error };
  const effective: VerifyConfig = {
    fields: derived.derived.fields,
    template: derived.derived.template,
    codeField: config.codeField ?? null,
    codeType: config.codeType ?? null,
  };
  const validation = validateVerifyConfig(effective);
  if (!validation.ok) return { error: validation.errors.join("; ") };
  return { config: effective, template: derived.derived.template };
}

// ---------------------------------------------------------------------------
// Draft validation — the admin editor + save path (both shapes).
// ---------------------------------------------------------------------------

/** Validate a DRAFT verify_config: manual shape → the standard validator;
 *  derive shape → shape checks plus, when the draft print_params are
 *  supplied (the editor always sends them — mapping edits may be unsaved),
 *  a full derivation + the same template validation a hand-typed template
 *  must pass. Returns the derived template for the editor's read-only
 *  preview. */
export function validateVerifyConfigDraft(
  config: unknown,
  printParams?: unknown
): Validation & { derivedTemplate?: string } {
  if (config === null || config === undefined) return { ok: true, errors: [] };
  if (typeof config !== "object" || Array.isArray(config)) {
    return { ok: false, errors: ["verify_config must be an object"] };
  }
  const c = config as VerifyConfig;
  if (!isDeriveVerifyConfig(c)) return validateVerifyConfig(config);

  const errors: string[] = [];
  const qrParam = c.qrParam!.trim();
  if (typeof c.qrParam !== "string" || qrParam === "") {
    errors.push("qrParam: a non-empty param name is required");
  }
  const legacyFieldRoles = (c as { fieldRoles?: unknown }).fieldRoles;
  if (legacyFieldRoles !== null && legacyFieldRoles !== undefined) {
    // Removed 2026-12-07: no legacy rows carry fieldRoles (verified across
    // HK/SZ/SH) — any occurrence is an unknown key, never silently dropped.
    errors.push("fieldRoles: unknown key — role overrides were removed (2026-12-07); switch this rule to a manual template to change roles");
  }
  if (c.codeType != null && typeof c.codeType !== "string") errors.push("codeType: must be a string");
  if (typeof c.codeType === "string" && c.codeType.length > MAX_CODE_TYPE_LENGTH) {
    errors.push(`codeType: must be at most ${MAX_CODE_TYPE_LENGTH} characters`);
  }
  if (errors.length > 0) return { ok: false, errors };

  if (printParams === undefined || printParams === null) {
    // Shape-only (engine callers without a mapping context); the save path
    // always passes printParams.
    return { ok: true, errors: [] };
  }
  if (typeof printParams !== "object" || printParams === null || Array.isArray(printParams)) {
    return { ok: false, errors: ["printParams: must be an object of param name → expression string"] };
  }
  const expr = (printParams as Record<string, unknown>)[qrParam];
  if (typeof expr !== "string" || expr.trim() === "") {
    return { ok: false, errors: [`qrParam: "${qrParam}" is missing from print_params`] };
  }
  const derived = deriveVerifyTemplateFromExpression(expr);
  if (!derived.ok) return { ok: false, errors: [derived.error] };
  const effective: VerifyConfig = {
    fields: derived.derived.fields,
    template: derived.derived.template,
    codeField: c.codeField ?? null,
    codeType: c.codeType ?? null,
  };
  const validation = validateVerifyConfig(effective);
  if (!validation.ok) return { ...validation, derivedTemplate: derived.derived.template };
  return { ok: true, errors: [], derivedTemplate: derived.derived.template };
}
