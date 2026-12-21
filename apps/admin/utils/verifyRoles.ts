// Manual verify-template field role helpers (mirrors the backend engine in
// apps/backend/src/db/labelVerify.ts): a field row with an empty `role` is
// NOT custom — the engine falls back to the builtin role named by the field
// key (`roleOf()`); only a key outside the builtin role set is truly custom
// (display-only, never compared).

/** Builtin verify roles → i18n key under `pack.labelFields`. */
export const VERIFY_ROLE_I18N: Record<string, string> = {
  part_no: "partNo",
  wcl_item_no: "wclItemNo",
  cus_item_no: "cusItemNo",
  date_code: "dateCode",
  lot_code: "lotCode",
  coo: "coo",
  qty: "qty",
};

/** The builtin role a field's key auto-matches (empty role = engine
 *  fallback to the key name), or null when the key is not a builtin role
 *  name (truly custom). */
export function builtinRoleI18nKey(key: string): string | null {
  return VERIFY_ROLE_I18N[key.trim()] ?? null;
}

/** Ordered role dropdown option VALUES for a manual verify-field row.
 *
 *  When the key names a builtin role, an empty role auto-matches it (the
 *  engine falls back to the key, `labelVerify.ts roleOf()`) — the empty
 *  option comes first. When the key is NOT a builtin role name, an empty
 *  role is rejected at save (`fields.<key>: unknown role "<key>"`) — the
 *  empty option must NOT be offered and `"custom"` (display-only, parsed
 *  but never compared) comes first instead. `"custom"` is offered in both
 *  cases: `roleOf()` returns it verbatim, so even a builtin-named key can
 *  be downgraded to display-only. */
export function verifyRoleOptionValues(key: string): string[] {
  const builtinRoles = Object.keys(VERIFY_ROLE_I18N);
  return builtinRoleI18nKey(key)
    ? ["", ...builtinRoles, "custom"]
    : ["custom", ...builtinRoles];
}
