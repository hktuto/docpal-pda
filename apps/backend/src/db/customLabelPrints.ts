// ---------------------------------------------------------------------------
// Custom Print Label print archive (owner 2026-12-09): 存底 every uploaded
// batch so a reprint reuses the SAME REEL NO / QR weekly serials instead of
// reserving fresh ones, and a re-uploaded order_no is blocked (409) until the
// old record is deleted.
//
// Lookup order (owner decision 2026-12-09 — hash BEFORE overlap):
//   1. same content_hash → reuse the archived payload (no new serials);
//   2. any order_no overlap with any older record → 409 order conflict,
//      the user must delete the old record first;
//   3. otherwise a new batch (serials already reserved client-side before
//      the payload is archived — save happens before the print job, so a
//      failed print still leaves the record for a reprint).
// ---------------------------------------------------------------------------

import { arrayOverlaps, desc, eq } from "drizzle-orm";
import { queryAll, type DbOrTx } from "./query.js";
import { customLabelPrints, type customLabelPrints as customLabelPrintsTable } from "./schema/index.js";
import { newId } from "./id.js";
import { now } from "./now.js";

type CustomLabelPrintsRow = typeof customLabelPrintsTable.$inferSelect;

export interface CustomLabelPrintPayload {
  /** Small-label rows (a4-lwxy-3-4 items), one per printed copy. */
  smalllabel: Record<string, unknown>[];
  /** Box-label params, one per rohs-7 page. */
  boxLabels: Record<string, unknown>[];
}

export interface CustomLabelPrintSummary {
  id: string;
  orderNos: string[];
  contentHash: string;
  filename: string | null;
  serialStart: number;
  labelCount: number;
  createdBy: string;
  createdDate: Date;
  lastUpdateDate: Date;
}

export interface CustomLabelPrintRecord extends CustomLabelPrintSummary {
  payload: CustomLabelPrintPayload;
}

export interface ResolveCustomLabelPrintResult {
  mode: "reuse" | "conflict" | "new";
  /** The same-hash record to reuse (mode=reuse) or the blocking record
   *  (mode=conflict — the newest one when several overlap). */
  record: CustomLabelPrintSummary | null;
}

function toSummary(row: CustomLabelPrintsRow): CustomLabelPrintSummary {
  return {
    id: row.id,
    orderNos: row.orderNos,
    contentHash: row.contentHash,
    filename: row.filename,
    serialStart: row.serialStart,
    labelCount: row.labelCount,
    createdBy: row.createdBy,
    createdDate: row.createdDate,
    lastUpdateDate: row.lastUpdateDate,
  };
}

/** step 1: same content hash → reuse; step 2: any order_no overlap →
 *  conflict (newest blocking record). Neither → new. */
export async function resolveCustomLabelPrint(
  db: DbOrTx,
  orderNos: string[],
  contentHash: string
): Promise<ResolveCustomLabelPrintResult> {
  const rows = await db
    .select()
    .from(customLabelPrints)
    .where(
      eq(customLabelPrints.contentHash, contentHash)
    )
    .orderBy(desc(customLabelPrints.createdDate))
    .limit(1);
  if (rows[0]) return { mode: "reuse", record: toSummary(rows[0]) };
  const overlaps = await db
    .select()
    .from(customLabelPrints)
    .where(arrayOverlaps(customLabelPrints.orderNos, orderNos))
    .orderBy(desc(customLabelPrints.createdDate))
    .limit(1);
  if (overlaps[0]) return { mode: "conflict", record: toSummary(overlaps[0]) };
  return { mode: "new", record: null };
}

export interface CreateCustomLabelPrintInput {
  orderNos: string[];
  contentHash: string;
  filename: string | null;
  payload: CustomLabelPrintPayload;
  serialStart: number;
  labelCount: number;
}

export type CreateCustomLabelPrintResult =
  | { mode: "created"; record: CustomLabelPrintRecord }
  | { mode: "reuse"; record: CustomLabelPrintSummary };

/** Archive a batch (same checks as resolve — hash reuse wins, overlap throws
 *  so the route can answer 409 with the blocking record; keeps the guard
 *  honest against a resolve→create race). */
export async function createCustomLabelPrint(
  db: DbOrTx,
  input: CreateCustomLabelPrintInput,
  createdBy: string
): Promise<CreateCustomLabelPrintResult> {
  const resolved = await resolveCustomLabelPrint(db, input.orderNos, input.contentHash);
  if (resolved.mode === "reuse") return { mode: "reuse", record: resolved.record! };
  if (resolved.mode === "conflict") {
    throw new OrderAlreadyPrintedError(resolved.record!);
  }
  const row = {
    id: newId(),
    orderNos: input.orderNos,
    contentHash: input.contentHash,
    filename: input.filename,
    payload: input.payload,
    serialStart: input.serialStart,
    labelCount: input.labelCount,
    createdBy,
    createdDate: now(),
    lastUpdateDate: now(),
  };
  await db.insert(customLabelPrints).values(row);
  return { mode: "created", record: row as CustomLabelPrintRecord };
}

/** 409 body data — the route turns this into the "delete the old record
 *  first" answer. */
export class OrderAlreadyPrintedError extends Error {
  constructor(public readonly record: CustomLabelPrintSummary) {
    super("order_already_printed");
  }
}

/** History list (no payload — that column can be megabytes). */
export async function listCustomLabelPrints(db: DbOrTx): Promise<CustomLabelPrintSummary[]> {
  const rows = await db
    .select({
      id: customLabelPrints.id,
      orderNos: customLabelPrints.orderNos,
      contentHash: customLabelPrints.contentHash,
      filename: customLabelPrints.filename,
      serialStart: customLabelPrints.serialStart,
      labelCount: customLabelPrints.labelCount,
      createdBy: customLabelPrints.createdBy,
      createdDate: customLabelPrints.createdDate,
      lastUpdateDate: customLabelPrints.lastUpdateDate,
    })
    .from(customLabelPrints)
    .orderBy(desc(customLabelPrints.createdDate));
  return rows;
}

export async function getCustomLabelPrint(db: DbOrTx, id: string): Promise<CustomLabelPrintRecord | null> {
  const rows = await db.select().from(customLabelPrints).where(eq(customLabelPrints.id, id)).limit(1);
  return (rows[0] as CustomLabelPrintRecord) ?? null;
}

export async function deleteCustomLabelPrint(db: DbOrTx, id: string): Promise<boolean> {
  const rows = await db
    .delete(customLabelPrints)
    .where(eq(customLabelPrints.id, id))
    .returning({ id: customLabelPrints.id });
  return rows.length > 0;
}
