import { describe, it, expect } from 'vitest';
// The runtime i18n config deep-merges the layers/i18n base over each app's
// locale file (same-code locales) — the test mirrors that merge so keys
// living in the base are checked too.
import baseZhHK from '../../../layers/i18n/i18n/locales/zh-HK';
import baseZhCN from '../../../layers/i18n/i18n/locales/zh-CN';
import baseEnUS from '../../../layers/i18n/i18n/locales/en-US';
import zhHKRaw from '../i18n/locales/zh-HK';
import zhCNRaw from '../i18n/locales/zh-CN';
import enUSRaw from '../i18n/locales/en-US';

const deepMerge = (base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> => {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object'
      ? deepMerge(base[k] as Record<string, unknown>, v as Record<string, unknown>)
      : v;
  }
  return out;
};

const zhHK = deepMerge(baseZhHK as Record<string, unknown>, zhHKRaw as unknown as Record<string, unknown>);
const zhCN = deepMerge(baseZhCN as Record<string, unknown>, zhCNRaw as unknown as Record<string, unknown>);
const enUS = deepMerge(baseEnUS as Record<string, unknown>, enUSRaw as unknown as Record<string, unknown>);

// Allocation-history archive (2026-12-13, plan A): the admin picking detail
// renders archived (released/picked/stolen/…) allocation rows muted, with the
// reason in human words (admin.pages.pickingOrders.allocReason.<reason>) and
// the archived-at time. A key missing from any locale renders the raw reason
// string instead — all six backend reasons must exist in every locale.
const REASONS = ['released', 'picked', 'stolen', 'reallocated', 'autoReleased', 'wipe'] as const;

const pick = (locale: Record<string, unknown>, path: string): unknown =>
  path.split('.').reduce<unknown>((acc, k) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[k] : undefined), locale);

describe('allocation history i18n', () => {
  it.each([
    ['zh-HK', zhHK],
    ['zh-CN', zhCN],
    ['en-US', enUS],
  ])('%s: every archived-allocation reason key exists', (_locale, messages) => {
    for (const reason of REASONS) {
      const value = pick(messages, `admin.pages.pickingOrders.allocReason.${reason}`);
      expect(value, `allocReason.${reason}`).toBeTruthy();
      expect(typeof value).toBe('string');
    }
  });

  it('reason slugs map onto i18n keys the way ArchivedAllocationRow does', () => {
    // The component maps "auto-released" → camelCase allocReason.autoReleased
    // and falls back to the raw reason when the key is missing.
    const toKey = (reason: string) => reason.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
    expect(toKey('auto-released')).toBe('autoReleased');
    expect(toKey('released')).toBe('released');
    for (const reason of ['released', 'picked', 'stolen', 'reallocated', 'auto-released', 'wipe']) {
      expect(pick(zhHK, `admin.pages.pickingOrders.allocReason.${toKey(reason)}`), reason).toBeTruthy();
      expect(pick(enUS, `admin.pages.pickingOrders.allocReason.${toKey(reason)}`), reason).toBeTruthy();
    }
  });
});
