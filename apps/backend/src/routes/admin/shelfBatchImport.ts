import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { eq } from "drizzle-orm";
import { db } from "../../db.js";
import { shelves } from "../../db/schema/index.js";
import { newId } from "../../db/id.js";
import { parseScopeEntries } from "../../db/user-scope.js";

/**
 * POST /admin/shelves/batch-import — create/update many shelves in one call.
 * Each row's code decides create vs update. Invalid rows are skipped and
 * reported; valid rows still succeed.
 */
export const shelfBatchImportRoute = new Hono();

interface ShelfBatchRow {
  code: string;
  displayName?: string | null;
  zone?: string | null;
  warning?: string | null;
  subInventoryScopes?: { orgId: number; code: string }[] | null;
}

shelfBatchImportRoute.post("/", async (c) => {
  const body = await c.req.json<{ shelves?: unknown[] }>();
  if (!Array.isArray(body.shelves) || body.shelves.length === 0) {
    throw new HTTPException(400, { message: "shelves array is required" });
  }

  const valid: ShelfBatchRow[] = [];
  const errors: { code: string; message: string }[] = [];
  const seenCodes = new Set<string>();

  for (const raw of body.shelves) {
    const row = raw as Record<string, unknown>;
    const code = String(row.code ?? "").trim();
    if (!code) {
      errors.push({ code: "(empty)", message: "code is required" });
      continue;
    }
    if (seenCodes.has(code)) {
      // A duplicate inside the same payload would otherwise collide in the
      // batch insert (unique violation on shelves.code → whole tx 500s).
      errors.push({ code, message: "duplicate code in import file" });
      continue;
    }
    seenCodes.add(code);

    const displayName = row.displayName != null ? String(row.displayName).trim() || null : null;
    const zone = row.zone != null ? String(row.zone).trim() || null : null;
    const warning = row.warning != null ? String(row.warning).trim() || null : null;

    // Absent must stay undefined, NOT collapse to null: the Excel import only
    // includes this key when the sheet has a sub-inventory column (spec
    // 2026-10-15 § "only include fields present in the input"), and an explicit
    // null is how a row says "clear it". Defaulting to null would write null
    // on every row that omitted the column and wipe the shelf's scopes.
    let subInventoryScopes: { orgId: number; code: string }[] | null | undefined = undefined;
    if (row.subInventoryScopes !== undefined) {
      const entries = parseScopeEntries(row.subInventoryScopes);
      subInventoryScopes = entries.length > 0 ? entries : null;
    }

    valid.push({ code, displayName, zone, warning, subInventoryScopes });
  }

  // All-or-nothing: a mid-import failure must not leave half the shelves
  // written (audit 2026-11-03 #5).
  const { created, updated } = await db.transaction(async (tx) => {
    // Fetch existing codes to decide create vs update
    const existing = await tx.select({ code: shelves.code }).from(shelves);
    const existingCodes = new Set(existing.map((r) => r.code));

    // Batch insert new shelves
    const toCreate = valid.filter((v) => !existingCodes.has(v.code));
    if (toCreate.length > 0) {
      await tx.insert(shelves).values(
        toCreate.map((v) => ({
          id: newId(),
          code: v.code,
          displayName: v.displayName,
          zone: v.zone,
          subInventoryScopes: v.subInventoryScopes,
          warning: v.warning,
        }))
      );
    }

    // Batch update existing shelves — one UPDATE per row (Drizzle multi-update
    // with CASE is overkill for ≤ a few hundred rows). null text fields are
    // skipped ("unchanged"); only an explicit subInventoryScopes key clears.
    let updated = 0;
    for (const v of valid.filter((v) => existingCodes.has(v.code))) {
      await tx
        .update(shelves)
        .set({
          ...(v.displayName !== null && { displayName: v.displayName }),
          ...(v.zone !== null && { zone: v.zone }),
          ...(v.warning !== null && { warning: v.warning }),
          ...(v.subInventoryScopes !== undefined && { subInventoryScopes: v.subInventoryScopes }),
          lastUpdateDate: new Date(),
        })
        .where(eq(shelves.code, v.code));
      updated++;
    }

    return { created: toCreate.length, updated };
  });

  return c.json({ created, updated, skipped: errors.length, errors });
});
