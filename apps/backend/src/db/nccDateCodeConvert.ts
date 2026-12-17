// NCC date-code conversion helpers for the nightly post-restore step
// (scripts/convert-ncc-datecodes-after-restore.ts, owner request 2026-12-17).
// Pure logic lives here so the targeted tests exercise exactly what the CLI
// runs — no copy in the script.

import { dateToDateCode } from "./dateCode.js";

export type DateCodeClass =
  | { kind: "mmyy"; date: Date }
  | { kind: "yyww" }
  | { kind: "unparseable" };

/** Owner rule (2026-12-17): first pair 01–12 reads as month, second pair
 *  13–32 as year 2013–2032 → MMYY (converted at the 15th of the month — see
 *  mmyyToYyww for why the anchor is mid-month, not the 1st). First
 *  pair ≥13 is canonical YYWW (observed years ≥14 — no collision with the
 *  MMYY window) as long as the second pair is a plausible ISO week 01–53.
 *  Anything else is unparseable and must be reported, never rewritten. */
export function classifyDateCode(code: string | null | undefined): DateCodeClass {
  if (!code || !/^\d{4}$/.test(code)) return { kind: "unparseable" };
  const month = Number(code.slice(0, 2));
  const second = Number(code.slice(2, 4));
  if (month >= 1 && month <= 12) {
    if (second >= 13 && second <= 32)
      return { kind: "mmyy", date: new Date(Date.UTC(2000 + second, month - 1, 15)) };
    return { kind: "unparseable" }; // month-shaped but no valid MMYY year
  }
  if (month >= 13 && second >= 1 && second <= 53) return { kind: "yyww" };
  return { kind: "unparseable" };
}

/** MMYY → canonical YYWW via the production helper, anchored at the 15th of
 *  the month. Owner decision 2026-12-17: the brand-config yymm render maps a
 *  canonical week back to a month via its Monday — with a 1st-of-month anchor
 *  a month whose 1st falls Thu–Sun renders the PREVIOUS month (or year), e.g.
 *  1126→2644 showed 2610 instead of 2611. The 15th's ISO week is always
 *  Mon 9–15 of the same month (zero cross-month, no week-53 edge), verified
 *  12/12 months for 2026. Owner reference map: 1126→2646, 1026→2642,
 *  0425→2516, 1224→2450, 0126→2603, 0826→2633. */
export function mmyyToYyww(code: string): string {
  const c = classifyDateCode(code);
  if (c.kind !== "mmyy") throw new Error(`not an MMYY code: ${code}`);
  return dateToDateCode(c.date);
}

export interface SyncGate {
  proceed: boolean;
  reason: string;
}

/** The owner's upstream-sync gate: proceed only when at least one
 *  inventory_lots row was touched after the backup instant. */
export function syncGateDecision(
  maxLud: Date | null,
  countAfter: number,
  after: Date
): SyncGate {
  const max = maxLud ? maxLud.toISOString() : "NULL";
  if (countAfter > 0)
    return {
      proceed: true,
      reason: `${countAfter} inventory_lots row(s) newer than backup ${after.toISOString()} (max last_update_date ${max})`,
    };
  return {
    proceed: false,
    reason: `upstream 沒有 sync 新數據 — no inventory_lots row has last_update_date newer than backup ${after.toISOString()} (max last_update_date ${max})`,
  };
}
