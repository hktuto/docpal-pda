/**
 * CN put-away re-scan replace (owner 2026-12-15 demo report): after the box
 * dialog closes, its accumulated-but-unstaged pieces flush onto the page
 * pending list (shelf-less) — re-scanning the same label must NOT be
 * rejected as "already scanned". The duplicate guards (cnSeenSerials /
 * cnSeenRaws) exist to block labels already COMMITTED to the server (seeded
 * from put_away_cn_scan_events on load) or already staged onto a shelf; a
 * shelf-less local pending entry is still the operator's working set.
 *
 * This helper decides whether a duplicate guard hit may be replaced:
 * the matching shelf-less pending pieces are removed (last-wins, same
 * semantics as the pending-list remove) and the new scan rebuilds the entry.
 *
 * 2026-12-18: serial identity is part+lot scoped (see cnSerialGuardKey) —
 * a serial only duplicates within the same part + lot, so the serial branch
 * compares the full three-segment guard key. Raw matching stays verbatim.
 */

import { cnSerialGuardKey } from "~/utils/cnSerialGuard";

export interface CnPendingScanLike {
  id: string;
  /** null = still pending (not yet staged onto a shelf). */
  shelfCode: string | null;
  serialNo?: string | null;
  raw?: string | null;
  /** Part + lot identity of the piece's label (serial-guard scope). */
  partNo?: string | null;
  wclItemNo?: string | null;
  lotCode?: string | null;
}

/** Part + lot + serial identity of a guard hit — CN labels repeat serial
 *  values across parts/lots of one delivery, so the serial branch of the
 *  release plan is scoped to the full cnSerialGuardKey. */
export interface CnPendingSerialIdentity {
  part?: { partNo?: string | null; wclItemNo?: string | null } | null;
  lot?: string | null;
  serial?: string | null;
}

export interface CnPendingRelease {
  removedIds: string[];
  /** The serial can leave cnSeenSerials (no remaining scan carries it). */
  releaseSerial: boolean;
  /** The raw can leave cnSeenRaws (no remaining scan carries it). */
  releaseRaw: boolean;
}

/** Plan the replace for a duplicate guard hit. Returns null when the hit
 *  must stay a duplicate rejection:
 *  - no shelf-less pending piece carries the identity → server-committed
 *    (seeded guard) or already released;
 *  - a staged (shelved) sibling of the same label exists → the piece is
 *    accounted for on a shelf. */
export function planCnPendingRelease<T extends CnPendingScanLike>(
  scans: T[],
  identity: { serial?: string | null; raw?: string | null; part?: CnPendingSerialIdentity["part"]; lot?: string | null }
): CnPendingRelease | null {
  const serial = identity.serial?.trim() || null;
  const raw = identity.raw?.trim() || null;
  if (!serial && !raw) return null;
  // Serial matching rides the part+lot guard key; with no part/lot context
  // it degrades to the (over-rejecting) global key — the caller always
  // passes the matched item for serial hits.
  const serialKey = serial !== null ? cnSerialGuardKey(identity.part ?? {}, identity.lot, serial) : null;
  const matchesIdentity = (s: T) =>
    (serialKey !== null && cnSerialGuardKey(s, s.lotCode, s.serialNo) === serialKey) ||
    (raw !== null && s.raw === raw);
  const pending = scans.filter((s) => !s.shelfCode && matchesIdentity(s));
  if (pending.length === 0) return null;
  if (scans.some((s) => s.shelfCode && matchesIdentity(s))) return null;
  const removedIds = pending.map((s) => s.id);
  const removed = new Set(removedIds);
  const rest = scans.filter((s) => !removed.has(s.id));
  return {
    removedIds,
    releaseSerial: serialKey !== null && !rest.some((s) => cnSerialGuardKey(s, s.lotCode, s.serialNo) === serialKey),
    releaseRaw: raw !== null && !rest.some((s) => s.raw === raw),
  };
}
