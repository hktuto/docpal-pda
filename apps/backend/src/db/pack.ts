import { HTTPException } from "hono/http-exception";
import { sql } from "drizzle-orm";
import type { AppDb } from "../db.js";
import { queryAll, queryGet, queryRun, type DbOrTx } from "./query.js";
import { partsMasterByWcl } from "./partsMaster.js";
import { labelPrints } from "./schema/index.js";
import { now } from "./now.js";
import { newId } from "./id.js";
import { emitEvent } from "./events.js";
import { nextBoxId } from "./boxes.js";
import { dateCodeFormat, isStepEnabled } from "../config.js";
import { toCanonicalDateCode, type DateCodeFormat } from "./dateCode.js";
import { normalizePartNo } from "../decode/codecs.js";
import { resolveLabelPrintRulesForOrder } from "./labelPrint.js";
import { labelingApplyGate } from "./labelApply.js";
import { buildLinkedLabelPrintParams } from "./labelPrintParams.js";
import { getPickingOrderDetail, type PickingOrderDetail } from "./picking.js";
import { assigneeFilter, type UserScopeEntry } from "./user-scope.js";
import { assertBoxCooCompatible, lockHeldResponse, logTransition, pickingOrderOrgFilter, releaseWorkLock } from "./picking.js";
import { dynamicPrint } from "../print.js";
import { deliveryDateText } from "./dates.js";

// ---------------------------------------------------------------------------
// Pack-at-verify (spec docs/superpowers/specs/2026-11-20-pack-at-verify-design.md):
// boxing moved from picking to the (reworked) verify stage. Pick scans create
// unboxed packages; the pack page scan credits rescanned_qty AND writes
// shipping_box_id in one transaction. A pack scan only credits when it matches
// pick truth (aggregate per part + batch anchor, FIFO partial credits) and
// additionally records the box. Cross-order boxes are required (any finished,
// label-clear order's package may join the current box). One session per
// order: the pack page holds the picking work-lock until completion.
// ---------------------------------------------------------------------------

async function assertActor(tx: DbOrTx, actorId: string): Promise<void> {
  const actor = await queryGet<{ id: string }>(tx, sql`SELECT id FROM users WHERE id = ${actorId}`);
  if (!actor) throw new HTTPException(400, { message: "actor_not_found" });
}

// --- normalization (ports of the retired client matcher's ocrNormalize) ---
const normalize = (v: string): string => v.trim().toUpperCase().replace(/\s+/g, " ");
const normalizeCode = (v: string): string =>
  normalize(v).replace(/O/g, "0").replace(/I/g, "1").replace(/L/g, "1").replace(/Z/g, "2").replace(/S/g, "5");

// ---------------------------------------------------------------------------
// Label mode (ported from the retired db/verify.ts): an order is "labeled"
// when ≥ 1 active INTERNAL label-print rule matches it. Printed-label
// matching is template-agnostic: raw-string equality against any string value
// of a recorded label_prints payload row's params.
// ---------------------------------------------------------------------------



export async function labeledOrderIds(db: DbOrTx, orderIds: string[]): Promise<Set<string>> {
  const labeled = new Set<string>();
  for (const orderId of new Set(orderIds)) {
    const { matches } = await resolveLabelPrintRulesForOrder(db, orderId);
    if (matches.some((m) => m.labelSource === "internal")) labeled.add(orderId);
  }
  return labeled;
}

/** Any string value of the payload row's params equals the raw scan. */
function paramsContainRaw(raw: string): ReturnType<typeof sql> {
  return sql`EXISTS (SELECT 1 FROM jsonb_each_text(el -> 'params') kv WHERE kv.value = ${raw})`;
}

/** Structured 409: the scanned raw is the PRODUCT label of a part whose
 *  packages carry printed inner labels — the operator must scan the inner
 *  label QR instead (spec 2026-11-28-pack-moq-label-verify). */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PackOrderListRow {
  id: string;
  orderNo: string;
  pickingOrderType: string | null;
  customerCode: string | null;
  shipTo: string | null;
  /** Date-only YYYY-MM-DD (delivery_date is stored HK wall-clock;
   *  selects render ::date::text so clients never shift days). */
  deliveryDate: string | null;
  assignee: string | null;
  packageCount: number;
  totalQty: number;
  rescannedQty: number;
  remainingCount: number;
  workingBy: string | null;
  workingByName: string | null;
  workingAt: Date | null;
  lastUpdateDate: Date;
}

export interface PackPackageRow {
  id: string;
  qty: number;
  rescannedQty: number;
  shippingBoxId: string | null;
  labelVerified: boolean;
  labelBarcode: string | null;
  coo: string | null;
}

export interface PackGroupRow {
  partNo: string;
  wclItemNo: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  qty: number;
  rescannedQty: number;
  packages: PackPackageRow[];
}

export interface PackBoxRow {
  id: string;
  creatorOrderNo: string | null;
  packageCount: number;
  orderPackageCount: number;
  coos: string[];
  shippedAt: Date | null;
  lastActivityAt: Date | null;
}

export interface PackScanRow {
  id: string;
  packageId: string;
  boxId: string;
  raw: string;
  partNo: string;
  wclItemNo: string | null;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  qty: number;
  createdDate: Date;
}

export interface PackOrderDetail {
  order: {
    id: string;
    orderNo: string;
    status: string;
    customerCode: string | null;
    shipTo: string | null;
    /** Date-only YYYY-MM-DD (see PackQueueRow). */
    deliveryDate: string | null;
    assignee: string | null;
    labelMode: boolean;
    packConfirmedAt: Date | null;
    /** Active carton rule matching the creator order — powers the per-box
     *  "Print outer label" action (carton rules are filtered out of the
     *  picking-finish print prompt, so the pack page discovers them here). */
    cartonRule: { ruleId: string; name: string } | null;
    workingBy: string | null;
    workingByName: string | null;
    workingAt: Date | null;
  };
  totals: { packageCount: number; totalQty: number; rescannedQty: number; remainingCount: number };
  groups: PackGroupRow[];
  boxes: PackBoxRow[];
  /** This order's pack-scan rows (display + move/remove targets). */
  scans: PackScanRow[];
  /** Printed inner labels pending verification (spec 2026-11-28
   *  pack-moq-label-verify): one row per payload label. `raw` is the QR
   *  content the operator scans; `qty` = the MOQ chunk it credits;
   *  `credited` = MOQ chunks already scanned for that package. Empty when
   *  the order printed nothing (plain-credit pack). */
  printedLabels: { packageId: string; raw: string; qty: number; partNo: string; credited: number }[];
}

export interface ShippingBoxListRow {
  id: string;
  creatorOrderId: string | null;
  creatorOrderNo: string | null;
  packageCount: number;
  coos: string[];
  lastActivityAt: Date | null;
}

// Non-cancelled package set of an order (same set as the picking finish
// check): packages bound to a non-cancelled item, plus unbound aggregate rows.
const NON_CANCELLED_PKG = sql`
  LEFT JOIN picking_items pi ON pi.id = pp.picking_item_id AND pi.status <> 'cancelled'
`;

function partIdentitySelect(): ReturnType<typeof sql> {
  return sql`
    COALESCE(pp.scanned_part_no, pi.part_no, pp.picking_part_no) AS "partNo",
    COALESCE(pp.scanned_wcl_item_no, pm.wcl_item_no, pp.picking_part_no) AS "wclItemNo",
    COALESCE(pp.scanned_date_code, pp.date_code) AS "dateCode",
    COALESCE(pp.scanned_lot_code, pp.lot_code) AS "lotCode",
    COALESCE(pp.scanned_coo, pp.coo) AS "scannedCoo",
    COALESCE(pp.scanned_cow, pp.cow) AS "cow",
    pp.coo
  `;
}

