# Data Model (Business View)

These are the core entities an operator works with. For the full database schema, see the [backend schema reference](../../backend/schema.md).

## Receiving order

An incoming shipment from a supplier. It contains one or more invoices, and each invoice contains line items (parts).

## Picking order

An outgoing shipment to a customer/supplier. It contains line items that must be picked from inventory.

## Inventory lot

A quantity of a specific part, identified by part number, date/lot code, origin, and location (shelf or box).

## Allocation

A reservation of stock for a picking item. An allocation points to an inventory lot or directly to a receiving invoice item.

## Shelf box

A box created during put-away that groups items moved onto a shelf.

## Shipping box

A box created at the pack stage that groups packages shipped to a customer — it may hold packages from several picking orders (cross-order packing). Since pack-at-verify (2026-11-20) a box is simply "a carton with contents" until shipped: no open/close status, no size/weight entry; corrections move packages between boxes.

## Verify task

A second re-scan pass over one closed shipping box (one task per box, created when the box is closed). Another worker re-scans every package before the task can be completed and the box goes to shipping.

## Transaction log

An audit trail of status changes for orders, boxes, and tasks (`transaction_logs`); quantity movements are recorded in the `inventory_transactions` ledger alongside it.
