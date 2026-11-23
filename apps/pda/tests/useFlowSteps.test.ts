import { describe, it, expect, beforeEach, vi } from 'vitest';

// useFlowSteps relies on Nuxt auto-imports (ref/readonly/useAuth);
// stub them as globals before importing the module (vue is not directly
// resolvable here — same reason other composable tests mock it).
const getFlowConfigMock = vi.fn();
const currentUser = { value: { id: 'u1' } as { id: string } | null };

vi.stubGlobal('ref', <T>(value: T) => ({ value }));
vi.stubGlobal('readonly', <T>(r: { value: T }) => r);
vi.stubGlobal('useAuth', () => ({ currentUser }));
vi.stubGlobal('useWarehouse', () => ({ getFlowConfig: getFlowConfigMock }));

// The module keeps shared state at module level — re-import per test.
async function freshUseFlowSteps() {
  vi.resetModules();
  return (await import('../composables/useFlowSteps')).useFlowSteps();
}

describe('useFlowSteps putAway config', () => {
  beforeEach(() => {
    getFlowConfigMock.mockReset();
    currentUser.value = { id: 'u1' };
  });

  it('defaults to manual mode before the config fetch resolves', async () => {
    const { putAwayConfig } = await freshUseFlowSteps();

    expect(putAwayConfig.value).toEqual({
      autoCreateTasks: false,
      suggestShelf: 'existing-stock',
      skipScan: false,
    });
  });

  it('merges the resolved putAway config (drives the put-away list-source switch)', async () => {
    getFlowConfigMock.mockResolvedValue({
      flowSteps: { 'put-away': false },
      putAway: { autoCreateTasks: true, suggestShelf: 'off', skipScan: true },
    });
    const { putAwayConfig, flowSteps, loadFlowSteps } = await freshUseFlowSteps();

    await loadFlowSteps();

    expect(putAwayConfig.value).toEqual({ autoCreateTasks: true, suggestShelf: 'off', skipScan: true });
    expect(flowSteps.value['put-away']).toBe(false);
  });

  it('merges the resolved pickingAllocation config (drives the receiving-detail picking tab)', async () => {
    getFlowConfigMock.mockResolvedValue({
      flowSteps: {},
      pickingAllocation: { allowDockStock: false },
    });
    const { pickingAllocation, loadFlowSteps } = await freshUseFlowSteps();

    expect(pickingAllocation.value.allowDockStock).toBe(true); // default before fetch
    await loadFlowSteps();
    expect(pickingAllocation.value.allowDockStock).toBe(false);
  });

  it('keeps the defaults when the backend omits the putAway section', async () => {
    getFlowConfigMock.mockResolvedValue({ flowSteps: {} });
    const { putAwayConfig, loadFlowSteps } = await freshUseFlowSteps();

    await loadFlowSteps();

    expect(putAwayConfig.value).toEqual({
      autoCreateTasks: false,
      suggestShelf: 'existing-stock',
      skipScan: false,
    });
  });

  it('resolves the packagingBoxEntries gate (per-box packaging mode)', async () => {
    getFlowConfigMock.mockResolvedValue({ flowSteps: {}, packagingBoxEntries: true });
    const { packagingBoxEntries, loadFlowSteps } = await freshUseFlowSteps();

    expect(packagingBoxEntries.value).toBe(false); // default before fetch
    await loadFlowSteps();
    expect(packagingBoxEntries.value).toBe(true);
  });

  it('keeps the per-box packaging gate off when the backend omits the key', async () => {
    getFlowConfigMock.mockResolvedValue({ flowSteps: {} });
    const { packagingBoxEntries, loadFlowSteps } = await freshUseFlowSteps();

    await loadFlowSteps();

    expect(packagingBoxEntries.value).toBe(false);
  });

  it('keeps the defaults when the config fetch fails', async () => {
    getFlowConfigMock.mockRejectedValue(new Error('offline'));
    const { putAwayConfig, loadFlowSteps } = await freshUseFlowSteps();

    await loadFlowSteps();

    expect(putAwayConfig.value.autoCreateTasks).toBe(false);
  });

  it('does not fetch while logged out', async () => {
    currentUser.value = null;
    const { loadFlowSteps } = await freshUseFlowSteps();

    await loadFlowSteps();

    expect(getFlowConfigMock).not.toHaveBeenCalled();
  });

  it('defaults dateCodeFormat to "wwyy" and adopts the resolved value', async () => {
    getFlowConfigMock.mockResolvedValue({ flowSteps: {}, dateCodeFormat: 'yyww' });
    const { dateCodeFormat, loadFlowSteps } = await freshUseFlowSteps();

    expect(dateCodeFormat.value).toBe('wwyy'); // default before fetch
    await loadFlowSteps();
    expect(dateCodeFormat.value).toBe('yyww');
  });

  it('defaults cnReceiving to false and adopts the resolved value', async () => {
    getFlowConfigMock.mockResolvedValue({ flowSteps: {}, cnReceiving: true });
    const { cnReceiving, loadFlowSteps } = await freshUseFlowSteps();

    expect(cnReceiving.value).toBe(false); // default before fetch
    await loadFlowSteps();
    expect(cnReceiving.value).toBe(true);
  });

  it('keeps cnReceiving off when the backend omits the key', async () => {
    getFlowConfigMock.mockResolvedValue({ flowSteps: {} });
    const { cnReceiving, loadFlowSteps } = await freshUseFlowSteps();

    await loadFlowSteps();
    expect(cnReceiving.value).toBe(false);
  });
});
