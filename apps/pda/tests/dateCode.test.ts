import { describe, it, expect } from 'vitest';
import {
  compareDateCodes,
  dateToDateCode,
  toWeekConventionDateCode,
  parseDateCode,
  swapDateCode,
  toBrandDateCode,
  toBrandDateCodeDisplay,
  toCanonicalDateCode,
  toLabelDateCode,
  ymdQuickEntryDateCode,
  typedDateCodeStatus,
  isPlausibleCanonicalDateCode,
} from '../utils/dateCode';

describe('dateToDateCode', () => {
  it('emits canonical YYWW (year first) for the LOCAL calendar date', () => {
    // Local Date constructions — the function reads getFullYear/getMonth/getDate,
    // so results are timezone-independent by design (audit 2026-11-03 #6).
    expect(dateToDateCode(new Date(2026, 0, 1))).toBe('2601'); // Thu, ISO week 1
    expect(dateToDateCode(new Date(2026, 9, 22))).toBe('2643');
    // Monday local-midnight: the old UTC-getter version read it as Sunday UTC
    // and returned the week before, making the selected Monday's rows vanish.
    expect(dateToDateCode(new Date(2026, 10, 2))).toBe('2645'); // Mon, ISO week 45
    expect(dateToDateCode(new Date(2026, 11, 31))).toBe('2653'); // 2026 has 53 ISO weeks
    expect(dateToDateCode(new Date(2027, 0, 1))).toBe('2653'); // Fri, still ISO week 53 of 2026
  });

  it('reads local midnight, not the UTC day before it', () => {
    // new Date("2026-11-02T00:00:00") is local midnight (the date-picker form
    // the stock-search callers use); in UTC+8 that is 16:00 Nov 1 UTC.
    expect(dateToDateCode(new Date('2026-11-02T00:00:00'))).toBe('2645');
  });
});

describe('swapDateCode', () => {
  it('WWYY↔YYWW pair swap', () => {
    expect(swapDateCode('3726')).toBe('2637');
    expect(swapDateCode('2637')).toBe('3726');
    expect(swapDateCode('2652')).toBe('5226');
    expect(swapDateCode(swapDateCode('3726'))).toBe('3726'); // involution
  });

  it('non-4-digit input passes through unchanged, null-safe', () => {
    expect(swapDateCode('123')).toBe('123');
    expect(swapDateCode('12345')).toBe('12345');
    expect(swapDateCode('abcd')).toBe('abcd');
    expect(swapDateCode('')).toBe('');
    expect(swapDateCode(null)).toBe(null);
    expect(swapDateCode(undefined)).toBe(null);
  });
});

describe('toCanonicalDateCode', () => {
  it('wwyy swaps, yyww is identity', () => {
    expect(toCanonicalDateCode('3726', 'wwyy')).toBe('2637');
    expect(toCanonicalDateCode('2637', 'yyww')).toBe('2637');
  });

  it('non-4-digit codes pass through, null-safe', () => {
    expect(toCanonicalDateCode('123', 'wwyy')).toBe('123');
    expect(toCanonicalDateCode('26-37', 'wwyy')).toBe('26-37');
    expect(toCanonicalDateCode(null, 'wwyy')).toBe(null);
    expect(toCanonicalDateCode(null, 'yyww')).toBe(null);
    expect(toCanonicalDateCode(undefined, 'yyww')).toBe(null);
  });
});

