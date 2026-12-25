import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Context } from "hono";
import { db } from "../db.js";
import {
  acquireWorkLock,
  finishPickingOrder,
  finishLabeling,
  finishLabelPrinting,
  getPickingOrderDetail,
  getPickingShelfStock,
  listLabelCheckOrders,
  listLabelingOrders,
  listLabelPrintingOrders,
  listPickingOrders,
  releaseWorkLock,
  removeScannedPackage,
  reorderPickingOrders,
  reportPickingOrderIssues,
  resolvePickingOrderIssue,
  scanPickingItem,
  scanPickingOrderReel,
  type PickingIssueEntry,
} from "../db/picking.js";
import { shipPickingOrder } from "../db/shipping.js";
import { resolveLabelPrintRulesForOrder } from "../db/labelPrint.js";
import { labelCountForMatch, printOrderLabel } from "../db/labelPrintParams.js";
import { summarizeMappedRule } from "../db/labelPrintMapping.js";
import {
  finishLabelCheck,
  verifyLabelApply,
  listPrintedLabels,
  labelingApplyGate,
  listExternalVerifyTargets,
  resolveVerifyRule,
} from "../db/labelApply.js";
import { createAutoLabelingJob, latestAutoLabelingJobForOrder } from "../db/autoLabeling.js";
import { actorFrom, visibilityUsername } from "../auth/middleware.js";
import { getUserScope } from "../db/user-scope.js";

// Empty bodies parse as {} — after the auth migration several mutations no
// longer carry any body fields (the actor comes from the token).
async function readJson<T>(c: Context): Promise<T> {
  const text = await c.req.text();
  if (!text) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new HTTPException(400, { message: "invalid JSON body" });
  }
}

// Allocation is manual-only: mutations never trigger a recompute. Pick scans
// and package removals consume exactly what the allocation rows reserved
// (reduceAllocation shrinks the row in the same tx, and scans are capped at
// the allocation qty). Reorder / issue-resolve / admin edits leave the fleet
// as-is — the admin applies changes via the per-order Re-allocate button.

export const pickingRoute = new Hono();

// List with per-order item/qty counts. `?status=`/`?allocation=`/`?type=`
// accept comma-separated lists; `?search=` + `?limit=`/`?offset=` page
// server-side; `?sort=`/`?dir=` sort by a whitelisted column key.
pickingRoute.get("/picking-orders", async (c) => {
  const limit = Number(c.req.query("limit"));
  const offset = Number(c.req.query("offset"));
  const actor = actorFrom(c);
  const scope = await getUserScope(db, actor.username);
  return c.json(
    await listPickingOrders(db, {
      status: c.req.query("status"),
      allocation: c.req.query("allocation"),
      type: c.req.query("type"),
      search: c.req.query("search"),
      limit: Number.isNaN(limit) ? undefined : limit,
      offset: Number.isNaN(offset) ? undefined : offset,
      sort: c.req.query("sort"),
      dir: c.req.query("dir") === "desc" ? "desc" : "asc",
      deliveryDateFrom: c.req.query("deliveryDateFrom"),
      deliveryDateTo: c.req.query("deliveryDateTo"),
      scope,
      username: visibilityUsername(c),
    }),
    200
  );
});

// Batch issue report (registered before /picking-orders/:id verbs — no path
// conflict, but kept first for clarity). Per-order entries.
pickingRoute.post("/picking-orders/report-issues", async (c) => {
  const body = await readJson<{ entries?: PickingIssueEntry[] }>(c);
  if (!Array.isArray(body.entries)) throw new HTTPException(400, { message: "entries is required" });
  const result = await reportPickingOrderIssues(db, { actorId: actorFrom(c).id, entries: body.entries });
  return c.json(result, 200);
});

// Admin reorder: { orderIds } in priority order → priority_seq 1..n. No
// recompute — the new priority applies at the next Re-allocate. Registered
// before /picking-orders/:id like report-issues.
pickingRoute.post("/picking-orders/reorder", async (c) => {
  const body = await readJson<{ orderIds?: string[] }>(c);
  if (!Array.isArray(body.orderIds)) throw new HTTPException(400, { message: "orderIds is required" });
  const result = await reorderPickingOrders(db, { actorId: actorFrom(c).id, orderIds: body.orderIds });
  return c.json(result, 200);
});

