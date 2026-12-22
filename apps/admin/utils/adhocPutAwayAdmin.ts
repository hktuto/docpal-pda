// Shared helpers for the admin ad-hoc put-away pages (list + detail): the
// list query builder (keyword search included) and the per-item edit payload
// builder (owner request 2026-12-23).

/** List/export query params as sent to GET /admin/ad-hoc-put-aways[...]. */
export interface AdHocPutAwayQueryParams {
  page: number;
  pageSize: number;
  supplierCode?: string;
  shelfCode?: string;
  from?: string;
  to?: string;
  q?: string;
}

/** Build the URLSearchParams for the list / export endpoints. Empty values
 *  are omitted (the backend treats absent as "all"). */
export function buildAdHocPutAwayQuery(params: AdHocPutAwayQueryParams): URLSearchParams {
  const qs = new URLSearchParams();
  qs.set("page", String(params.page));
  qs.set("pageSize", String(params.pageSize));
  if (params.supplierCode) qs.set("supplierCode", params.supplierCode);
  if (params.shelfCode) qs.set("shelfCode", params.shelfCode);
  if (params.from) qs.set("from", params.from);
  if (params.to) qs.set("to", params.to);
  if (params.q?.trim()) qs.set("q", params.q.trim());
  return qs;
}

/** Editable fields of one ad-hoc put-away item (part/wcl identity and the
 *  org/sub pair are fixed — the backend rejects them). */
export interface AdHocItemEditable {
  qty: number;
  dateCode: string | null;
  lotCode: string | null;
  coo: string | null;
  cow: string | null;
}

/** The edit-dialog form state (all strings; empty string = clear). */
export interface AdHocItemEditForm {
  qty: string;
  dateCode: string;
  lotCode: string;
  coo: string;
  cow: string;
}

export interface AdHocItemEditPayload {
  fields: Partial<Record<"qty" | "dateCode" | "lotCode" | "coo" | "cow", string | number | null>>;
  changedFields: string[];
  /** Human-readable validation problem (i18n-keyed), null when valid. */
  error: "qty_invalid" | "no_changes" | null;
}

/** Compare the dialog form against the item's current values and build the
 *  PATCH payload — only actually-changed fields are sent, so an untouched
 *  dialog submits nothing (the backend treats that as a no-op). Empty/blank
 *  string fields clear the stored value (null). */
export function buildItemEditFields(
  current: AdHocItemEditable,
  form: AdHocItemEditForm
): AdHocItemEditPayload {
  const qty = Number(form.qty);
  if (!Number.isInteger(qty) || qty < 1) {
    return { fields: {}, changedFields: [], error: "qty_invalid" };
  }
  const fields: AdHocItemEditPayload["fields"] = {};
  const changedFields: string[] = [];
  if (qty !== current.qty) {
    fields.qty = qty;
    changedFields.push("qty");
  }
  const stringFields: Array<{ key: "dateCode" | "lotCode" | "coo" | "cow"; current: string | null }> = [
    { key: "dateCode", current: current.dateCode },
    { key: "lotCode", current: current.lotCode },
    { key: "coo", current: current.coo },
    { key: "cow", current: current.cow },
  ];
  for (const { key, current: cur } of stringFields) {
    const next = form[key].trim() === "" ? null : form[key].trim();
    if ((next ?? "") !== (cur ?? "")) {
      fields[key] = next;
      changedFields.push(key);
    }
  }
  if (!changedFields.length) {
    return { fields: {}, changedFields: [], error: "no_changes" };
  }
  return { fields, changedFields, error: null };
}
