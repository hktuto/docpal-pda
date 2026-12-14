// Carton QR on CN (HK-style) receiving boxes — parser + box targeting.
// Spec: docs/superpowers/specs/2026-11-18-cn-putaway-box-qr-design.md
//
// Payload (verified on real prints):
//   0;SZ-26110077;1;2;6;KOA+RK73H1ETTP 1000F;24;18;2F;…;Made In China;
//     │      │       │  │  └ item count in this box — ignored, the DB is
//     │      │       │  │    authoritative (putAway.cn dialog reads the
//     │      │       │  │    invoice items, never this tail)
//     │      │       │  └ total boxes (display only)
//     │      │       └ box seq (1-based index into the invoice's distinct
//     │      │         ctn_no values sorted NUMERICALLY)
//     │      └ invoice no = receiving_invoices_cn.invoice_no
//     └ constant, ignored
//
// Chrome 101: string math only, no newer Web APIs.

/** KOA carton-check QR (KOA's own system, colon-delimited):
 *  KOACartonCheck:I<invoice>:C<ctn>:Q<qty> — e.g.
 *  "KOACartonCheck:I2026036763:C5660:Q68000". The I/C prefixes are KOA's;
 *  the DB carries the bare invoice no ("2026036763") and numeric ctn ("5660").
 *  Q<qty> is the box quantity — validated against the matched line when the
 *  caller has item data. Distinctive "KOACartonCheck:" prefix so this can
 *  never swallow a real part label. */
export interface CnKoaCartonCheckQr {
  invoiceNo: string;
  ctnNo: string;
  qty: number;
}

export function parseCnKoaCartonCheck(raw: string): CnKoaCartonCheckQr | null {
  // KOA labels open with a colon (their part labels are ":PART::53:...") —
  // the carton-check QR does too: ":KOACartonCheck:I...:C...:Q..."
  const m = /^:*KOACartonCheck:I([A-Za-z0-9-]+):C([A-Za-z0-9]+):Q(\d+)$/.exec(raw.trim());
  if (!m) return null;
  const [, invoiceNo, ctnNoRaw, qtyRaw] = m;
  const qty = Number(qtyRaw);
  if (!invoiceNo || !/^[1-9]\d*$/.test(qtyRaw) || !Number.isSafeInteger(qty)) return null;
  // Normalize the ctn the same way ctnKey does on the entries — leading
  // zeros ("C05660") collapse to the bare value ("5660"); alphanumeric
  // boxes ("CW9938") upper-case and keep their letters.
  const ctnKeyed = ctnKey(ctnNoRaw);
  return ctnKeyed ? { invoiceNo, ctnNo: ctnKeyed, qty } : null;
}

export interface CnBoxQr {
  invoiceNo: string;
  boxSeq: number;
  totalBoxes: number;
}

export type CnBoxResolveError = "wrong_order" | "no_numeric_ctn" | "not_found";

export interface CnBoxTarget<Line extends CnBoxLine> {
  ctnNo: string;
  lines: Line[];
}

/** Minimal shape the resolver needs from a put-away item row. */
export interface CnBoxLine {
  ctnNo?: string | null;
  invoiceNo?: string | null;
}

function parsePositiveInt(value: string): number | null {
  if (!/^\d+$/.test(value)) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** Ctn identity for grouping/sorting: trimmed; pure digits collapse leading
 *  zeros ("038" and "38" are the same box); letters are upper-cased
 *  ("w9938" == "W9938"). Returns null for empty/absent values. */
function ctnKey(ctnNo: string | null | undefined): string | null {
  const s = (ctnNo ?? "").trim().toUpperCase();
  if (!s) return null;
  if (/^\d+$/.test(s)) return String(Number(s));
  return s;
}

/** Sort order for a set of ctn keys: pure digits first (numeric order),
 *  then alphanumerics (lexicographic). Mixed invoices keep the printed-QR
 *  numbering of their numeric boxes unchanged. */
function sortCtnKeys(keys: string[]): string[] {
  const nums: number[] = [];
  const alphas: string[] = [];
  for (const k of keys) ( /^\d+$/.test(k) ? nums : alphas ).push(k);
  nums.sort((a, b) => Number(a) - Number(b));
  alphas.sort();
  return [...nums, ...alphas];
}

/**
 * Parse a raw scan into a carton-QR target, or null when the scan is not a
 * carton QR (every caller falls through to the item-label path). Strict on
 * purpose: a false positive here would swallow real part labels.
 */
export function parseCnBoxQr(raw: string): CnBoxQr | null {
  const fields = raw
    .trim()
    .split(";")
    .map((f) => f.trim());
  // The trailing ";" after "Made In China" leaves an empty final field.
  while (fields.length > 0 && fields[fields.length - 1] === "") fields.pop();
  if (fields.length < 6) return null;
  const [flag, invoiceNo, boxSeqRaw, totalBoxesRaw, itemCountRaw] = fields;
  // Field 1 is a constant "0" on current prints; any integer is accepted so
  // a future version bump does not silently break targeting.
  if (!/^\d+$/.test(flag)) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(invoiceNo)) return null;
  const boxSeq = parsePositiveInt(boxSeqRaw);
  const totalBoxes = parsePositiveInt(totalBoxesRaw);
  const itemCount = parsePositiveInt(itemCountRaw);
  if (boxSeq === null || totalBoxes === null || itemCount === null) return null;
  if (boxSeq > totalBoxes) return null;
  return { invoiceNo, boxSeq, totalBoxes };
}