// Nested detail: order + items (allocations, packages) + boxes.
pickingRoute.get("/picking-orders/:id", async (c) => {
  const actor = actorFrom(c);
  const scope = await getUserScope(db, actor.username);
  return c.json(await getPickingOrderDetail(db, c.req.param("id"), scope, visibilityUsername(c)), 200);
});

// Per-order ship (admin picking-order detail button, spec
// 2026-11-16-packaging-box-cart-modes-design.md): ships every ready-to-ship
// box holding the order's packages — the ship core stays per box
// (shipShippingBox); shared boxes with other unpackaged orders 409 per box
// and are reported in `failed`. 404 picking_order_not_found / 409
// nothing_to_ship when the order has no ready boxes.
pickingRoute.post("/picking-orders/:id/ship", async (c) => {
  const result = await shipPickingOrder(db, c.req.param("id"), actorFrom(c).id);
  return c.json(result, 200);
});

// Label-print rules matching this order (picking-finish print prompt):
// first active rule by ascending priority per label_type. Each match carries
// labelCount (the converted param-row count) — computed here only, so the
// labeling list (listLabelingOrders) never pays converter cost per row.
pickingRoute.get("/picking-orders/:id/label-print-rules", async (c) => {
  const orderId = c.req.param("id");
  const { matches } = await resolveLabelPrintRulesForOrder(db, orderId);
  const actor = actorFrom(c);
  const scope = await getUserScope(db, actor.username);
  const order = await getPickingOrderDetail(db, orderId, scope, visibilityUsername(c));
  // Carton rules print per box at the pack stage (pack-at-verify) — never at
  // picking finish, where no boxes exist yet.
  const withCounts = await Promise.all(
    matches
      .filter((match) => match.labelType !== "carton")
      .map(async (match) => ({ ...match, labelCount: await labelCountForMatch(db, order, match) }))
  );
  return c.json({ matches: withCounts }, 200);
});

// Print-page preview (spec 2026-12-02-label-print-field-mapping): per-part
// rows (qty / resolved MOQ / MPQ / label counts under both chunk modes) for
// the PDA editor. Master-resolved values — the page's edits are computed
// client-side and sent as overrides at print time.
pickingRoute.get("/picking-orders/:id/label-print-preview", async (c) => {
  const orderId = c.req.param("id");
  const ruleId = c.req.query("ruleId");
  if (!ruleId) throw new HTTPException(400, { message: "rule_id_required" });
  const { matches } = await resolveLabelPrintRulesForOrder(db, orderId);
  const match = matches.find((m) => m.ruleId === ruleId);
  if (!match) throw new HTTPException(409, { message: "label_rule_no_longer_matches" });
  if (match.labelSource === "external") throw new HTTPException(409, { message: "label_rule_external" });
  if (match.labelSource === "auto_machine") throw new HTTPException(409, { message: "label_rule_auto_machine" });
  const actor = actorFrom(c);
  const scope = await getUserScope(db, actor.username);
  const summary = await summarizeMappedRule(
    db,
    { orderId, scope, username: visibilityUsername(c) },
    match.printParams
  );
  return c.json(summary, 200);
});