describe('toBrandDateCode', () => {
  it('wwyy/yyww behave like toLabelDateCode (pure)', () => {
    expect(toBrandDateCode('2646', 'wwyy')).toBe('4626');
    expect(toBrandDateCode('2650', 'wwyy')).toBe('5026');
    expect(toBrandDateCode('2646', 'yyww')).toBe('2646');
  });
  it('yymm renders the week\'s Thursday month (NCC reel: 2646 → 2611)', () => {
    // Week 46 of 2026: Thursday 2026-11-12 → YYMM 2611.
    expect(toBrandDateCode('2646', 'yymm')).toBe('2611');
    expect(toBrandDateCode('2601', 'yymm')).toBe('2601'); // week 1 2026 → Jan
    expect(toBrandDateCode('2333', 'yymm')).toBe('2308'); // week 33 2023 → Aug
  });
  it('yymmdd renders the week\'s Thursday date', () => {
    expect(toBrandDateCode('2646', 'yymmdd')).toBe('261112');
  });
  it('mmyy renders the week\'s Thursday month FIRST, year second (2026-11 → 1126)', () => {
    // Week 46 of 2026: Thursday 2026-11-12 → MMYY 1126 (month first).
    expect(toBrandDateCode('2648', 'mmyy')).toBe('1126');
    expect(toBrandDateCode('2646', 'mmyy')).toBe('1126');
    expect(toBrandDateCode('2601', 'mmyy')).toBe('0126'); // week 1 2026 → Jan
    expect(toBrandDateCode('2333', 'mmyy')).toBe('0823'); // week 33 2023 → Aug
    // Same week→date helper as yymm — only the pair order differs.
    expect(toBrandDateCode('2646', 'mmyy')).toBe(toBrandDateCode('2646', 'yymm')!.slice(2) + toBrandDateCode('2646', 'yymm')!.slice(0, 2));
  });
  it('mmyy non-4-digit / invalid codes pass through unchanged', () => {
    expect(toBrandDateCode(null, 'mmyy')).toBeNull();
    expect(toBrandDateCode('', 'mmyy')).toBe('');
    expect(toBrandDateCode('9999', 'mmyy')).toBe('9999'); // week 99 invalid
    expect(toBrandDateCode('AB12', 'mmyy')).toBe('AB12');
  });
  it('non-4-digit / invalid codes pass through unchanged', () => {
    expect(toBrandDateCode(null, 'yymm')).toBeNull();
    expect(toBrandDateCode('', 'yymm')).toBe('');
    expect(toBrandDateCode('9999', 'yymm')).toBe('9999'); // week 99 invalid
    expect(toBrandDateCode('AB12', 'yymm')).toBe('AB12');
  });
});

// 2026-12-18 owner rule 1: the parenthetical inner value is the SAME canonical
// rendered in the WAREHOUSE DEFAULT format (not the raw canonical); brand
// render = default render → a single value.
describe('toBrandDateCodeDisplay (parenthetical default-format hint)', () => {
  it('inner value is the default-format render of the same canonical', () => {
    // Owner example: NCC brand mmyy + warehouse default wwyy, 2648 → 1126(4826).
    expect(toBrandDateCodeDisplay('2648', 'mmyy', 'wwyy')).toBe('1126(4826)');
    expect(toBrandDateCodeDisplay('2648', 'yyww', 'wwyy')).toBe('2648(4826)');
    expect(toBrandDateCodeDisplay('2648', 'yymm', 'wwyy')).toBe('2611(4826)');
  });
  it('brand render equals the default render → single value', () => {
    expect(toBrandDateCodeDisplay('2650', 'wwyy', 'wwyy')).toBe('5026');
    expect(toBrandDateCodeDisplay('2648', 'yyww', 'yyww')).toBe('2648');
    expect(toBrandDateCodeDisplay('2648', 'mmyy', 'mmyy')).toBe('1126');
    expect(toBrandDateCodeDisplay('2601', 'yymm', 'yymm')).toBe('2601'); // coincidental
  });
  it('null-safe / invalid pass-through unchanged', () => {
    expect(toBrandDateCodeDisplay(null, 'mmyy', 'wwyy')).toBeNull();
    expect(toBrandDateCodeDisplay('9999', 'mmyy', 'wwyy')).toBe('9999');
  });
});

describe('toLabelDateCode', () => {
  it('inverse of toCanonicalDateCode (round-trips both formats)', () => {
    expect(toLabelDateCode('2637', 'wwyy')).toBe('3726');
    expect(toLabelDateCode('2637', 'yyww')).toBe('2637');
    for (const fmt of ['wwyy', 'yyww'] as const) {
      expect(toLabelDateCode(toCanonicalDateCode('3726', fmt), fmt)).toBe('3726');
      expect(toCanonicalDateCode(toLabelDateCode('2637', fmt), fmt)).toBe('2637');
    }
  });
});

describe('parseDateCode', () => {
  it('parses canonical YYWW (year = first pair, week = second pair)', () => {
    expect(parseDateCode('2637')).toEqual({ year: 2026, week: 37 });
    expect(parseDateCode('2601')).toEqual({ year: 2026, week: 1 });
    expect(parseDateCode('2552')).toEqual({ year: 2025, week: 52 });
  });

  it('rejects invalid input', () => {
    expect(parseDateCode('')).toBeNull();
    expect(parseDateCode(null)).toBeNull();
    expect(parseDateCode('26372')).toBeNull();
    expect(parseDateCode('263')).toBeNull();
    expect(parseDateCode('2600')).toBeNull(); // week 00 invalid
    expect(parseDateCode('2654')).toBeNull(); // week 54 invalid
    expect(parseDateCode('0326')).toBeNull(); // year 2003 implausible — a WWYY label (week 03 of 2026), not YYWW; skip rather than mis-compare
    expect(parseDateCode('26-37')).toBeNull();
    expect(parseDateCode('ABCD')).toBeNull();
  });
});

