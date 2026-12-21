import { describe, it, expect } from 'vitest';
import { builtinRoleI18nKey, verifyRoleOptionValues, VERIFY_ROLE_I18N } from '../utils/verifyRoles';

// Manual verify-template role display: an empty role is NOT custom — the
// engine (apps/backend/src/db/labelVerify.ts roleOf()) falls back to the
// builtin role named by the field key. The admin editor must reflect that
// instead of labelling every empty-role row 自訂 (BUG: 美的/中車/威邁斯 rules
// showed cus_item_no/qty/lot_code/date_code as custom while they compare).

describe('builtinRoleI18nKey (auto-match by field key)', () => {
  it('builtin role keys resolve to their i18n key', () => {
    for (const role of Object.keys(VERIFY_ROLE_I18N)) {
      expect(builtinRoleI18nKey(role)).toBe(VERIFY_ROLE_I18N[role]);
    }
  });

  it('trims whitespace before lookup', () => {
    expect(builtinRoleI18nKey(' cus_item_no ')).toBe('cusItemNo');
  });

  it('non-builtin keys (e.g. uis/vendar) are truly custom', () => {
    expect(builtinRoleI18nKey('uis')).toBeNull();
    expect(builtinRoleI18nKey('vendar')).toBeNull();
    expect(builtinRoleI18nKey('')).toBeNull();
  });
});

// BUG (2026-12-21, remote SZ rule 63dd611f): a non-builtin-key row picked
// 「Custom (display only)」 sent an empty role — the engine then used the key
// as the role and the save failed with `fields.uis: unknown role "uis"`.
// The dropdown must offer the real `custom` value, and must NOT offer the
// empty (auto-match) value for keys that are not builtin role names.
describe('verifyRoleOptionValues (role dropdown option values)', () => {
  it('non-builtin keys start with custom and never offer the empty value', () => {
    for (const key of ['uis', 'print', 'vendar']) {
      const values = verifyRoleOptionValues(key);
      expect(values[0]).toBe('custom');
      expect(values).not.toContain('');
    }
  });

  it('builtin keys keep the empty auto-match value first, custom last', () => {
    for (const key of Object.keys(VERIFY_ROLE_I18N)) {
      const values = verifyRoleOptionValues(key);
      expect(values[0]).toBe('');
      expect(values).toContain('custom');
      expect(values[values.length - 1]).toBe('custom');
    }
  });

  it('every option value passes backend roleOf semantics (non-builtin = custom or a builtin role)', () => {
    // Mirrors apps/backend/src/db/labelVerify.ts: roleOf() = role || key;
    // validation accepts "custom" or one of VERIFY_ROLES.
    for (const key of ['uis', 'part_no', 'print']) {
      for (const value of verifyRoleOptionValues(key)) {
        const roleOf = value === '' ? key : value;
        expect(roleOf === 'custom' || Object.keys(VERIFY_ROLE_I18N).includes(roleOf)).toBe(true);
      }
    }
  });
});