// Server-side label print: the client sends { ruleId } plus an optional
// printer pick ({ serviceId, deviceKey } from GET /print/printers; absent =
// the template's default printer); the backend loads + re-validates the rule,
// converts the order to printingParams (mapped rules via the field-mapping
// engine, per-templateId converter registry / default superset builder
// otherwise), and proxies to the print service.
pickingRoute.post("/picking-orders/:id/label-print", async (c) => {
  const body = await readJson<{
    ruleId?: string;
    serviceId?: string;
    deviceKey?: string;
    inlinePackageId?: string;
    chunkBy?: string;
    overrides?: { partKey?: string; moq?: number; mpq?: number }[];
    reuseLastPayload?: boolean;
  }>(c);
  if (!body.ruleId) throw new HTTPException(400, { message: "rule_id_required" });
  if (Boolean(body.serviceId) !== Boolean(body.deviceKey)) {
    throw new HTTPException(400, { message: "printer_incomplete" });
  }
  // "plain" = the PDA chunk toggle is explicitly OFF (spec 2026-12-04) —
  // one label per package, overriding the rule's stored chunkBy default.
  if (body.chunkBy !== undefined && body.chunkBy !== null && body.chunkBy !== "plain" && body.chunkBy !== "moq" && body.chunkBy !== "mpq") {
    throw new HTTPException(400, { message: "chunk_by_invalid" });
  }
  const overrides = (body.overrides ?? []).map((o) => ({
    partKey: String(o.partKey ?? ""),
    moq: o.moq === undefined || o.moq === null ? undefined : Number(o.moq),
    mpq: o.mpq === undefined || o.mpq === null ? undefined : Number(o.mpq),
  }));
  if (overrides.some((o) => !o.partKey || (o.moq !== undefined && (!Number.isFinite(o.moq) || o.moq <= 0)) || (o.mpq !== undefined && (!Number.isFinite(o.mpq) || o.mpq <= 0)))) {
    throw new HTTPException(400, { message: "print_overrides_invalid" });
  }
  const scope = await getUserScope(db, actorFrom(c).username);
  const result = await printOrderLabel(db, {
    orderId: c.req.param("id"),
    ruleId: body.ruleId,
    actorId: actorFrom(c).id,
    scope,
    printer: body.serviceId ? { serviceId: body.serviceId, deviceKey: body.deviceKey! } : undefined,
    // Inline apply mode (spec 2026-11-28-labeling-apply-verify): print ONE
    // label of that package + record its apply (flow config applyMode=inline).
    inlinePackageId: body.inlinePackageId,
    // Print-time chunk mode + MOQ/MPQ overrides (spec
    // 2026-12-02-label-print-field-mapping) + verbatim-payload reprint.
    chunkBy: body.chunkBy ?? null,
    overrides: overrides.filter((o) => o.moq !== undefined || o.mpq !== undefined),
    reuseLastPayload: Boolean(body.reuseLastPayload),
  });
  return c.json(result, 200);
});

// Auto labeling machine job creation (spec 2026-11-12): the PDA calls this
// for auto_machine rules instead of /label-print — the backend converts the
// labels (same conversion as the internal path), snapshots the order + the
// pick-time scan records, and inserts a pending job; the PDA then prompts the
// operator to load material. Nothing is written to label_prints (the machine
// verifies itself).
pickingRoute.post("/picking-orders/:id/auto-labeling-job", async (c) => {
  const body = await readJson<{ ruleId?: string; chunkBy?: string; overrides?: { partKey?: string; moq?: number; mpq?: number }[] }>(c);
  if (!body.ruleId) throw new HTTPException(400, { message: "rule_id_required" });
  // "plain" = the PDA chunk toggle is explicitly OFF (spec 2026-12-04) —
  // one label per package, overriding the rule's stored chunkBy default.
  if (body.chunkBy !== undefined && body.chunkBy !== null && body.chunkBy !== "plain" && body.chunkBy !== "moq" && body.chunkBy !== "mpq") {
    throw new HTTPException(400, { message: "chunk_by_invalid" });
  }
  const overrides = (body.overrides ?? []).map((o) => ({
    partKey: String(o.partKey ?? ""),
    moq: o.moq === undefined || o.moq === null ? undefined : Number(o.moq),
    mpq: o.mpq === undefined || o.mpq === null ? undefined : Number(o.mpq),
  }));
  if (overrides.some((o) => !o.partKey || (o.moq !== undefined && (!Number.isFinite(o.moq) || o.moq <= 0)) || (o.mpq !== undefined && (!Number.isFinite(o.mpq) || o.mpq <= 0)))) {
    throw new HTTPException(400, { message: "print_overrides_invalid" });
  }
  const actor = actorFrom(c);
  const scope = await getUserScope(db, actor.username);
  const result = await createAutoLabelingJob(db, {
    orderId: c.req.param("id"),
    ruleId: body.ruleId,
    actorId: actor.id,
    scope,
    username: visibilityUsername(c),
    chunkBy: body.chunkBy ?? null,
    overrides: overrides.filter((o) => o.moq !== undefined || o.mpq !== undefined),
  });
  return c.json(result, 200);
});

