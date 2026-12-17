import { describe, it, expect } from 'vitest';
import { toLabelDateCode, toWeekConventionDateCode, toBrandDateCode, toBrandDateCodeDisplay } from '../utils/dateCode';

// Sunday week-convention render (spec 2026-12-02-datecode-week-convention-
// design.md): Jan 1 always week 1, each following Sunday opens a new week,
// week-year = the calendar year (week 54 possible). Render-only — storage
// stays canonical ISO YYWW.

describe('toWeekConventionDateCode (Sunday convention)', () => {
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
    expect(toWeekConventionDateCode('0001', { convention: 'sunday', exactDate: '2028-12-30' })).toBe('2853');
    expect(toWeekConventionDateCode('0001', { convention: 'sunday', exactDate: '2028-12-31' })).toBe('2854');
    expect(toWeekConventionDateCode('0001', { convention: 'sunday', exactDate: '2029-01-01' })).toBe('2901');
  });

  it('exact date wins over the Monday-anchor fallback; ISO passes through', () => {
    expect(toWeekConventionDateCode('2640', { convention: 'sunday' })).toBe('2640');
    expect(toWeekConventionDateCode('2640', { convention: 'sunday', exactDate: '2026-10-04' })).toBe('2641');
    expect(toLabelDateCode('2640', 'wwyy', { convention: 'sunday', exactDate: '2026-10-04' })).toBe('4126');
    expect(toWeekConventionDateCode('2640', { exactDate: '2026-10-04' })).toBe('2640');
    expect(toWeekConventionDateCode('not-a-code', { convention: 'sunday' })).toBe('not-a-code');
    expect(toWeekConventionDateCode(null, { convention: 'sunday' })).toBeNull();
  });
});

// Per-brand display formats (spec 2026-11-24-brand-datecode-display-design.md):
// mmyy = month-first MMYY render of the canonical YYWW — the SAME week→date
// helper as yymm (the week's Thursday anchors the month), only the pair
// order differs (2026-11 → 1126, e.g. week 46's Thursday 2026-11-12).
describe('toBrandDateCode (mmyy)', () => {
  it('renders the week\'s Thursday month first, year second', () => {
    expect(toBrandDateCode('2648', 'mmyy')).toBe('1126');
    expect(toBrandDateCode('2646', 'mmyy')).toBe('1126');
    expect(toBrandDateCode('2601', 'mmyy')).toBe('0126'); // week 1 2026 → Jan
    expect(toBrandDateCode('2333', 'mmyy')).toBe('0823'); // week 33 2023 → Aug
    const yymm = toBrandDateCode('2646', 'yymm')!;
    expect(toBrandDateCode('2646', 'mmyy')).toBe(yymm.slice(2) + yymm.slice(0, 2));
  });
  it('does not apply the week convention (renders calendar dates, not weeks)', () => {
    expect(toBrandDateCode('2646', 'mmyy', { convention: 'sunday' })).toBe('1126');
  });
  it('non-4-digit / invalid codes pass through unchanged', () => {
    expect(toBrandDateCode(null, 'mmyy')).toBeNull();
    expect(toBrandDateCode('', 'mmyy')).toBe('');
    expect(toBrandDateCode('9999', 'mmyy')).toBe('9999'); // week 99 invalid
    expect(toBrandDateCode('AB12', 'mmyy')).toBe('AB12');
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
    // Coincidental equality → single.
    expect(toBrandDateCodeDisplay('2601', 'yymm', 'yymm')).toBe('2601');
  });
  it('null-safe / invalid pass-through unchanged', () => {
    expect(toBrandDateCodeDisplay(null, 'mmyy', 'wwyy')).toBeNull();
    expect(toBrandDateCodeDisplay('9999', 'mmyy', 'wwyy')).toBe('9999');
  });
  it('the week convention applies to both renders', () => {
    // Week 40 2026 ISO → exact date 2026-10-04 is Sunday-week 41; default wwyy
    // swaps: "4126". Brand yyww renders "2641".
    expect(toBrandDateCodeDisplay('2640', 'yyww', 'wwyy', { convention: 'sunday', exactDate: '2026-10-04' })).toBe('2641(4126)');
  });
});
