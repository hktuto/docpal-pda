import { describe, it, expect } from 'vitest';
import { entities, selectClearable, type EntityField } from '../utils/entities';

const brandConfigs = entities.brandConfigs;
const labelPrintRules = entities.labelPrintRules;

// Optional single-select clearing (owner request 2026-12-13): the
// /brand-configs edit form's dateCodeFormat had no way to reset to empty —
// the backend PATCH already treats null as "clear" (NULL = follow the flow
// config default via useDateCodeDisplay), but CrudForm's SearchableSelect
// (multiple=false, showAll=false) offered no explicit clear affordance.
// The clearable flag is opt-in per entity field and only applies to
// non-required selects; an empty form value already serialises to null.

describe('selectClearable (CrudForm select rendering rule)', () => {
  const flaggedSelect: EntityField = {
    key: 'x',
    label: 'x',
    type: 'select',
    clearable: true,
    options: [],
  };

  it('optional flagged select is clearable', () => {
    expect(selectClearable(flaggedSelect)).toBe(true);
  });

  it('required selects are never clearable (must always carry a value)', () => {
    expect(selectClearable({ ...flaggedSelect, required: true })).toBe(false);
  });

  it('multiSelect / subInventorySelect ignore the flag', () => {
    expect(selectClearable({ ...flaggedSelect, type: 'multiSelect' })).toBe(false);
    expect(selectClearable({ ...flaggedSelect, type: 'subInventorySelect' })).toBe(false);
  });

  it('flag unset means not clearable (existing callers unchanged)', () => {
    expect(selectClearable({ key: 'x', label: 'x', type: 'select', options: [] })).toBe(false);
  });
});

describe('brandConfigs.dateCodeFormat clearable flag', () => {
  const field = brandConfigs.fields.find((f) => f.key === 'dateCodeFormat');

  it('is an optional clearable select', () => {
    expect(field?.type).toBe('select');
    expect(field?.required).toBeFalsy();
    expect(field?.clearable).toBe(true);
    expect(selectClearable(field!)).toBe(true);
  });
});

describe('other select fields stay untouched', () => {
  it('labelPrintRules.labelType (required) is not clearable', () => {
    const field = labelPrintRules.fields.find((f) => f.key === 'labelType');
    expect(field?.type).toBe('select');
    expect(selectClearable(field!)).toBe(false);
  });

  it('labelPrintRules.labelSource stays opt-out (noEdit entity, create-only)', () => {
    const field = labelPrintRules.fields.find((f) => f.key === 'labelSource');
    expect(field?.clearable).toBeUndefined();
  });
});