// Latest auto-labeling job for the order (status display on the detail page).
pickingRoute.get("/picking-orders/:id/auto-labeling-job", async (c) => {
  const result = await latestAutoLabelingJobForOrder(db, c.req.param("id"));
  return c.json({ job: result }, 200);
});

// Shelf presence check (flow config pickingShelfScan require-match): stock of
// a part at a shelf/box — the scan page calls it once per (shelf, part) and
// rejects item labels with no stock on the pending shelf. Optional orderId
// scopes the lookup server-side from the order + item (transfer-aware);
// orgId/subInventoryCode are the legacy client-supplied scope.
pickingRoute.get("/picking-shelf-stock", async (c) => {
  const orgId = Number(c.req.query("orgId"));
  return c.json(
    await getPickingShelfStock(db, {
      partNo: c.req.query("partNo") || undefined,
      wclItemNo: c.req.query("wclItemNo") || undefined,
      shelfCode: c.req.query("shelfCode") || undefined,
      boxId: c.req.query("boxId") || undefined,
      orgId: Number.isInteger(orgId) ? orgId : undefined,
      subInventoryCode: c.req.query("subInventoryCode") || undefined,
      orderId: c.req.query("orderId") || undefined,
    }),
    200
  );
});

// The one canonical scan-to-pick: consumes the allocation's source into
// picking package(s) + PICK ledger rows, then recalculates allocations.
pickingRoute.post("/picking-items/:id/scan", async (c) => {
  const body = await readJson<{
    allocationId?: string;
    qty?: number;
    dateCode?: string;
    lotCode?: string;
    coo?: string;
    cow?: string;
    barcode?: string;
    scannedPartNo?: string;
    scannedWclItemNo?: string;
    scannedDateCode?: string;
    scannedLotCode?: string;
    scannedCoo?: string;
    scannedCow?: string;
    scannedDrawingNo?: string;
    shelfCode?: string;
    boxId?: string;
  }>(c);
  if (!body.allocationId) throw new HTTPException(400, { message: "allocationId is required" });
  const result = await scanPickingItem(db, c.req.param("id"), {
    actorId: actorFrom(c).id,
    allocationId: body.allocationId,
    qty: body.qty as number,
    dateCode: body.dateCode ?? null,
    lotCode: body.lotCode ?? null,
    coo: body.coo ?? null,
    cow: body.cow ?? null,
    barcode: body.barcode ?? null,
    scannedPartNo: body.scannedPartNo ?? null,
    scannedWclItemNo: body.scannedWclItemNo ?? null,
    scannedDateCode: body.scannedDateCode ?? null,
    scannedLotCode: body.scannedLotCode ?? null,
    scannedCoo: body.scannedCoo ?? null,
    scannedCow: body.scannedCow ?? null,
    scannedDrawingNo: body.scannedDrawingNo ?? null,
    shelfCode: body.shelfCode ?? null,
    boxId: body.boxId ?? null,
  });
  // No allocation recompute: the pick consumed exactly what the allocation
  // reserved (see reallocateBestEffort's comment).
  return c.json(result, 201);
});

// Remove an unboxed, unverified package (reverses source + allocation + ledger).
pickingRoute.delete("/packages/:id", async (c) => {
  await removeScannedPackage(db, { packageId: c.req.param("id"), actorId: actorFrom(c).id });
  return c.json({ ok: true }, 200);
});

