// ---------------------------------------------------------------------------
// Scan part-identity exception map (scan_part_exceptions — owner decision
// 2026-12-22). A QR label's decoded part key (part_no / wcl_item_no)
// sometimes matches NO parts-master row: a long-tail 1:1 identity the
// upstream sync never carries. Admins maintain ONE row per exception
// ("source key → target wcl_item_no", purely manual — no automatic
// learning); the scan flows consult this table as the LAST net after every
// normal resolver (master match, NCC drawno, TE candidates) and before
// failing with part_not_found / no_match.
//
// Hard rules:
// ① purely manual — nothing here learns or writes rows on scan;
// ② a mapping may only point at an EXISTING parts.wcl_item_no (save-time
//    validation below — an FK is impossible because wcl_item_no is not
//    unique on upstream-synced DBs);
// ③ lookups are exact-normalized equality, never substring/fuzzy;
// ④ use_count increments inside the caller's transaction.
// ---------------------------------------------------------------------------

import { and, desc, eq, ilike, or, sql, type SQL } from "drizzle-orm";
import type { AppDb } from "../db.js";
import { scanPartExceptions } from "./schema/scanPartExceptions.js";
import { parts } from "./schema/master.js";
import { normPartExpr } from "./partIdentity.js";
import { normalizePartNo } from "../decode/codecs.js";
import { newId } from "./id.js";
import { now } from "./now.js";
import type { DbOrTx } from "./query.js";
import { HTTPException } from "hono/http-exception";

export type ScanExceptionKeyType = "part_no" | "wcl_item_no";

/** One consumed exception mapping (the hit a scan flow rewrites its keys with). */
export interface ScanExceptionHit {
  id: string;
  keyType: ScanExceptionKeyType;
  sourceKey: string;
  /** The parts.wcl_item_no to re-run the normal match chain with. */
  targetKey: string;
  brand: string | null;
}

/**
 * Candidate lookup keys in helper order: the WCL key first, then the
 * part_no key (mirrors the scan matchers' wcl preference — a scan carrying
 * both must resolve through its wcl identity first). Normalized + deduped.
 */
export function scanExceptionCandidateKeys(scanned: {
  partNo?: string | null;
  wclItemNo?: string | null;
}): string[] {
  return [
    ...new Set(
      [
        normalizePartNo(scanned.wclItemNo ?? ""),
        normalizePartNo(scanned.partNo ?? ""),
      ].filter(Boolean)
    ),
  ];
}

/**
 * Try the exception map for a scan that failed every normal resolver.
 * Tries each candidate key (wcl first, part_no after) against
 * scan_part_exceptions (source_key exact normalized match + active). On the
 * FIRST hit: increments use_count + stamps last_used_date inside the
 * caller's transaction and returns the mapping. Miss → null: the caller
 * keeps its original failure (part_not_found / no_match / part_ambiguous).
 * An exception never introduces new ambiguity — the caller re-runs its
 * normal match chain on target_key and applies its existing guards.
 */
export async function resolveScanException(
  tx: DbOrTx,
  scanned: { partNo?: string | null; wclItemNo?: string | null }
): Promise<ScanExceptionHit | null> {
  const keys = scanExceptionCandidateKeys(scanned);
  for (const key of keys) {
    const rows = await tx
      .select({
        id: scanPartExceptions.id,
        keyType: scanPartExceptions.keyType,
        sourceKey: scanPartExceptions.sourceKey,
        targetKey: scanPartExceptions.targetKey,
        brand: scanPartExceptions.brand,
      })
      .from(scanPartExceptions)
      .where(and(eq(scanPartExceptions.sourceKey, key), eq(scanPartExceptions.active, true)))
      .limit(1);
    const row = rows[0];
    if (row) {
      await tx
        .update(scanPartExceptions)
        .set({
          useCount: sql`${scanPartExceptions.useCount} + 1`,
          lastUsedDate: now(),
        })
        .where(eq(scanPartExceptions.id, row.id));
      return row as ScanExceptionHit;
    }
  }
  return null;
}

