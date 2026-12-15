import { describe, it, expect } from 'vitest';
import { buildInlinePackages, pickInlineScanTarget, inlineRowState, isInlineVerifyNotALabel, isInlineVerifyAlreadyApplied } from '../utils/labeling';
import { ApiError } from '../services/apiClient';
import { I18nError } from '../composables/i18nError';
import type { LabelingApplyEntry } from '../services/types';

// Inline label-printing mode (spec 2026-11-28-labeling-apply-verify; owner
// decision 2026-12-17 — explicit verify step): printing no longer
// auto-applies+verifies, so rows carry printed-vs-verified (three states:
// 未印 → 已印未驗證 → 已驗證); before the first print label_prints is empty,
// so the rows must be seeded from the order's packages (printed 0).
const entry = (over: Partial<LabelingApplyEntry>): LabelingApplyEntry => ({
  labelPrintId: 'lp-1',
  rowIndex: 0,
  packageId: 'pkg-1',
  raw: 'RAW-1',
  qtyPerLabel: 100,
  applied: true,
  partNo: 'PART-1',
  wclItemNo: 'WCL-1',
  ...over,
});

describe('buildInlinePackages', () => {
  it('seeds one pending row per unprinted package (printed 0, total 1)', () => {
    const rows = buildInlinePackages(
      [
        { id: 'pkg-1', qty: 500, partNo: 'ABC' },
        { id: 'pkg-2', qty: 300, partNo: 'DEF' },
      ],
      []
    );
    expect(rows).toEqual([
      { packageId: 'pkg-1', partNo: 'ABC', qtyPerLabel: 500, total: 1, printed: 0, verified: 0, partKeys: ['ABC'] },
      { packageId: 'pkg-2', partNo: 'DEF', qtyPerLabel: 300, total: 1, printed: 0, verified: 0, partKeys: ['DEF'] },
    ]);
  });

  it('printed vs verified split: printed = entry count, verified = applied entries, total = ceil(qty/per-label)', () => {
    const rows = buildInlinePackages(
      [{ id: 'pkg-1', qty: 500, partNo: 'ABC' }],
      [
        entry({ labelPrintId: 'lp-1', applied: true, qtyPerLabel: 100 }),
        entry({ labelPrintId: 'lp-2', applied: true, qtyPerLabel: 100 }),
        entry({ labelPrintId: 'lp-3', applied: false, qtyPerLabel: 100 }),
      ]
    );
    expect(rows).toEqual([
      { packageId: 'pkg-1', partNo: 'ABC', qtyPerLabel: 100, total: 5, printed: 3, verified: 2, partKeys: ['ABC'] },
    ]);
    expect(inlineRowState(rows[0])).toBe('unverified');
  });

  it('row states: unprinted → unverified → printable (chunking) → done', () => {
    const base = { packageId: 'pkg-1', partNo: 'ABC', qtyPerLabel: 100, partKeys: ['ABC'] };
    expect(inlineRowState({ ...base, total: 1, printed: 0, verified: 0 })).toBe('unprinted');
    expect(inlineRowState({ ...base, total: 1, printed: 1, verified: 0 })).toBe('unverified');
    expect(inlineRowState({ ...base, total: 2, printed: 1, verified: 1 })).toBe('printable');
    expect(inlineRowState({ ...base, total: 1, printed: 1, verified: 1 })).toBe('done');
  });

  it('keeps entries for unknown packages (reprint / scan-ahead rows)', () => {
    const rows = buildInlinePackages(
      [{ id: 'pkg-1', qty: 500, partNo: 'ABC' }],
      [
        entry({ packageId: 'pkg-9', applied: true, partNo: 'ZZZ', raw: 'RAW-9' }),
      ]
    );
    expect(rows).toEqual([
      { packageId: 'pkg-1', partNo: 'ABC', qtyPerLabel: 500, total: 1, printed: 0, verified: 0, partKeys: ['ABC'] },
      { packageId: 'pkg-9', partNo: 'ZZZ', qtyPerLabel: 100, total: 1, printed: 1, verified: 1, partKeys: ['ZZZ', 'WCL-1'] },
    ]);
  });

  it('falls back to the raw scan for unknown packages without a part', () => {
    const rows = buildInlinePackages([], [
      entry({ packageId: 'pkg-9', partNo: '', raw: 'RAW-9' }),
    ]);
    expect(rows).toEqual([
      { packageId: 'pkg-9', partNo: 'RAW-9', qtyPerLabel: 100, total: 1, printed: 1, verified: 1, partKeys: ['WCL-1'] },
    ]);
  });

  // Owner 2026-12-15 demo follow-up: aggregate picking creates order-level
  // packages (picking_item_id NULL) that never appear under items[] —
  // DEMO-PICK-01 printed nothing because its 2 packages were all unbound.
  it('seeds order-level (unbound reel) packages as pending rows', () => {
    const rows = buildInlinePackages(
      [{ id: 'pkg-1', qty: 500, partNo: 'ABC' }],
      [entry({ packageId: 'pkg-1', applied: true, partNo: 'ABC' })],
      [
        { id: 'pkg-reel-1', qty: 14000, partNo: 'REEL-PART' },
        { id: 'pkg-reel-2', qty: 14000, partNo: 'REEL-PART' },
      ]
    );
    expect(rows).toEqual([
      { packageId: 'pkg-1', partNo: 'ABC', qtyPerLabel: 100, total: 5, printed: 1, verified: 1, partKeys: ['ABC'] },
      { packageId: 'pkg-reel-1', partNo: 'REEL-PART', qtyPerLabel: 14000, total: 1, printed: 0, verified: 0, partKeys: ['REEL-PART'] },
      { packageId: 'pkg-reel-2', partNo: 'REEL-PART', qtyPerLabel: 14000, total: 1, printed: 0, verified: 0, partKeys: ['REEL-PART'] },
    ]);
  });

  it('order-level dedup: bound rows win over an order-level duplicate id', () => {
    const rows = buildInlinePackages(
      [{ id: 'pkg-1', qty: 500, partNo: 'ABC' }],
      [],
      [
        { id: 'pkg-1', qty: 300, partNo: 'REEL' },
        { id: 'pkg-reel-2', qty: 14000, partNo: 'REEL-PART' },
      ]
    );
    expect(rows).toEqual([
      { packageId: 'pkg-1', partNo: 'ABC', qtyPerLabel: 500, total: 1, printed: 0, verified: 0, partKeys: ['ABC'] },
      { packageId: 'pkg-reel-2', partNo: 'REEL-PART', qtyPerLabel: 14000, total: 1, printed: 0, verified: 0, partKeys: ['REEL-PART'] },
    ]);
  });

  // Owner 2026-12-16 demo: scan-to-part matching — each pending row carries
  // the normalized candidate part identities (item part_no + wcl item no +
  // the package's pick-time scanned identity) the decoded scan key compares
  // against.
  it('collects partKeys from the item part_no, wcl item no and scanned identity', () => {
    const rows = buildInlinePackages(
      [
        { id: 'pkg-1', qty: 500, partNo: 'AMP(640385-8)', wclItemNo: 'TE 640385-8', scannedPartNo: '640385-8' },
        { id: 'pkg-2', qty: 300, partNo: 'KOA*SG73P2', scannedWclItemNo: 'SG73P2' },
      ],
      []
    );
    expect(rows[0].partKeys).toEqual(['640385-8', 'TE640385-8']);
    expect(rows[1].partKeys).toEqual(['KOA*SG73P2', 'SG73P2']);
  });

  it('pickInlineScanTarget: decoded key hit prints the first unprinted row of that part', () => {
    const rows = buildInlinePackages(
      [
        { id: 'pkg-a1', qty: 100, partNo: 'AAA' },
        { id: 'pkg-b1', qty: 200, partNo: 'BBB' },
        { id: 'pkg-a2', qty: 100, partNo: 'AAA' },
      ],
      []
    );
    const pending = rows.filter((r) => r.printed < r.total);
    // scannedKey arrives normalized from the page (normalizePartNo).
    expect(pickInlineScanTarget(pending, 'AAA')).toEqual({
      target: rows[0], reason: 'hit',
    });
    expect(pickInlineScanTarget(pending, 'BBB')!.target!.packageId).toBe('pkg-b1');
  });

  it('pickInlineScanTarget: decoded key not on the pending list → no print', () => {
    const rows = buildInlinePackages([{ id: 'pkg-a1', qty: 100, partNo: 'AAA' }], []);
    expect(pickInlineScanTarget(rows, 'ZZZ')).toEqual({ target: null, reason: 'no-match' });
  });

  it('pickInlineScanTarget: undecodable raw → legacy FIFO (first pending row)', () => {
    const rows = buildInlinePackages(
      [
        { id: 'pkg-a1', qty: 100, partNo: 'AAA' },
        { id: 'pkg-b1', qty: 200, partNo: 'BBB' },
      ],
      []
    );
    expect(pickInlineScanTarget(rows, null)).toEqual({ target: rows[0], reason: 'undecoded' });
  });

  describe('inline verify scan error classification', () => {
    it('label_not_printed / label_unparsable → NOT a label (fall through to product path)', () => {
      expect(isInlineVerifyNotALabel(new I18nError('label_not_printed'))).toBe(true);
      expect(isInlineVerifyNotALabel(new ApiError('x', 409, { error: 'label_unparsable' }))).toBe(true);
      expect(isInlineVerifyNotALabel(new ApiError('label_verify_mismatch', 409, { error: 'label_verify_mismatch' }))).toBe(false);
      expect(isInlineVerifyNotALabel(new Error('boom'))).toBe(false);
    });

    it('label_already_applied → the label was already verified', () => {
      expect(isInlineVerifyAlreadyApplied(new I18nError('label_already_applied'))).toBe(true);
      expect(isInlineVerifyAlreadyApplied(new ApiError('x', 409, { error: 'label_already_applied' }))).toBe(true);
      expect(isInlineVerifyAlreadyApplied(new ApiError('x', 409, { error: 'label_not_printed' }))).toBe(false);
    });
  });
});
