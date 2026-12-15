import { describe, it, expect } from 'vitest';
import { buildInlinePackages } from '../utils/labeling';
import type { LabelingApplyEntry } from '../services/types';

// Inline label-printing mode (spec 2026-11-28-labeling-apply-verify) —
// owner 2026-12-15 demo: before the first print label_prints is empty, so
// the rows must be seeded from the order's packages (printed 0) or the page
// has no rows and the scan handler has no target.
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
      { packageId: 'pkg-1', partNo: 'ABC', qtyPerLabel: 500, total: 1, printed: 0 },
      { packageId: 'pkg-2', partNo: 'DEF', qtyPerLabel: 300, total: 1, printed: 0 },
    ]);
  });

  it('merges apply records onto seeded packages: total/printed from entries, MOQ wins over package qty', () => {
    const rows = buildInlinePackages(
      [{ id: 'pkg-1', qty: 500, partNo: 'ABC' }],
      [
        entry({ labelPrintId: 'lp-1', applied: true, qtyPerLabel: 100 }),
        entry({ labelPrintId: 'lp-2', applied: true, qtyPerLabel: 100 }),
        entry({ labelPrintId: 'lp-3', applied: false, qtyPerLabel: 100 }),
      ]
    );
    expect(rows).toEqual([
      { packageId: 'pkg-1', partNo: 'ABC', qtyPerLabel: 100, total: 3, printed: 2 },
    ]);
  });

  it('keeps entries for unknown packages (reprint / scan-ahead rows)', () => {
    const rows = buildInlinePackages(
      [{ id: 'pkg-1', qty: 500, partNo: 'ABC' }],
      [
        entry({ packageId: 'pkg-9', applied: true, partNo: 'ZZZ', raw: 'RAW-9' }),
      ]
    );
    expect(rows).toEqual([
      { packageId: 'pkg-1', partNo: 'ABC', qtyPerLabel: 500, total: 1, printed: 0 },
      { packageId: 'pkg-9', partNo: 'ZZZ', qtyPerLabel: 100, total: 1, printed: 1 },
    ]);
  });

  it('falls back to the raw scan for unknown packages without a part', () => {
    const rows = buildInlinePackages([], [
      entry({ packageId: 'pkg-9', partNo: '', raw: 'RAW-9' }),
    ]);
    expect(rows).toEqual([
      { packageId: 'pkg-9', partNo: 'RAW-9', qtyPerLabel: 100, total: 1, printed: 1 },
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
      { packageId: 'pkg-1', partNo: 'ABC', qtyPerLabel: 100, total: 1, printed: 1 },
      { packageId: 'pkg-reel-1', partNo: 'REEL-PART', qtyPerLabel: 14000, total: 1, printed: 0 },
      { packageId: 'pkg-reel-2', partNo: 'REEL-PART', qtyPerLabel: 14000, total: 1, printed: 0 },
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
      { packageId: 'pkg-1', partNo: 'ABC', qtyPerLabel: 500, total: 1, printed: 0 },
      { packageId: 'pkg-reel-2', partNo: 'REEL-PART', qtyPerLabel: 14000, total: 1, printed: 0 },
    ]);
  });
});
