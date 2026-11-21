import { newId } from "./id.js";
import { HTTPException } from "hono/http-exception";
import { sql } from "drizzle-orm";
import type { AppDb } from "../db.js";
import { queryAll, queryGet, queryRun } from "./query.js";
import { partsMasterByWcl } from "./partsMaster.js";
import { transactionLogs } from "./schema/index.js";
import { emitEvent } from "./events.js";
import { now } from "./now.js";
import { isStepEnabled } from "../config.js";

// ---------------------------------------------------------------------------
// Per-box shipping feed for the admin console (2026-08-11 box-scoped design).
// Shipping follows the BOX, not the order: the feed lists closed, unshipped
// boxes — gated on the box's completed verify task when the verify step is
// enabled ("measured" ≡ closed). Shipping stamps the box (shipped_at /
// shipped_by); a picking order derives 'shipped' once all its items are
// boxed, no package is unboxed, and every box holding its packages is
// shipped. A box may hold packages from several orders (cross-order packing).
// ---------------------------------------------------------------------------

export interface ShippingOrderRow {
  boxId: string;
  orderNos: string[];
  shipTos: string[];
  packageCount: number;
  /** Packaging step: every non-cancelled order holding packages in this box
   *  has been packaged (spec 2026-11-10-packaging-shipping-steps-design.md). */
  packaged: boolean;
  /** Last box activity (label kept for API compatibility — was "closed at"). */
  closedAt: Date;
}

/** SQL predicate shared by the feed and shipShippingBox's readiness re-check.
 *  Pack-at-verify (spec 2026-11-20): a box ships when it holds ≥1 package and
 *  is unshipped — no close/verify gates. While the packaging step is on, every
 *  non-cancelled order holding packages in the box must be packaged first
 *  (spec 2026-11-10-packaging-shipping-steps-design.md).
 *  Box contents = pack_scans ∪ the packages.shipping_box_id pointer: a
 *  package's credited qty can span several boxes via scans, so the pointer
 *  alone is last-write-wins (2026-11-21). */
function readyToShipWhere() {
  return sql`sb.shipped_at IS NULL
    AND EXISTS (
      SELECT 1 FROM (
        SELECT ps.picking_package_id AS pid FROM pack_scans ps WHERE ps.shipping_box_id = sb.id
        UNION
        SELECT pe.id FROM picking_packages pe WHERE pe.shipping_box_id = sb.id
      ) box_pkgs)
    AND (${!isStepEnabled("packaging")} OR NOT EXISTS (
      SELECT 1 FROM (
        SELECT ps.picking_package_id AS pid FROM pack_scans ps WHERE ps.shipping_box_id = sb.id
        UNION
        SELECT px.id FROM picking_packages px WHERE px.shipping_box_id = sb.id
      ) box_pkgs
      JOIN picking_packages pp ON pp.id = box_pkgs.pid
      JOIN picking_items pi ON pi.id = pp.picking_item_id
      JOIN picking_orders ox ON ox.id = pi.picking_order_id
      WHERE ox.packaged_at IS NULL AND ox.status <> 'cancelled'))`;
}

/** Box-level "every order in it packaged" flag (feed column; data-truth
 *  regardless of step enablement). Same scans ∪ pointer contents. */
const PACKAGED_FLAG = sql`NOT EXISTS (
  SELECT 1 FROM (
    SELECT ps.picking_package_id AS pid FROM pack_scans ps WHERE ps.shipping_box_id = sb.id
    UNION
    SELECT px.id FROM picking_packages px WHERE px.shipping_box_id = sb.id
  ) box_pkgs
  JOIN picking_packages pp ON pp.id = box_pkgs.pid
  JOIN picking_items pi ON pi.id = pp.picking_item_id
  JOIN picking_orders ox ON ox.id = pi.picking_order_id
  WHERE ox.packaged_at IS NULL AND ox.status <> 'cancelled')`;

