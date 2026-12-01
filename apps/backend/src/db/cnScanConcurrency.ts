import { HTTPException } from "hono/http-exception";
import { sql } from "drizzle-orm";
import { queryGet, type DbOrTx } from "./query.js";

export interface LockedCnOrder {
  id: string;
  status: string;
  scanRevision: number;
}

/** Serialize every CN scan-state writer on the same PostgreSQL order row. */
export async function lockCnOrderRow(tx: DbOrTx, orderId: string): Promise<LockedCnOrder | null> {
  const row = await queryGet<LockedCnOrder>(
    tx,
    sql`SELECT id, status, scan_revision AS "scanRevision"
        FROM receiving_orders_cn WHERE id = ${orderId} FOR UPDATE`
  );
  return row ?? null;
}

export function assertCnScanRevision(order: LockedCnOrder, expectedRevision: number): void {
  if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
    throw new HTTPException(400, { message: "invalid_payload: expectedRevision must be a non-negative integer" });
  }
  if (order.scanRevision !== expectedRevision) {
    throw new HTTPException(409, { message: "scan_state_changed" });
  }
}

export async function lockCnScanningOrder(
  tx: DbOrTx,
  orderId: string,
  expectedRevision?: number
): Promise<LockedCnOrder> {
  const order = await lockCnOrderRow(tx, orderId);
  if (!order) throw new HTTPException(404, { message: "receiving_cn_scan_task_not_found" });
  if (order.status !== "scanning") throw new HTTPException(409, { message: "order_not_scanning" });
  if (expectedRevision !== undefined) assertCnScanRevision(order, expectedRevision);
  return order;
}

/** Returns the new revision so every response/SSE from this mutation agrees. */
export async function bumpCnScanRevision(tx: DbOrTx, orderId: string, at: Date): Promise<number> {
  const row = await queryGet<{ scanRevision: number }>(
    tx,
    sql`UPDATE receiving_orders_cn
        SET scan_revision = scan_revision + 1, last_update_date = ${at}
        WHERE id = ${orderId}
        RETURNING scan_revision AS "scanRevision"`
  );
  return row!.scanRevision;
}
