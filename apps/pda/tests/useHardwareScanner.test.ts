import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const ref = vi.fn((value: string) => ({ value }));
const onMounted = vi.fn((fn: () => void) => fn());
const onUnmounted = vi.fn();

vi.mock('vue', () => ({
  ref,
  onMounted,
  onUnmounted,
}));

const scanListeners: Array<(data: { value: string }) => void> = [];
const addListenerMock = vi.fn((_event: string, cb: (data: { value: string }) => void) => {
  scanListeners.push(cb);
  return Promise.resolve({ remove: vi.fn() });
});

vi.mock('../composables/useScannerBroadcast', () => ({
  ScannerBroadcast: { addListener: addListenerMock },
}));

// Audit 2026-11-03 #13: the composable is the single beep owner for hardware
// scans — pages must not beep inside onScan (double beep) and must return a
// boolean (undefined reads as success).
const playScanSuccess = vi.fn();
const playScanError = vi.fn();
vi.mock('../utils/scanBeep', () => ({
  playScanSuccess,
  playScanError,
}));

const { useHardwareScanner, simulateScan, resetScannerInstancesForTest } = await import('../composables/useHardwareScanner');

describe('useHardwareScanner', () => {
  let handler: ReturnType<typeof vi.fn>;
  let registeredHandler: ((event: KeyboardEvent) => void) | null = null;
  let fakeWindow: {
    addEventListener: ReturnType<typeof vi.fn>;
    removeEventListener: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    handler = vi.fn();
    registeredHandler = null;
    scanListeners.length = 0;
    addListenerMock.mockClear();
    fakeWindow = {
      addEventListener: vi.fn((type: string, listener: EventListenerOrEventListenerObject) => {
        if (type === 'keydown' && typeof listener === 'function') {
          registeredHandler = listener as (event: KeyboardEvent) => void;
        }
      }),
      removeEventListener: vi.fn(),
    };
    // @ts-expect-error replacing window for unit testing
    globalThis.window = fakeWindow;
  });

  afterEach(() => {
    resetScannerInstancesForTest();
    registeredHandler = null;
    vi.restoreAllMocks();
  });

  function keydown(key: string, target?: EventTarget | null) {
    const event = { key, target, preventDefault: vi.fn(), isComposing: false, repeat: false } as unknown as KeyboardEvent;
    registeredHandler?.(event);
    return event;
  }

  it('registers a keydown listener on mount', () => {
    useHardwareScanner({ onScan: handler });
    expect(fakeWindow.addEventListener).toHaveBeenCalledWith('keydown', expect.any(Function), { capture: true });
  });

  it('collects printable keys and flushes on Enter', async () => {
    useHardwareScanner({ onScan: handler });
    keydown('A');
    keydown('B');
    keydown('1');
    keydown('Enter');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(handler).toHaveBeenCalledWith('AB1');
  });

  it('ignores keys while focus is inside an input', async () => {
    useHardwareScanner({ onScan: handler });
    keydown('A', { tagName: 'INPUT' } as unknown as EventTarget);
    keydown('Enter', { tagName: 'INPUT' } as unknown as EventTarget);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(handler).not.toHaveBeenCalled();
  });

  it('ignores function and modifier keys', async () => {
    useHardwareScanner({ onScan: handler });
    keydown('Shift');
    keydown('F1');
    keydown('ArrowDown');
    keydown('Enter');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(handler).not.toHaveBeenCalled();
  });

  it('does not scan when disabled guard returns false', async () => {
    useHardwareScanner({ onScan: handler, enabled: () => false });
    keydown('X');
    keydown('Enter');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(handler).not.toHaveBeenCalled();
  });

  function broadcast(value: string) {
    scanListeners.forEach((cb) => cb({ value }));
  }

  it('delivers broadcast scans without key buffering', async () => {
    useHardwareScanner({ onScan: handler });
    broadcast('BC123');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(handler).toHaveBeenCalledWith('BC123');
  });

  it('skips onScan when an order-link QR is scanned (global nav handles it)', async () => {
    useHardwareScanner({ onScan: handler });
    broadcast('warehouse://picking/abc-123');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(handler).not.toHaveBeenCalled();
  });

  it('passes non-order-link scans to onScan', async () => {
    useHardwareScanner({ onScan: handler });
    broadcast('RK73H1JTTD1002F');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(handler).toHaveBeenCalledWith('RK73H1JTTD1002F');
  });

  it('honours the enabled guard for broadcast scans', async () => {
    useHardwareScanner({ onScan: handler, enabled: () => false });
    broadcast('BC123');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(handler).not.toHaveBeenCalled();
  });

  describe('beep ownership (audit 2026-11-03 #13)', () => {
    beforeEach(() => {
      playScanSuccess.mockClear();
      playScanError.mockClear();
    });

    it('handler returning false → exactly one error beep', async () => {
      handler.mockResolvedValue(false);
      useHardwareScanner({ onScan: handler });
      broadcast('BAD');
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(playScanError).toHaveBeenCalledTimes(1);
      expect(playScanSuccess).not.toHaveBeenCalled();
    });

    it('handler returning true → exactly one success beep', async () => {
      handler.mockResolvedValue(true);
      useHardwareScanner({ onScan: handler });
      broadcast('OK');
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(playScanSuccess).toHaveBeenCalledTimes(1);
      expect(playScanError).not.toHaveBeenCalled();
    });

    // Documents why handlers must return booleans: a void/undefined return
    // is treated as success (this made ad-hoc put-away chime on a rejected
    // label).
    it('handler returning undefined counts as success', async () => {
      handler.mockResolvedValue(undefined);
      useHardwareScanner({ onScan: handler });
      broadcast('VOID');
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(playScanSuccess).toHaveBeenCalledTimes(1);
      expect(playScanError).not.toHaveBeenCalled();
    });
  });

  it('clears the wedge buffer and eats the wedge echo after a broadcast scan', async () => {
    useHardwareScanner({ onScan: handler });
    keydown('A');
    keydown('B');
    broadcast('BC123');
    const echoChar = keydown('C');
    const echoEnter = keydown('Enter');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith('BC123');
    expect(echoChar.preventDefault).toHaveBeenCalled();
    expect(echoEnter.preventDefault).toHaveBeenCalled();
  });

  it('accepts wedge input again after the suppression window', async () => {
    vi.useFakeTimers();
    try {
      useHardwareScanner({ onScan: handler });
      broadcast('BC123');
      await vi.advanceTimersByTimeAsync(0);
      vi.advanceTimersByTime(1600);
      keydown('X');
      keydown('Enter');
      await vi.advanceTimersByTimeAsync(0);
      expect(handler).toHaveBeenCalledWith('BC123');
      expect(handler).toHaveBeenCalledWith('X');
      expect(handler).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  function fakeInput(marked: boolean) {
    return {
      tagName: 'INPUT',
      value: '',
      isContentEditable: false,
      hasAttribute: (name: string) => marked && name === 'data-scan-fill',
      dispatchEvent: vi.fn(),
    };
  }

  function withFocusedElement(el: unknown, fn: () => Promise<void>) {
    const original = (globalThis as Record<string, unknown>).document;
    (globalThis as Record<string, unknown>).document = { activeElement: el };
    return fn().finally(() => {
      if (original === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = original;
    });
  }

  it('fills a focused data-scan-fill input instead of running onScan', async () => {
    const input = fakeInput(true);
    await withFocusedElement(input, async () => {
      useHardwareScanner({ onScan: handler });
      broadcast('BC123');
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(input.value).toBe('BC123');
    expect(input.dispatchEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'input' }));
    expect(handler).not.toHaveBeenCalled();
  });

  it('runs onScan when the focused input is not marked data-scan-fill', async () => {
    const input = fakeInput(false);
    await withFocusedElement(input, async () => {
      useHardwareScanner({ onScan: handler });
      broadcast('BC123');
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(input.value).toBe('');
    expect(handler).toHaveBeenCalledWith('BC123');
  });

  it('runs onScan when nothing is focused', async () => {
    await withFocusedElement(null, async () => {
      useHardwareScanner({ onScan: handler });
      broadcast('BC123');
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(handler).toHaveBeenCalledWith('BC123');
  });

  it('ignores keys matched by ignoreKey predicate', async () => {
    useHardwareScanner({ onScan: handler, ignoreKey: (event) => event.key === '!' });
    keydown('A');
    keydown('!');
    keydown('B');
    keydown('Enter');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(handler).toHaveBeenCalledWith('AB');
  });

  describe('simulateScan', () => {
    it('routes a simulated scan through the page onScan handler', async () => {
      useHardwareScanner({ onScan: handler });
      expect(await simulateScan('SIM123')).toBe(true);
      expect(handler).toHaveBeenCalledWith('SIM123');
    });

    it('honours the enabled guard when every mounted scanner is disabled', async () => {
      useHardwareScanner({ onScan: handler, enabled: () => false });
      expect(await simulateScan('SIM123')).toBe(false);
      expect(handler).not.toHaveBeenCalled();
    });

    it('skips a disabled instance and falls back to the newest enabled one', async () => {
      // ManualEntryModal pattern: a conditionally-enabled child registers
      // AFTER the page's scanner and would hijack a plain last-mounted slot.
      useHardwareScanner({ onScan: handler });
      useHardwareScanner({ onScan: vi.fn(), enabled: () => false });
      expect(await simulateScan('SIM123')).toBe(true);
      expect(handler).toHaveBeenCalledWith('SIM123');
    });

    it('targets the most recently mounted instance', async () => {
      useHardwareScanner({ onScan: vi.fn() });
      useHardwareScanner({ onScan: handler });
      expect(await simulateScan('SIM123')).toBe(true);
      expect(handler).toHaveBeenCalledWith('SIM123');
    });

    it('skips onScan for order-link QR values', async () => {
      useHardwareScanner({ onScan: handler });
      expect(await simulateScan('warehouse://picking/abc-123')).toBe(true);
      expect(handler).not.toHaveBeenCalled();
    });
  });
});
