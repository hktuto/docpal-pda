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
 */

export interface CnPendingScanLike {
  id: string;
  /** null = still pending (not yet staged onto a shelf). */
  shelfCode: string | null;
  serialNo?: string | null;
  raw?: string | null;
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
  identity: { serial?: string | null; raw?: string | null }
): CnPendingRelease | null {
  const serial = identity.serial?.trim() || null;
  const raw = identity.raw?.trim() || null;
  if (!serial && !raw) return null;
  const matchesIdentity = (s: T) =>
    (serial !== null && s.serialNo === serial) || (raw !== null && s.raw === raw);
  const pending = scans.filter((s) => !s.shelfCode && matchesIdentity(s));
  if (pending.length === 0) return null;
  if (scans.some((s) => s.shelfCode && matchesIdentity(s))) return null;
  const removedIds = pending.map((s) => s.id);
  const removed = new Set(removedIds);
  const rest = scans.filter((s) => !removed.has(s.id));
  return {
    removedIds,
    releaseSerial: serial !== null && !rest.some((s) => s.serialNo === serial),
    releaseRaw: raw !== null && !rest.some((s) => s.raw === raw),
  };
}
