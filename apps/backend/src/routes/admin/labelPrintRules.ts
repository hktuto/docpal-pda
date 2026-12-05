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
  parseLabelWithTemplate,
  tokenizeVerifyTemplate,
  validateVerifyConfig,
} from "../../db/labelVerify.js";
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
 *  a typo must never save). */
export function normalizePrintParams(body: Record<string, unknown>): Record<string, string> | null {
  const raw = body.printParams;
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new HTTPException(400, { message: "print_params must be an object of param name → expression string" });
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  const cleaned: Record<string, string> = {};
  for (const [param, expr] of entries) {
    if (typeof expr !== "string") {
      throw new HTTPException(400, { message: `print_params.${param}: expression must be a string` });
    }
    if (expr.trim() !== "") cleaned[param] = expr;
  }
  const validation = validatePrintParams(cleaned);
  if (!validation.ok) {
    throw new HTTPException(400, { message: `print_params_invalid: ${validation.errors.join("; ")}` });
  }
  return Object.keys(cleaned).length > 0 ? cleaned : null;
}

/** CRUD create/update hook for verify_config (spec 2026-12-04-label-verify-
 *  template-decode): absent/empty → NULL (legacy raw-match fallback);
 *  present → validated (400 with the error list — a broken template must
 *  never save; the sample trial parse is the admin editor's gate). */
export function normalizeVerifyConfig(body: Record<string, unknown>): unknown {
  const raw = body.verifyConfig;
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new HTTPException(400, { message: "verify_config must be an object" });
  }
  const validation = validateVerifyConfig(raw);
  if (!validation.ok) {
    throw new HTTPException(400, { message: `verify_config_invalid: ${validation.errors.join("; ")}` });
  }
  return raw;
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
adminLabelPrintRulesRoute.post("/validate-params", async (c) => {
  const body = await readJson(c);
  return c.json(validatePrintParams(body.printParams));
});

// Verify template validation + the「貼樣本 QR 內容試 parse」preview (spec
// 2026-12-04): syntax/field/format checks always; with `sample`, the parsed
// per-field table the admin editor shows (pass = the rule is valid).
adminLabelPrintRulesRoute.post("/validate-verify", async (c) => {
  const body = await readJson(c);
  const validation = validateVerifyConfig(body.verifyConfig);
  if (!validation.ok) return c.json({ ...validation, parsed: null });
  const sample = typeof body.sample === "string" ? body.sample : "";
  if (sample.trim() === "") return c.json({ ...validation, parsed: null });
  const config = body.verifyConfig as { fields: { key: string; role?: string }[]; template: string };
  try {
    const result = parseLabelWithTemplate(tokenizeVerifyTemplate(config.template), sample);
    if (!result.ok) return c.json({ ok: false, errors: [result.error.message], parsed: null, error: result.error });
    return c.json({ ok: true, errors: [], parsed: result.parsed.values });
  } catch (e) {
    return c.json({ ok: false, errors: [(e as Error).message], parsed: null });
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
