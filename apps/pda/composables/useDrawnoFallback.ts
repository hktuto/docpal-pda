import { computed, ref } from 'vue';
import { I18nError } from '~/composables/i18nError';
import type { WarehouseService } from '~/services/warehouse';

/**
 * NCC drawno fallback scan (owner request 2026-12-11): when a label scan
 * hard-fails with `drawno_not_found` (the drawing code has no row in the
 * wcl_part_drawno parts-master map), the operator is prompted to scan the
 * reel's SECOND barcode — the parts name / part number — instead of only
 * being told to contact an admin.
 *
 * Flow:
 * 1. `start()` catches the I18nError('drawno_not_found') and activates the
 *    fallback state (the PDA shows the 請掃描零件名稱條碼 banner; hardware
 *    symbology is widened so the usually-Code128 name barcode can decode).
 * 2. `scanPartName()` posts the scanned value to POST /scan/drawno-learn
 *    with the original drawing code. A unique parts-master resolution is
 *    recorded server-side (wcl_part_drawno row) and the composable hands
 *    back the ORIGINAL label raw for a replay — the label now decodes
 *    normally (targets gate included) with all its fields.
 * 3. A master-less / ambiguous / not-on-order scan records nothing and
 *    returns ok:false with the i18n reason — the fallback stays active so
 *    the operator can scan again; `cancel()` exits the mode.
 *
 * Errors that are NOT drawno_not_found never activate the fallback.
 */

export interface DrawnoFallbackState {
  /** The unresolved drawing code (interpolated into the prompts). */
  drawingNo: string;
  /** The original failed label's raw value — replayed after learning. */
  labelRaw: string;
}

export interface DrawnoFallbackScanOutcome {
  ok: boolean;
  /** The original label raw to re-deliver through the normal scan flow. */
  replay?: string;
  /** errors.* i18n code when not ok (part_not_found etc.). */
  message?: string;
}

export function useDrawnoFallback(
  warehouse: WarehouseService,
  targets: () => string[]
) {
  const fallback = ref<DrawnoFallbackState | null>(null);
  const active = computed(() => fallback.value !== null);

  /** Activate the fallback on a drawno_not_found scan error. Returns false
   *  for any other error (the page falls back to its normal handling). */
  function start(e: unknown, labelRaw: string): boolean {
    if (e instanceof I18nError && e.code === 'drawno_not_found') {
      fallback.value = {
        drawingNo: String(e.params?.drawingNo ?? ''),
        labelRaw,
      };
      return true;
    }
    return false;
  }

  function cancel(): void {
    fallback.value = null;
  }

  /** The parts-name scan while the fallback is active. Network errors
   *  propagate (the fallback stays active; the page reports the request
   *  failure like any other). */
  async function scanPartName(rawValue: string): Promise<DrawnoFallbackScanOutcome> {
    const state = fallback.value;
    if (!state) return { ok: false, message: 'part_not_found' };
    const result = await warehouse.learnDrawnoPart({
      drawno: state.drawingNo,
      partName: rawValue,
      targets: targets(),
    });
    if (result.learned) {
      const replay = state.labelRaw;
      cancel();
      return { ok: true, replay };
    }
    return { ok: false, message: result.reason ?? 'part_not_found' };
  }

  return { fallback, active, start, cancel, scanPartName };
}
