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
import { HTTPException } from "hono/http-exception";
import { queryAll, type DbOrTx } from "./query.js";
import { customLabelPrints, type customLabelPrints as customLabelPrintsTable } from "./schema/index.js";
import { newId } from "./id.js";
import { now } from "./now.js";
import {
  isCustomLabelPayloadV2,
  rerenderCustomLabelPayload,
  type CustomLabelPayloadV2,
} from "./customLabelEngine.js";
import type { AppDb } from "../db.js";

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
  /** Engine-built batch: the picked 內箱/外箱 rule + template ids (v2); legacy rows are null. */
  innerRuleId: string | null;
  outerRuleId: string | null;
  innerTemplateId: string | null;
  outerTemplateId: string | null;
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
    innerRuleId: row.innerRuleId,
    outerRuleId: row.outerRuleId,
    innerTemplateId: row.innerTemplateId,
    outerTemplateId: row.outerTemplateId,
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
  payload: CustomLabelPrintPayload | CustomLabelPayloadV2;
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
    // v2 lifts the picked 內箱/外箱 rule + template into columns; legacy keeps NULL.
    ...(isCustomLabelPayloadV2(input.payload)
      ? {
          innerRuleId: input.payload.inner?.ruleId ?? null,
          outerRuleId: input.payload.outer?.ruleId ?? null,
          innerTemplateId: input.payload.inner?.templateId ?? null,
          outerTemplateId: input.payload.outer?.templateId ?? null,
        }
      : {}),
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
      innerRuleId: customLabelPrints.innerRuleId,
      outerRuleId: customLabelPrints.outerRuleId,
      innerTemplateId: customLabelPrints.innerTemplateId,
      outerTemplateId: customLabelPrints.outerTemplateId,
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

/** Cell-level edit (owner flow 2026-12-23): replace the v2 payload's row
 *  contexts and re-render both sides. Same row count keeps every serial;
 *  a grown count reserves a fresh appended block per counter key (old
 *  serials stay live); shrunk counts leave tail serials unused. Last-write
 *  semantics — the audit trail lives in transaction_logs. Legacy records
 *  (payload without version) are rejected — they reprint hardcoded. */
export async function updateCustomLabelRows(
  db: AppDb,
  id: string,
  rows: Record<string, string>[]
): Promise<CustomLabelPrintRecord> {
  const current = await getCustomLabelPrint(db, id);
  if (!current) throw new HTTPException(404, { message: "not_found: custom label print record" });
  if (!isCustomLabelPayloadV2(current.payload)) {
    throw new HTTPException(409, { message: "legacy_payload_not_editable" });
  }
  const payload = await rerenderCustomLabelPayload(db, current.payload, rows);
  const labelCount = payload.inner?.rendered.length ?? 0;
  const serialStart = payload.inner?.serials[0]?.blocks[0]?.start ?? 0;
  const updated = await db
    .update(customLabelPrints)
    .set({ payload, labelCount, serialStart, lastUpdateDate: now() })
    .where(eq(customLabelPrints.id, id))
    .returning();
  return updated[0] as CustomLabelPrintRecord;
}
