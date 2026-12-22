import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Context } from "hono";
import { db } from "../../db.js";
import { reqConditions, optInt } from "./crud.js";
import { testLabelPrintRuleMatch, type LabelPrintRuleMatch } from "../../db/labelPrint.js";
import {
  FIELD_CATALOG,
  validatePrintParams,
  buildMappedLabelPrintParams,
} from "../../db/labelPrintMapping.js";
import {
  isDeriveVerifyConfig,
  parseLabelWithTemplate,
  tokenizeVerifyTemplate,
} from "../../db/labelVerify.js";
import { deriveVerifyTemplateFromExpression, validateVerifyConfigDraft } from "../../db/labelVerifyDerive.js";
import { getPickingOrderDetail } from "../../db/picking.js";

// ---------------------------------------------------------------------------
// Label print rules extras alongside the generic CRUD router (mounted at the
// same /label-print-rules prefix): POST /test-match evaluates draft rule
// conditions against picking_orders for the edit-page match preview (spec
// 2026-09-16-label-print-rules-design). Mapping endpoints (spec
// 2026-12-02-label-print-field-mapping): field catalog for the editor's
// picker, save-time expression validation, and rendered-rows preview
// (data layer; the image layer is POST /print/preview → upstream
// render/preview).
// ---------------------------------------------------------------------------

export const adminLabelPrintRulesRoute = new Hono();

/** CRUD create/update hook: absent → NULL (code-converter fallback); present
 *  → validated + normalized mapping (throws 400 with the error list — D7,
 *  a typo must never save). Rules for the Custom Print Label upload flow
 *  (labelType custom_inner / custom_outer) may reference the uploaded file's
 *  CSV column headers directly — unknown non-catalog fields are allowed for
 *  those types and validated against the real upload header at generate
 *  time (no catalog can enumerate a file that does not exist yet). */
export function normalizePrintParams(body: Record<string, unknown>): Record<string, string> | null {
  const raw = body.printParams;
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new HTTPException(400, { message: "print_params must be an object of param name → expression string" });
  }
  const labelType = typeof body.labelType === "string" ? body.labelType : "";
  const allowCsvFields = labelType === "custom_inner" || labelType === "custom_outer";
  const entries = Object.entries(raw as Record<string, unknown>);
  const cleaned: Record<string, string> = {};
  let lookups: unknown;
  let hasLookups = false;
  for (const [param, expr] of entries) {
    // Reserved config key: virtual-field lookup definitions (object, not an
    // expression string) — validated by validatePrintParams below.
    if (param === "lookups") {
      lookups = expr;
      hasLookups = expr !== undefined && expr !== null;
      continue;
    }
    if (typeof expr !== "string") {
      throw new HTTPException(400, { message: `print_params.${param}: expression must be a string` });
    }
    if (expr.trim() !== "") cleaned[param] = expr;
  }
  const validation = allowCsvFields
    ? validatePrintParams(hasLookups ? { ...cleaned, lookups } : cleaned, { allowAnyField: true })
    : validatePrintParams(hasLookups ? { ...cleaned, lookups } : cleaned);
  if (!validation.ok) {
    throw new HTTPException(400, { message: `print_params_invalid: ${validation.errors.join("; ")}` });
  }
  const result: Record<string, unknown> = { ...cleaned };
  if (hasLookups) result.lookups = lookups;
  return Object.keys(result).length > 0 ? (result as Record<string, string>) : null;
}

/** CRUD create/update hook for verify_config (spec 2026-12-04-label-verify-
 *  template-decode; derive mode spec 2026-12-06): absent/empty → NULL
 *  (legacy raw-match fallback); present → validated (400 with the error
 *  list — a broken template must never save; the sample trial parse is the
 *  admin editor's gate). A derive draft validates against the request's
 *  print_params (the editor always sends both — a derive save without them
 *  is an error, not a silent shape-only pass). */
export function normalizeVerifyConfig(body: Record<string, unknown>): unknown {
  const raw = body.verifyConfig;
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new HTTPException(400, { message: "verify_config must be an object" });
  }
  if (isDeriveVerifyConfig(raw as Record<string, unknown>) && body.printParams === undefined) {
    throw new HTTPException(400, {
      message: "verify_config_invalid: a derive verify_config requires print_params in the same request",
    });
  }
  const validation = validateVerifyConfigDraft(raw, body.printParams);
  if (!validation.ok) {
    throw new HTTPException(400, { message: `verify_config_invalid: ${validation.errors.join("; ")}` });
  }
  return normalizeQrParam(normalizeCodeType(raw));
}

/** Derive mode: store the designated param trimmed. */
function normalizeQrParam(config: unknown): unknown {
  const c = config as { source?: unknown; qrParam?: unknown };
  if (c.source !== "derive" || typeof c.qrParam !== "string") return config;
  const trimmed = c.qrParam.trim();
  if (trimmed === c.qrParam) return config;
  return { ...(config as Record<string, unknown>), qrParam: trimmed };
}

/** codeType is free-form admin-entered text (2026-12: was the qr|code128
 *  enum): trim it, blank → null (stored, but inert — the PDA prompt falls
 *  back to the generic label scan prompt for anything but "qr"). */
function normalizeCodeType(config: unknown): unknown {
  const c = config as { codeType?: unknown };
  if (typeof c.codeType !== "string") return config;
  const trimmed = c.codeType.trim();
  if (trimmed === c.codeType && trimmed !== "") return config;
  return { ...c, codeType: trimmed === "" ? null : trimmed };
}