/**
 * Validate a mapping's target: target_key must normalize onto ≥1 existing
 * parts row (multi-row fan-out of the same wcl_item_no is the SAME part —
 * owner clarification 2026-12-22 — so ≥1 is enough; this is the save-time
 * substitute for the FK that wcl_item_no's non-uniqueness forbids).
 * Returns the matched master row (the admin UI backfills target/brand from
 * it). Throws 400 target_part_not_found when nothing matches.
 */
export async function validateScanExceptionTarget(
  db: DbOrTx,
  targetKey: string
): Promise<{ partNo: string; wclItemNo: string; brand: string }> {
  const needle = normalizePartNo(targetKey);
  const rows = needle
    ? await db
        .select({ partNo: parts.partNo, wclItemNo: parts.wclItemNo, brand: parts.brand })
        .from(parts)
        .where(sql`${normPartExpr(parts.wclItemNo)} = ${needle}`)
        .limit(1)
    : [];
  if (!rows.length) {
    throw new HTTPException(400, { message: "target_part_not_found" });
  }
  return rows[0];
}

function assertKeyType(v: unknown): ScanExceptionKeyType {
  if (v !== "part_no" && v !== "wcl_item_no") {
    throw new HTTPException(400, { message: "key_type must be part_no or wcl_item_no" });
  }
  return v;
}

/** Create one exception row (admin, manual). source_key is stored
 *  normalized; an active duplicate collapses to a 409 via the partial
 *  unique index (mapped by the route). */
export async function createScanPartException(
  db: AppDb,
  input: {
    keyType: unknown;
    sourceKey: unknown;
    targetKey: unknown;
    brand?: unknown;
    note?: unknown;
    actorId: string;
  }
): Promise<ScanExceptionHit & { note: string | null; active: boolean; useCount: number }> {
  const keyType = assertKeyType(input.keyType);
  const sourceKey = typeof input.sourceKey === "string" ? normalizePartNo(input.sourceKey) : "";
  if (!sourceKey) throw new HTTPException(400, { message: "source_key is required" });
  if (typeof input.targetKey !== "string" || !input.targetKey.trim()) {
    throw new HTTPException(400, { message: "target_key is required" });
  }
  // Rule ②: the target must exist in the parts master — validated BEFORE
  // the insert, and the canonical master row backfills brand.
  const target = await validateScanExceptionTarget(db, input.targetKey);
  const id = newId();
  await db.insert(scanPartExceptions).values({
    id,
    keyType,
    sourceKey,
    targetKey: target.wclItemNo,
    brand: typeof input.brand === "string" && input.brand.trim() ? input.brand.trim() : target.brand,
    note: typeof input.note === "string" && input.note.trim() ? input.note.trim() : null,
    createdBy: input.actorId,
  });
  const rows = await db.select().from(scanPartExceptions).where(eq(scanPartExceptions.id, id)).limit(1);
  const row = rows[0]!;
  return {
    id: row.id,
    keyType: row.keyType as ScanExceptionKeyType,
    sourceKey: row.sourceKey,
    targetKey: row.targetKey,
    brand: row.brand,
    note: row.note,
    active: row.active,
    useCount: row.useCount,
  };
}

/** Update one exception row (admin, manual): active toggle, note, brand, or
 *  a re-pointed target (revalidated). Nothing else is editable — key_type /
 *  source_key changes would silently move the mapping; retire + re-add
 *  instead. */
export async function updateScanPartException(
  db: AppDb,
  id: string,
  input: { active?: unknown; note?: unknown; brand?: unknown; targetKey?: unknown; actorId: string }
): Promise<ScanExceptionHit & { note: string | null; active: boolean; useCount: number }> {
  const rows = await db.select().from(scanPartExceptions).where(eq(scanPartExceptions.id, id)).limit(1);
  const row = rows[0];
  if (!row) throw new HTTPException(404, { message: "scan_part_exception_not_found" });
  const patch: Partial<typeof scanPartExceptions.$inferInsert> = { updatedBy: input.actorId };
  if (input.active !== undefined) {
    if (typeof input.active !== "boolean") {
      throw new HTTPException(400, { message: "active must be a boolean" });
    }
    patch.active = input.active;
  }
  if (input.note !== undefined) {
    patch.note = typeof input.note === "string" && input.note.trim() ? input.note.trim() : null;
  }
  if (input.brand !== undefined) {
    patch.brand = typeof input.brand === "string" && input.brand.trim() ? input.brand.trim() : null;
  }
  if (input.targetKey !== undefined) {
    if (typeof input.targetKey !== "string" || !input.targetKey.trim()) {
      throw new HTTPException(400, { message: "target_key is required" });
    }
    const target = await validateScanExceptionTarget(db, input.targetKey);
    patch.targetKey = target.wclItemNo;
  }
  await db
    .update(scanPartExceptions)
    .set(patch)
    .where(eq(scanPartExceptions.id, id));
  const updated = await db.select().from(scanPartExceptions).where(eq(scanPartExceptions.id, id)).limit(1);
  const u = updated[0]!;
  return {
    id: u.id,
    keyType: u.keyType as ScanExceptionKeyType,
    sourceKey: u.sourceKey,
    targetKey: u.targetKey,
    brand: u.brand,
    note: u.note,
    active: u.active,
    useCount: u.useCount,
  };
}