// ---------------------------------------------------------------------------
// Queue
// ---------------------------------------------------------------------------

/** Derived pack queue: pick-finished, label-clear orders with remaining pack
 *  work (a non-cancelled package with rescanned_qty < qty or no box). */
export async function listPackOrders(
  db: AppDb,
  opts?: { search?: string; limit?: number; offset?: number; scope?: UserScopeEntry[] | null; username?: string }
): Promise<{ rows: PackOrderListRow[]; total: number }> {
  // Pack-at-verify lives on the verify step (the /pack tile follows it): with
  // verify off nobody does the pack work, so the queue stays empty server-side
  // (owner demo 2026-12-15) — unboxed orders go straight to packaging instead.
  if (!isStepEnabled("verify")) return { rows: [], total: 0 };
  const search = opts?.search?.trim();
  const rows = await queryAll<PackOrderListRow & { total: number }>(
    db,
    sql`
      SELECT
        po.id, po.order_no AS "orderNo", po.picking_order_type AS "pickingOrderType",
        po.customer_code AS "customerCode", po.ship_to AS "shipTo", ${deliveryDateText(sql`po.delivery_date`)} AS "deliveryDate",
        pt.assignee,
        COUNT(pp.id)::int AS "packageCount",
        COALESCE(SUM(pp.qty), 0)::int AS "totalQty",
        COALESCE(SUM(pp.rescanned_qty), 0)::int AS "rescannedQty",
        COUNT(pp.id) FILTER (WHERE pp.rescanned_qty < pp.qty OR pp.shipping_box_id IS NULL)::int AS "remainingCount",
        po.working_by AS "workingBy", wu.display_name AS "workingByName", po.working_at AS "workingAt",
        po.last_update_date AS "lastUpdateDate",
        COUNT(*) OVER ()::int AS "total"
      FROM picking_orders po
      JOIN picking_packages pp ON pp.picking_order_id = po.id
      ${NON_CANCELLED_PKG}
      LEFT JOIN picking_tasks pt ON pt.picking_order_id = po.id AND pt.step = 'pack'
      LEFT JOIN users wu ON wu.id = po.working_by
      WHERE po.status = 'picking_finished'
        AND po.labeling_pending = false AND po.label_printing_pending = false
        AND po.label_check_pending = false
        AND po.pack_confirmed_at IS NULL
        AND (pi.id IS NOT NULL OR pp.picking_item_id IS NULL)
        ${search ? sql`AND (po.order_no ILIKE ${"%" + search + "%"} OR po.customer_code ILIKE ${"%" + search + "%"} OR po.ship_to ILIKE ${"%" + search + "%"})` : sql``}
        ${pickingOrderOrgFilter(sql`po.org_id`, sql`po.sub_inventory_code`, sql`po.picking_order_type`, opts?.scope)}
        ${assigneeFilter(sql`pt.assignee`, opts?.username)}
      GROUP BY po.id, pt.assignee, wu.display_name
      ORDER BY po.last_update_date DESC, po.order_no
      ${opts?.limit && opts.limit > 0 ? sql`LIMIT ${opts.limit} OFFSET ${opts.offset ?? 0}` : sql``}
    `
  );
  const total = rows[0]?.total ?? 0;
  return { rows: rows.map(({ total: _t, ...r }) => r), total };
}

/** Order header + pick-truth groups + the order's boxes with contents.
 *  404 pack_order_not_found when unknown or assigned to another user. */
export async function getPackOrderDetail(
  db: AppDb,
  orderId: string,
  opts?: { scope?: UserScopeEntry[] | null; username?: string }
): Promise<PackOrderDetail> {
  const order = await queryGet<{
    id: string;
    orderNo: string;
    status: string;
    customerCode: string | null;
    shipTo: string | null;
    /** Date-only YYYY-MM-DD (see PackQueueRow). */
    deliveryDate: string | null;
    packConfirmedAt: Date | null;
    assignee: string | null;
    workingBy: string | null;
    workingByName: string | null;
    workingAt: Date | null;
  }>(
    db,
    sql`
      SELECT po.id, po.order_no AS "orderNo", po.status, po.customer_code AS "customerCode",
             po.ship_to AS "shipTo", ${deliveryDateText(sql`po.delivery_date`)} AS "deliveryDate",
             po.pack_confirmed_at AS "packConfirmedAt",
             pt.assignee,
             po.working_by AS "workingBy", wu.display_name AS "workingByName", po.working_at AS "workingAt"
      FROM picking_orders po
      LEFT JOIN picking_tasks pt ON pt.picking_order_id = po.id AND pt.step = 'pack'
      LEFT JOIN users wu ON wu.id = po.working_by
      WHERE po.id = ${orderId}
        ${pickingOrderOrgFilter(sql`po.org_id`, sql`po.sub_inventory_code`, sql`po.picking_order_type`, opts?.scope)}
        ${assigneeFilter(sql`pt.assignee`, opts?.username)}
    `
  );
  if (!order) throw new HTTPException(404, { message: "pack_order_not_found" });

  const packages = await queryAll<{
    id: string;
    qty: number;
    rescannedQty: number;
    shippingBoxId: string | null;
    labelVerified: boolean;
    labelBarcode: string | null;
    partNo: string;
    wclItemNo: string | null;
    dateCode: string | null;
    lotCode: string | null;
    scannedCoo: string | null;
    cow: string | null;
    coo: string | null;
  }>(
    db,
    sql`
      SELECT pp.id, pp.qty, pp.rescanned_qty AS "rescannedQty",
             pp.shipping_box_id AS "shippingBoxId", pp.label_verified AS "labelVerified",
             pp.label_barcode AS "labelBarcode",
             ${partIdentitySelect()}
      FROM picking_packages pp
      ${NON_CANCELLED_PKG}
      LEFT JOIN ${partsMasterByWcl} pm ON pm.wcl_item_no = COALESCE(pi.part_no, pp.picking_part_no)
      WHERE pp.picking_order_id = ${orderId}
        AND (pi.id IS NOT NULL OR pp.picking_item_id IS NULL)
      ORDER BY pp.created_date, pp.id
    `
  );

  const groups = new Map<string, PackGroupRow>();
  for (const p of packages) {
    const key = [p.partNo, p.wclItemNo ?? "", p.dateCode ?? "", p.lotCode ?? "", p.scannedCoo ?? "", p.cow ?? ""].join("");
    let g = groups.get(key);
    if (!g) {
      g = {
        partNo: p.partNo,
        wclItemNo: p.wclItemNo,
        dateCode: p.dateCode,
        lotCode: p.lotCode,
        coo: p.scannedCoo,
        cow: p.cow,
        qty: 0,
        rescannedQty: 0,
        packages: [],
      };
      groups.set(key, g);
    }
    g.qty += p.qty;
    g.rescannedQty += p.rescannedQty;
    g.packages.push({
      id: p.id,
      qty: p.qty,
      rescannedQty: p.rescannedQty,
      shippingBoxId: p.shippingBoxId,
      labelVerified: p.labelVerified,
      labelBarcode: p.labelBarcode,
      coo: p.coo,
    });
  }

  const boxes = await listOrderBoxes(db, orderId);
  const scans = await listPackScans(db, orderId);

  const labeled = await labeledOrderIds(db, [orderId]);
  // Carton-rule discovery for the per-box outer label: the same live match
  // the finish prompt would have used, restricted to label_type='carton'.
  let cartonRule: { ruleId: string; name: string } | null = null;
  {
    const { matches } = await resolveLabelPrintRulesForOrder(db, orderId);
    const match = matches.find((m) => m.labelType === "carton");
    if (match) cartonRule = { ruleId: match.ruleId, name: match.name };
  }
  // Printed inner labels for the verify dialog: qrcode1 (or the first
  // non-empty string param) is the QR content; credited = MOQ chunks already
  // scanned = rescannedQty / qty-per-label (floor).
  const printedLabels: PackOrderDetail["printedLabels"] = [];
  if (labeled.has(orderId)) {
    const printRows = await queryAll<{ payload: { packageId: string; params: Record<string, unknown> }[] }>(
      db,
      sql`SELECT payload FROM label_prints WHERE picking_order_id = ${orderId} AND label_type IN ('item', 'item_box') ORDER BY created_date`
    );
    for (const pr of printRows) {
      for (const el of pr.payload) {
        if (!el?.packageId) continue;
        const params = el.params ?? {};
        const raw =
          Object.values(params).find((v) => typeof v === "string" && (v as string).includes("#") && (v as string).length > 4) ??
          Object.values(params).find((v) => typeof v === "string" && (v as string) !== "") ??
          "";
        const pkg = packages.find((p) => p.id === el.packageId);
        const qtyPerLabel = Number(params.qty) > 0 ? Number(params.qty) : 1;
        printedLabels.push({
          packageId: el.packageId,
          raw: String(raw),
          qty: qtyPerLabel,
          partNo: pkg?.partNo ?? String(params.mpn ?? ""),
          credited: Math.floor((pkg?.rescannedQty ?? 0) / Math.max(1, qtyPerLabel)),
        });
      }
    }
  }
  return {
    order: { ...order, labelMode: labeled.has(orderId), cartonRule },
    totals: {
      packageCount: packages.length,
      totalQty: packages.reduce((s, p) => s + p.qty, 0),
      rescannedQty: packages.reduce((s, p) => s + p.rescannedQty, 0),
      remainingCount: packages.filter((p) => p.rescannedQty < p.qty || p.shippingBoxId === null).length,
    },
    groups: [...groups.values()],
    boxes,
    scans,
    printedLabels,
  };
}