export interface CnBoxEntry<Line> {
  invoiceNo: string;
  ctnNo: string;
  boxSeq: number;
  totalBoxes: number;
  lines: Line[];
}

/**
 * Every box-targetable box of the task, in QR-numbering order — the manual
 * box picker's data source (spec 2026-12-04-cn-putaway-box-picker-exact-qty-design.md).
 * Same derivation as `resolveCnBox`: items grouped by invoiceNo
 * (first-appearance order), each invoice's distinct numeric ctn_no values
 * sorted numerically, 1-based boxSeq — so the picker's numbering matches the
 * printed carton QRs. Lines without an invoice no or a numeric ctn are not
 * box-targetable and are simply not listed (same ceiling as carton-QR
 * targeting); fully-put-away boxes stay listed so the numbering keeps
 * matching the printed QRs.
 */
export function listCnBoxes<Line extends CnBoxLine>(
  items: readonly Line[],
): CnBoxEntry<Line>[] {
  const invoiceOrder: string[] = [];
  const byInvoice = new Map<string, Line[]>();
  for (const it of items) {
    const invoiceNo = (it.invoiceNo ?? "").trim();
    if (!invoiceNo) continue;
    let list = byInvoice.get(invoiceNo);
    if (!list) {
      list = [];
      byInvoice.set(invoiceNo, list);
      invoiceOrder.push(invoiceNo);
    }
    list.push(it);
  }
  const entries: CnBoxEntry<Line>[] = [];
  for (const invoiceNo of invoiceOrder) {
    const invoiceItems = byInvoice.get(invoiceNo)!;
    const keys = new Set<string>();
    for (const it of invoiceItems) {
      const k = ctnKey(it.ctnNo);
      if (k !== null) keys.add(k);
    }
    const sorted = sortCtnKeys([...keys]);
    for (const [idx, k] of sorted.entries()) {
      entries.push({
        invoiceNo,
        ctnNo: k,
        boxSeq: idx + 1,
        totalBoxes: sorted.length,
        lines: invoiceItems.filter((it) => ctnKey(it.ctnNo) === k),
      });
    }
  }
  return entries;
}

/**
 * Resolve a parsed QR to a concrete box: the invoice's items' distinct ctn
 * values — pure digits sorted numerically first, then alphanumerics — with
 * 1-based index = boxSeq. Lines include fully-put-away
 * rows so a box keeps resolving the same way after partial put-away.
 */
export function resolveCnBox<Line extends CnBoxLine>(
  qr: CnBoxQr,
  items: readonly Line[],
): CnBoxTarget<Line> | { error: CnBoxResolveError } {
  const invoiceItems = items.filter((it) => (it.invoiceNo ?? null) === qr.invoiceNo);
  if (invoiceItems.length === 0) return { error: "wrong_order" };
  const keys = new Set<string>();
  for (const it of invoiceItems) {
    const k = ctnKey(it.ctnNo);
    if (k !== null) keys.add(k);
  }
  if (keys.size === 0) return { error: "no_numeric_ctn" };
  const sorted = sortCtnKeys([...keys]);
  const target = sorted[qr.boxSeq - 1];
  if (target === undefined) return { error: "not_found" };
  return {
    ctnNo: String(target),
    lines: invoiceItems.filter((it) => ctnKey(it.ctnNo) === target),
  };
}