export interface ScanPartExceptionListRow {
  id: string;
  keyType: string;
  sourceKey: string;
  targetKey: string;
  brand: string | null;
  note: string | null;
  active: boolean;
  useCount: number;
  lastUsedDate: string | null;
  createdBy: string;
  createdDate: string;
  updatedBy: string | null;
}

/** Admin list: keyword search (source/target/note/brand) + active filter +
 *  sort (use_count desc for review, else created_date desc) + paging. */
export async function listScanPartExceptions(
  db: AppDb,
  opts: {
    q?: string;
    active?: boolean | null;
    sort?: "use_count" | "created_date";
    page?: number;
    pageSize?: number;
  } = {}
): Promise<{ rows: ScanPartExceptionListRow[]; total: number }> {
  const { q, active = null, sort = "created_date", page = 1, pageSize = 50 } = opts;
  const conds: SQL[] = [];
  if (q?.trim()) {
    const like = `%${q.trim()}%`;
    conds.push(
      or(
        ilike(scanPartExceptions.sourceKey, like),
        ilike(scanPartExceptions.targetKey, like),
        ilike(scanPartExceptions.note, like),
        ilike(scanPartExceptions.brand, like)
      )!
    );
  }
  if (active !== null) conds.push(eq(scanPartExceptions.active, active));
  const where = conds.length ? and(...conds) : undefined;
  const orderBy =
    sort === "use_count"
      ? [desc(scanPartExceptions.useCount), desc(scanPartExceptions.createdDate)]
      : [desc(scanPartExceptions.createdDate)];
  const rows = await db
    .select()
    .from(scanPartExceptions)
    .where(where)
    .orderBy(...orderBy)
    .limit(pageSize)
    .offset((page - 1) * pageSize);
  const totalRows = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(scanPartExceptions)
    .where(where);
  return {
    rows: rows.map((r) => ({
      id: r.id,
      keyType: r.keyType,
      sourceKey: r.sourceKey,
      targetKey: r.targetKey,
      brand: r.brand,
      note: r.note,
      active: r.active,
      useCount: r.useCount,
      lastUsedDate: r.lastUsedDate ? r.lastUsedDate.toISOString() : null,
      createdBy: r.createdBy,
      createdDate: r.createdDate.toISOString(),
      updatedBy: r.updatedBy,
    })),
    total: totalRows[0]?.count ?? 0,
  };
}

export interface ActiveScanPartException {
  keyType: ScanExceptionKeyType;
  sourceKey: string;
  targetKey: string;
  brand: string | null;
}

/** PDA picking cache (GET /scan-part-exceptions): the active mappings only —
 *  the table is tiny; clients translate scanned keys locally. */
export async function listActiveScanPartExceptions(db: AppDb): Promise<ActiveScanPartException[]> {
  const rows = await db
    .select({
      keyType: scanPartExceptions.keyType,
      sourceKey: scanPartExceptions.sourceKey,
      targetKey: scanPartExceptions.targetKey,
      brand: scanPartExceptions.brand,
    })
    .from(scanPartExceptions)
    .where(eq(scanPartExceptions.active, true))
    .orderBy(scanPartExceptions.sourceKey);
  return rows.map((r) => ({ ...r, keyType: r.keyType as ScanExceptionKeyType }));
}
