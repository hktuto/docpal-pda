// OKAYA `!`-reel labels print the part identity with a trailing, space-
// padded "XT" token ("LE104      XT" = base MPN "LE104" + reel XT marking,
// owner-confirmed 2026-12-09; tail noted in the 2026-12-07 decode spec):
// normalizePartNo collapses the padding into "LE104XT", which matches no
// parts row. The real part is the bare MPN. True XT part numbers DO exist
// in the master ("LE104-M-C-XT", "RE474-L-XT") — those exact-match the
// label's own values on the normal pass and are never touched. Masters may
// also carry the wcl key in the dash convention ("OKAYA-<mpn>") rather than
// the template's derived "OKAYA/<mpn>" — the dash form is tried as a
// wcl_item_no candidate too.
//
// Two passes (service.ts):
// - targets-gate rerun (gated=true): the translation vouches for the
//   identity only when the resolved row lands on an order target; no hit
//   leaves the scan unmatched (the scan falls back to the manual flow — no
//   fabricated identity).
// - normal pass (gated=false, no order targets — ad-hoc put-away, owner
//   request 2026-12-09): there are no targets to vouch, so the rewrite is
//   earned by EXACT master hits only — a full-needle hit means the label's
//   own identity is a real part (leave the values alone, true XT parts win
//   first); a stripped-base hit on ONE master part rewrites the identity; a
//   miss keeps the label values (matched stays true — the downstream
//   no_match flow takes over, no fabricated identity).

import { or, sql } from "drizzle-orm";
import type { AppDb } from "../../db.js";
import { normalizePartNo } from "../codecs.js";
import { lookupPartKeyCandidates, normPartExpr } from "../../db/partIdentity.js";
import { parts } from "../../db/schema/master.js";
import type { ResolvedScan } from "./index.js";

const select = { partNo: parts.partNo, wclItemNo: parts.wclItemNo } as const;

/** Strip the derived OKAYA marking ("OKAYA/" / "OKAYA+") so the printed
 *  part remains (the template carries no wclItemNo group — the wcl segment
 *  is deriveWclItemNo's raw copy of the printed identity). */
function bareMpn(value: string): string {
  return value.replace(/^OKAYA[/+]/i, "");
}

/** Exact master lookup: normalized part_no OR wcl_item_no among the keys
 *  (btree idx_parts_norm_* — KOA queries part_no only; OKAYA adds the dash
 *  wcl candidates). */
async function exactRows(db: AppDb, keys: string[]) {
  const keyList = sql.join(keys.map((k) => sql`${k}`), sql`, `);
  return db
    .select(select)
    .from(parts)
    .where(or(
      sql`${normPartExpr(parts.partNo)} IN (${keyList})`,
      sql`${normPartExpr(parts.wclItemNo)} IN (${keyList})`
    ))
    .limit(20);
}

export async function resolve(
  db: AppDb,
  scan: ResolvedScan,
  targets: string[] | undefined,
  gated: boolean
): Promise<boolean> {
  const parsed = scan.parsed;
  // Full needles: the label's own identity (wcl marking stripped) and the
  // itemId — both normalized, deduped.
  const full = [
    ...new Set(
      [parsed.wclItemNo, parsed.itemId]
        .filter((v): v is string => !!v)
        .map((v) => normalizePartNo(bareMpn(v)))
        .filter((v) => v !== "")
    ),
  ];
  if (full.length === 0) return gated ? false : true;

  // Normal pass (no order targets — ad-hoc put-away): no targets vouch is
  // possible, so only an exact master hit earns anything, and only the
  // stripped base earns a REWRITE.
  if (!gated) {
    // Full needle exact hit = the label's own identity is a real part
    // (true XT part numbers) — leave the parsed values untouched.
    if ((await exactRows(db, full)).length > 0) return true;
    // XT-tail stripping: the padded " XT" token collapses into the
    // normalized value, so the bare-MPN base is the rescue key (owner
    // semantics: label "LE104 XT" = part "LE104").
    const bases = full
      .map((v) => v.replace(/XT$/i, ""))
      .filter((v) => v !== "" && !full.includes(v));
    if (bases.length === 0) return true;
    // The master's wcl convention is the dash form ("OKAYA-<mpn>").
    const wclKeys = bases.map((v) => normalizePartNo(`OKAYA-${v}`));
    const hits = await exactRows(db, [...new Set([...bases, ...wclKeys])]);
    // Exactly ONE master part may claim the base — several distinct parts
    // (or no hit) keep the label's own values instead of guessing.
    const hitParts = new Set(hits.map((h) => normalizePartNo(h.partNo)));
    if (hitParts.size !== 1) return true;
    parsed.itemId = hits[0].partNo;
    parsed.wclItemNo = hits[0].wclItemNo ?? undefined;
    return true;
  }

  // Targets-gate rerun: the gate already rejected the label's own values.
  // XT-tail stripping: the padded " XT" token collapses into the normalized
  // value, so the bare-MPN base is the rescue key (owner semantics: label
  // "LE104 XT" = part "LE104"). Only tried when the FULL value finds no
  // master row — real XT parts win first.
  const bases = [
    ...new Set(
      full
        .map((v) => v.replace(/XT$/i, ""))
        .filter((v) => v !== "" && !full.includes(v))
    ),
  ];
  // The master's wcl convention is the dash form ("OKAYA-<mpn>").
  const wclKeys = bases.map((v) => normalizePartNo(`OKAYA-${v}`));
  const allKeys = [...new Set([...full, ...bases, ...wclKeys])];

  // Exact pass over all keys (full needles included).
  let candidates = await exactRows(db, allKeys);

  // Substring fallback (shared exact-then-substring lookup), FULL needles
  // before the stripped bases — a base needle never drags in rows once the
  // full identity resolved.
  if (candidates.length === 0) {
    const seen = new Set<string>();
    for (const needle of [...full, ...bases]) {
      for (const row of await lookupPartKeyCandidates(db, needle)) {
        const key = `${row.partNo}|${row.wclItemNo ?? ""}`;
        if (!seen.has(key)) {
          seen.add(key);
          candidates.push(row);
        }
      }
    }
  }
  if (candidates.length === 0) return false;

  // Order targets pick the row: normalized part_no OR wcl_item_no match.
  // Gated pass only — no target hit means the scan stays rejected.
  const targetKeys = new Set((targets ?? []).map(normalizePartNo));
  const hit = candidates.find(
    (c) =>
      targetKeys.has(normalizePartNo(c.partNo)) ||
      (c.wclItemNo ? targetKeys.has(normalizePartNo(c.wclItemNo)) : false)
  );
  if (!hit) return false;
  parsed.itemId = hit.partNo;
  parsed.wclItemNo = hit.wclItemNo ?? undefined;
  return true;
}
