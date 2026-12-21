// Label-check page helpers (owner 2026-12-21): the product-scan symbology
// gate brands (BUG-072 reactive pattern) and the 完成檢查 button state.

import { describe, it, expect } from 'vitest';
import { labelCheckSymbologyBrands, labelCheckFinishState } from '../utils/labelCheck';

describe('labelCheckSymbologyBrands', () => {
  const brands = ['KOA', 'KOA', null, 'TE', undefined];

  it('gates with the order brands while the external flow expects a product reel', () => {
    expect(labelCheckSymbologyBrands(brands, true, false)).toEqual(['KOA', 'TE']);
  });

  it('lifts the gate once a reel is held (the customer label is expected)', () => {
    expect(labelCheckSymbologyBrands(brands, true, true)).toEqual([]);
  });

  it('internal-rule orders (no product-reel stage) are never gated', () => {
    expect(labelCheckSymbologyBrands(brands, false, false)).toEqual([]);
  });
});

describe('labelCheckFinishState', () => {
  it('enables the finish once every pairing is done', () => {
    expect(labelCheckFinishState(0)).toEqual({ canFinish: true, remaining: 0 });
  });

  it('disables with the remaining count while pairing work is left', () => {
    expect(labelCheckFinishState(3)).toEqual({ canFinish: false, remaining: 3 });
    expect(labelCheckFinishState(1200)).toEqual({ canFinish: false, remaining: 1200 });
  });

  it('defensive: negative / non-finite input never enables the finish', () => {
    expect(labelCheckFinishState(-5)).toEqual({ canFinish: false, remaining: 0 });
    expect(labelCheckFinishState(NaN)).toEqual({ canFinish: false, remaining: 0 });
  });
});