/** Shipping feed: closed, unshipped boxes (verify-gated when the step is on). */
export async function listShippingOrders(db: AppDb): Promise<ShippingOrderRow[]> {
  return queryAll<ShippingOrderRow>(
    db,
    sql`
      SELECT
        sb.id AS "boxId",
        COALESCE(array_agg(DISTINCT po.order_no) FILTER (WHERE po.order_no IS NOT NULL), '{}') AS "orderNos",
        COALESCE(array_agg(DISTINCT po.ship_to) FILTER (WHERE po.ship_to IS NOT NULL), '{}') AS "shipTos",
        COUNT(DISTINCT bp.pid)::int AS "packageCount",
        ${PACKAGED_FLAG} AS "packaged",
        sb.last_update_date AS "closedAt"
      FROM shipping_boxes sb
      LEFT JOIN (
        SELECT ps.shipping_box_id AS bid, ps.picking_package_id AS pid FROM pack_scans ps
        UNION
        SELECT pp.shipping_box_id, pp.id FROM picking_packages pp
      ) bp ON bp.bid = sb.id
      LEFT JOIN picking_packages pp ON pp.id = bp.pid
      LEFT JOIN picking_orders po ON po.id = pp.picking_order_id
      WHERE ${readyToShipWhere()}
      GROUP BY sb.id
      ORDER BY sb.last_update_date DESC, sb.id DESC
    `
  );
}

export interface ShippingOrderGroupRow {
  orderId: string;
  orderNo: string;
  customerCode: string | null;
  shipTo: string | null;
  poNo: string | null;
  /** Ready-to-ship (closed, unshipped, gate-passing) boxes holding the order's packages. */
  boxCount: number;
  packageCount: number;
  /** Recorded cart (卡板) count from the packaging confirm (packed_carts row
   *  count, legacy pallet count); NULL = not recorded (not packaged / box mode). */
  cartCount: number | null;
  /** Data truth: the order itself has been packaged. */
  packaged: boolean;
  /** The ready-to-ship box ids (per-order ship-all + links to the box detail). */
  boxIds: string[];
  lastUpdateDate: Date;
}

/** Order-keyed view of the shipping feed (admin list ships per order): one row
 *  per picking order that has ≥1 ready-to-ship box, with its box/cart counts.
 *  Same per-box gates as listShippingOrders (the ship action still ships each
 *  box — the order row aggregates them). */
export async function listShippingOrderGroups(db: AppDb): Promise<ShippingOrderGroupRow[]> {
  return queryAll<ShippingOrderGroupRow>(
    db,
    sql`
      SELECT
        po.id AS "orderId",
        po.order_no AS "orderNo",
        po.customer_code AS "customerCode", po.ship_to AS "shipTo", po.po_no AS "poNo",
        COUNT(DISTINCT sb.id)::int AS "boxCount",
        COUNT(DISTINCT bp.pid)::int AS "packageCount",
        COALESCE(
          CASE WHEN po.packed_carts IS NOT NULL THEN jsonb_array_length(po.packed_carts) END,
          po.packed_pallet_count) AS "cartCount",
        po.packaged_at IS NOT NULL AS "packaged",
        array_agg(DISTINCT sb.id) AS "boxIds",
        MAX(sb.last_update_date) AS "lastUpdateDate"
      FROM shipping_boxes sb
      JOIN (
        SELECT ps.shipping_box_id AS bid, ps.picking_package_id AS pid FROM pack_scans ps
        UNION
        SELECT pp.shipping_box_id, pp.id FROM picking_packages pp
      ) bp ON bp.bid = sb.id
      JOIN picking_packages pp ON pp.id = bp.pid
      JOIN picking_orders po ON po.id = pp.picking_order_id
      WHERE ${readyToShipWhere()}
      GROUP BY po.id
      ORDER BY MAX(sb.last_update_date) DESC, po.order_no
    `
  );
}

/** Per-order ship (admin picking-order detail button, spec
 *  2026-11-16-packaging-box-cart-modes-design.md): ships EVERY ready-to-ship
 *  box holding the order's packages — one tx per box via shipShippingBox
 *  (shared boxes with other unpackaged orders 409 per box and are reported).
 *  404 when the order does not exist; 409 nothing_to_ship when it has no
 *  ready boxes (all shipped / gates still open). */
export async function shipPickingOrder(
  db: AppDb,
  orderId: string,
  actorId: string
): Promise<{ shippedBoxIds: string[]; failed: { boxId: string; message: string }[] }> {
  const order = await queryGet<{ id: string }>(db, sql`SELECT id FROM picking_orders WHERE id = ${orderId}`);
  if (!order) throw new HTTPException(404, { message: "picking_order_not_found" });
  const boxes = await queryAll<{ id: string }>(
    db,
    sql`
      SELECT DISTINCT sb.id
      FROM shipping_boxes sb
      JOIN (
        SELECT ps.shipping_box_id AS bid, ps.picking_package_id AS pid FROM pack_scans ps
        UNION
        SELECT pp.shipping_box_id, pp.id FROM picking_packages pp
      ) bp ON bp.bid = sb.id
      JOIN picking_packages pp ON pp.id = bp.pid
      WHERE pp.picking_order_id = ${orderId} AND ${readyToShipWhere()}`
  );
  if (boxes.length === 0) throw new HTTPException(409, { message: "nothing_to_ship" });
  const shippedBoxIds: string[] = [];
  const failed: { boxId: string; message: string }[] = [];
  for (const b of boxes) {
    try {
      await shipShippingBox(db, b.id, actorId);
      shippedBoxIds.push(b.id);
    } catch (e) {
      failed.push({ boxId: b.id, message: e instanceof HTTPException ? e.message : String(e) });
    }
  }
  return { shippedBoxIds, failed };
}