describe('toWeekConventionDateCode (Sunday convention, spec 2026-12-02)', () => {
  it('Jan 1 is week 1 on every weekday', () => {
    const cases: Array<[string, string]> = [
      ['2019-01-01', '1901'], // Tuesday
      ['2020-01-01', '2001'], // Wednesday
      ['2021-01-01', '2101'], // Friday
      ['2022-01-01', '2201'], // Saturday
      ['2023-01-01', '2301'], // Sunday
      ['2024-01-01', '2401'], // Monday
      ['2026-01-01', '2601'], // Thursday
    ];
    for (const [exactDate, expected] of cases) {
      expect(toWeekConventionDateCode('0001', { convention: 'sunday', exactDate })).toBe(expected);
    }
  });

  it('each following Sunday opens a new week', () => {
    expect(toWeekConventionDateCode('0001', { convention: 'sunday', exactDate: '2026-01-03' })).toBe('2601');
    expect(toWeekConventionDateCode('0001', { convention: 'sunday', exactDate: '2026-01-04' })).toBe('2602');
    expect(toWeekConventionDateCode('0001', { convention: 'sunday', exactDate: '2022-01-02' })).toBe('2202');
    expect(toWeekConventionDateCode('0001', { convention: 'sunday', exactDate: '2023-01-08' })).toBe('2302');
  });

  it('calendar-year boundary and the possible week 54', () => {
    // 2028 leap year starting Saturday; Dec 31 is the Sunday opening a
    // one-day week 54 — it never rolls into 2029.
    expect(toWeekConventionDateCode('0001', { convention: 'sunday', exactDate: '2028-12-30' })).toBe('2853');
    expect(toWeekConventionDateCode('0001', { convention: 'sunday', exactDate: '2028-12-31' })).toBe('2854');
    expect(toWeekConventionDateCode('0001', { convention: 'sunday', exactDate: '2029-01-01' })).toBe('2901');
  });

  it('exact date wins over the Monday-anchor fallback; ISO passes through', () => {
    // ISO week 40/2026 = Mon Sep 28 … Sun Oct 4; the Sunday-produced lot
    // opens Sunday week 41, the anchor stays in week 40.
    expect(toWeekConventionDateCode('2640', { convention: 'sunday' })).toBe('2640');
    expect(toWeekConventionDateCode('2640', { convention: 'sunday', exactDate: '2026-10-04' })).toBe('2641');
    expect(toLabelDateCode('2640', 'wwyy', { convention: 'sunday', exactDate: '2026-10-04' })).toBe('4126');
    expect(toWeekConventionDateCode('2640', { exactDate: '2026-10-04' })).toBe('2640');
    expect(toWeekConventionDateCode('not-a-code', { convention: 'sunday' })).toBe('not-a-code');
    expect(toWeekConventionDateCode(null, { convention: 'sunday' })).toBeNull();
  });
});

describe('compareDateCodes', () => {
  it('compares year first, then week', () => {
    expect(compareDateCodes('2626', '2626')).toBe('equal');
    expect(compareDateCodes('2625', '2626')).toBe('earlier');
    expect(compareDateCodes('2627', '2626')).toBe('later');
  });

  it('orders across a year boundary chronologically', () => {
    expect(compareDateCodes('2552', '2601')).toBe('earlier'); // wk52 2025 < wk01 2026
    expect(compareDateCodes('2601', '2552')).toBe('later');
  });

  it('returns null when either side is unparseable', () => {
    expect(compareDateCodes('26-37', '2626')).toBeNull();
    expect(compareDateCodes('2626', '')).toBeNull();
    expect(compareDateCodes('', '')).toBeNull();
    // a WWYY label read as canonical YYWW: week pair 26 is fine but the
    // year pair 03 < 2015 → unparseable → do-not-reject
    expect(compareDateCodes('0326', '2626')).toBeNull();
  });
});

