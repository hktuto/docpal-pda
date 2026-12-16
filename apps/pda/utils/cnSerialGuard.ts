import { normalizePartNo } from "~/utils/text";

/**
 * CN put-away serial dedup key, scoped to the label's part + lot identity
 * (2026-12-18 owner correction to spec
 * 2026-12-17-cn-putaway-scan-dedup-design.md): the same physical delivery can
 * repeat the same serial value across parts AND across lots — e.g. KOA reel
 * labels carry a per-part reel number in the serial segment ("S001" = that
 * part's first reel), so a serial only duplicates WITHIN the same
 * part + lot. The key is always the three-segment
 * `<partKey>|<lotCode>|<serial>` — an empty lot (brands that decode none)
 * collapses to an empty segment instead of skipping the guard.
 *
 * partNo is the canonical part scope (the backend's
 * put_away_cn_scan_events.part_no unique-index scope and the seeded
 * CnScannedLabel payload carry part_no only); wclItemNo is the fallback.
 * Segments are trimmed and upper-cased, mirroring buildReelIdentity.
 * An empty part scope degrades to a global-ish key (`||serial`) —
 * over-rejecting is safer than letting a committed label re-stage.
 */
export function cnSerialGuardKey(
  part: { partNo?: string | null; wclItemNo?: string | null },
  lotCode: string | null | undefined,
  serial: string | null | undefined
): string {
  const partKey = normalizePartNo(part.partNo || part.wclItemNo || "");
  const lot = (lotCode ?? "").trim().toUpperCase();
  const serialNo = (serial ?? "").trim().toUpperCase();
  return `${partKey}|${lot}|${serialNo}`;
}
