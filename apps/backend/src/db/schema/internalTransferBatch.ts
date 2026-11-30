import { sql } from "drizzle-orm";
import { index, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { now } from "../now.js";
import { users } from "./master.js";
import { internalTransferOrders } from "./internal-transfer.js";

/** Durable physical-commit receipts for the PDA direct transfer batch. A lost
 * HTTP response can be retried with the same client batch ID without moving
 * stock twice. Preview requests are never persisted. */
export const internalTransferBatchReceipts = pgTable(
  "internal_transfer_batch_receipts",
  {
    id: text("id").primaryKey(),
    transferOrderId: text("transfer_order_id")
      .notNull()
      .references(() => internalTransferOrders.id, { onDelete: "cascade" }),
    actorId: text("actor_id")
      .notNull()
      .references(() => users.id),
    requestHash: text("request_hash").notNull(),
    response: jsonb("response").notNull(),
    promisedOrderIds: jsonb("promised_order_ids").notNull().default(sql`'[]'::jsonb`),
    createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => ({
    orderIdx: index("idx_internal_transfer_batch_receipts_order").on(t.transferOrderId),
  })
);
