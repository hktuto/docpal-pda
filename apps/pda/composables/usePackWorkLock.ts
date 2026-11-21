import { onMounted, onUnmounted, ref } from "vue";
import { ApiError } from "~/services/apiClient";
import { useWarehouse } from "~/composables/useWarehouse";

const REFRESH_INTERVAL_MS = 3 * 60 * 1000; // backend expires locks 10 min after working_at

/**
 * Page-driven pack work lock (spec
 * docs/superpowers/specs/2026-11-20-pack-at-verify-design.md): the pack page
 * is per order and holds the SAME picking-order work-lock mechanism/expiry
 * as the picking page (POST/DELETE /pack-orders/:id/lock). Acquire on mount,
 * refresh every 3 min, best-effort keepalive release on unmount/pagehide.
 *
 * `heldByOther` carries the holder's display name when a 409 lock_held comes
 * back; the page renders read-only in that case (scans are rejected
 * server-side with pack_lock_required/lock_held anyway).
 */
export function usePackWorkLock(orderId: string) {
  const warehouse = useWarehouse();
  const heldByOther = ref<string | null>(null);
  const acquired = ref(false);
  let timer: ReturnType<typeof setInterval> | null = null;

  async function acquire(): Promise<void> {
    try {
      await warehouse.lockPackOrder(orderId);
      acquired.value = true;
      heldByOther.value = null;
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && e.body?.error === "lock_held") {
        acquired.value = false;
        heldByOther.value = typeof e.body.holderName === "string" ? e.body.holderName : "—";
      }
      // Other failures (offline, 5xx, picking_order_not_open): keep the page
      // usable — the next refresh retries; the scan itself re-asserts the lock.
    }
  }

  function release(): void {
    if (!acquired.value) return;
    acquired.value = false;
    warehouse.unlockPackOrder(orderId);
  }

  function onPageHide(): void {
    release();
  }

  onMounted(() => {
    void acquire();
    timer = setInterval(() => void acquire(), REFRESH_INTERVAL_MS);
    window.addEventListener("pagehide", onPageHide);
  });

  onUnmounted(() => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    window.removeEventListener("pagehide", onPageHide);
    release();
  });

  return { heldByOther, acquired, refresh: acquire };
}
