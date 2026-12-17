import { describe, it, expect } from 'vitest';
import { toLabelDateCode, toWeekConventionDateCode, toBrandDateCode } from '../utils/dateCode';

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
// 2026-12-18: when the conversion changes the value the display carries the
// canonical code alongside — `converted(canonical)`, e.g. mmyy 2648 → 1126(2648).
describe('toBrandDateCode (mmyy)', () => {
  it('renders the week\'s Thursday month first, year second + the canonical in parentheses', () => {
    expect(toBrandDateCode('2648', 'mmyy')).toBe('1126(2648)'); // week 48's Thursday 2026-11-26 → NCC-style display
    expect(toBrandDateCode('2646', 'mmyy')).toBe('1126(2646)');
    expect(toBrandDateCode('2601', 'mmyy')).toBe('0126(2601)'); // week 1 2026 → Jan
    expect(toBrandDateCode('2333', 'mmyy')).toBe('0823(2333)'); // week 33 2023 → Aug
    const yymm = toBrandDateCode('2646', 'yymm')!; // "2611(2646)"
    expect(toBrandDateCode('2646', 'mmyy')).toBe(`${yymm.slice(2, 4)}${yymm.slice(0, 2)}${yymm.slice(4)}`);
  });
  it('does not apply the week convention (renders calendar dates, not weeks)', () => {
    expect(toBrandDateCode('2646', 'mmyy', { convention: 'sunday' })).toBe('1126(2646)');
  });
  it('non-4-digit / invalid codes pass through unchanged (no parentheses)', () => {
    expect(toBrandDateCode(null, 'mmyy')).toBeNull();
    expect(toBrandDateCode('', 'mmyy')).toBe('');
    expect(toBrandDateCode('9999', 'mmyy')).toBe('9999'); // week 99 invalid
    expect(toBrandDateCode('AB12', 'mmyy')).toBe('AB12');
  });
});

// 2026-12-18 parenthetical display: `converted(canonical)` whenever the
// output differs from the input canonical code; identical output stands alone.
describe('toBrandDateCode (parenthetical canonical hint)', () => {
  it('wwyy renders the swapped code with the canonical alongside', () => {
    expect(toBrandDateCode('2650', 'wwyy')).toBe('5026(2650)');
    expect(toBrandDateCode('2646', 'wwyy')).toBe('4626(2646)');
  });
  it('yyww is the identity — no parentheses', () => {
    expect(toBrandDateCode('2650', 'yyww')).toBe('2650');
    expect(toBrandDateCode('2646', 'yyww')).toBe('2646');
  });
  it('yymm boundary: when the render happens to equal the canonical code, no parentheses', () => {
    // Week 1 of 2026 (Thursday 2026-01-01) → YYMM "2601" — equals the canonical.
    expect(toBrandDateCode('2601', 'yymm')).toBe('2601');
    // Any other week differs → parenthesized.
    expect(toBrandDateCode('2646', 'yymm')).toBe('2611(2646)');
  });
  it('sunday-convention conversion under yyww also parenthesizes when it changes the value', () => {
    // Week 40 2026 ISO → exact date 2026-10-04 is Sunday-week 41.
    expect(toBrandDateCode('2640', 'yyww', { convention: 'sunday', exactDate: '2026-10-04' })).toBe('2641(2640)');
  });
});