async function readJson(c: Context): Promise<Record<string, unknown>> {
  try {
    return await c.req.json<Record<string, unknown>>();
  } catch {
    throw new HTTPException(400, { message: "invalid JSON body" });
  }
}

adminLabelPrintRulesRoute.post("/test-match", async (c) => {
  const body = await readJson(c);
  const conditions = reqConditions(body, "conditions");
  const kw = body.keyword;
  if (kw !== undefined && kw !== null && typeof kw !== "string") {
    throw new HTTPException(400, { message: "keyword must be a string" });
  }
  const limit = optInt(body, "limit") ?? undefined;
  const result = await testLabelPrintRuleMatch(
    db,
    conditions,
    typeof kw === "string" ? kw : undefined,
    limit
  );
  return c.json(result);
});

// The field catalog behind the admin field picker (D7 — pick, don't type).
adminLabelPrintRulesRoute.get("/field-catalog", (c) => c.json({ fields: FIELD_CATALOG }));

// Save-time mapping validation: parse + catalog + transform checks, no order
// needed. Returns ok:false with the error list (admin shows them inline).
// Custom Print Label rule drafts (labelType custom_inner / custom_outer) may
// reference CSV column headers — unknown fields are accepted there.
adminLabelPrintRulesRoute.post("/validate-params", async (c) => {
  const body = await readJson(c);
  const labelType = typeof body.labelType === "string" ? body.labelType : "";
  const opts =
    labelType === "custom_inner" || labelType === "custom_outer"
      ? { allowAnyField: true }
      : {};
  return c.json(validatePrintParams(body.printParams, opts));
});

// Verify template validation + the「貼樣本 QR 內容試 parse」preview (spec
// 2026-12-04; derive drafts spec 2026-12-06): syntax/field/format checks
// always; with `sample`, the parsed per-field table the admin editor shows
// (pass = the rule is valid). A derive draft validates against the draft
// print_params in the body and returns the derived template (read-only
// preview) + the effective field list for the editor.
adminLabelPrintRulesRoute.post("/validate-verify", async (c) => {
  const body = await readJson(c);
  const validation = validateVerifyConfigDraft(body.verifyConfig, body.printParams);
  const derivedTemplate = (validation as { derivedTemplate?: string }).derivedTemplate ?? null;
  if (!validation.ok) return c.json({ ...validation, derivedTemplate, parsed: null });
  // Derive draft: expose the derived template (read-only preview) and the
  // derived field list with each field's auto-matched role — the editor
  // renders the fields table read-only (fieldRoles overrides were removed
  // 2026-12-07).
  let derivedFields: { key: string; role: string }[] | null = null;
  let template: string;
  let fields: { key: string; role?: string }[];
  if (isDeriveVerifyConfig(body.verifyConfig as Record<string, unknown>)) {
    if (!derivedTemplate) {
      return c.json({ ok: false, errors: ["derive: printParams required for the sample parse"], derivedTemplate: null, parsed: null });
    }
    const expr = (body.printParams as Record<string, string>)[(body.verifyConfig as { qrParam: string }).qrParam.trim()];
    const derived = deriveVerifyTemplateFromExpression(expr);
    if (!derived.ok) return c.json({ ok: false, errors: [derived.error], derivedTemplate: null, parsed: null });
    fields = derived.derived.fields;
    derivedFields = fields.map((f) => ({ key: f.key, role: f.role ?? f.key }));
    template = derivedTemplate;
  } else {
    const config = body.verifyConfig as { fields: { key: string; role?: string }[]; template: string };
    template = config.template;
    fields = config.fields;
  }
  const sample = typeof body.sample === "string" ? body.sample : "";
  if (sample.trim() === "") {
    return c.json({ ok: true, errors: [], derivedTemplate, derivedFields, parsed: null });
  }
  try {
    const result = parseLabelWithTemplate(tokenizeVerifyTemplate(template), sample);
    if (!result.ok) return c.json({ ok: false, errors: [result.error.message], derivedTemplate, parsed: null, error: result.error });
    return c.json({
      ok: true,
      errors: [],
      derivedTemplate,
      derivedFields,
      parsed: result.parsed.values,
    });
  } catch (e) {
    return c.json({ ok: false, errors: [(e as Error).message], derivedTemplate, derivedFields, parsed: null });
  }
});

// Rendered-rows preview: builds the mapped rows against a real order using a
// draft mapping + chunk mode + label type — the same engine the print run
// uses. Validation errors / unknown fields return 400 with the details so a
// typo never previews as a blank label (D7).
adminLabelPrintRulesRoute.post("/preview-params", async (c) => {
  const body = await readJson(c);
  const orderId = typeof body.orderId === "string" ? body.orderId : "";
  if (!orderId) throw new HTTPException(400, { message: "order_id_required" });
  const labelType = typeof body.labelType === "string" ? body.labelType : "item";
  const chunkBy = body.chunkBy === "moq" || body.chunkBy === "mpq" ? body.chunkBy : null;
  const validation = validatePrintParams(body.printParams);
  if (!validation.ok) {
    throw new HTTPException(400, { message: `print_params_invalid: ${validation.errors.join("; ")}` });
  }
  const match: LabelPrintRuleMatch = {
    ruleId: "preview",
    name: "preview",
    labelType,
    printTemplateId: "preview",
    labelSource: "internal",
    printParams: body.printParams ?? {},
  };
  const order = await getPickingOrderDetail(db, orderId);
  const rows = await buildMappedLabelPrintParams(
    { db, order, match },
    { chunkBy, overrides: [] }
  );
  return c.json({ rows }, 200);
});