/** This order's pack-scan rows, oldest first — the box contents display. */
export async function listPackScans(db: DbOrTx, orderId: string): Promise<PackScanRow[]> {
  return queryAll<PackScanRow>(
    db,
    sql`SELECT id, picking_package_id AS "packageId", shipping_box_id AS "boxId", raw,
               part_no AS "partNo", wcl_item_no AS "wclItemNo",
               date_code AS "dateCode", lot_code AS "lotCode", coo, cow,
               qty, created_date AS "createdDate"
        FROM pack_scans WHERE picking_order_id = ${orderId}
        ORDER BY created_date, id`
  );
}

/** Boxes holding ≥1 of the order's packages, with contents summary. Contents
 *  = pack_scans ∪ pointer (a package's credited qty can span boxes). */
async function listOrderBoxes(db: DbOrTx, orderId: string): Promise<PackBoxRow[]> {
  return queryAll<PackBoxRow>(
    db,
    sql`
      SELECT sb.id,
             po.order_no AS "creatorOrderNo",
             (SELECT COUNT(*)::int FROM (
                SELECT ps.picking_package_id AS pid FROM pack_scans ps WHERE ps.shipping_box_id = sb.id
                UNION
                SELECT b.id FROM picking_packages b WHERE b.shipping_box_id = sb.id
              ) box_pkgs) AS "packageCount",
             COUNT(DISTINCT oq.pid)::int AS "orderPackageCount",
             COALESCE(array_agg(DISTINCT pp.coo) FILTER (WHERE pp.coo IS NOT NULL AND pp.coo <> ''), '{}') AS "coos",
             sb.shipped_at AS "shippedAt",
             (SELECT MAX(ts) FROM (
                SELECT ps.created_date AS ts FROM pack_scans ps WHERE ps.shipping_box_id = sb.id
                UNION ALL
                SELECT b.last_update_date FROM picking_packages b WHERE b.shipping_box_id = sb.id
              ) act) AS "lastActivityAt"
      FROM shipping_boxes sb
      JOIN (
        SELECT ps.shipping_box_id AS bid, ps.picking_package_id AS pid FROM pack_scans ps
         WHERE ps.picking_order_id = ${orderId} AND ps.shipping_box_id IS NOT NULL
        UNION
        SELECT p.shipping_box_id, p.id FROM picking_packages p
         WHERE p.picking_order_id = ${orderId} AND p.shipping_box_id IS NOT NULL
      ) oq ON oq.bid = sb.id
      JOIN picking_packages pp ON pp.id = oq.pid
      LEFT JOIN picking_orders po ON po.id = sb.picking_order_id
      GROUP BY sb.id, po.order_no
      ORDER BY sb.created_date DESC, sb.id DESC
    `
  );
}

/** Unshipped boxes with ≥1 package (pack_scans ∪ pointer) — the pack-page
 *  box switcher list. */
export async function listShippingBoxes(db: AppDb): Promise<ShippingBoxListRow[]> {
  return queryAll<ShippingBoxListRow>(
    db,
    sql`
      SELECT sb.id,
             sb.picking_order_id AS "creatorOrderId",
             po.order_no AS "creatorOrderNo",
             COUNT(DISTINCT bp.pid)::int AS "packageCount",
             COALESCE(array_agg(DISTINCT pp.coo) FILTER (WHERE pp.coo IS NOT NULL AND pp.coo <> ''), '{}') AS "coos",
             MAX(pp.last_update_date) AS "lastActivityAt"
      FROM shipping_boxes sb
      JOIN (
        SELECT ps.shipping_box_id AS bid, ps.picking_package_id AS pid FROM pack_scans ps WHERE ps.shipping_box_id IS NOT NULL
        UNION
        SELECT pp2.shipping_box_id, pp2.id FROM picking_packages pp2 WHERE pp2.shipping_box_id IS NOT NULL
      ) bp ON bp.bid = sb.id
      JOIN picking_packages pp ON pp.id = bp.pid
      LEFT JOIN picking_orders po ON po.id = sb.picking_order_id
      WHERE sb.shipped_at IS NULL
      GROUP BY sb.id, po.order_no
      ORDER BY MAX(pp.last_update_date) DESC, sb.id DESC
    `
  );
}

// ---------------------------------------------------------------------------
// Boxes
// ---------------------------------------------------------------------------

/** Create an empty box (creator = the pack order, informational). No status,
 *  no prefill. */
export async function createPackBox(
  db: AppDb,
  input: { orderId: string; actorId: string }
): Promise<{ id: string }> {
  return db.transaction(async (tx) => {
    const order = await queryGet<{ id: string }>(
      tx,
      sql`SELECT id FROM picking_orders WHERE id = ${input.orderId}`
    );
    if (!order) throw new HTTPException(404, { message: "pack_order_not_found" });
    await assertActor(tx, input.actorId);
    const id = await nextBoxId(tx, "S");
    const at = now();
    await queryRun(
      tx,
      sql`INSERT INTO shipping_boxes (id, picking_order_id, created_date, last_update_date)
          VALUES (${id}, ${input.orderId}, ${at}, ${at})`
    );
    await emitEvent(tx, {
      type: "packing.box_created",
      topics: ["/pack-orders", "/shipping-orders"],
      data: { boxId: id, orderId: input.orderId, actorId: input.actorId },
    });
    return { id };
  });
}

