import { describe, it, expect, vi } from 'vitest';

// vue is not a direct dependency (comes via nuxt), so mock it like the other
// composable tests do — ref as a plain box, computed as a live getter.
vi.mock('vue', () => ({
  ref: (value: unknown) => ({ value }),
  computed: (fn: () => unknown) => ({ get value() { return fn(); } }),
}));

import { useDrawnoFallback } from '~/composables/useDrawnoFallback';
import { I18nError } from '~/composables/i18nError';
import type { WarehouseService } from '~/services/warehouse';

// NCC drawno fallback scan UX (owner 2026-12-11): a drawno_not_found scan
// error starts the fallback; the parts-name scan learns the association and
// hands back the original label raw for a normal-flow replay; master-less /
// ambiguous / not-on-order results keep the fallback active with an i18n
// reason; other errors never activate it.

function stubWarehouse(
  impl: (input: { drawno: string; partName: string; targets?: string[] }) => unknown
): WarehouseService {
  return {
    learnDrawnoPart: async (input: { drawno: string; partName: string; targets?: string[] }) => impl(input),
  } as unknown as WarehouseService;
}

describe('useDrawnoFallback', () => {
  it('activates only on the drawno_not_found I18nError and carries the drawing no', () => {
    const fb = useDrawnoFallback(stubWarehouse(() => ({})), () => []);
    expect(fb.active.value).toBe(false);

    expect(fb.start(new I18nError('drawno_not_found', { drawingNo: '999999' }), 'LABELRAW')).toBe(true);
    expect(fb.active.value).toBe(true);
    expect(fb.fallback.value).toEqual({ drawingNo: '999999', labelRaw: 'LABELRAW' });

    expect(fb.start(new I18nError('no_match'), 'X')).toBe(false);
    expect(fb.start(new Error('boom'), 'X')).toBe(false);
    // still the original state
    expect(fb.fallback.value).toEqual({ drawingNo: '999999', labelRaw: 'LABELRAW' });
  });

  it('a learned scan returns the original label raw for replay and clears the mode', async () => {
    const calls: { drawno: string; partName: string; targets?: string[] }[] = [];
    const fb = useDrawnoFallback(
      stubWarehouse((input) => {
        calls.push(input);
        return { learned: true, partNo: 'EKLJ401ELL470MM20S', wclItemNo: 'NCC-EKLJ401', recorded: true };
      }),
      () => ['NCC-EKLJ401']
    );
    fb.start(new I18nError('drawno_not_found', { drawingNo: '999999' }), 'NCC-ORIGINALLABEL');

    const outcome = await fb.scanPartName('EKLJ401ELL470MM20S');
    expect(calls[0]).toEqual({ drawno: '999999', partName: 'EKLJ401ELL470MM20S', targets: ['NCC-EKLJ401'] });
    expect(outcome).toEqual({ ok: true, replay: 'NCC-ORIGINALLABEL' });
    expect(fb.active.value).toBe(false);
  });

  it('a master-less scan keeps the fallback active and reports the i18n reason', async () => {
    const fb = useDrawnoFallback(
      stubWarehouse(() => ({ learned: false, reason: 'part_not_found' })),
      () => []
    );
    fb.start(new I18nError('drawno_not_found', { drawingNo: '999999' }), 'RAW');

    const outcome = await fb.scanPartName('NOSUCHPART');
    expect(outcome).toEqual({ ok: false, message: 'part_not_found' });
    expect(fb.active.value).toBe(true);
  });

  it('ambiguous and not-on-order reasons surface and record nothing client-side', async () => {
    for (const reason of ['ambiguous_part_name', 'part_not_on_order'] as const) {
      const fb = useDrawnoFallback(stubWarehouse(() => ({ learned: false, reason })), () => ['TARGET']);
      fb.start(new I18nError('drawno_not_found', { drawingNo: '1' }), 'RAW');
      const outcome = await fb.scanPartName('X');
      expect(outcome).toEqual({ ok: false, message: reason });
      expect(fb.active.value).toBe(true);
      fb.cancel();
    }
  });

  it('cancel exits the mode and a scan without state fails closed', async () => {
    const fb = useDrawnoFallback(stubWarehouse(() => ({})), () => []);
    fb.start(new I18nError('drawno_not_found', { drawingNo: '999999' }), 'RAW');
    fb.cancel();
    expect(fb.active.value).toBe(false);
    expect(await fb.scanPartName('anything')).toEqual({ ok: false, message: 'part_not_found' });
  });
});