// Order-level aggregate reel scan (2026-11-19 aggregate scan-record spec):
// one scan = one picking_packages row, guards per part (on-order identity +
// room check), no line-item binding. Body adds the decoded identity keys
// partNo/wclItemNo/drawingNo on top of the item-scan body.
pickingRoute.post("/picking-orders/:id/scan-reel", async (c) => {
  const body = await readJson<{
    qty?: number;
    partNo?: string;
    wclItemNo?: string;
    drawingNo?: string;
    dateCode?: string;
    lotCode?: string;
    coo?: string;
    cow?: string;
    serialNo?: string;
    barcode?: string;
    scannedPartNo?: string;
    scannedWclItemNo?: string;
    scannedDateCode?: string;
    scannedLotCode?: string;
    scannedCoo?: string;
    scannedCow?: string;
    scannedDrawingNo?: string;
    shippingBoxId?: string;
    shelfCode?: string;
    boxId?: string;
    ctnNo?: string;
  }>(c);
  const result = await scanPickingOrderReel(db, c.req.param("id"), {
    actorId: actorFrom(c).id,
    qty: body.qty as number,
    partNo: body.partNo ?? null,
    wclItemNo: body.wclItemNo ?? null,
    drawingNo: body.drawingNo ?? null,
    dateCode: body.dateCode ?? null,
    lotCode: body.lotCode ?? null,
    coo: body.coo ?? null,
    cow: body.cow ?? null,
    serialNo: body.serialNo ?? null,
    barcode: body.barcode ?? null,
    scannedPartNo: body.scannedPartNo ?? null,
    scannedWclItemNo: body.scannedWclItemNo ?? null,
    scannedDateCode: body.scannedDateCode ?? null,
    scannedLotCode: body.scannedLotCode ?? null,
    scannedCoo: body.scannedCoo ?? null,
    scannedCow: body.scannedCow ?? null,
    scannedDrawingNo: body.scannedDrawingNo ?? null,
    shelfCode: body.shelfCode ?? null,
    boxId: body.boxId ?? null,
    ctnNo: body.ctnNo ?? null,
  });
  return c.json(result, 201);
});

// Admin resolve of an open issue: back to pending (issue fields cleared), so
// the order re-enters allocation demand at the next Re-allocate.
pickingRoute.post("/picking-orders/:id/resolve-issue", async (c) => {
  const body = await readJson<{ resolutionNote?: string }>(c);
  const result = await resolvePickingOrderIssue(db, {
    orderId: c.req.param("id"),
    actorId: actorFrom(c).id,
    resolutionNote: body.resolutionNote ?? null,
  });
  return c.json(result, 200);
});

// Explicit finish: all items fully boxed → order picking_finished → {id, status}.
pickingRoute.post("/picking-orders/:id/finish", async (c) => {
  const result = await finishPickingOrder(db, { pickingOrderId: c.req.param("id"), actorId: actorFrom(c).id });
  return c.json(result, 200);
});

// Labeling finish (spec 2026-10-28-picking-labeling-step-design.md): clears
// the order's labeling stage and runs the deferred post-finish progression.
pickingRoute.post("/picking-orders/:id/labeling-finish", async (c) => {
  const result = await finishLabeling(db, { pickingOrderId: c.req.param("id"), actorId: actorFrom(c).id });
  return c.json(result, 200);
});

// Label-printing finish (spec 2026-11-02-label-printing-step-design.md):
// clears the order's label-printing stage, then hands it to the labeling
// queue (labeling step on) or runs the deferred post-finish progression.
pickingRoute.post("/picking-orders/:id/label-printing-finish", async (c) => {
  const result = await finishLabelPrinting(db, { pickingOrderId: c.req.param("id"), actorId: actorFrom(c).id });
  return c.json(result, 200);
});

// Label-check finish (owner 2026-12-21): the manual 完成檢查 button — pairing
// no longer auto-clears the check task, so the operator finishes it here
// (409 label_check_incomplete with the remaining count until fully paired).
pickingRoute.post("/picking-orders/:id/label-check-finish", async (c) => {
  const result = await finishLabelCheck(db, { orderId: c.req.param("id"), actorId: actorFrom(c).id });
  return c.json(result, 200);
});

