// Auto-save for the picking-order detail's delivery-date input (owner
// request 2026-12-19): a date change persists immediately through PATCH
// /admin/picking-orders/:id {deliveryDate} — the info section's Save button
// is no longer needed for the date (ship-to / location pair stay manual).
// Optimistic like the assignee pickers: the input rolls back to the last
// persisted value on failure and the error surfaces on the page banner —
// never a silent save.
import { ref } from "vue";

export function useDeliveryDateAutoSave(opts: {
  /** PATCH only the delivery date; resolves on success, throws on failure. */
  save: (deliveryDate: string | null) => Promise<unknown>;
  /** Reload the order after a successful save (keeps the audit log fresh). */
  refresh: () => Promise<void>;
  /** User-facing message for a failed save. */
  failureMessage: (e: unknown) => string;
}) {
  const value = ref("");
  const saving = ref(false);
  const error = ref("");
  /** The last value known to be persisted ("" = no date saved). */
  let baseline = "";

  /** Sync from the loaded order (re-run on every reload). */
  function syncFrom(order: { deliveryDate?: string | null } | null | undefined) {
    baseline = order?.deliveryDate ? order.deliveryDate.slice(0, 10) : "";
    // Don't clobber an in-flight optimistic edit.
    if (!saving.value) value.value = baseline;
  }

  /** @change handler of the date input (user edits only — programmatic
   *  syncFrom never fires it). */
  async function onChange() {
    const next = value.value;
    if (next === baseline || saving.value) return;
    saving.value = true;
    error.value = "";
    try {
      await opts.save(next || null);
      baseline = next;
      await opts.refresh();
    } catch (e) {
      value.value = baseline; // roll the input back to the persisted value
      error.value = opts.failureMessage(e);
    } finally {
      saving.value = false;
    }
  }

  return { value, saving, error, syncFrom, onChange };
}
