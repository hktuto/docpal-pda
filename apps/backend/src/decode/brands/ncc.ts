// NCC labels carry the numeric DRAWING CODE as itemId — wcl_part_drawno
// resolves the WCL item no (spec 2026-11-03-ncc-drawno-part-lookup-design.md).
// The single-brand profile derivation ("NCC/<itemId>") yields a bogus
// wclItemNo for NCC, so a unique resolution overrides it; itemId itself
// stays the drawing code.
//
// A drawing code with no row in wcl_part_drawno is a HARD scan error
// (2026-11-24 drawno_not_found): the operator is told the code is not in the
// parts master instead of silently falling through to the no-DB OCR
// fallback, which cannot resolve a numeric drawing code meaningfully.
// Exception: when the externally-managed table is missing entirely (dev
// provisioning), the old soft behavior applies — no reason, OCR fallback.

import type { AppDb } from "../../db.js";
import { isDrawnoTableMissing, lookupPartsByDrawingNo } from "../../db/partDrawno.js";
import { normalizePartNo } from "../codecs.js";
import type { ResolvedScan } from "./index.js";

export async function resolve(
  db: AppDb,
  scan: ResolvedScan,
  targets: string[] | undefined,
  gated: boolean
): Promise<boolean> {
  const parsed = scan.parsed;
  const drawno = parsed.itemId;
  if (!drawno) return true;
  // Echo the label's own drawing code on the parsed result (2026-11-19
  // scan-truth): the PDA stores it as the package's scanned_drawing_no so
  // the record carries the label identity independent of the lot join.
  parsed.drawingNo = drawno;
  const wcls = [...new Set((await lookupPartsByDrawingNo(db, drawno)).map((m) => m.wclItemNo))];
  if (wcls.length === 0 && !isDrawnoTableMissing()) {
    // Unknown drawing code — hard-fail the scan with the actionable reason.
    scan.reason = "drawno_not_found";
    if (!gated) scan.matched = false;
    return false;
  }
  if (!gated) {
    parsed.wclItemNo = wcls[0];
    return true;
  }
  // The drawing code is never among the order targets — accept the ungated
  // rerun only when exactly one resolved wcl_item_no is.
  const norms = new Set((targets ?? []).map(normalizePartNo));
  const onOrder = wcls.filter((w) => norms.has(normalizePartNo(w)));

  if (onOrder.length !== 1) return false;
  parsed.wclItemNo = onOrder[0];
  return true;
}
