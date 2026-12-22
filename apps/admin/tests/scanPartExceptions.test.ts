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
import { navSections } from '../utils/entities';

// Scan part exceptions (owner decision 2026-12-22): the admin page's nav +
// i18n keys must exist in ALL THREE locales — a missing key renders the raw
// key path in the console.

const deepMerge = (base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> => {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object'
      ? deepMerge(base[k] as Record<string, unknown>, v as Record<string, unknown>)
      : v;
  }
  return out;
};

const merged = {
  'zh-HK': deepMerge(baseZhHK as Record<string, unknown>, zhHKRaw as unknown as Record<string, unknown>),
  'zh-CN': deepMerge(baseZhCN as Record<string, unknown>, zhCNRaw as unknown as Record<string, unknown>),
  'en-US': deepMerge(baseEnUS as Record<string, unknown>, enUSRaw as unknown as Record<string, unknown>),
};

const PAGE_KEYS = [
  'title',
  'explainer',
  'filterPlaceholder',
  'keyType',
  'sourceKey',
  'sourceKeyHint',
  'targetKey',
  'targetKeyHint',
  'brand',
  'note',
  'useCount',
  'lastUsedDate',
  'active',
  'inactive',
  'allStates',
  'sortByUseCount',
  'none',
  'newTitle',
  'editTitle',
  'partsPicker',
  'partsPickerPlaceholder',
  'deactivate',
  'reactivate',
];

describe('scanPartExceptions admin page', () => {
  it('nav registers /scan-part-exceptions in the warehouse section', () => {
    const warehouse = navSections.find((s) => s.title === 'admin.nav.warehouse');
    expect(warehouse).toBeDefined();
    expect(warehouse!.links.some((l) => l.route === '/scan-part-exceptions')).toBe(true);
  });

  it('navLinks + page keys exist in all three locales (deep-merged)', () => {
    for (const [locale, messages] of Object.entries(merged)) {
      const admin = (messages as Record<string, any>).admin;
      expect(admin?.navLinks?.scanPartExceptions, `${locale} navLinks`).toBeTruthy();
      const page = admin?.pages?.scanPartExceptions;
      for (const key of PAGE_KEYS) {
        expect(page?.[key], `${locale} pages.scanPartExceptions.${key}`).toBeTruthy();
      }
      expect(page?.errors?.required, `${locale} errors.required`).toBeTruthy();
      expect(page?.errors?.targetNotFound, `${locale} errors.targetNotFound`).toBeTruthy();
      expect(page?.errors?.sourceConflict, `${locale} errors.sourceConflict`).toBeTruthy();
    }
  });
});