/** Delete an empty, unshipped box. */
export async function deletePackBox(db: AppDb, input: { boxId: string; actorId: string }): Promise<void> {
  return db.transaction(async (tx) => {
    const box = await queryGet<{ id: string; packageCount: number; scanCount: number }>(
      tx,
      sql`SELECT sb.id,
               (SELECT COUNT(*)::int FROM picking_packages pp WHERE pp.shipping_box_id = sb.id) AS "packageCount",
               (SELECT COUNT(*)::int FROM pack_scans ps WHERE ps.shipping_box_id = sb.id) AS "scanCount"
          FROM shipping_boxes sb WHERE sb.id = ${input.boxId}`
    );
    if (!box) throw new HTTPException(404, { message: "box_not_found" });
    if (box.packageCount > 0 || box.scanCount > 0) throw new HTTPException(409, { message: "box_not_empty" });
    await assertActor(tx, input.actorId);
    await queryRun(tx, sql`DELETE FROM shipping_boxes WHERE id = ${box.id} AND shipped_at IS NULL`);
    // Transition log: keeps the daily seq from reissuing this id (a printed
    // label may still reference it) — same rule as the old box cancel.
    await logTransition(tx, {
      entityType: "shipping_box",
      entityId: box.id,
      fromState: "packed",
      toState: "deleted",
      actorId: input.actorId,
      metadata: {},
    });
    await emitEvent(tx, {
      type: "packing.box_updated",
      topics: ["/pack-orders", "/shipping-orders"],
      data: { boxId: box.id, actorId: input.actorId, deleted: true },
    });
  });
}

/** Correction path: move a package between boxes / out of a box (boxId null).
 *  Credits untouched; the one-COO-per-box rule applies when boxing. */
export async function movePackage(
  db: AppDb,
  input: { packageId: string; boxId: string | null; actorId: string }
): Promise<void> {
  return db.transaction(async (tx) => {
    const pkg = await queryGet<{ id: string; coo: string | null }>(
      tx,
      sql`SELECT id, coo FROM picking_packages WHERE id = ${input.packageId}`
    );
    if (!pkg) throw new HTTPException(404, { message: "package_not_found" });
    await assertActor(tx, input.actorId);
    if (input.boxId !== null) {
      const box = await queryGet<{ id: string }>(
        tx,
        sql`SELECT id FROM shipping_boxes WHERE id = ${input.boxId} AND shipped_at IS NULL`
      );
      if (!box) throw new HTTPException(404, { message: "box_not_found" });
      await assertBoxCooCompatible(tx, box.id, pkg.coo);
    }
    await queryRun(
      tx,
      sql`UPDATE picking_packages SET shipping_box_id = ${input.boxId}, last_update_date = ${now()} WHERE id = ${pkg.id}`
    );
    await queryRun(
      tx,
      sql`UPDATE pack_scans SET shipping_box_id = ${input.boxId}, last_update_date = ${now()} WHERE picking_package_id = ${pkg.id}`
    );
    await emitEvent(tx, {
      type: "packing.box_updated",
      topics: ["/pack-orders", "/shipping-orders"],
      data: { packageId: pkg.id, boxId: input.boxId, actorId: input.actorId },
    });
  });
}

// ---------------------------------------------------------------------------
// Pack scan
// ---------------------------------------------------------------------------

export interface ScanIdentity {
  parsed?: {
    itemId?: string | null;
    qty?: number | null;
    coo?: string | null;
    dateCode?: string | null;
    lotCode?: string | null;
    cow?: string | null;
    wclItemNo?: string | null;
    /** Supplier-template serial (present only when the template has a serial
     *  segment — OCR scans never carry one). Gates the perfect-match
     *  attribution below. */
    serialNo?: string | null;
  };
}

interface CandidatePackage {
  id: string;
  qty: number;
  rescannedQty: number;
  partNo: string;
  wclItemNo: string | null;
  dateCode: string | null;
  lotCode: string | null;
  scannedCoo: string | null;
  cow: string | null;
  coo: string | null;
  labelBarcode: string | null;
  labelVerified: boolean;
  orderId: string;
}

function mismatch(fields: string[]): HTTPException {
  return new HTTPException(409, {
    res: new Response(JSON.stringify({ error: "label_item_mismatch", fields }), {
      status: 409,
      headers: { "content-type": "application/json" },
    }),
  });
}

/** Candidate packages of one order (non-cancelled set, INCLUDING fully
 *  credited ones — the matcher reports 'already-done' when a part matches but
 *  nothing remains). */
async function loadCandidates(tx: DbOrTx, orderId: string): Promise<CandidatePackage[]> {
  return queryAll<CandidatePackage>(
    tx,
    sql`
      SELECT pp.id, pp.qty, pp.rescanned_qty AS "rescannedQty",
             pp.label_barcode AS "labelBarcode", pp.label_verified AS "labelVerified",
             pp.picking_order_id AS "orderId",
             ${partIdentitySelect()}
      FROM picking_packages pp
      ${NON_CANCELLED_PKG}
      LEFT JOIN ${partsMasterByWcl} pm ON pm.wcl_item_no = COALESCE(pi.part_no, pp.picking_part_no)
      WHERE pp.picking_order_id = ${orderId}
        AND (pi.id IS NOT NULL OR pp.picking_item_id IS NULL)
      ORDER BY pp.created_date, pp.id
      -- Row locks: a concurrent cross-order scan on the same package must
      -- read the credited rescanned_qty, not a stale value (over-credit).
      -- OF pp — FOR UPDATE is not allowed on the nullable side of a join.
      FOR UPDATE OF pp
    `
  );
}

/** Aggregate matcher (port of the retired client measuringAggregateMatch):
 *  totals per part + batch fields, exact-label raw gate, FIFO partial credit
 *  plan. Returns null when nothing matches / qty exceeds the remaining. */
