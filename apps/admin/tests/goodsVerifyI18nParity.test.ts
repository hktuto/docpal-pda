import { describe, it, expect } from 'vitest';
// The runtime i18n config deep-merges the layers/i18n base over each app's
// locale file (same-code locales) — the test mirrors that merge so `status.*`
// keys living in the base are checked too.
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

// Locale parity for the admin goods-verify pages (list + count-mode detail,
// 2026-12-13): the confirm/reject 409 codes map to i18n keys, and a key
// missing from any locale renders the raw key path instead of a message.
const flatten = (obj: Record<string, unknown>, prefix = ''): string[] =>
  Object.entries(obj).flatMap(([k, v]) =>
    v && typeof v === 'object' ? flatten(v as Record<string, unknown>, `${prefix}${k}.`) : [`${prefix}${k}`]
  );

const REQUIRED_KEYS = [
  'admin.navLinks.goodsVerify',
  'status.goodsVerify.pending',
  'status.goodsVerify.counted',
  'status.goodsVerify.verified',
  'admin.pages.goodsVerify.title',
  'admin.pages.goodsVerify.confirm',
  'admin.pages.goodsVerify.reject',
  'admin.pages.goodsVerify.notCounted',
  'admin.pages.goodsVerify.progress',
  'admin.pages.goodsVerify.liveTotal',
  'admin.pages.goodsVerify.countedQty',
  'admin.pages.goodsVerify.error.goods_verify_task_incomplete',
  'admin.pages.goodsVerify.error.goods_verify_task_mismatch',
  'admin.pages.goodsVerify.error.goods_verify_count_mode_disabled',
  'admin.pages.goodsVerify.error.goods_verify_task_not_counted',
];

const LOCALES: [string, Record<string, unknown>][] = [
  ['zh-HK', zhHK],
  ['zh-CN', zhCN],
  ['en-US', enUS],
];

describe('goods-verify i18n parity', () => {
  it.each(LOCALES)('%s defines all admin goods-verify keys', (_name, locale) => {
    const keys = new Set(flatten(locale));
    const missing = REQUIRED_KEYS.filter((k) => !keys.has(k));
    expect(missing).toEqual([]);
  });
});
