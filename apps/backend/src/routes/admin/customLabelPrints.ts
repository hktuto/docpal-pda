import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { and, eq } from "drizzle-orm";
import { db } from "../../db.js";
import { actorFrom } from "../../auth/middleware.js";
import { labelPrintRules } from "../../db/schema/index.js";
import {
  createCustomLabelPrint,
  deleteCustomLabelPrint,
  getCustomLabelPrint,
  listCustomLabelPrints,
  OrderAlreadyPrintedError,
  resolveCustomLabelPrint,
  updateCustomLabelRows,
  type CustomLabelPrintPayload,
} from "../../db/customLabelPrints.js";
import {
  buildCustomLabelPayload,
  isCustomLabelPayloadV2,
  lookupCustomLabelMpq,
  validateCustomLabelPrintParams,
  type CustomLabelRuleRef,
} from "../../db/customLabelEngine.js";
import { isUsablePrintParams } from "../../db/labelPrintMapping.js";

// Custom Print Label print archive (owner 2026-12-09): the admin page
// resolves a batch BEFORE reserving serials (same hash → reuse the archived
// payload; order_no overlap → 409 with the blocking record), then archives
// the built payload before the first print job. The history page reprints /
// downloads / deletes records (delete releases the order_no lock).
//
// Engine flow (owner 2026-12-23): POST /generate runs the uploaded TXT/CSV
// rows through the label_print_rules engine (picked 內箱/外箱 rule +
// per-part MPQ chunking + [seq(counter:…)] serials) and returns the payload
// v2 draft; the client then archives it via POST /. PUT /:id/rows is the
// cell-level edit path (re-render with serial append). POST /mpq-lookup
// prefills the confirm dialog's per-part MPQ from the parts master.
export const adminCustomLabelPrintsRoute = new Hono();

function reqStringArray(value: unknown, field: string): string[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((v) => typeof v !== "string" || v.trim() === "")
  ) {
    throw new HTTPException(400, { message: `invalid_payload: ${field} must be a non-empty string array` });
  }
  return value as string[];
}

/** Legacy payload shape {smalllabel[], boxLabels[]} — archived by the
 *  pre-2026-12-23 flow; reprints via the hardcoded template path. */
function reqLegacyPayload(value: unknown): CustomLabelPrintPayload {
  if (
    typeof value !== "object" ||
    value === null ||
    !Array.isArray((value as CustomLabelPrintPayload).smalllabel) ||
    !Array.isArray((value as CustomLabelPrintPayload).boxLabels)
  ) {
    throw new HTTPException(400, { message: "invalid_payload: payload must be {smalllabel[], boxLabels[]}" });
  }
  return value as CustomLabelPrintPayload;
}

function reqInt(value: unknown, field: string, min: number): number {
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n) || n < min) {
    throw new HTTPException(400, { message: `invalid_payload: ${field} must be an integer ≥ ${min}` });
  }
  return n;
}

async function readJsonBody(c: { req: { json: () => Promise<unknown> } }): Promise<Record<string, unknown>> {
  try {
    return (await c.req.json()) as Record<string, unknown>;
  } catch {
    throw new HTTPException(400, { message: "invalid_payload: JSON body required" });
  }
}

/** Load one custom rule for the confirm dialog pick: must exist, be active,
 *  internal, carry the expected label_type and a usable print_params
 *  mapping (the engine flow has no code-converter fallback). */
async function reqCustomRule(
  id: unknown,
  labelType: "custom_inner" | "custom_outer",
  header: string[]
): Promise<CustomLabelRuleRef> {
  if (typeof id !== "string" || !id.trim()) {
    throw new HTTPException(400, { message: `invalid_payload: ${labelType}RuleId required` });
  }
  const rows = await db
    .select({
      id: labelPrintRules.id,
      labelType: labelPrintRules.labelType,
      labelSource: labelPrintRules.labelSource,
      active: labelPrintRules.active,
      printTemplateId: labelPrintRules.printTemplateId,
      printParams: labelPrintRules.printParams,
    })
    .from(labelPrintRules)
    .where(and(eq(labelPrintRules.id, id), eq(labelPrintRules.labelType, labelType)))
    .limit(1);
  const rule = rows[0];
  if (!rule) throw new HTTPException(404, { message: `label_print_rule_not_found: ${labelType}` });
  if (!rule.active) throw new HTTPException(409, { message: "label_print_rule_inactive" });
  if (rule.labelSource !== "internal") throw new HTTPException(409, { message: "label_rule_external" });
  if (!isUsablePrintParams(rule.printParams)) {
    throw new HTTPException(400, { message: "print_params_required: engine rules need a field mapping" });
  }
  // Validate against the actual upload header (CSV columns are expression
  // fields — unknown names must exist in the file, D7 for the CSV flow).
  validateCustomLabelPrintParams(rule.printParams, header);
  return { ruleId: rule.id, templateId: rule.printTemplateId, printParams: rule.printParams };
}

// GET /admin/custom-label-prints — history list (no payload column).
adminCustomLabelPrintsRoute.get("/", async (c) => {
  return c.json(await listCustomLabelPrints(db));
});

// POST /admin/custom-label-prints/mpq-lookup — {partKeys} → [{partKey, mpq,
// moq}] from the parts master; the confirm dialog prefills the per-part MPQ
// pick from this and lets the operator edit.
adminCustomLabelPrintsRoute.post("/mpq-lookup", async (c) => {
  const body = await readJsonBody(c);
  const partKeys = reqStringArray(body.partKeys, "partKeys");
  return c.json({ results: await lookupCustomLabelMpq(db, partKeys) });
});

