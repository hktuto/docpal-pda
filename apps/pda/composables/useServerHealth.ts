import { setNetworkErrorHandler } from "~/services/apiClient";
import { getApiBaseUrl } from "~/utils/serverHost";

const POLL_MS = 60_000;
const FETCH_TIMEOUT_MS = 4_000;

/** Consecutive failed pings required before the overlay is shown. */
const RETRY_ATTEMPTS = 3;
/** Tiny gap between retry attempts — not a backoff, just anti-thundering-herd. */
const RETRY_GAP_MS = 300;

/**
 * Backend reachability watchdog. Pings `${apiBaseUrl}/health` (unauthenticated)
 * on an interval plus on app resume, and exposes `serverDown` for the global
 * maintenance overlay. apiClient also reports fetch-level failures here, but a
 * single failure never declares the server down: every trigger funnels into
 * the same retry loop below and only RETRY_ATTEMPTS consecutive failures flip
 * the overlay (any success in between resets the counter and keeps it hidden).
 * Module-level singleton — safe to call from multiple components.
 */
const serverDown = ref(false);
const checking = ref(false);
let started = false;
let consecutiveFailures = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;

export function useServerHealth() {
  /** One ping with its 4 s deadline. Never throws — failure => false. */
  async function attempt(): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(`${getApiBaseUrl()}/health`, { signal: controller.signal });
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Run a single ping and drive the retry loop from wherever the failure
   * came from (interval, visibility, apiClient). While a retry sequence is
   * already in flight or scheduled, new calls are collapsed: the scheduled
   * retry simply fires sooner if an explicit trigger arrives.
   */
  async function checkServer(): Promise<boolean> {
    if (checking.value) return !serverDown.value;
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    checking.value = true;
    const ok = await attempt();
    checking.value = false;

    if (ok) {
      consecutiveFailures = 0;
      serverDown.value = false;
      return true;
    }
    consecutiveFailures = Math.min(consecutiveFailures + 1, RETRY_ATTEMPTS);
    if (consecutiveFailures >= RETRY_ATTEMPTS) {
      serverDown.value = true;
    } else {
      // Not yet conclusive — retry right away (after the tiny gap).
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void checkServer();
      }, RETRY_GAP_MS);
    }
    return !serverDown.value;
  }

  function onVisibilityOrFocus() {
    if (document.visibilityState === "visible") void checkServer();
  }

  function start() {
    if (started || typeof window === "undefined") return;
    started = true;
    // apiClient fetch-level failures trigger the same retry loop instead of
    // declaring the server down on the first failed request.
    setNetworkErrorHandler(() => {
      void checkServer();
    });
    void checkServer();
    window.setInterval(() => void checkServer(), POLL_MS);
    document.addEventListener("visibilitychange", onVisibilityOrFocus);
    window.addEventListener("focus", onVisibilityOrFocus);
  }

  return { serverDown, checking, checkServer, start };
}