function matchCandidates(
  candidates: CandidatePackage[],
  scan: { partNo?: string | null; wclItemNo?: string | null; qty: number; dateCode?: string | null; lotCode?: string | null; coo?: string | null; cow?: string | null; serialNo?: string | null },
  raw: string,
  format: DateCodeFormat
): { credits: { packageId: string; qty: number }[] } | "already-done" | null {
  const scannedKeys = [scan.partNo, scan.wclItemNo]
    .filter((v): v is string => !!v)
    .map((v) => normalizePartNo(v));
  if (scannedKeys.length === 0) return null;

  // Physical-label gates (operator specs 2026-11-19 + 2026-11-21): a scanned
  // raw equal to a package's stored pick-time raw IS that physical reel — it
  // credits exactly that package, never FIFO across siblings. The serialNo
  // gate runs only when the supplier template carries a serial (OCR scans
  // never do). Batch fields deliberately do NOT reject here — pack-time
  // date/lot/COO may differ from the pick-time anchor.
  const trimmedRaw = raw.trim();
  if (trimmedRaw) {
    const exact = candidates.filter((c) => !!c.labelBarcode && c.labelBarcode.trim() === trimmedRaw);
    if (exact.length > 0) {
      // The physical label owns whatever remains of its package — credit up
      // to the remaining (partial credits), never spilling to siblings.
      let left = scan.qty;
      const credits: { packageId: string; qty: number }[] = [];
      for (const c of exact) {
        if (left <= 0) break;
        const take = Math.min(left, c.qty - c.rescannedQty);
        if (take > 0) {
          credits.push({ packageId: c.id, qty: take });
          left -= take;
        }
      }
      if (credits.length === 0) return "already-done";
      return { credits };
    }
  }

  // WCL-item-no preference: a scanned wclItemNo narrows the pool first.
  const scannedWcl = scan.wclItemNo ? normalizePartNo(scan.wclItemNo) : null;
  let pool = candidates;
  if (scannedWcl) {
    const byWcl = candidates.filter((c) =>
      [c.partNo, c.wclItemNo].filter((v): v is string => !!v).map((v) => normalizePartNo(v)).includes(scannedWcl)
    );
    if (byWcl.length > 0) pool = byWcl;
  }
  // Part-level matching only: the scan's batch fields are recorded on the
  // pack-scan row for display, but do NOT constrain the credit target —
  // pack-time date/lot/COO may legitimately differ from pick truth.
  const eligible = pool.filter((c) => {
    const keys = [c.partNo, c.wclItemNo].filter((v): v is string => !!v).map((v) => normalizePartNo(v));
    return keys.some((k) => scannedKeys.includes(k));
  });
  if (eligible.length === 0) return null;
  return creditPackages(eligible, scan.qty);
}

/** FIFO credit plan across the given packages (partial allowed, capped at
 *  remaining). 'already-done' when matches exist but are fully credited. */
function creditPackages(
  eligible: CandidatePackage[],
  qty: number
): { credits: { packageId: string; qty: number }[] } | "already-done" | null {
  let left = qty;
  const credits: { packageId: string; qty: number }[] = [];
  for (const c of eligible) {
    if (left <= 0) break;
    const take = Math.min(left, c.qty - c.rescannedQty);
    if (take > 0) {
      credits.push({ packageId: c.id, qty: take });
      left -= take;
    }
  }
  if (credits.length === 0) return "already-done";
  if (left > 0) return null;
  return { credits };
}

/** True when every non-cancelled package of the order is fully packed. */
async function isPackComplete(tx: DbOrTx, orderId: string): Promise<boolean> {
  const row = await queryGet<{ remaining: number }>(
    tx,
    sql`
      SELECT COUNT(*)::int AS "remaining"
      FROM picking_packages pp
      ${NON_CANCELLED_PKG}
      WHERE pp.picking_order_id = ${orderId}
        AND (pi.id IS NOT NULL OR pp.picking_item_id IS NULL)
        AND (pp.rescanned_qty < pp.qty OR pp.shipping_box_id IS NULL)
    `
  );
  return (row?.remaining ?? 0) === 0;
}

export interface PackScanResult {
  orderId: string;
  boxId: string;
  credited: { packageId: string; qty: number }[];
  /** True when every picked unit is now packed — the operator CONFIRMS on the
   *  page (POST /pack-orders/:id/complete) before the order really completes. */
  orderReady: boolean;
}

/**
 * The pack scan (spec 2026-11-20): one transaction that matches the decoded
 * identity (+ raw for label dedupe) against pick truth, credits
 * rescanned_qty, writes shipping_box_id and enforces the one-COO-per-box
 * rule. The page order holds the work-lock; cross-order credits are allowed
 * onto other pick-finished, label-clear orders only.
 */
