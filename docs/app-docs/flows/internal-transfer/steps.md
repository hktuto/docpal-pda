# Internal Transfer Steps

## Admin

1. **Find the order** — Internal Transfers list; filter by status and search
   order no / customer.
2. **Open the detail** — review from_/to_ partitions, allocation coverage,
   item lines, and per-item promised picking orders.
3. **Re-allocate** — wipe/rebuild the order's `from_`-partition reservations;
   manual pins survive. Repeatable and idempotent when unchanged.
4. **Adjust sources manually** — use the availability dialog to pin or remove
   specific stock/receiving rows.
5. **Confirm** — `pending → allocated` is the PDA queue gate. Unconfirm returns
   the order to admin-only.

## PDA — normal grouped batch flow

1. **Open the order** — the queue includes confirmed active orders and finished
   orders with an actual unshelved remainder.
2. **Choose quantities** in any combination:
   - tick a group for its entire remaining shelfable quantity;
   - scan a real item QR to stage its label quantity and batch;
   - expand a group and press **Split quantity** on a date-code row.
3. **Enter the split quantity** — item and date are already selected and locked.
   The backend automatically uses eligible allocated source stock; no
   source-shelf scan is needed for checkbox, QR, or Split entries.
4. **Resolve label exceptions** — missing QR quantity opens a prefilled editor;
   Change quantity converts a scanned entry to manual semantics. An
   unspecified-date Split row retains FIFO behavior.
5. **Scan the destination shelf** — the review shows the exact order-line,
   automatically resolved source, quantity, and date/lot splits. No stock moves
   during preview. An excessive quantity for the selected date is rejected,
   never silently reduced.
6. **Confirm once** — one atomic commit performs all source and destination
   movements. The success message says whether the order auto-finished.
7. **Repeat for another shelf** — one destination per batch; after success,
   choose another quantity from the same date row and scan the next shelf.

Search and Hide completed only affect the display; pending entries stay
visible. Entries can be edited/removed before commit. If stock or promises
change after review, commit rejects the stale plan and the operator reviews
again. After a network-unknown commit, retry the identical batch before
editing or leaving.

## PDA — advanced / exceptions

- **Allocation-row Pick** performs the original allocation-capped source scan;
  when source verification is enabled, its **Set source shelf** control is here
  rather than on the normal batch screen.
- **Remove package** reverses an unshelved, undiverted pick.
- **Report issue** records a shortage while allowing work to continue.
- **Finish** explicitly closes the order; it remains necessary for issue-short
  close and other non-happy-path states. Promised packages materialize at each
  promised picking order's pair and trigger its scoped re-allocation.
- Native finished-order shelving remains available server-side for legacy
  in-flight orders, while the new batch UI can shelve the same remainder.
