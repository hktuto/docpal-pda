// ---------------------------------------------------------------------------
// NCC drawno fallback learning (owner request 2026-12-11): when an NCC reel
// label's drawing code has no row in wcl_part_drawno (the `drawno_not_found`
// hard error, spec 2026-11-24), the PDA now prompts the operator to scan the
// reel's SECOND barcode — the parts-name / part-number code — instead of only
// telling them to contact an admin. This module resolves that scanned
// identity against the parts master (lookupPartKeyCandidates, the TE
// truncated-MPN style: normalized equality then ILIKE substring) and, on a
// unique resolution, records the drawing code ↔ wcl_part_no row in
// wcl_part_drawno so every later scan of that drawing code resolves directly
// through the normal NCC resolver (db/partDrawno.ts).
//
// The table is externally managed (the upstream sync service writes it; not
// in the Drizzle schema — raw sql only). A learned row is a local extension:
// if a re-sync removes it, the next scan simply re-learns, so writing here is
// idempotent and self-healing (NOT EXISTS guard, org-scoped like the
// lookups). An ambiguous or master-less scan records NOTHING — no made-up
// associations — and reports the reason for the PDA to surface.
// ---------------------------------------------------------------------------

import { sql } from "drizzle-orm";
import { normalizePartNo } from "../decode/codecs.js";
import { lookupPartKeyCandidates } from "./partIdentity.js";
import { DRAWNO_ORG_ID } from "./partDrawno.js";
import { newId } from "./id.js";
import type { DbOrTx } from "./query.js";

/** The externally-managed table carries a NOT NULL inventory_item_id — the
 *  upstream Oracle item id. A learned row is a LOCAL extension (the parts
 *  master has no inventory_item_id column to copy), so it stores this fixed
 *  negative sentinel: no real upstream id is ever negative, so a re-sync
 *  (truncate or merge) never collides with a learned row, and when a re-sync
 *  removes learned rows the next scan simply re-learns (self-heal). */
const DRAWNO_LEARN_ITEM_ID = -1;

export interface DrawnoLearnInput {
  drawno: string;
  partName: string;
  /** The scanning context's part keys (order part_no / wcl_item_no values) —
   *  when given, the resolved part must be one of them (a fallback scan for
   *  a part not on this order is treated as a mis-scan, nothing recorded). */
  targets?: string[];
}

export type DrawnoLearnResult =
  | {
      learned: true;
      partNo: string;
      wclItemNo: string;
      /** false only when the externally-managed table is missing (dev
       *  provisioning) — the association could not be stored. */
      recorded: boolean;
    }
  | {
      learned: false;
      /** part_not_found — the parts master has no matching row;
       *  ambiguous_part_name — the scanned name matches several distinct
       *  parts (substring siblings) with no target disambiguation;
       *  part_not_on_order — targets were given and none matches. */
      reason: "part_not_found" | "ambiguous_part_name" | "part_not_on_order";
    };

/** Insert one org-scoped drawno row per distinct wcl_part_no (the same part
 *  can be stored under several wcl keys — every key must resolve later).
 *  Idempotent: an existing identical row is left alone. 42P01 (dev DBs
 *  without the externally-managed table) degrades to recorded:false. */
async function recordDrawnoPart(
  db: DbOrTx,
  drawno: string,
  wclPartNos: string[]
): Promise<boolean> {
  try {
    for (const wclPartNo of wclPartNos) {
      await db.execute(sql`
        INSERT INTO wcl_part_drawno (id, wcl_part_no, inventory_item_id, drawno, organization_id)
        SELECT ${newId()}, ${wclPartNo}, ${DRAWNO_LEARN_ITEM_ID}, ${drawno}, ${DRAWNO_ORG_ID}
        WHERE NOT EXISTS (
          SELECT 1 FROM wcl_part_drawno
          WHERE drawno = ${drawno} AND wcl_part_no = ${wclPartNo} AND organization_id = ${DRAWNO_ORG_ID}
        )`);
    }
    return true;
  } catch (err) {
    if ((err as { code?: string }).code === "42P01") {
      console.warn("wcl_part_drawno table is missing — drawno fallback not recorded");
      return false;
    }
    throw err;
  }
}

/** Resolve the scanned parts-name identity and record the drawing-code
 *  association. Disambiguation mirrors resolveTeIdentity (partIdentity.ts):
 *  targets pick the candidate outright; several candidates normalizing to the
 *  SAME part_no are dup rows (AMP-wrapped preferred); several DISTINCT parts
 *  without a target match stay unresolved. */
export async function learnDrawnoPart(
  db: DbOrTx,
  input: DrawnoLearnInput
): Promise<DrawnoLearnResult> {
  const drawno = input.drawno.trim();
  const partName = input.partName.trim();
  if (!drawno || !partName) return { learned: false, reason: "part_not_found" };

  // NCC parts-name barcodes can carry a trailing suffix the master part_no
  // doesn't have, so the first lookup pass can miss both the normalized
  // equality and the substring ILIKE (the stripped needle no longer has the
  // spaces the column keeps). Try a candidate list of repaired scans in
  // order and use the first non-empty candidate set:
  //   1. the original scanned value;
  //   2. (contains "+") strip the "+" and everything AFTER it — e.g.
  //      "RK73H1EKTTP 1202F+ABC" whose master part_no is the bare
  //      "RK73H1EKTTP 1202F" (owner correction 2026-12-14: the "+xxx" is a
  //      suffix, not a prefix);
  //   3. (contains lowercase) cut at the FIRST lowercase character — NCC
  //      part numbers are all-uppercase, so the first lowercase char marks
  //      the suffix start, e.g. "HHXJ350ARA331MJA0Gq0M" → master
  //      "HHXJ350ARA331MJA0G" (owner report 2026-12-14).
  // Only fixes of the scanned value here — normalizePartNo /
  // lookupPartKeyCandidates themselves are untouched (TE and other consumers
  // share them), and the audit (scan_events) still records the original
  // scanned partName verbatim.
  const candidates = [partName];
  const plusIdx = partName.indexOf("+");
  if (plusIdx >= 0) candidates.push(partName.slice(0, plusIdx).trim());
  const lowerIdx = partName.search(/[a-z]/);
  if (lowerIdx >= 0) candidates.push(partName.slice(0, lowerIdx).trim());

  let cands: Awaited<ReturnType<typeof lookupPartKeyCandidates>> = [];
  for (const cand of [...new Set(candidates)]) {
    if (!cand) continue;
    cands = await lookupPartKeyCandidates(db, cand);
    if (cands.length > 0) break;
  }
  if (cands.length === 0) return { learned: false, reason: "part_not_found" };

  let picked = cands;
  if (input.targets?.length) {
    const norms = new Set(input.targets.map(normalizePartNo));
    const onOrder = picked.filter(
      (r) => norms.has(normalizePartNo(r.partNo)) || norms.has(normalizePartNo(r.wclItemNo))
    );
    if (onOrder.length === 0) return { learned: false, reason: "part_not_on_order" };
    picked = onOrder;
  }
  if (new Set(picked.map((r) => normalizePartNo(r.partNo))).size > 1) {
    return { learned: false, reason: "ambiguous_part_name" };
  }

  const row = picked.find((r) => r.partNo.includes("AMP(")) ?? picked[0];
  const wcls = [...new Set(picked.map((r) => r.wclItemNo))];
  const recorded = await recordDrawnoPart(db, drawno, wcls);
  return { learned: true, partNo: row.partNo, wclItemNo: wcls.length === 1 ? wcls[0] : row.wclItemNo, recorded };
}
