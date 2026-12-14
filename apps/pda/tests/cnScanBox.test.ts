import { describe, it, expect } from 'vitest';
import { buildCnScanBoxEntries, cnScanLineRemaining, findCnScanBoxEntry } from '../utils/cnScanBox';
import type { CnScanTaskItem } from '../services/types';

// Box-scan helper (掃箱): items grouped per carton via the same numbering
// rule as the printed carton QRs; takes = each still-open line's remaining.

let seq = 0;
function item(overrides: Partial<CnScanTaskItem> = {}): CnScanTaskItem {
  seq += 1;
  return {
    id: `item-${seq}`,
    partNo: `PART-${seq}`,
    wclItemNo: null,
    poNo: 'PO-1',
    poLine: null,
    lineQty: 10,
    invoiceNo: 'INV-1',
    ctnNo: '1',
    dateCode: null,
    lotCode: null,
    coo: null,
    cow: null,
    orgId: 2,
    subInventoryCode: 'STORE1',
    scanStatus: null,
    scanQty: null,
    scanReason: null,
    scanNote: null,
    scannedAt: null,
    scannedBy: null,
    ...overrides,
  };
}

describe('cnScanLineRemaining', () => {
  it('derives lineQty minus scanQty', () => {
    expect(cnScanLineRemaining(item({ lineQty: 50, scanQty: 20 }))).toBe(30);
  });

  it('resolved (scanned/flagged) lines take nothing', () => {
    expect(cnScanLineRemaining(item({ lineQty: 50, scanQty: 50, scanStatus: 'ok' }))).toBe(0);
    expect(cnScanLineRemaining(item({ lineQty: 50, scanQty: null, scanStatus: 'error' }))).toBe(0);
  });

  it('a NULL lineQty is unknown, even untouched', () => {
    expect(cnScanLineRemaining(item({ lineQty: null, scanQty: null }))).toBeNull();
  });
});

describe('buildCnScanBoxEntries', () => {
  it('groups lines per ctn (digits numerically first, then alpha) and builds one take per open line, capped at remaining', () => {
    const entries = buildCnScanBoxEntries([
      item({ id: 'a', partNo: 'P-A', lineQty: 100, ctnNo: '1' }),
      item({ id: 'b', partNo: 'P-B', lineQty: 50, scanQty: 20, ctnNo: '1' }), // partial
      item({ id: 'c', partNo: 'P-C', lineQty: 10, ctnNo: '2' }),
      item({ id: 'd', partNo: 'P-D', lineQty: 5, ctnNo: 'NOT-NUMERIC' }), // supplier-style alpha ctn — boxable since W9938 support
    ]);
    expect(entries.map((e) => [e.invoiceNo, e.ctnNo])).toEqual([
      ['INV-1', '1'],
      ['INV-1', '2'],
      ['INV-1', 'NOT-NUMERIC'],
    ]);
    const box1 = entries[0];
    expect(box1.boxSeq).toBe(1);
    expect(box1.totalBoxes).toBe(3);
    expect(box1.takes).toEqual([
      { itemId: 'a', qty: 100 },
      { itemId: 'b', qty: 30 },
    ]);
    expect(box1.takeQty).toBe(130);
    expect(box1.doneCount).toBe(0);
    const box2 = entries[1];
    expect(box2.takes).toEqual([{ itemId: 'c', qty: 10 }]);
    const box3 = entries[2];
    expect(box3.boxSeq).toBe(3);
    expect(box3.takes).toEqual([{ itemId: 'd', qty: 5 }]);
  });

  it('skips resolved lines and counts NULL-lineQty lines as unknown', () => {
    const entries = buildCnScanBoxEntries([
      item({ id: 'a', partNo: 'P-A', lineQty: 10, scanQty: 10, scanStatus: 'ok', ctnNo: '1' }),
      item({ id: 'b', partNo: 'P-B', lineQty: 4, scanQty: 2, scanStatus: 'warning', ctnNo: '1' }), // over → resolved
      item({ id: 'c', partNo: 'P-C', lineQty: null, ctnNo: '1' }),
      item({ id: 'd', partNo: 'P-D', lineQty: 8, ctnNo: '1' }),
    ]);
    expect(entries).toHaveLength(1);
    expect(entries[0].takes).toEqual([{ itemId: 'd', qty: 8 }]);
    expect(entries[0].doneCount).toBe(2);
    expect(entries[0].unknownQtyCount).toBe(1);
  });

  it('a fully-scanned box keeps its row but with no takes', () => {
    const entries = buildCnScanBoxEntries([
      item({ id: 'a', lineQty: 10, scanQty: 10, scanStatus: 'ok', ctnNo: '1' }),
      item({ id: 'b', lineQty: 6, scanQty: 6, scanStatus: 'ok', ctnNo: '1' }),
    ]);
    expect(entries[0].takes).toEqual([]);
    expect(entries[0].takeQty).toBe(0);
    expect(entries[0].doneCount).toBe(2);
  });

  it('keeps the printed QR numbering stable across scanned boxes', () => {
    const entries = buildCnScanBoxEntries([
      item({ id: 'a', lineQty: 10, scanQty: 10, scanStatus: 'ok', ctnNo: '02' }),
      item({ id: 'b', lineQty: 10, ctnNo: '10' }),
      item({ id: 'c', lineQty: 10, ctnNo: '2' }),
    ]);
    // "02" and "2" are the same box; numeric sort puts 2 before 10, and the
    // fully-scanned box still occupies its seq so QRs keep resolving.
    expect(entries.map((e) => [e.ctnNo, e.boxSeq, e.takes.length])).toEqual([
      ['2', 1, 1], // 'a' is resolved → only the open 'c' takes
      ['10', 2, 1],
    ]);
  });
});

describe('findCnScanBoxEntry', () => {
  const entries = buildCnScanBoxEntries([
    item({ lineQty: 10, invoiceNo: 'INV-A', ctnNo: '1' }),
    item({ lineQty: 10, invoiceNo: 'INV-A', ctnNo: '2' }),
    item({ lineQty: 10, invoiceNo: 'INV-B', ctnNo: '1' }),
  ]);
  it('matches invoice + ctn', () => {
    expect(findCnScanBoxEntry(entries, 'INV-B', '1')?.lines).toHaveLength(1);
  });
  it('returns null for an unknown box', () => {
    expect(findCnScanBoxEntry(entries, 'INV-A', '9')).toBeNull();
  });
});
