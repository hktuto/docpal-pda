// External pairing state machine (composables/useExternalPairScan) — owner
// decision 2026-12-11: external label-check pairs product reel QR first, then
// the customer label; the scan order drives verify(raw, productRaw).

import { describe, it, expect, vi } from 'vitest';

// vue is supplied by Nuxt at runtime — stub the ref used by the composable
// (same pattern as useHardwareScanner.test).
const ref = vi.fn((value: unknown) => ({ value }));
vi.mock('vue', () => ({ ref }));

const { useExternalPairScan } = await import('../composables/useExternalPairScan');
import { ApiError } from '../services/apiClient';
import { I18nError } from '../composables/i18nError';
import type { ExternalVerifyTarget } from '../services/types';

const TARGETS: ExternalVerifyTarget[] = [
  { packageId: 'p1', partNo: 'RK73H1JTTD1002F', wclItemNo: 'KOA-RK73H1JTTD1002F', qty: 1000, appliedQty: 0, remaining: 1000 },
  { packageId: 'p2', partNo: 'RK73H1JTTD2202F', wclItemNo: 'KOA-RK73H1JTTD2202F', qty: 500, appliedQty: 0, remaining: 500 },
];

function makeDeps(overrides: Partial<Parameters<typeof useExternalPairScan>[0]> = {}) {
  const calls: { raw: string; productRaw: string | null }[] = [];
  const toasts: { kind: string; part?: string }[] = [];
  // Shape-aware verify mock, like the real engine: a reel-shaped raw (not
  // "P:...") is not a label → label_unparsable.
  const deps = {
    targets: () => TARGETS,
    verify: vi.fn(async (raw: string, productRaw: string | null) => {
      if (!raw.startsWith('P:')) throw unparsable;
      calls.push({ raw, productRaw });
      return { applied: 1, packageVerified: false, moqWarning: false, moq: 0, reelQty: 0 };
    }),
    decode: vi.fn(async (_raw: string, _targets: string[]) => ({ matched: false, partKey: null })),
    reload: vi.fn(async () => {}),
    toast: vi.fn((kind: string, part?: string) => toasts.push({ kind, part })),
    diff: vi.fn(() => false),
    error: vi.fn(),
    ...overrides,
  };
  return { deps, calls, toasts };
}

// The unparsable 409 the engine throws when a scan is not a label.
const unparsable = new ApiError('unparsable', 409, { error: 'label_unparsable', message: 'no identity field parsed' });

