import { describe, it, expect, vi } from 'vitest';

// vue is not a direct dependency (comes via nuxt), so mock it like the other
// composable tests do — ref as a plain box, computed as a live getter.
vi.mock('vue', () => ({
  ref: (value: unknown) => ({ value }),
  computed: (fn: () => unknown) => ({ get value() { return fn(); } }),
}));

const { ref } = await import('vue');
const { useGuidedPicking } = await import('~/composables/useGuidedPicking');
import type { PickingOrderDetail, PickingAllocation } from '~/services/types';

type Items = PickingOrderDetail['items'];

function allocation(partial: Partial<PickingAllocation>): PickingAllocation {
  return {
    id: partial.id ?? 'alloc',
    qty: partial.qty ?? 5,
    lot: partial.lot ?? null,
    receivingInvoiceItemId: partial.receivingInvoiceItemId ?? null,
    receivingOrderId: partial.receivingOrderId ?? null,
    boxId: partial.boxId ?? null,
    receiving: partial.receiving ?? null,
    transfer: partial.transfer ?? null,
    outdated: false,
  };
}

const shelfLot = (shelfCode: string | null) => ({
  id: 'lot', shelfCode, shelfWarning: null, boxId: null,
  dateCode: null, lotCode: null, coo: null, cow: null,
  totalQty: 100, allocatedQty: 5, availableQty: 95,
});

function makeOrder(items: Items, orderScanRecord: PickingOrderDetail['orderScanRecord'] = []): PickingOrderDetail {
  return {
    id: 'o1', orderNo: 'P-1', status: 'pending', allocationStatus: 'allocated',
    deliveryDate: null, poNo: null, shipTo: null, customerCode: null,
    orgId: 2, subInventoryCode: 'HK', workingBy: null, workingByName: null,
    issueReason: null, issueQty: null, issuePackSize: null, issueNote: null,
    issueRemark: null, issueReportedAt: null, issueReportedBy: null,
    createdDate: '', lastUpdateDate: '', outdatedWarningCount: 0,
    items, boxes: [], suggestedBox: null, orderScanRecord,
  } as unknown as PickingOrderDetail;
}

const item = (id: string, partNo: string, qty: number, allocations: PickingAllocation[]) =>
  ({
    id, partNo, wclItemNo: partNo, brand: null, qty, pickedQty: 0, allocatedQty: qty,
    lineId: null, lineNumber: 1, shipmentNumber: 1, status: 'pending',
    additionalData: null, allocations, packages: [],
  }) as unknown as Items[number];

