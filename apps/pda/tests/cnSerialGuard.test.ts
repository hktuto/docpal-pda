import { describe, it, expect } from 'vitest';
import { cnSerialGuardKey } from '../utils/cnSerialGuard';

// CN put-away serial dedup key (owner 2026-12-18): KOA reel labels carry a
// per-part reel number in the serial segment ("S001" = that part's first
// reel), and the same part can hold different lots with the same serial —
// so the key must be the part + lot + serial triple. SZ 2026-12-11 order:
// two different parts' KOA labels ("S001" each) were both rejected by the
// old global serial guard.

describe('cnSerialGuardKey', () => {
  it('same part + lot + serial → same key (duplicate)', () => {
    expect(
      cnSerialGuardKey({ partNo: 'RN73R1JTTD 2001B25' }, 'L1', 'S001')
    ).toBe(cnSerialGuardKey({ partNo: 'RN73R1JTTD2001B25' }, 'L1', 'S001'));
  });

  it('same part, different lot, same serial → different key (allowed)', () => {
    const a = cnSerialGuardKey({ partNo: 'PART-A' }, 'L1', 'S001');
    const b = cnSerialGuardKey({ partNo: 'PART-A' }, 'L2', 'S001');
    expect(a).not.toBe(b);
  });

  it('different part, same lot, same serial → different key (allowed)', () => {
    const a = cnSerialGuardKey({ partNo: 'PART-A' }, 'L1', 'S001');
    const b = cnSerialGuardKey({ partNo: 'PART-B' }, 'L1', 'S001');
    expect(a).not.toBe(b);
  });

  it('empty lot collapses to an empty segment — the guard is never skipped', () => {
    expect(cnSerialGuardKey({ partNo: 'PART-A' }, null, 'S001')).toBe(
      cnSerialGuardKey({ partNo: 'PART-A' }, '', 'S001')
    );
    expect(cnSerialGuardKey({ partNo: 'PART-A' }, null, 'S001')).toBe(
      cnSerialGuardKey({ partNo: 'PART-A' }, undefined, 'S001')
    );
    // A no-lot label still collides with itself …
    const empty = cnSerialGuardKey({ partNo: 'PART-A' }, null, 'S001');
    expect(empty).toBe('PART-A||S001');
    // … but not with a lot-bearing label of the same part+serial.
    expect(empty).not.toBe(cnSerialGuardKey({ partNo: 'PART-A' }, 'L1', 'S001'));
  });

  it('wclItemNo is the part fallback when partNo is missing', () => {
    expect(cnSerialGuardKey({ wclItemNo: 'WCL-1' }, 'L1', 'S001')).toBe(
      cnSerialGuardKey({ partNo: 'WCL-1' }, 'L1', 'S001')
    );
  });

  it('segments are normalized (trim + case) like buildReelIdentity', () => {
    expect(cnSerialGuardKey({ partNo: ' ab 123 ' }, ' lot1 ', 's001')).toBe(
      cnSerialGuardKey({ partNo: 'AB123' }, 'LOT1', 'S001')
    );
  });

  it('missing part scope degrades to a global-ish key (over-reject is safe)', () => {
    expect(cnSerialGuardKey({}, null, 'S001')).toBe('||S001');
    expect(cnSerialGuardKey({ partNo: null, wclItemNo: null }, null, 'S001')).toBe('||S001');
  });
});
