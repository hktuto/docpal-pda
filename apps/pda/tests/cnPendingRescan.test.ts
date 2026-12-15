import { describe, it, expect } from 'vitest';
import { planCnPendingRelease, type CnPendingScanLike } from '../utils/cnPendingRescan';

// Re-scan replace (owner 2026-12-15 demo report): after the CN box dialog
// closes, its accumulated pieces flush onto the page pending list as
// shelf-less scans. Re-scanning the same label must REPLACE the stale
// pending pieces (last-wins) instead of being rejected as duplicate —
// the guards only block server-committed identities and shelved pieces.

let seq = 0;
function scan(overrides: Partial<CnPendingScanLike> = {}): CnPendingScanLike {
  seq += 1;
  return {
    id: `scan-${seq}`,
    shelfCode: null,
    serialNo: null,
    raw: null,
    ...overrides,
  };
}

describe('planCnPendingRelease', () => {
  it('replaces a flushed shelf-less pending piece (dialog close → re-scan)', () => {
    // Scanned box item → closed dialog → flushed as shelf-less pending.
    const scans = [
      scan({ raw: 'RAW-1', serialNo: 'SER-1' }),
    ];
    const plan = planCnPendingRelease(scans, { serial: 'SER-1', raw: 'RAW-1' });
    expect(plan).not.toBeNull();
    expect(plan!.removedIds).toEqual([scans[0].id]);
    // Nothing else carries the identity → both guards release.
    expect(plan!.releaseSerial).toBe(true);
    expect(plan!.releaseRaw).toBe(true);
  });

  it('rejects a server-committed identity (no local pending counterpart)', () => {
    // cnSeenSerials/cnSeenRaws seeded from put_away_cn_scan_events — scans[]
    // has no matching shelf-less entry → duplicate stays blocked.
    const scans = [scan({ raw: 'OTHER', serialNo: 'OTHER-SER' })];
    expect(planCnPendingRelease(scans, { serial: 'SER-1' })).toBeNull();
    expect(planCnPendingRelease(scans, { raw: 'RAW-1' })).toBeNull();
  });

  it('rejects when the piece was already staged onto a shelf', () => {
    const scans = [scan({ raw: 'RAW-1', serialNo: 'SER-1', shelfCode: 'A-01' })];
    expect(planCnPendingRelease(scans, { serial: 'SER-1', raw: 'RAW-1' })).toBeNull();
  });

  it('rejects when a shelved sibling of the same label remains', () => {
    // Partial stage: one portion shelved, one still pending — the shelved
    // piece keeps the label accounted for.
    const scans = [
      scan({ raw: 'RAW-1', serialNo: 'SER-1', shelfCode: 'A-01' }),
      scan({ raw: 'RAW-1', serialNo: 'SER-1' }),
    ];
    expect(planCnPendingRelease(scans, { serial: 'SER-1', raw: 'RAW-1' })).toBeNull();
  });

  it('keeps guard sets when a sibling scan still carries the identity', () => {
    const scans = [
      scan({ raw: 'RAW-1', serialNo: 'SER-1' }),
      scan({ raw: 'RAW-1', serialNo: 'SER-1' }),
    ];
    const plan = planCnPendingRelease(scans, { serial: 'SER-1', raw: 'RAW-1' });
    // Both portions belong to the replaced label — all removed, guards
    // release (the rebuilt entry re-adds them).
    expect(plan!.removedIds).toEqual([scans[0].id, scans[1].id]);
    expect(plan!.releaseSerial).toBe(true);
    expect(plan!.releaseRaw).toBe(true);
  });

  it('removes every shelf-less portion of the label (split FIFO portions)', () => {
    const a = scan({ raw: 'RAW-1', serialNo: 'SER-1' });
    const b = scan({ raw: 'RAW-1', serialNo: 'SER-1' });
    const other = scan({ raw: 'RAW-2', serialNo: 'SER-2' });
    const plan = planCnPendingRelease([a, other, b], { serial: 'SER-1' });
    expect(plan!.removedIds).toEqual([a.id, b.id]);
  });

  it('matches on raw alone for carton labels (serial-less)', () => {
    const cartonPiece = scan({ raw: 'CARTON-BARCODE' });
    const plan = planCnPendingRelease([cartonPiece], { raw: 'CARTON-BARCODE' });
    expect(plan!.removedIds).toEqual([cartonPiece.id]);
    expect(plan!.releaseSerial).toBe(false); // no serial in the identity
    expect(plan!.releaseRaw).toBe(true);
  });

  it('returns null for an empty identity (manual entry has no label)', () => {
    expect(planCnPendingRelease([scan({ raw: 'X' })], {})).toBeNull();
    expect(planCnPendingRelease([], { serial: '  ', raw: '' })).toBeNull();
  });

  // 2026-12-18 part+lot serial scope (owner): a serial only duplicates
  // within the same part + lot — release planning must respect that.
  it('releases a pending piece whose part+lot+serial matches the identity', () => {
    const scans = [
      scan({ partNo: 'PART-A', lotCode: 'L1', serialNo: 'S001', raw: 'RAW-1' }),
    ];
    const plan = planCnPendingRelease(scans, {
      serial: 'S001',
      raw: 'RAW-1',
      part: { partNo: 'PART-A' },
      lot: 'L1',
    });
    expect(plan).not.toBeNull();
    expect(plan!.removedIds).toEqual([scans[0].id]);
    expect(plan!.releaseSerial).toBe(true);
    expect(plan!.releaseRaw).toBe(true);
  });

  it('does not release across parts: same lot+serial, different part stays blocked', () => {
    const scans = [
      scan({ partNo: 'PART-B', lotCode: 'L1', serialNo: 'S001', raw: 'RAW-2' }),
    ];
    const plan = planCnPendingRelease(scans, {
      serial: 'S001',
      part: { partNo: 'PART-A' },
      lot: 'L1',
    });
    // The pending piece is a different part's label — not the identity's
    // stale entry, so nothing may be removed/released.
    expect(plan).toBeNull();
  });

  it('does not release across lots: same part+serial, different lot stays blocked', () => {
    const scans = [
      scan({ partNo: 'PART-A', lotCode: 'L2', serialNo: 'S001', raw: 'RAW-3' }),
    ];
    const plan = planCnPendingRelease(scans, {
      serial: 'S001',
      part: { partNo: 'PART-A' },
      lot: 'L1',
    });
    expect(plan).toBeNull();
  });

  it('treats a missing lot as the empty-lot segment (no lot → still guarded)', () => {
    const scans = [
      scan({ partNo: 'PART-A', lotCode: null, serialNo: 'S001', raw: 'RAW-4' }),
    ];
    const plan = planCnPendingRelease(scans, {
      serial: 'S001',
      part: { partNo: 'PART-A' },
      lot: null,
    });
    expect(plan).not.toBeNull();
    expect(plan!.removedIds).toEqual([scans[0].id]);
  });
});