export async function scanPack(
  db: AppDb,
  input: {
    orderId: string;
    raw: string;
    /** Target box — required unless newBox (box-per-item mode). */
    boxId?: string;
    /** Box-per-item mode (operator request 2026-12): create a FRESH box for
     *  this scan inside the same tx — one scan, one box, no orphan empty box
     *  when the match later rejects. Mutually exclusive with boxId. */
    newBox?: boolean;
    identity?: ScanIdentity;
    qty?: number;
    actorId: string;
  }
): Promise<PackScanResult> {
  return db.transaction(async (tx) => {
    const format = dateCodeFormat();
    const raw = input.raw.trim();
    if (!raw) throw new HTTPException(400, { message: "raw_required" });

    // 1. Page order + work-lock + box.
    const order = await queryGet<{
      id: string;
      status: string;
      labelingPending: boolean;
      labelPrintingPending: boolean;
      workingBy: string | null;
      workingAt: Date | null;
    }>(
      tx,
      sql`SELECT id, status, labeling_pending AS "labelingPending", label_printing_pending AS "labelPrintingPending",
                 working_by AS "workingBy", working_at AS "workingAt"
          FROM picking_orders WHERE id = ${input.orderId}`
    );
    if (!order) throw new HTTPException(404, { message: "pack_order_not_found" });
    if (order.status !== "picking_finished") {
      throw new HTTPException(409, { message: "pack_order_not_ready" });
    }
    if (order.labelingPending || order.labelPrintingPending) {
      throw new HTTPException(409, { message: "pack_order_labels_pending" });
    }
    await assertActor(tx, input.actorId);
    const expiry = new Date(Date.now() - 10 * 60 * 1000);
    if (!order.workingBy || order.workingAt === null || order.workingAt < expiry || order.workingBy !== input.actorId) {
      const holder = order.workingBy
        ? await queryGet<{ name: string | null }>(tx, sql`SELECT display_name AS name FROM users WHERE id = ${order.workingBy}`)
        : undefined;
      throw order.workingBy && order.workingBy !== input.actorId && order.workingAt !== null && order.workingAt >= expiry
        ? lockHeldResponse(order.workingBy, holder?.name ?? null)
        : new HTTPException(409, { message: "pack_lock_required" });
    }
    if (input.newBox && input.boxId) {
      throw new HTTPException(400, { message: "box_id_not_allowed_with_new_box" });
    }
    const at0 = now();
    let box: { id: string; shippedAt: Date | null } | undefined;
    if (input.newBox) {
      const id = await nextBoxId(tx, "S");
      await queryRun(
        tx,
        sql`INSERT INTO shipping_boxes (id, picking_order_id, created_date, last_update_date)
            VALUES (${id}, ${order.id}, ${at0}, ${at0})`
      );
      box = { id, shippedAt: null };
      await emitEvent(tx, {
        type: "packing.box_created",
        topics: ["/pack-orders", "/shipping-orders"],
        data: { boxId: id, orderId: order.id, actorId: input.actorId },
      });
    } else {
      if (!input.boxId) throw new HTTPException(400, { message: "box_id_required" });
      box = await queryGet<{ id: string; shippedAt: Date | null }>(
        tx,
        sql`SELECT id, shipped_at AS "shippedAt" FROM shipping_boxes WHERE id = ${input.boxId}`
      );
      if (!box) throw new HTTPException(404, { message: "box_not_found" });
      if (box.shippedAt) throw new HTTPException(409, { message: "box_already_shipped" });
    }

    // 2. Scan fields.
    const parsed = input.identity?.parsed ?? {};
    const scanQty = input.qty ?? parsed.qty ?? undefined;
    if (scanQty === undefined || !Number.isInteger(scanQty) || scanQty <= 0) {
      throw new HTTPException(400, { message: "qty_must_be_positive_integer" });
    }
    const scan = {
      partNo: parsed.itemId ?? undefined,
      wclItemNo: parsed.wclItemNo ?? undefined,
      qty: scanQty,
      dateCode: parsed.dateCode ?? undefined,
      lotCode: parsed.lotCode ?? undefined,
      coo: parsed.coo ?? undefined,
      cow: parsed.cow ?? undefined,
      serialNo: parsed.serialNo ?? undefined,
    };

    // 3. Match against THIS order only (operator decision 2026-11-22: the
    // cross-order fallback is gone — a scan never credits another order's
    // package; a mis-scanned label names the order that owns it instead).
    const own = await loadCandidates(tx, order.id);
    // Labeling-apply gate (spec 2026-11-28-labeling-apply-verify): a labeled
    // order packs ONLY after its printed inner labels were all applied +
    // verified at the labeling stage (貼標). Until then every scan 409s
    // naming the labeling task; after it, a verified package credits its
    // FULL qty in one product scan (no MOQ chunking at pack — MOQ lives in
    // printing + labeling only).
    const labeled = (await labeledOrderIds(tx, [order.id])).has(order.id);
    if (labeled) {
      const unapplied = await labelingApplyGate(tx, order.id);
      if (unapplied > 0) {
        throw new HTTPException(409, {
          res: new Response(
            JSON.stringify({ error: "labeling_pending", unapplied }),
            { status: 409, headers: { "content-type": "application/json" } }
          ),
        });
      }
    }
    const ownMatch = matchCandidates(own, scan, raw, format);
    let credits: { packageId: string; qty: number }[] | null = null;
    if (ownMatch === "already-done") {
      // Label mode: a raw re-scan of an already-used inner label names the
      // mistake precisely (dedupe wins over the generic message).
      if ((await labeledOrderIds(tx, [order.id])).has(order.id)) {
        const used = await queryGet<{ packageId: string | null }>(
          tx,
          sql`SELECT el ->> 'packageId' AS "packageId"
              FROM label_prints lp, jsonb_array_elements(lp.payload) el
              WHERE lp.picking_order_id = ${order.id}
                AND lp.label_type IN ('item', 'item_box')
                AND el ->> 'packageId' IS NOT NULL
                AND ${paramsContainRaw(raw)}
                AND EXISTS (
                  SELECT 1 FROM picking_packages uv
                  WHERE uv.id = el ->> 'packageId' AND uv.label_verified
                )
              LIMIT 1`
        );
        if (used) throw new HTTPException(409, { message: "label_already_used" });
      }
      throw new HTTPException(409, { message: "pack_already_done" });
    }
    credits = ownMatch?.credits ?? null;
    if (!credits || credits.length === 0) {
      // Exact-label reject: the raw IS some package's pick-time label, but
      // the parsed fields ruled it out — fail loudly (2026-11-19 rule).
      const labeled = await queryGet<{ id: string }>(
        tx,
        sql`SELECT id FROM picking_packages WHERE label_barcode = ${raw} AND rescanned_qty < qty LIMIT 1`
      );
      if (labeled) throw mismatch(["dateCode"]);
      // Scan-mistake hint: name the order that actually owns this label or
      // part key, so the operator knows which pack page to open.
      const owner = await queryGet<{ orderNo: string }>(
        tx,
        sql`SELECT po.order_no AS "orderNo"
            FROM picking_packages pp
            JOIN picking_orders po ON po.id = pp.picking_order_id
            ${NON_CANCELLED_PKG}
            WHERE pp.picking_order_id <> ${order.id}
              AND po.status = 'picking_finished'
              AND (pi.id IS NOT NULL OR pp.picking_item_id IS NULL)
              AND (pp.label_barcode = ${raw}
                ${scan.partNo ? sql`OR COALESCE(pp.scanned_part_no, pi.part_no, pp.picking_part_no) = ${scan.partNo}` : sql``}
                ${scan.wclItemNo ? sql`OR COALESCE(pp.scanned_wcl_item_no, pp.picking_part_no) = ${scan.wclItemNo}` : sql``})
            -- deterministic owner: the exact physical label first, then order no
            ORDER BY (pp.label_barcode = ${raw}) DESC, po.order_no ASC
            LIMIT 1`
      );
      if (owner) {
        throw new HTTPException(409, {
          res: new Response(JSON.stringify({ error: "label_belongs_to_other_order", orderNo: owner.orderNo }), {
            status: 409,
            headers: { "content-type": "application/json" },
          }),
        });
      }
      throw new HTTPException(409, { message: "no_pack_match" });
    }

    // Duplicate guard (operator feedback 2026-11-21): one barcode credits
    // once per order's pack session — a repeat scan of the same raw is
    // rejected even while aggregate remaining exists. Owner rule
    // (2026-12-13): the raw key applies ONLY when the scan decoded a serial
    // — serial-less labels (OKAYA) share byte-identical raws across
    // different reels; the aggregate remaining/qty matcher is the protection.
    if (scan.serialNo) {
      const dup = await queryGet<{ id: string }>(
        tx,
        sql`SELECT id FROM pack_scans WHERE picking_order_id = ${order.id} AND raw = ${raw} LIMIT 1`
      );
      if (dup) throw new HTTPException(409, { message: "pack_scan_duplicate" });
    }

    // 4. Label mode of the credited order: the raw must be that order's
    // printed inner label (dedupe via the print row's package link); the
    // decoded identity then hard-compares against the anchored values. A raw
    // matching no print row falls back to the plain aggregate credit above.
    const creditedPackages = await queryAll<CandidatePackage>(
      tx,
      sql`
        SELECT pp.id, pp.qty, pp.rescanned_qty AS "rescannedQty",
               pp.label_barcode AS "labelBarcode", pp.label_verified AS "labelVerified",
               pp.picking_order_id AS "orderId",
               ${partIdentitySelect()}
        FROM picking_packages pp
        ${NON_CANCELLED_PKG}
        LEFT JOIN ${partsMasterByWcl} pm ON pm.wcl_item_no = COALESCE(pi.part_no, pp.picking_part_no)
        WHERE pp.id IN (${sql.join(credits.map((c) => sql`${c.packageId}`), sql`, `)})
      `
    );
    const byId = new Map(creditedPackages.map((p) => [p.id, p]));

    let labelModePackageId: string | null = null;
    let finalCredits = credits;

    // 5. One COO per box over the resulting composition — judged by what the
    // scanned label actually carries (pack-time batch may differ from pick).
    await assertBoxCooCompatible(tx, box.id, scan.coo ?? null);

    // 6. Credit + box write + the pack-scan record (one row per credited
    // portion — the page lists these per box; moves/removes target them).
    // Monotonic within the pack session; no resets.
    const at = now();
    for (const credit of finalCredits) {
      const pkg = byId.get(credit.packageId);
      await queryRun(
        tx,
        sql`UPDATE picking_packages
            SET rescanned_qty = rescanned_qty + ${credit.qty},
                shipping_box_id = ${box.id},
                verified = true, verify_verified = true,
                label_verified = CASE WHEN ${labelModePackageId ?? ""} = ${credit.packageId} THEN true ELSE label_verified END,
                label_verified_at = CASE WHEN ${labelModePackageId ?? ""} = ${credit.packageId} THEN ${at} ELSE label_verified_at END,
                label_verified_by = CASE WHEN ${labelModePackageId ?? ""} = ${credit.packageId} THEN ${input.actorId} ELSE label_verified_by END,
                last_update_date = ${at}
            WHERE id = ${credit.packageId}`
      );
      await queryRun(
        tx,
        sql`INSERT INTO pack_scans
              (id, picking_order_id, picking_package_id, shipping_box_id, raw,
               part_no, wcl_item_no, date_code, lot_code, coo, cow, serial_no, qty, actor_id, created_date, last_update_date)
            VALUES (${newId()}, ${order.id}, ${credit.packageId}, ${box.id}, ${raw},
                    ${scan.partNo ?? pkg?.partNo ?? ""}, ${scan.wclItemNo ?? null},
                    ${scan.dateCode ? toCanonicalDateCode(scan.dateCode, format) : null},
                    ${scan.lotCode ?? null}, ${scan.coo ?? null}, ${scan.cow ?? null}, ${scan.serialNo ?? null},
                    ${credit.qty}, ${input.actorId}, ${at}, ${at})`
      );
      await logTransition(tx, {
        entityType: "picking_package",
        entityId: credit.packageId,
        fromState: "unverified",
        toState: "verified",
        actorId: input.actorId,
        metadata: { qty: credit.qty, box: box.id },
      });
    }

    // 7. Readiness only — completing the pack is the operator's explicit
    // confirm (spec feedback 2026-11-21), not a side effect of the last scan.
    const orderReady = await isPackComplete(tx, order.id);

    await emitEvent(tx, {
      type: "packing.scan_credited",
      topics: ["/pack-orders", "/shipping-orders"],
      data: { orderId: order.id, boxId: box.id, credited: finalCredits, actorId: input.actorId, orderReady },
    });
    return { orderId: order.id, boxId: box.id, credited: finalCredits, orderReady };
  });
}

