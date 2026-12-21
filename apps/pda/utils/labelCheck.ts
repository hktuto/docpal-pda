/**
 * Label-check page helpers (owner 2026-12-21 manual finish + product-scan
 * symbology gate). Pure functions — unit-tested without the Nuxt runtime.
 */

/**
 * Brands for the label-check product-scan symbology gate (BUG-072 reactive
 * pattern): the order brands' barcode-type whitelist applies ONLY while the
 * external pair flow expects a PRODUCT reel scan (nothing held yet) — wrong-
 * symbology scans never decode then. Once a reel is held the customer LABEL
 * is expected and the restriction lifts (customer label scans are never
 * gated). Internal-rule orders have no product-reel stage (externalActive
 * false) → no gate. Pure keyboard wedges report no symbology and stay
 * unrestricted (known limitation).
 */
export function labelCheckSymbologyBrands(
  orderBrands: (string | null | undefined)[],
  externalActive: boolean,
  pendingProductHeld: boolean
): string[] {
  if (!externalActive || pendingProductHeld) return [];
  return [...new Set(orderBrands.filter((b): b is string => !!b))];
}

/**
 * 完成檢查 button state: enabled once every pairing is done (0 unapplied
 * pairing work — printed labels + external qty budgets); otherwise disabled
 * with the remaining count shown on the button.
 */
export function labelCheckFinishState(unapplied: number): { canFinish: boolean; remaining: number } {
  if (!Number.isFinite(unapplied) || unapplied < 0) {
    // Unknown / negative state — never enable the finish.
    return { canFinish: false, remaining: 0 };
  }
  return { canFinish: unapplied === 0, remaining: Math.floor(unapplied) };
}
