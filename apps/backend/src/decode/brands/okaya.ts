// OKAYA `!`-reel labels print the part identity with a trailing, space-
// padded "XT" token ("LE104      XT" = base MPN "LE104" + reel XT marking,
// owner-confirmed 2026-12-09; tail noted in the 2026-12-07 decode spec):
// normalizePartNo collapses the padding into "LE104XT", which matches no
// parts row. The real part is the bare MPN. True XT part numbers DO exist
// in the master ("LE104-M-C-XT", "RE474-L-XT") — those exact-match the
// label's own values on the normal pass and are never touched: this
// resolver only runs on the targets-gate rerun (gated=true), i.e. after the
// label values already failed the order. Masters may also carry the wcl key
// in the dash convention ("OKAYA-<mpn>") rather than the template's derived
// "OKAYA/<mpn>" — the dash form is tried as a wcl_item_no candidate too.
// Like KOA, the translation vouches for the identity only when the resolved
// row lands on an order target; no hit leaves the scan unmatched (the scan
// falls back to the manual flow — no fabricated identity).

import { or, sql } from "drizzle-orm";
import type { AppDb } from "../../db.js";
import { normalizePartNo } from "../codecs.js";
import { lookupPartKeyCandidates, normPartExpr } from "../../db/partIdentity.js";
import { parts } from "../../db/schema/master.js";
import type { ResolvedScan } from "./index.js";

/** Strip the derived OKAYA marking ("OKAYA/" / "OKAYA+") so the printed
 *  part remains (the template carries no wclItemNo group — the wcl segment
 *  is deriveWclItemNo's raw copy of the printed identity). */
function bareMpn(value: string): string {
  return value.replace(/^OKAYA[/+]/i, "");
}

export async function resolve(
  db: AppDb,
  scan: ResolvedScan,
  targets: string[] | undefined,
  gated: boolean
): Promise<boolean> {
  const parsed = scan.parsed;
  // Normal pass: the gate already matched the label's own values — leave
  // them alone (real XT parts exact-match and must not be rewritten; master
  // rows may also store a form the label renders differently).
  if (!gated) return true;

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
  if (full.length === 0) return false;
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

  const select = { partNo: parts.partNo, wclItemNo: parts.wclItemNo } as const;
  // Exact pass: normalized part_no OR wcl_item_no among the keys (KOA
  // queries part_no only; OKAYA adds the dash wcl candidates).
  const keyList = sql.join(allKeys.map((k) => sql`${k}`), sql`, `);
  let candidates = await db
    .select(select)
    .from(parts)
    .where(or(
      sql`${normPartExpr(parts.partNo)} IN (${keyList})`,
      sql`${normPartExpr(parts.wclItemNo)} IN (${keyList})`
    ))
    .limit(20);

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