/** Operator-confirmed completion (feedback 2026-11-21): every picked unit
 *  must be packed (rescanned + boxed); stamps the confirmation and releases
 *  the work-lock — the order drops off the pack queue. */
export async function confirmPackComplete(
  db: AppDb,
  input: { orderId: string; actorId: string }
): Promise<{ id: string; orderNo: string }> {
  return db.transaction(async (tx) => {
    const order = await queryGet<{ id: string; orderNo: string; status: string; packConfirmedAt: Date | null }>(
      tx,
      sql`SELECT id, order_no AS "orderNo", status, pack_confirmed_at AS "packConfirmedAt"
          FROM picking_orders WHERE id = ${input.orderId}`
    );
    if (!order) throw new HTTPException(404, { message: "pack_order_not_found" });
    if (order.status !== "picking_finished") {
      throw new HTTPException(409, { message: "pack_order_not_ready" });
    }
    await assertActor(tx, input.actorId);
    const remaining = await queryGet<{ c: number }>(
      tx,
      sql`SELECT COUNT(*)::int AS c
          FROM picking_packages pp
          ${NON_CANCELLED_PKG}
          WHERE pp.picking_order_id = ${order.id}
            AND (pi.id IS NOT NULL OR pp.picking_item_id IS NULL)
            AND (pp.rescanned_qty < pp.qty OR pp.shipping_box_id IS NULL)`
    );
    if ((remaining?.c ?? 0) > 0) throw new HTTPException(409, { message: "pack_not_ready" });
    const at = now();
    await queryRun(
      tx,
      sql`UPDATE picking_orders SET pack_confirmed_at = ${at}, pack_confirmed_by = ${input.actorId}, last_update_date = ${at}
          WHERE id = ${order.id}`
    );
    await releaseWorkLock(tx, { orderId: order.id, actorId: input.actorId });
    await logTransition(tx, {
      entityType: "picking_order",
      entityId: order.id,
      fromState: "packing",
      toState: "pack_confirmed",
      actorId: input.actorId,
      metadata: {},
    });
    await emitEvent(tx, {
      type: "packing.box_updated",
      topics: ["/pack-orders", "/shipping-orders"],
      data: { orderId: order.id, actorId: input.actorId, confirmed: true },
    });
    return { id: order.id, orderNo: order.orderNo };
  });
}

// ---------------------------------------------------------------------------
// Pack scan corrections — move between boxes / remove a scan (operator
// feedback 2026-11-21: the scan row is the movable/removable unit).
// ---------------------------------------------------------------------------

/** Move one pack scan to another unshipped box. The credited package's box
 *  follows its latest scan (last write wins). */
export async function movePackScan(
  db: AppDb,
  input: { scanId: string; boxId: string; actorId: string }
): Promise<void> {
  return db.transaction(async (tx) => {
    const scan = await queryGet<{ id: string; packageId: string; coo: string | null }>(
      tx,
      sql`SELECT id, picking_package_id AS "packageId", coo FROM pack_scans WHERE id = ${input.scanId}`
    );
    if (!scan) throw new HTTPException(404, { message: "pack_scan_not_found" });
    const box = await queryGet<{ id: string }>(
      tx,
      sql`SELECT id FROM shipping_boxes WHERE id = ${input.boxId} AND shipped_at IS NULL`
    );
    if (!box) throw new HTTPException(404, { message: "box_not_found" });
    await assertActor(tx, input.actorId);
    // Same one-COO-per-box rule the scan path enforces (review 2026-11-22).
    await assertBoxCooCompatible(tx, box.id, scan.coo);
    await queryRun(tx, sql`UPDATE pack_scans SET shipping_box_id = ${box.id}, last_update_date = ${now()} WHERE id = ${scan.id}`);
    await queryRun(tx, sql`UPDATE picking_packages SET shipping_box_id = ${box.id}, last_update_date = ${now()} WHERE id = ${scan.packageId}`);
    await emitEvent(tx, {
      type: "packing.box_updated",
      topics: ["/pack-orders", "/shipping-orders"],
      data: { scanId: scan.id, boxId: box.id, actorId: input.actorId },
    });
  });
}

/** Remove one pack scan: rolls back its credit on the package (rescanned_qty
 *  floored at 0; the box clears when nothing credited remains), deletes the
 *  row (freeing the raw for a re-scan) and re-checks completion — the order
 *  re-enters the queue when left incomplete. */
export async function removePackScan(db: AppDb, input: { scanId: string; actorId: string }): Promise<void> {
  return db.transaction(async (tx) => {
    const scan = await queryGet<{ id: string; orderId: string; packageId: string; qty: number }>(
      tx,
      sql`SELECT id, picking_order_id AS "orderId", picking_package_id AS "packageId", qty
          FROM pack_scans WHERE id = ${input.scanId}`
    );
    if (!scan) throw new HTTPException(404, { message: "pack_scan_not_found" });
    await assertActor(tx, input.actorId);
    await queryRun(tx, sql`DELETE FROM pack_scans WHERE id = ${scan.id}`);
    await queryRun(
      tx,
      sql`UPDATE picking_packages
          SET rescanned_qty = GREATEST(0, rescanned_qty - ${scan.qty}),
              verified = rescanned_qty - ${scan.qty} > 0,
              verify_verified = rescanned_qty - ${scan.qty} > 0,
              last_update_date = ${now()}
          WHERE id = ${scan.packageId}`
    );
    // The package's box = its latest remaining scan's box (NULL when none).
    const latest = await queryGet<{ boxId: string | null }>(
      tx,
      sql`SELECT shipping_box_id AS "boxId" FROM pack_scans
          WHERE picking_package_id = ${scan.packageId}
          ORDER BY created_date DESC, id DESC LIMIT 1`
    );
    await queryRun(
      tx,
      sql`UPDATE picking_packages SET shipping_box_id = ${latest?.boxId ?? null}, last_update_date = ${now()}
          WHERE id = ${scan.packageId}`
    );
    // A correction after confirmation re-opens the order.
    await queryRun(
      tx,
      sql`UPDATE picking_orders SET pack_confirmed_at = NULL, pack_confirmed_by = NULL, last_update_date = ${now()}
          WHERE id = ${scan.orderId} AND pack_confirmed_at IS NOT NULL`
    );
    await emitEvent(tx, {
      type: "packing.box_updated",
      topics: ["/pack-orders", "/shipping-orders"],
      data: { scanId: scan.id, orderId: scan.orderId, actorId: input.actorId, removed: true },
    });
  });
}

