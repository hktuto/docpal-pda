// KOA labels come in two markings (seed-supplier-profiles.ts): most carry
// the "KOA/<mpn>" (or "KOA+<mpn>") wcl key in the wclItemNo segment — the
// order-targets gate matches that directly. Some reels carry NO marking:
// the wclItemNo segment is the bare MPN ("BPR58CYP10L37 20LJ") and itemId
// is the same with spaces stripped. When the order target is the WCL key
// ("KOA+BPR58CYP10L37 20LJ") the gate can't match either segment and the
// scan falls back to the PDA's local OCR parser — which reads the coded
// qty segment as a plain number ("23" instead of 2000, SZ GZ2612-0207
// 2026-12-08). This resolver translates the bare identity through the parts
// master (part_no ↔ wcl_item_no) and vouches for it when it lands on an
// order target.

import { sql } from "drizzle-orm";
import type { AppDb } from "../../db.js";
import { normalizePartNo } from "../codecs.js";
import { lookupPartKeyCandidates, normPartExpr } from "../../db/partIdentity.js";
import { parts } from "../../db/schema/master.js";
import type { ResolvedScan } from "./index.js";

/** Strip the supplier marking ("KOA/" / "KOA+") so the bare MPN remains. */
function bareMpn(value: string): string {
  return value.replace(/^KOA[/+]/i, "");
}

export async function resolve(
  db: AppDb,
  scan: ResolvedScan,
  targets: string[] | undefined,
  gated: boolean
): Promise<boolean> {
  const parsed = scan.parsed;
  // Normal pass: the gate already matched the label's own values — leave
  // them alone (master rows may carry a LESS canonical wcl key than the
  // label, e.g. bare MPN vs "KOA+<mpn>"). This resolver exists for the
  // targets-gate rescue: unmarked labels whose bare MPN can't match a
  // WCL-keyed target.
  if (!gated) return true;
  // Candidate needles: the label's wcl segment (marking stripped) and the
  // itemId — both normalized, deduped.
  const needles = [
    ...new Set(
      [parsed.wclItemNo, parsed.itemId]
        .filter((v): v is string => !!v)
        .map((v) => normalizePartNo(bareMpn(v)))
        .filter((v) => v !== "")
    ),
  ];
  if (needles.length === 0) return false;

  // Exact normalized part_no hits first (the label PN is complete); fall
  // back to the shared exact-then-substring candidate lookup per needle.
  const select = { partNo: parts.partNo, wclItemNo: parts.wclItemNo } as const;
  let candidates = await db
    .select(select)
    .from(parts)
    .where(sql`${normPartExpr(parts.partNo)} IN (${sql.join(needles.map((n) => sql`${n}`), sql`, `)})`)
    .limit(20);
  if (candidates.length === 0) {
    const seen = new Set<string>();
    for (const needle of needles) {
      for (const row of await lookupPartKeyCandidates(db, needle)) {
        const key = `${row.partNo}|${row.wclItemNo ?? ""}`;
        if (!seen.has(key)) {
          seen.add(key);
          candidates.push(row);
        }
      }
    }
  }
  if (candidates.length === 0) return !gated;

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