export interface ShippingOrderDetailBoxRow {
  boxId: string;
  pickingOrderId: string | null;
  shippedAt: Date | null;
  shippedBy: string | null;
  createdDate: Date;
}

export interface ShippingPackageRow {
  id: string;
  qty: number;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
  verified: boolean;
  partNo: string;
  wclItemNo: string | null;
}

export interface ShippingOrderDetailOrderRow {
  id: string;
  orderNo: string;
  status: string;
  shipTo: string | null;
  customerCode: string | null;
  poNo: string | null;
  packagedAt: Date | null;
  packedWeight: number | null;
  packedBoxCount: number | null;
  packedPalletCount: number | null;
  packedInputBoxCount: number | null;
  packedCarts: { boxCount: number; weight: number }[] | null;
}

export interface ShippingOrderDetail {
  box: ShippingOrderDetailBoxRow;
  packages: ShippingPackageRow[];
  orders: ShippingOrderDetailOrderRow[];
}

/** Box detail: the box + its packages (part identity) + the orders involved. */
export async function getShippingOrderDetail(db: AppDb, boxId: string): Promise<ShippingOrderDetail> {
  const box = await queryGet<ShippingOrderDetailBoxRow>(
    db,
    sql`SELECT id AS "boxId", picking_order_id AS "pickingOrderId",
               shipped_at AS "shippedAt", shipped_by AS "shippedBy", created_date AS "createdDate"
        FROM shipping_boxes WHERE id = ${boxId}`
  );
  if (!box) throw new HTTPException(404, { message: "shipping_box_not_found" });

  const packages = await queryAll<ShippingPackageRow>(
    db,
    sql`
      SELECT
        pp.id, pp.qty,
        pp.date_code AS "dateCode", pp.lot_code AS "lotCode", pp.coo, pp.cow, pp.verified,
        pi.part_no AS "partNo", p.wcl_item_no AS "wclItemNo"
      FROM picking_packages pp
      JOIN (
        SELECT ps.picking_package_id AS pid FROM pack_scans ps WHERE ps.shipping_box_id = ${boxId}
        UNION
        SELECT p2.id FROM picking_packages p2 WHERE p2.shipping_box_id = ${boxId}
      ) box_pkgs ON box_pkgs.pid = pp.id
      JOIN picking_items pi ON pi.id = pp.picking_item_id
      -- parts wcl_item_no is no longer unique on upstream-synced DBs: join
      -- the deduped master (partsMaster.ts) to avoid fan-out per package.
      JOIN ${partsMasterByWcl} p ON p.wcl_item_no = pi.part_no
      ORDER BY pp.created_date, pp.id
    `
  );

  const orders = await queryAll<ShippingOrderDetailOrderRow>(
    db,
    sql`
      SELECT DISTINCT
        po.id, po.order_no AS "orderNo", po.status, po.ship_to AS "shipTo",
        po.customer_code AS "customerCode", po.po_no AS "poNo",
        po.packaged_at AS "packagedAt", po.packed_weight AS "packedWeight",
        po.packed_box_count AS "packedBoxCount", po.packed_pallet_count AS "packedPalletCount",
        po.packed_input_box_count AS "packedInputBoxCount", po.packed_carts AS "packedCarts"
      FROM picking_orders po
      JOIN picking_packages pp ON pp.picking_order_id = po.id
      JOIN (
        SELECT ps.picking_package_id AS pid FROM pack_scans ps WHERE ps.shipping_box_id = ${boxId}
        UNION
        SELECT p2.id FROM picking_packages p2 WHERE p2.shipping_box_id = ${boxId}
      ) box_pkgs ON box_pkgs.pid = pp.id
      ORDER BY po.order_no
    `
  );

  return { box, packages, orders };
}

/**
 * Ship a box that is currently in the feed: re-checks the readiness predicate
 * (409 `box_not_ready_to_ship`), stamps shipped_at/shipped_by + transition
 * log, then derives order 'shipped' for every order whose items are all fully
 * boxed, has no unboxed packages, and has no packages left in unshipped
 * boxes. Emits `shipping_box.shipped` on /shipping-orders + /picking-orders.
 */