// ---------------------------------------------------------------------------
// Box per item (operator request 2026-12-xx): one new box per selected pack
// scan — the operator scans everything into one box, then splits each scan
// (the 支 unit) into its own box in one transaction. Credits untouched; the
// package pointer follows its scan (same last-write-wins as movePackScan).
// ---------------------------------------------------------------------------

export interface BoxPerItemResult {
  items: { scanId: string; packageId: string; boxId: string }[];
}

export async function boxPerItem(
  db: AppDb,
  input: { orderId: string; scanIds: string[]; actorId: string }
): Promise<BoxPerItemResult> {
  const scanIds = [...new Set(input.scanIds)];
  if (scanIds.length === 0) throw new HTTPException(400, { message: "scan_ids_required" });
  return db.transaction(async (tx) => {
    const order = await queryGet<{ id: string }>(
      tx,
      sql`SELECT id FROM picking_orders WHERE id = ${input.orderId}`
    );
    if (!order) throw new HTTPException(404, { message: "pack_order_not_found" });
    await assertActor(tx, input.actorId);
    const scans = await queryAll<{ id: string; packageId: string; coo: string | null }>(
      tx,
      sql`SELECT id, picking_package_id AS "packageId", coo FROM pack_scans
          WHERE picking_order_id = ${input.orderId}
            AND id IN (${sql.join(scanIds.map((id) => sql`${id}`), sql`, `)})`
    );
    if (scans.length !== scanIds.length) throw new HTTPException(404, { message: "pack_scan_not_found" });
    const at = now();
    const items: BoxPerItemResult["items"] = [];
    for (const scan of scans) {
      const id = await nextBoxId(tx, "S");
      await queryRun(
        tx,
        sql`INSERT INTO shipping_boxes (id, picking_order_id, created_date, last_update_date)
            VALUES (${id}, ${input.orderId}, ${at}, ${at})`
      );
      // Same one-COO-per-box rule as every boxing path (trivially true for
      // a fresh box, kept for consistency).
      await assertBoxCooCompatible(tx, id, scan.coo);
      await queryRun(
        tx,
        sql`UPDATE pack_scans SET shipping_box_id = ${id}, last_update_date = ${at} WHERE id = ${scan.id}`
      );
      await queryRun(
        tx,
        sql`UPDATE picking_packages SET shipping_box_id = ${id}, last_update_date = ${at} WHERE id = ${scan.packageId}`
      );
      items.push({ scanId: scan.id, packageId: scan.packageId, boxId: id });
      await emitEvent(tx, {
        type: "packing.box_created",
        topics: ["/pack-orders", "/shipping-orders"],
        data: { boxId: id, orderId: input.orderId, actorId: input.actorId },
      });
    }
    await emitEvent(tx, {
      type: "packing.box_updated",
      topics: ["/pack-orders", "/shipping-orders"],
      data: { orderId: input.orderId, actorId: input.actorId, boxPerItem: true },
    });
    return { items };
  });
}

// ---------------------------------------------------------------------------
// Outer (carton) label — per box, from the pack page (spec §10)
// ---------------------------------------------------------------------------

/** Print the outer carton label for one box: the active carton rule of the
 *  box's creator order, param rows filtered to this box. Reprints allowed;
 *  recorded in label_prints with the shippingBoxId link. */
export async function printCartonLabel(
  db: AppDb,
  input: {
    boxId: string;
    ruleId: string;
    actorId: string;
    printer?: { serviceId: string; deviceKey: string };
  }
): Promise<{ labelCount: number; jobs: unknown }> {
  const box = await queryGet<{ id: string; pickingOrderId: string | null; packageCount: number; shippedAt: Date | null }>(
    db,
    sql`SELECT sb.id, sb.picking_order_id AS "pickingOrderId",
               (SELECT COUNT(*)::int FROM (
                  SELECT ps.picking_package_id AS pid FROM pack_scans ps WHERE ps.shipping_box_id = sb.id
                  UNION
                  SELECT pp.id FROM picking_packages pp WHERE pp.shipping_box_id = sb.id
                ) box_pkgs) AS "packageCount",
               sb.shipped_at AS "shippedAt"
        FROM shipping_boxes sb WHERE sb.id = ${input.boxId}`
  );
  if (!box) throw new HTTPException(404, { message: "box_not_found" });
  if (box.packageCount === 0) throw new HTTPException(409, { message: "box_empty" });
  if (box.shippedAt) throw new HTTPException(409, { message: "box_already_shipped" });
  if (!box.pickingOrderId) throw new HTTPException(409, { message: "box_has_no_creator_order" });
  const rule = await queryGet<{ id: string; active: boolean; labelType: string }>(
    db,
    sql`SELECT id, active, label_type AS "labelType" FROM label_print_rules WHERE id = ${input.ruleId}`
  );
  if (!rule) throw new HTTPException(404, { message: "label_print_rule_not_found" });
  if (!rule.active) throw new HTTPException(409, { message: "label_print_rule_inactive" });
  if (rule.labelType !== "carton") throw new HTTPException(409, { message: "carton_rule_mismatch" });
  await assertActor(db, input.actorId);

  const { matches } = await resolveLabelPrintRulesForOrder(db, box.pickingOrderId);
  const match = matches.find((m) => m.ruleId === input.ruleId);
  if (!match) throw new HTTPException(409, { message: "label_rule_no_longer_matches" });

  const order: PickingOrderDetail = await getPickingOrderDetail(db, box.pickingOrderId, null);
  const rows = (await buildLinkedLabelPrintParams({ db, order, match })).filter(
    (r) => r.shippingBoxId === box.id
  );
  if (rows.length === 0) throw new HTTPException(400, { message: "printing_params_required" });

  const data = (await dynamicPrint({
    templateId: match.printTemplateId,
    printingParams: rows.map((r) => r.params),
    copies: 1,
    mode: "auto",
    orientation: "portrait",
    ...(input.printer
      ? { serviceId: input.printer.serviceId, deviceKey: input.printer.deviceKey, printerName: input.printer.deviceKey }
      : {}),
  })) as { jobs?: unknown };
  const jobs = data?.jobs ?? [];

  await db.insert(labelPrints).values({
    id: newId(),
    pickingOrderId: box.pickingOrderId,
    ruleId: match.ruleId,
    labelType: match.labelType,
    printTemplateId: match.printTemplateId,
    printerName: input.printer?.deviceKey ?? null,
    serviceId: input.printer?.serviceId ?? null,
    deviceKey: input.printer?.deviceKey ?? null,
    expectedLabelCount: rows.length,
    payload: rows,
    result: jobs,
    printedBy: input.actorId,
    createdDate: now(),
    lastUpdateDate: now(),
  });
  await emitEvent(db, {
    type: "packing.carton_printed",
    topics: ["/pack-orders", "/shipping-orders"],
    data: { boxId: box.id, orderId: box.pickingOrderId, actorId: input.actorId },
  });
  return { labelCount: rows.length, jobs };
}