describe('useGuidedPicking', () => {
  it('one part on one line with two shelf allocations → one shelf step, FIFO take', () => {
    const order = makeOrder([
      item('i1', 'PART-A', 10, [
        allocation({ qty: 6, lot: shelfLot('A01') }),
        allocation({ qty: 4, lot: shelfLot('B02') }),
      ]),
    ]);
    const g = useGuidedPicking({ order: ref(order), queuedQtyByItem: ref({}) });
    expect(g.steps.value.map((s) => s.shelfCode)).toEqual(['A01', 'B02']);
    expect(g.steps.value[0].entries).toEqual([
      { partNo: 'PART-A', wclItemNo: 'PART-A', qty: 6, scannedQty: 0, dateCode: null, brand: null },
    ]);
    expect(g.steps.value[1].totalQty).toBe(4);
  });

  it('the same part on TWO lines is counted once, not per line (over-count regression)', () => {
    // demand = 10; item1: A(5)+B(5), item2: A(5) — total outstanding 10,
    // never 15 (the per-line double-pass bug distributed 10 twice).
    const order = makeOrder([
      item('i1', 'PART-A', 5, [
        allocation({ qty: 5, lot: shelfLot('A01') }),
        allocation({ qty: 5, lot: shelfLot('B02') }),
      ]),
      item('i2', 'PART-A', 5, [
        allocation({ qty: 5, lot: shelfLot('A01') }),
      ]),
    ]);
    const g = useGuidedPicking({ order: ref(order), queuedQtyByItem: ref({}) });
    const total = g.steps.value.reduce((s, step) => s + step.totalQty, 0);
    expect(total).toBe(10);
    // FIFO across lines: A01 takes 5 (item1) then 5 (item2) = 10? No —
    // outstanding is 10, item1's A takes 5, B takes 5, outstanding hits 0
    // before item2, so B02 = 5 and A01 = 5.
    expect(g.steps.value.find((s) => s.shelfCode === 'A01')!.totalQty).toBe(5);
    expect(g.steps.value.find((s) => s.shelfCode === 'B02')!.totalQty).toBe(5);
  });

  it('scanned packages and queued rows shrink the step', () => {
    const order = makeOrder([
      item('i1', 'PART-A', 10, [allocation({ qty: 10, lot: shelfLot('A01') })]),
    ]);
    order.items[0].packages = [{ id: 'p1', qty: 4 } as never];
    const g = useGuidedPicking({ order: ref(order), queuedQtyByItem: ref({ i1: 2 }) });
    expect(g.steps.value[0].totalQty).toBe(4);
  });

  it('scanned packages net against packages and queued rows before dock/shelf split', () => {
    const order = makeOrder([
      item('i1', 'PART-A', 10, [
        allocation({ qty: 4, lot: shelfLot('A01') }),
        allocation({ qty: 6, receivingOrderId: 'ro-1', boxId: 'CTN-9', receiving: { orderId: 'ro-1', batchNo: 'RCV-1', invoiceNo: null, partNo: 'PART-A', poNo: null, receivedQty: 6, dateCode: null } }),
      ]),
    ]);
    order.items[0].packages = [{ id: 'p1', qty: 6 } as never];
    const g = useGuidedPicking({ order: ref(order), queuedQtyByItem: ref({}) });
    // outstanding 4 → shelf A01 takes all of it; dock step never appears.
    expect(g.steps.value.length).toBe(1);
    expect(g.steps.value[0].shelfCode).toBe('A01');
  });

  it('aggregate orderScanRecord rows count as scanned for their part', () => {
    const order = makeOrder([
      item('i1', 'PART-A', 10, [allocation({ qty: 10, lot: shelfLot('A01') })]),
    ], [
      { id: 'r1', qty: 7, scannedPartNo: 'PART-A', scannedWclItemNo: null } as never,
    ]);
    const g = useGuidedPicking({ order: ref(order), queuedQtyByItem: ref({}) });
    expect(g.steps.value[0].totalQty).toBe(3);
  });

  it('a fully diverted transfer promise hides the waiting-for-transfer note', () => {
    const order = makeOrder([
      item('i1', 'SG73P2ATTD 4701F', 1500, [
        allocation({ qty: 1500, transfer: { orderId: 't1', orderNo: 'TR-1', status: 'allocated', shelves: ['S-39'], shelfCodes: ['S39'], dateCodes: ['2639'] } }),
      ]),
    ], [
      // the divert committed as an unbound reel scan carrying the wcl no
      { id: 'r1', qty: 1500, scannedPartNo: 'SG73P2ATTD4701F', scannedWclItemNo: 'KOA*SG73P2ATTD 4701F' } as never,
    ]);
    const g = useGuidedPicking({ order: ref(order), queuedQtyByItem: ref({}) });
    expect(g.transferPendingParts.value).toEqual([]);
    expect(g.steps.value.length).toBe(0);
  });

  it('an unconsumed transfer promise with shelves becomes a guided shelf step', () => {
    const order = makeOrder([
      item('i1', 'SG73P2ATTD 4701F', 1500, [
        allocation({ qty: 1500, transfer: { orderId: 't1', orderNo: 'TR-1', status: 'allocated', shelves: ['S-39'], shelfCodes: ['S39'], dateCodes: ['2639'] } }),
      ]),
    ]);
    const g = useGuidedPicking({ order: ref(order), queuedQtyByItem: ref({}) });
    expect(g.transferPendingParts.value).toEqual([]);
    expect(g.steps.value.length).toBe(1);
    expect(g.steps.value[0].kind).toBe('shelf');
    expect(g.steps.value[0].shelfCode).toBe('S39');
    expect(g.steps.value[0].totalQty).toBe(1500);
  });

  it('a dock-sourced transfer promise becomes a guided dock step on the transfer order (dock divert)', () => {
    const order = makeOrder([
      item('i1', 'SG73P2ATTD 4701F', 1500, [
        allocation({ qty: 1500, transfer: { orderId: 't1', orderNo: 'TR-1', status: 'allocated', shelves: [], shelfCodes: [], dateCodes: [] } }),
      ]),
    ]);
    const g = useGuidedPicking({ order: ref(order), queuedQtyByItem: ref({}) });
    expect(g.transferPendingParts.value).toEqual([]);
    expect(g.steps.value.length).toBe(1);
    expect(g.steps.value[0].kind).toBe('dock');
    expect(g.steps.value[0].batchNo).toBe('TR-1');
  });

  it('dock steps sort by receiving batchNo then carton no, after shelf steps', () => {
    const order = makeOrder([
      item('i1', 'PART-A', 2, [allocation({ qty: 2, lot: shelfLot('Z09') })]),
      item('i2', 'PART-B', 3, [allocation({ qty: 3, receivingOrderId: 'ro-2', boxId: 'C2', receiving: { orderId: 'ro-2', batchNo: 'B2', invoiceNo: null, partNo: null, poNo: null, receivedQty: 3, dateCode: null } })]),
      item('i3', 'PART-C', 4, [allocation({ qty: 4, receivingOrderId: 'ro-1', boxId: 'C9', receiving: { orderId: 'ro-1', batchNo: 'B1', invoiceNo: null, partNo: null, poNo: null, receivedQty: 4, dateCode: null } })]),
      item('i4', 'PART-D', 1, [allocation({ qty: 1, receivingOrderId: 'ro-1' })]),
    ]);
    const g = useGuidedPicking({ order: ref(order), queuedQtyByItem: ref({}) });
    expect(g.steps.value.map((s) => [s.kind, s.batchNo, s.cartonNo])).toEqual([
      ['shelf', null, null],
      // carton-less allocations with no joined receiving detail (batchNo null,
      // sortBatch "") sort before the batch's carton step
      ['dock', null, null],
      ['dock', 'B1', 'C9'],
      ['dock', 'B2', 'C2'],
    ]);
  });

  it('transfer-promise allocations guide at their shelf; dock-sourced ones guide as dock steps', () => {
    const order = makeOrder([
      item('i1', 'PART-A', 5, [
        allocation({ qty: 2, lot: shelfLot('A01') }),
        { ...allocation({ qty: 3, lot: shelfLot('A01') }), transfer: { orderId: 't1', orderNo: 'T-1', status: 'pending' } },
      ]),
    ]);
    const g = useGuidedPicking({ order: ref(order), queuedQtyByItem: ref({}) });
    expect(g.steps.value.map((s) => [s.kind, s.totalQty])).toEqual([['shelf', 2], ['dock', 3]]);
    expect(g.transferPendingParts.value).toEqual([]);
  });
});