// Label apply + verify (spec 2026-11-28-labeling-apply-verify-design.md):
// 貼標 pairing — the printed label QR must exact-match an un-applied payload
// row; the optional productRaw pairs the reel (normalized part keys). Sets
// label_verified when the package's labels are all applied.
pickingRoute.post("/labeling/verify-label", async (c) => {
  const body = await readJson<{ orderId?: string; raw?: string; productRaw?: string }>(c);
  if (!body.orderId?.trim()) throw new HTTPException(400, { message: "order_id_required" });
  if (!body.raw?.trim()) throw new HTTPException(400, { message: "raw_required" });
  const raw = (body.raw ?? "").trim();
  const result = await verifyLabelApply(db, {
    orderId: body.orderId.trim(),
    raw,
    productRaw: body.productRaw ?? null,
    actorId: actorFrom(c).id,
  });
  return c.json(result, 200);
});

// The labeling stage's apply list + pack gate state (applied/unapplied per
// label; gate = unapplied count). Template mode (spec 2026-12-04) adds the
// verify metadata + the external rule's per-package qty-budget targets.
pickingRoute.get("/labeling/:id/apply-list", async (c) => {
  const orderId = c.req.param("id");
  const [labels, unapplied, external, rule] = await Promise.all([
    listPrintedLabels(db, orderId),
    labelingApplyGate(db, orderId),
    listExternalVerifyTargets(db, orderId),
    resolveVerifyRule(db, orderId),
  ]);
  return c.json(
    {
      labels,
      unapplied,
      verifyMode: rule ? (rule.source === "external" ? "external-template" : "template") : "raw",
      codeType: rule?.config.codeType ?? null,
      externalTargets: external?.targets ?? [],
    },
    200
  );
});

// Labeling queue: picking-finished orders still pending labeling, scoped like
// the picking list; ?search= + ?limit=/?offset= page server-side.
pickingRoute.get("/labeling-orders", async (c) => {
  const limit = Number(c.req.query("limit"));
  const offset = Number(c.req.query("offset"));
  const actor = actorFrom(c);
  const scope = await getUserScope(db, actor.username);
  return c.json(
    await listLabelingOrders(db, {
      search: c.req.query("search"),
      limit: Number.isNaN(limit) ? undefined : limit,
      offset: Number.isNaN(offset) ? undefined : offset,
      scope,
      username: visibilityUsername(c),
    }),
    200
  );
});

// Label-check queue (檢查, spec 2026-12-01-label-check-step-design.md):
// picking-finished orders awaiting the standalone pairing check — same
// row shape as the labeling queue; ?search= + ?limit=/?offset= paging.
pickingRoute.get("/label-check-orders", async (c) => {
  const limit = Number(c.req.query("limit"));
  const offset = Number(c.req.query("offset"));
  const actor = actorFrom(c);
  const scope = await getUserScope(db, actor.username);
  return c.json(
    await listLabelCheckOrders(db, {
      search: c.req.query("search"),
      limit: Number.isNaN(limit) ? undefined : limit,
      offset: Number.isNaN(offset) ? undefined : offset,
      scope,
      username: visibilityUsername(c),
    }),
    200
  );
});

// Label-printing queue: picking-finished orders still pending label printing,
// scoped like the picking list; ?search= + ?limit=/?offset= page server-side.
pickingRoute.get("/label-printing-orders", async (c) => {
  const limit = Number(c.req.query("limit"));
  const offset = Number(c.req.query("offset"));
  const actor = actorFrom(c);
  const scope = await getUserScope(db, actor.username);
  return c.json(
    await listLabelPrintingOrders(db, {
      search: c.req.query("search"),
      limit: Number.isNaN(limit) ? undefined : limit,
      offset: Number.isNaN(offset) ? undefined : offset,
      scope,
      username: visibilityUsername(c),
    }),
    200
  );
});

// Page-driven work lock: acquire/refresh while the order page is open
// (409 lock_held with holder info when another user holds a fresh lock).
pickingRoute.post("/picking-orders/:id/work-lock", async (c) => {
  const lock = await acquireWorkLock(db, { orderId: c.req.param("id"), actorId: actorFrom(c).id });
  return c.json(lock, 200);
});

// Best-effort release on page leave (sendBeacon — no body parsing needed).
pickingRoute.delete("/picking-orders/:id/work-lock", async (c) => {
  await releaseWorkLock(db, { orderId: c.req.param("id"), actorId: actorFrom(c).id });
  return c.json({ ok: true }, 200);
});