// POST /admin/custom-label-prints/generate — run the uploaded rows through
// the engine (MPQ chunking + serial reservation) and return the payload v2
// draft + summary. NOT archived yet — the client resolves (order lock) and
// archives separately, mirroring the legacy flow.
adminCustomLabelPrintsRoute.post("/generate", async (c) => {
  const body = await readJsonBody(c);
  const header = reqStringArray(body.header, "header");
  if (!Array.isArray(body.rows) || body.rows.length === 0) {
    throw new HTTPException(400, { message: "invalid_payload: rows required" });
  }
  const rows = body.rows as Record<string, string>[];
  if (rows.some((r) => typeof r !== "object" || r === null)) {
    throw new HTTPException(400, { message: "invalid_payload: rows must be objects" });
  }
  const inner = await reqCustomRule(body.innerRuleId, "custom_inner", header);
  const outer =
    body.outerRuleId !== undefined && body.outerRuleId !== null && body.outerRuleId !== ""
      ? await reqCustomRule(body.outerRuleId, "custom_outer", header)
      : null;
  const overrides = Array.isArray(body.overrides)
    ? (body.overrides as { partKey?: unknown; mpq?: unknown }[])
        .filter((o) => typeof o?.partKey === "string" && Number.isFinite(Number(o?.mpq)) && Number(o.mpq) > 0)
        .map((o) => ({ partKey: o.partKey as string, mpq: Math.trunc(Number(o.mpq)) }))
    : [];
  const filename = typeof body.filename === "string" && body.filename.trim() !== "" ? body.filename : null;
  try {
    const result = await buildCustomLabelPayload(db, { header, rows, inner, outer, overrides });
    return c.json({ ...result, filename }, 200);
  } catch (e) {
    if (e instanceof HTTPException && e.status === 400 && /^(mpq_missing|mpq_not_divisible|qty_invalid|item_sequence_missing|box_sequence_missing|box_sequence_invalid):/.test(e.message)) {
      const sep = e.message.indexOf(":");
      return c.json(
        { error: e.message.slice(0, sep), detail: JSON.parse(e.message.slice(sep + 1).trim()) },
        400
      );
    }
    throw e;
  }
});

// POST /admin/custom-label-prints/resolve — {orderNos, contentHash} →
// {mode: reuse|conflict|new, record?}. Called before serial reservation.
adminCustomLabelPrintsRoute.post("/resolve", async (c) => {
  const body = await readJsonBody(c);
  const orderNos = reqStringArray(body.orderNos, "orderNos");
  if (typeof body.contentHash !== "string" || body.contentHash.trim() === "") {
    throw new HTTPException(400, { message: "invalid_payload: contentHash string required" });
  }
  return c.json(await resolveCustomLabelPrint(db, orderNos, body.contentHash));
});

// POST /admin/custom-label-prints — archive a built payload. 201 created,
// 200 reuse (same content hash — the caller prints the returned record's
// payload), 409 order_already_printed {record} — delete the old record first.
adminCustomLabelPrintsRoute.post("/", async (c) => {
  const body = await readJsonBody(c);
  const orderNos = reqStringArray(body.orderNos, "orderNos");
  if (typeof body.contentHash !== "string" || body.contentHash.trim() === "") {
    throw new HTTPException(400, { message: "invalid_payload: contentHash string required" });
  }
  // Legacy shape or v2 engine shape — both archive verbatim (the history
  // page reprints v1 hardcoded, v2 from the stored rendered rows).
  const payload =
    isCustomLabelPayloadV2(body.payload) ? body.payload : reqLegacyPayload(body.payload);
  const serialStart = reqInt(body.serialStart, "serialStart", 0);
  const labelCount = reqInt(body.labelCount, "labelCount", 0);
  const filename = typeof body.filename === "string" && body.filename.trim() !== "" ? body.filename : null;
  const createdBy = actorFrom(c).username;
  try {
    const res = await createCustomLabelPrint(
      db,
      { orderNos, contentHash: body.contentHash, filename, payload, serialStart, labelCount },
      createdBy
    );
    return c.json(res, res.mode === "created" ? 201 : 200);
  } catch (e) {
    if (e instanceof OrderAlreadyPrintedError) {
      return c.json({ error: "order_already_printed", record: e.record }, 409);
    }
    throw e;
  }
});

// GET /admin/custom-label-prints/:id — full record incl. payload (reprint).
adminCustomLabelPrintsRoute.get("/:id", async (c) => {
  const record = await getCustomLabelPrint(db, c.req.param("id"));
  if (!record) throw new HTTPException(404, { message: "not_found: custom label print record" });
  return c.json(record);
});

// PUT /admin/custom-label-prints/:id/rows — cell-level edit of a v2 batch:
// replace the row contexts, re-render both sides (same count keeps serials;
// grown count appends fresh serial blocks). 409 for legacy payloads.
adminCustomLabelPrintsRoute.put("/:id/rows", async (c) => {
  const body = await readJsonBody(c);
  if (!Array.isArray(body.rows) || body.rows.length === 0) {
    throw new HTTPException(400, { message: "invalid_payload: rows required" });
  }
  const rows = body.rows as Record<string, string>[];
  if (rows.some((r) => typeof r !== "object" || r === null)) {
    throw new HTTPException(400, { message: "invalid_payload: rows must be objects" });
  }
  const record = await updateCustomLabelRows(db, c.req.param("id"), rows);
  return c.json(record);
});

// DELETE /admin/custom-label-prints/:id — releases the order_no lock so the
// next upload of those orders reserves fresh serials.
adminCustomLabelPrintsRoute.delete("/:id", async (c) => {
  const ok = await deleteCustomLabelPrint(db, c.req.param("id"));
  if (!ok) throw new HTTPException(404, { message: "not_found: custom label print record" });
  return c.json({ ok: true });
});
