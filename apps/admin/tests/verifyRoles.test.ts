import { describe, it, expect } from 'vitest';
import { builtinRoleI18nKey, VERIFY_ROLE_I18N } from '../utils/verifyRoles';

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