describe('ymdQuickEntryDateCode (manual date-code fields: YYYYMMDD quick entry)', () => {
  it('converts a complete real date to the label-format code', () => {
    // 2026-12-07 is in ISO week 50 → YYWW 2650 → WWYY 5026.
    expect(ymdQuickEntryDateCode('20261207', 'wwyy')).toEqual({ status: 'converted', code: '5026' });
    expect(ymdQuickEntryDateCode('20261207', 'yyww')).toEqual({ status: 'converted', code: '2650' });
  });

  it('passes non-8-digit inputs through untouched (4-digit week codes etc.)', () => {
    expect(ymdQuickEntryDateCode('5026', 'wwyy')).toEqual({ status: 'pass' });
    expect(ymdQuickEntryDateCode('2650', 'yyww')).toEqual({ status: 'pass' });
    expect(ymdQuickEntryDateCode('2026120', 'wwyy')).toEqual({ status: 'pass' }); // still typing
    expect(ymdQuickEntryDateCode('', 'wwyy')).toEqual({ status: 'pass' });
  });

  it('flags an 8-digit impossible date as invalid instead of rolling over', () => {
    expect(ymdQuickEntryDateCode('20261332', 'wwyy')).toEqual({ status: 'invalid' });
    expect(ymdQuickEntryDateCode('20260231', 'yyww')).toEqual({ status: 'invalid' });
    expect(ymdQuickEntryDateCode('20260010', 'wwyy')).toEqual({ status: 'invalid' }); // month 0
    expect(ymdQuickEntryDateCode('20261200', 'wwyy')).toEqual({ status: 'invalid' }); // day 0
  });
});

describe('isPlausibleCanonicalDateCode (windowed production-week plausibility)', () => {
  it('accepts weeks 01–52 of the plausible year window (2015–2027)', () => {
    expect(isPlausibleCanonicalDateCode('2650')).toBe(true); // week 50 of 2026
    expect(isPlausibleCanonicalDateCode('1515')).toBe(true); // 2015 boundary
    expect(isPlausibleCanonicalDateCode('2752')).toBe(true); // 2027 boundary
  });

  it('rejects invalid weeks and years outside the window', () => {
    expect(isPlausibleCanonicalDateCode('2600')).toBe(false); // week 00
    expect(isPlausibleCanonicalDateCode('2654')).toBe(false); // week 54
    expect(isPlausibleCanonicalDateCode('2653')).toBe(true); // 2026 has ISO week 53
    expect(isPlausibleCanonicalDateCode('1653', new Date(2017, 0, 1))).toBe(false); // 2016 has 52 ISO weeks
    expect(isPlausibleCanonicalDateCode('0111')).toBe(false); // 2001 — pre-2015
    expect(isPlausibleCanonicalDateCode('5126')).toBe(false); // 2051 → windowed 1951
    expect(isPlausibleCanonicalDateCode('2852')).toBe(false); // 2028 → windowed 1928
    expect(isPlausibleCanonicalDateCode('')).toBe(false);
    expect(isPlausibleCanonicalDateCode('123')).toBe(false);
    expect(isPlausibleCanonicalDateCode(null)).toBe(false);
  });
});

describe('typedDateCodeStatus (hand-typed 4-digit validation, 2026-12-17 manual date-code report)', () => {
  it('accepts a 4-digit code whose format-directed reading is a plausible week', () => {
    // HK wwyy: typed 5026 = week 50 of 2026 → canonical 2650 ✓
    expect(typedDateCodeStatus('5026', 'wwyy')).toEqual({ status: 'pass' });
    expect(typedDateCodeStatus('5126', 'wwyy')).toEqual({ status: 'pass' });
    // yyww warehouse: the typed code IS canonical
    expect(typedDateCodeStatus('2650', 'yyww')).toEqual({ status: 'pass' });
  });

  it('rejects a 4-digit code that is implausible under the format reading', () => {
    // wwyy 2601 = week 26 of year 01 → canonical 0126 → 2001 < 2015
    expect(typedDateCodeStatus('2601', 'wwyy')).toEqual({ status: 'invalid' });
    expect(typedDateCodeStatus('5326', 'wwyy')).toEqual({ status: 'pass' }); // week 53 year 26 → canonical 2653 → 2026 has ISO week 53
    expect(typedDateCodeStatus('9999', 'wwyy')).toEqual({ status: 'invalid' }); // week 99 → canonical 2699 → year 2099 → windowed 1999 < 2015
    // yyww: garbage directly
    expect(typedDateCodeStatus('2654', 'yyww')).toEqual({ status: 'invalid' }); // week 54
    expect(typedDateCodeStatus('0111', 'yyww')).toEqual({ status: 'invalid' }); // 2001
  });

  it('keeps the ymdQuickEntry behavior for 8-digit and partial inputs', () => {
    expect(typedDateCodeStatus('20261207', 'wwyy')).toEqual({ status: 'converted', code: '5026' });
    expect(typedDateCodeStatus('20261332', 'wwyy')).toEqual({ status: 'invalid' });
    expect(typedDateCodeStatus('50', 'wwyy')).toEqual({ status: 'pass' }); // still typing
    expect(typedDateCodeStatus('', 'wwyy')).toEqual({ status: 'pass' });
    expect(typedDateCodeStatus('AB26', 'wwyy')).toEqual({ status: 'pass' }); // odd label shapes pass
  });
});
