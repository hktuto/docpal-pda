// Reel-label identity for duplicate-scan guards (2026-12 KOA fix):
// a physical label's unique identity is part_no + lot_no + serial_no + qty —
// four equal fields = the SAME label, whatever the raw scan string looks like
// (KOA reels scan differently via QR vs Code128; whitespace/prefix noise and
// date-code format differences must not defeat the duplicate guard).
//
// When any component is missing (templates without a serial group, carton
// scans, manual entry, legacy clients) the builder returns NULL and callers
// fall back to their legacy whole-raw-string comparison — other brands'
// behavior stays unchanged, and old rows (NULL identity) keep working.

import { normalizePartNo } from "../decode/codecs.js";

export interface ReelIdentityInput {
  partNo?: string | null;
  lotCode?: string | null;
  serialNo?: string | null;
  qty?: number | null;
}

/** Composite identity string `part|LOT|SERIAL|qty`, or NULL when incomplete.
 *  partNo runs through normalizePartNo (whitespace/case-insensitive, TE
 *  AMP-wrapper aware); lot/serial compare case-insensitively (trim +
 *  uppercase) so cross-symbology scans of one label agree; qty is the label's
 *  own qty — a different qty is a different identity (owner decision
 *  2026-12), never blocked as a duplicate. */
export function buildReelIdentity(input: ReelIdentityInput): string | null {
  const part = input.partNo?.trim() ? normalizePartNo(input.partNo) : "";
  const lot = (input.lotCode ?? "").trim();
  const serial = (input.serialNo ?? "").trim();
  const qty = input.qty;
  if (!part || !lot || !serial || qty == null || !Number.isInteger(qty) || qty <= 0) return null;
  return `${part}|${lot.toUpperCase()}|${serial.toUpperCase()}|${qty}`;
}