describe('external pair scan', () => {
  it('scans the product reel first: unparsable as label → held 待配對, then the label pairs with it', async () => {
    const { deps, calls, toasts } = makeDeps({
      decode: vi.fn(async (raw: string) =>
        raw.includes('RK73H1JTTD1002F') ? { matched: true, partKey: 'RK73H1JTTD1002F' } : { matched: false, partKey: null }
      ),
    });
    const pair = useExternalPairScan(deps);

    // Product reel scan → not a label → held as the pending product.
    await pair.onScan(':RK73H1JTTD1002F::4000:X:L2603A:P0001');
    expect(calls).toEqual([]); // no verify fired for the product scan
    expect(pair.pendingProduct.value).toBe(':RK73H1JTTD1002F::4000:X:L2603A:P0001');
    expect(pair.pendingPart.value).toBe('RK73H1JTTD1002F');
    expect(toasts[0]?.kind).toBe('productSet');

    // The label scan → verify(raw, pendingProduct).
    await pair.onScan('P:RK73H1JTTD1002F;Q:400');
    expect(calls).toEqual([{ raw: 'P:RK73H1JTTD1002F;Q:400', productRaw: ':RK73H1JTTD1002F::4000:X:L2603A:P0001' }]);
    expect(pair.pendingProduct.value).toBeNull();
    expect(deps.reload).toHaveBeenCalled();
    expect(toasts[1]?.kind).toBe('checkedOne');
  });

  it('a valid label with no pending product still pairs (budget flow kept)', async () => {
    const { deps, calls } = makeDeps();
    const pair = useExternalPairScan(deps);
    await pair.onScan('P:RK73H1JTTD1002F;Q:400');
    expect(calls).toEqual([{ raw: 'P:RK73H1JTTD1002F;Q:400', productRaw: null }]);
    expect(pair.pendingProduct.value).toBeNull();
  });

  it('a second product reel while pending re-selects the pending product', async () => {
    const { deps, calls } = makeDeps({
      decode: vi.fn(async (raw: string) =>
        raw.includes('RK73H1JTTD2202F') ? { matched: true, partKey: 'RK73H1JTTD2202F' } : { matched: false, partKey: null }
      ),
    });
    const pair = useExternalPairScan(deps);
    await pair.onScan(':RK73H1JTTD1002F::4000:X:1'); // held
    await pair.onScan(':RK73H1JTTD2202F::500:X:2'); // not a label → re-selected
    expect(pair.pendingPart.value).toBe('RK73H1JTTD2202F');
    expect(calls).toEqual([]); // nothing verified — both were product scans
  });

  it('product_mismatch keeps the pending product and toasts the mismatch', async () => {
    const { deps } = makeDeps({
      decode: vi.fn(async (raw: string) =>
        raw.includes('RK73H1JTTD1002F') ? { matched: true, partKey: 'RK73H1JTTD1002F' } : { matched: false, partKey: null }
      ),
      verify: vi.fn(async (raw: string) => {
        if (!raw.startsWith('P:')) throw unparsable; // the product scan first
        throw new I18nError('product_mismatch'); // the label pairs a DIFFERENT part
      }),
    });
    const pair = useExternalPairScan(deps);
    await pair.onScan(':RK73H1JTTD1002F::4000:X:1');
    await pair.onScan('P:RK73H1JTTD2202F;Q:500'); // label of the OTHER part
    expect(pair.pendingProduct.value).toBe(':RK73H1JTTD1002F::4000:X:1');
    expect(deps.toast).toHaveBeenCalledWith('partMismatch');
    expect(deps.error).not.toHaveBeenCalled();
  });

  // Owner 2026-12-21 product-reel dedup: the held reel was already paired
  // elsewhere on the order (409 product_already_paired) — toast and KEEP the
  // pending product (唔清除 pending), same recovery as partMismatch.
  it('product_already_paired keeps the pending product and toasts the duplicate-reel hint', async () => {
    const { deps } = makeDeps({
      decode: vi.fn(async (raw: string) =>
        raw.includes('RK73H1JTTD1002F') ? { matched: true, partKey: 'RK73H1JTTD1002F' } : { matched: false, partKey: null }
      ),
      verify: vi.fn(async (raw: string) => {
        if (!raw.startsWith('P:')) throw unparsable;
        throw new ApiError('dup', 409, { error: 'product_already_paired', message: 'the same product reel was already paired' });
      }),
    });
    const pair = useExternalPairScan(deps);
    await pair.onScan(':RK73H1JTTD1002F::4000:X:1'); // reel held
    await pair.onScan('P:RK73H1JTTD1002F;Q:400'); // label pairs the already-paired reel
    expect(deps.toast).toHaveBeenCalledWith('productAlreadyPaired');
    expect(pair.pendingProduct.value).toBe(':RK73H1JTTD1002F::4000:X:1'); // kept
    expect(deps.error).not.toHaveBeenCalled();
    expect(deps.reload).not.toHaveBeenCalled(); // nothing applied
  });

  it('product_already_paired through an I18nError code is recognized too', async () => {
    const { deps } = makeDeps({
      verify: vi.fn(async () => {
        throw new I18nError('product_already_paired');
      }),
    });
    const pair = useExternalPairScan(deps);
    await pair.onScan('P:RK73H1JTTD1002F;Q:400');
    expect(deps.toast).toHaveBeenCalledWith('productAlreadyPaired');
    expect(deps.error).not.toHaveBeenCalled();
  });

  it('a decoded product of a part that is not on the order is rejected', async () => {
    const { deps, toasts } = makeDeps({
      decode: vi.fn(async () => ({ matched: true, partKey: 'OTHER-PART' })),
    });
    const pair = useExternalPairScan(deps);
    await pair.onScan(':OTHER-PART::10:X:1');
    expect(pair.pendingProduct.value).toBeNull();
    expect(toasts[0]?.kind).toBe('partMismatch');
  });

  it('an unrecognized scan (no decode) toasts productUnknown and holds nothing', async () => {
    const { deps, toasts } = makeDeps();
    const pair = useExternalPairScan(deps);
    await pair.onScan('garbage-no-decode');
    expect(pair.pendingProduct.value).toBeNull();
    expect(toasts[0]?.kind).toBe('productUnknown');
  });

  it('clearPending drops the held product', async () => {
    const { deps } = makeDeps({
      decode: vi.fn(async () => ({ matched: true, partKey: 'RK73H1JTTD1002F' })),
    });
    const pair = useExternalPairScan(deps);
    await pair.onScan(':RK73H1JTTD1002F::4000:X:1');
    pair.clearPending();
    expect(pair.pendingProduct.value).toBeNull();
    expect(pair.pendingPart.value).toBeNull();
  });

  it('packageVerified toasts packageDone', async () => {
    const { deps, toasts } = makeDeps({
      verify: vi.fn(async () => ({ applied: 1, packageVerified: true, moqWarning: false, moq: 0, reelQty: 0 })),
    });
    const pair = useExternalPairScan(deps);
    await pair.onScan('P:RK73H1JTTD1002F;Q:400');
    expect(toasts[0]?.kind).toBe('packageDone');
  });

  it('structured label_verify_mismatch goes to the diff handler, not the error toast', async () => {
    const { deps } = makeDeps({
      verify: vi.fn(async () => {
        throw new ApiError('mismatch', 409, { error: 'label_verify_mismatch', fields: [] });
      }),
      diff: vi.fn(() => true),
    });
    const pair = useExternalPairScan(deps);
    await pair.onScan('P:RK73H1JTTD1002F;Q:99999');
    expect(deps.diff).toHaveBeenCalled();
    expect(deps.error).not.toHaveBeenCalled();
  });
});