export async function shipShippingBox(
  db: AppDb,
  boxId: string,
  actorId: string
): Promise<{ id: string; status: string; shippedOrderIds: string[] }> {
  return db.transaction(async (tx) => {
    const box = await queryGet<{ id: string }>(
      tx,
      sql`SELECT sb.id FROM shipping_boxes sb WHERE sb.id = ${boxId} AND ${readyToShipWhere()}`
    );
    if (!box) {
      const exists = await queryGet<{ id: string }>(tx, sql`SELECT id FROM shipping_boxes WHERE id = ${boxId}`);
      if (!exists) throw new HTTPException(404, { message: "shipping_box_not_found" });
      throw new HTTPException(409, { message: "box_not_ready_to_ship" });
    }
    const actor = await queryGet<{ id: string }>(tx, sql`SELECT id FROM users WHERE id = ${actorId}`);
    if (!actor) throw new HTTPException(400, { message: "actor_not_found" });

    const at = now();
    await queryRun(
      tx,
      sql`UPDATE shipping_boxes SET shipped_at = ${at}, shipped_by = ${actorId}, last_update_date = ${at} WHERE id = ${box.id}`
    );
    await tx.insert(transactionLogs).values({
      id: newId(),
      entityType: "shipping_box",
      entityId: box.id,
      fromState: "packed",
      toState: "shipped",
      actorId,
      metadata: {},
      createdDate: at,
    });

    // Derive order 'shipped': every item fully boxed, nothing unboxed, and no
    // package left in an unshipped box. Box contents = pack_scans ∪ pointer.
    const orderIds = await queryAll<{ id: string }>(
      tx,
      sql`SELECT DISTINCT pp.picking_order_id AS id
          FROM (
            SELECT ps.picking_package_id AS pid FROM pack_scans ps WHERE ps.shipping_box_id = ${box.id}
            UNION
            SELECT pe.id FROM picking_packages pe WHERE pe.shipping_box_id = ${box.id}
          ) box_pkgs
          JOIN picking_packages pp ON pp.id = box_pkgs.pid`
    );
    const shippedOrderIds: string[] = [];
    for (const { id: orderId } of orderIds) {
      const order = await queryGet<{ id: string; status: string }>(
        tx,
        sql`SELECT id, status FROM picking_orders WHERE id = ${orderId}`
      );
      if (!order || order.status === "shipped") continue;
      const notFullyBoxed = await queryGet<{ id: string }>(
        tx,
        sql`SELECT id FROM picking_items WHERE picking_order_id = ${order.id} AND picked_qty < qty LIMIT 1`
      );
      if (notFullyBoxed) continue;
      const unboxed = await queryGet<{ id: string }>(
        tx,
        sql`SELECT id FROM picking_packages WHERE picking_order_id = ${order.id} AND shipping_box_id IS NULL LIMIT 1`
      );
      if (unboxed) continue;
      const unshippedBox = await queryGet<{ id: string }>(
        tx,
        sql`SELECT sb.id FROM (
            SELECT ps.shipping_box_id AS bid FROM pack_scans ps
             WHERE ps.shipping_box_id IS NOT NULL
               AND ps.picking_package_id IN (SELECT id FROM picking_packages WHERE picking_order_id = ${order.id})
            UNION
            SELECT pp.shipping_box_id FROM picking_packages pp
             WHERE pp.picking_order_id = ${order.id} AND pp.shipping_box_id IS NOT NULL
          ) order_boxes
          JOIN shipping_boxes sb ON sb.id = order_boxes.bid
          WHERE sb.shipped_at IS NULL LIMIT 1`
      );
      if (unshippedBox) continue;

      await queryRun(
        tx,
        sql`UPDATE picking_orders
            SET status = 'shipped', shipped_at = ${at}, shipped_by = ${actorId}, last_update_date = ${at}
            WHERE id = ${order.id}`
      );
      await tx.insert(transactionLogs).values({
        id: newId(),
        entityType: "picking_order",
        entityId: order.id,
        fromState: order.status,
        toState: "shipped",
        actorId,
        metadata: { shipping_box: box.id },
        createdDate: at,
      });
      shippedOrderIds.push(order.id);
    }

    await emitEvent(tx, {
      type: "shipping_box.shipped",
      topics: ["/shipping-orders", "/picking-orders"],
      data: { shippingBoxId: box.id, shippedOrderIds, actorId },
    });
    return { id: box.id, status: "shipped", shippedOrderIds };
  });
}
