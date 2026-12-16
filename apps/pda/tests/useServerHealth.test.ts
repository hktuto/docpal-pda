import { describe, it, expect, beforeEach, vi } from 'vitest';

// useServerHealth relies on Nuxt auto-imports (ref); stub it as a global
// before importing the module (same pattern as tests/useFlowSteps.test.ts).
vi.stubGlobal('ref', <T>(value: T) => ({ value }));

// The module keeps shared singleton state at module level — re-import per test.
async function freshModule() {
  vi.resetModules();
  return await import('../composables/useServerHealth');
}

const RETRY_GAP_MS = 300;

function okRes(): Response {
  return { ok: true, status: 200 } as Response;
}

describe('useServerHealth retry semantics', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it('does not declare down on the first failed ping — retries right away', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('network down'));
    vi.stubGlobal('fetch', fetchMock);
    const { useServerHealth } = await freshModule();
    const { serverDown, checkServer } = useServerHealth();

    const first = await checkServer();
    expect(first).toBe(true); // still reported reachable
    expect(serverDown.value).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // tiny anti-thundering-herd gap, then the retry fires immediately
    await vi.advanceTimersByTimeAsync(RETRY_GAP_MS - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(serverDown.value).toBe(false); // still no overlay after 2 failures
  });

  it('declares down only after 3 consecutive failures', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('network down'));
    vi.stubGlobal('fetch', fetchMock);
    const { useServerHealth } = await freshModule();
    const { serverDown, checkServer } = useServerHealth();

    await checkServer(); // failure 1 → retry scheduled
    expect(serverDown.value).toBe(false);
    await vi.advanceTimersByTimeAsync(RETRY_GAP_MS); // failure 2 → retry scheduled
    expect(serverDown.value).toBe(false);
    await vi.advanceTimersByTimeAsync(RETRY_GAP_MS); // failure 3 → conclusive
    expect(serverDown.value).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // down: no retry loop keeps pinging behind the overlay
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('a !ok response counts as a failure', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 503 } as Response);
    vi.stubGlobal('fetch', fetchMock);
    const { useServerHealth } = await freshModule();
    const { serverDown, checkServer } = useServerHealth();

    await checkServer();
    await vi.advanceTimersByTimeAsync(RETRY_GAP_MS);
    await vi.advanceTimersByTimeAsync(RETRY_GAP_MS);
    expect(serverDown.value).toBe(true);
  });

  it('a success mid-sequence recovers and resets the counter', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('down'))
      .mockRejectedValueOnce(new TypeError('down'))
      .mockResolvedValueOnce(okRes());
    vi.stubGlobal('fetch', fetchMock);
    const { useServerHealth } = await freshModule();
    const { serverDown, checkServer } = useServerHealth();

    await checkServer(); // failure 1
    await vi.advanceTimersByTimeAsync(RETRY_GAP_MS); // failure 2
    await vi.advanceTimersByTimeAsync(RETRY_GAP_MS); // success — recovered
    expect(serverDown.value).toBe(false);

    // counter was reset: the next outage needs 3 fresh failures again
    fetchMock.mockRejectedValue(new TypeError('down again'));
    await checkServer();
    expect(serverDown.value).toBe(false);
    await vi.advanceTimersByTimeAsync(RETRY_GAP_MS); // failure 2
    expect(serverDown.value).toBe(false);
    await vi.advanceTimersByTimeAsync(RETRY_GAP_MS); // failure 3 → down
    expect(serverDown.value).toBe(true);
  });

  it('collapses overlapping triggers into a single retry loop', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('network down'));
    vi.stubGlobal('fetch', fetchMock);
    const { useServerHealth } = await freshModule();
    const { serverDown, checkServer } = useServerHealth();

    await checkServer(); // failure 1 → retry scheduled in ~300ms
    await checkServer(); // new trigger while a retry is pending: fires now, timer cleared
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(RETRY_GAP_MS); // failure 3 → down
    expect(serverDown.value).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3); // no duplicate retries
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does not start a second ping while one is in flight (checking guard)', async () => {
    let resolveFetch!: (res: Response) => void;
    const fetchMock = vi.fn().mockImplementation(
      () => new Promise<Response>((resolve) => { resolveFetch = resolve; })
    );
    vi.stubGlobal('fetch', fetchMock);
    const { useServerHealth } = await freshModule();
    const { checkServer } = useServerHealth();

    const first = checkServer();
    const second = await checkServer(); // checking → returns current state, no extra fetch
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(second).toBe(true);
    resolveFetch(okRes());
    await expect(first).resolves.toBe(true);
  });

  it('apiClient network errors trigger the retry loop, not an instant down', async () => {
    vi.stubGlobal('window', {
      setInterval: vi.fn(() => 1),
      addEventListener: vi.fn(),
    });
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: vi.fn(),
    });
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('network down'));
    vi.stubGlobal('fetch', fetchMock);

    const { useServerHealth } = await freshModule();
    const { serverDown, start } = useServerHealth();
    start();
    // flush the startup ping (failure 1 → retry scheduled)
    await vi.advanceTimersByTimeAsync(0);
    expect(serverDown.value).toBe(false);

    // a real apiClient call fails at fetch level → network handler fires →
    // the same retry loop takes over (no parallel sequence)
    const { createApiClient } = await import('~/services/apiClient');
    const client = createApiClient({ baseUrl: 'http://test' });
    void client.get('/orders').catch(() => {});
    await vi.advanceTimersByTimeAsync(0); // handler's attempt = failure 2
    expect(serverDown.value).toBe(false);

    await vi.advanceTimersByTimeAsync(RETRY_GAP_MS); // failure 3 → down
    expect(serverDown.value).toBe(true);
    // 1 startup ping + 1 client request + 2 retry attempts — one loop only
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});
