# Packaging per-box entries (size / net / gross / COO) — design

**Date:** 2026-11-23 · **Status:** approved by operator (2026-11-23 decisions below)

## Problem

The packaging confirm page currently supports two modes (spec
2026-11-16-packaging-box-cart-modes-design.md): `box` (one total weight +
recorded box count) and `pallet` (per-cart boxCount + weight). Some
warehouses need per-box control: every physical box gets its own size,
net weight, gross weight and COO at the packaging stage — by then the
box contents are final and cannot change, so this is the right moment to
record them.

The masters backing this (`box_size_list`, `net_weight_formula`) were
retired with the measuring flow in phase 2 of pack-at-verify, then
**kept** by operator decision 2026-11-22 (0076 edited; tables restored
manually on already-upgraded DBs). This feature is their consumer.

## Operator decisions (2026-11-23)

1. **Two weights per box, like the old measuring flow**: net weight is
   pre-filled from `net_weight_formula` (part's formula grams per qty ×
   the box's contents), operator can edit; gross weight is manual.
2. **Per-box COO**: pre-filled from the box's packages' COO (one COO per
   box rule already guarantees a single value), operator can edit.
3. **Box size**: dropdown of `box_size_list.code` options **plus** a
   free-text manual input for non-standard boxes.
4. **Timing**: entries are made on the packaging confirm page, not at
   pack/verify time.

## Scope control

- Feature-gated per warehouse via flow config
  `steps.packaging.boxEntries: true` (default off). Warehouses without
  it see no change: the existing box/pallet modes stay as-is.
- The new `per-box` mode is rejected server-side when the gate is off
  (`packaging_box_entries_disabled`).

## Backend

### Endpoints

- `GET /box-sizes` — `{ rows: [{id, code, description}] }` for the PDA
  dropdown (auth-gated like other reads).
- `GET /packaging-orders/:id` detail extended with `boxes: [{boxId,
  defaultSize?, suggestedNetWeight, defaultCoo, packageCount}]` — only
  when the gate is on (or always: cheap, and useful for the future;
  decided: always include, the PDA only renders when gated on).
  - `suggestedNetWeight`: Σ over the box's packages of
    `net_weight_formula(part_no).weight × pkg.qty / formula.qty`
    (grams → kg). Packages without a formula contribute 0.
  - `defaultCoo`: the box's packages' distinct COO (single value by the
    one-COO-per-box rule; empty string when none).
- `POST /packaging-orders/:id/confirm` gains a third payload variant:
  `{ mode: "per-box", boxes: [{ boxId, boxSize, netWeight, grossWeight,
  coo }] }`
  - Validation: every box belongs to this order and is non-cancelled;
    `boxSize` is a non-empty string (dropdown code or free text);
    `netWeight`/`grossWeight` finite > 0; `coo` optional string.
    Duplicate boxIds rejected.
  - Writes: one `packaging_box_entries` row per box; order totals as
    today — `packed_weight = Σ grossWeight`,
    `packed_box_count = boxes.length`, plus the standard confirm
    stamping/transition/events.

### New table `packaging_box_entries`

```
id text PK
picking_order_id text NOT NULL FK → picking_orders (cascade)
box_id text NOT NULL FK → shipping_boxes
box_size text NOT NULL          -- dropdown code or free text
net_weight real NOT NULL        -- kg
gross_weight real NOT NULL      -- kg
coo text
created_date / last_update_date
UNIQUE(picking_order_id, box_id)   -- re-confirm replaces rows (delete+insert in the confirm tx)
```

Per-order snapshot semantics: confirm with per-box mode deletes the
order's previous rows first (corrections re-confirm the whole page, the
same model as the packed weight/count overwrite).

### Flow config

- Validator: `steps.packaging.boxEntries` boolean, default `false`.
- `GET /config` exposes it inside `steps.packaging` like other knobs.

## PDA (apps/pda)

`pages/packaging/[orderId].vue`, only when the gate is on:

- Third mode tab `每箱` next to `箱` / `卡板`.
- Body: one card per box (boxId + packageCount from the detail).
  Per box: size input — select with `box_size_list` options plus a
  `自訂` option that reveals a free-text field (plain `<select>`, no
  datalist: Chrome 101 WebView keyboard behaviour); net weight (number,
  pre-filled from `suggestedNetWeight`, editable); gross weight
  (number, required); COO (pre-filled from `defaultCoo`, editable).
- Footer: Σ net weight / Σ gross weight / box count (computed, readonly).
- Confirm payload = per-box mode; existing server-down/duplicate-409
  handling unchanged.
- i18n keys under `packaging.*` in the three locales.

## Admin

None for now — order detail already shows `packed_weight`; per-box
entries are inspectable via SQL. A later admin card can render the
entries table if operators need it (not in this change).

## Testing

- Backend: per-box confirm happy path (entries written, totals = Σ
  gross, confirm stamps), gate off → 409, bad boxId / dup boxId /
  bad weights → 400, re-confirm replaces rows, suggested net weight
  math (formula present / missing).
- PDA: vitest for the per-box draft state + payload builder; flow-gate
  hiding of the mode tab.
