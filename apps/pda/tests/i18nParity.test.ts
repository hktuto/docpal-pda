import { describe, it, expect } from 'vitest';
import zhHK from '../i18n/locales/zh-HK';
import zhCN from '../i18n/locales/zh-CN';
import enUS from '../i18n/locales/en-US';

// Locale parity for the labeling/label-check verify UI (external-template
// verify, spec 2026-12-04): zh-HK is the PDA default language — when the
// labeling.apply verify keys exist in en-US/zh-CN they must exist in zh-HK
// too, or the pages render raw key paths (2026-12-11 SZ 中車 label-check).
const flatten = (obj: Record<string, unknown>, prefix = ''): string[] =>
  Object.entries(obj).flatMap(([k, v]) =>
    v && typeof v === 'object' ? flatten(v as Record<string, unknown>, `${prefix}${k}.`) : [`${prefix}${k}`]
  );

const REQUIRED_LABELING_APPLY_KEYS = [
  'labeling.apply.title',
  'labeling.apply.scanProductFirst',
  'labeling.apply.scanQr',
  'labeling.apply.scanBarcode',
  'labeling.apply.externalHint',
  'labeling.apply.externalMeta',
  'labeling.apply.unparsable',
  'labeling.apply.diffTitle',
  'labeling.apply.diffField',
  'labeling.apply.diffLabel',
  'labeling.apply.diffExpected',
];

const LOCALES: [string, Record<string, unknown>][] = [
  ['zh-HK', zhHK],
  ['zh-CN', zhCN],
  ['en-US', enUS],
];

describe('labeling verify i18n parity', () => {
  it.each(LOCALES)('%s defines all labeling.apply verify keys', (_name, locale) => {
    const keys = new Set(flatten(locale));
    const missing = REQUIRED_LABELING_APPLY_KEYS.filter((k) => !keys.has(k));
    expect(missing).toEqual([]);
  });
});

// NCC drawno fallback on ad-hoc put-away (picking unified parity, owner
// 2026-12-14): the page surfaces the parts-name prompt through these keys —
// a missing key renders the raw key path on the PDA.
describe('adHocPutAway drawno fallback i18n parity', () => {
  const REQUIRED_ADHOC_DRAWNO_KEYS = [
    'adHocPutAway.drawnoFallbackPrompt',
    'adHocPutAway.drawnoFallbackBanner',
    'adHocPutAway.drawnoLearned',
    'adHocPutAway.drawnoFallbackCancel',
  ];

  it.each(LOCALES)('%s defines all adHocPutAway drawno fallback keys', (_name, locale) => {
    const keys = new Set(flatten(locale));
    const missing = REQUIRED_ADHOC_DRAWNO_KEYS.filter((k) => !keys.has(k));
    expect(missing).toEqual([]);
  });
});
