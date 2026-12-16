import { ref } from "vue";
import { ApiError } from "~/services/apiClient";
import {
  captureLabel,
  captureRawLabelValue,
  useLabelScan,
} from "~/composables/useLabelScan";
import { useErrorMessage } from "~/composables/errorMessage";
import { useWarehouse } from "~/composables/useWarehouse";
import { useToast } from "~/composables/useToast";
import { useDrawnoFallback } from "~/composables/useDrawnoFallback";
import { I18nError } from "~/composables/i18nError";
import { extractMultiItemRows } from "~/utils/parseOcrScan";
import { playScanError, playScanSuccess } from "~/utils/scanBeep";
import type {
  ReceivingScanCandidate,
  ReceivingScanInput,
} from "~/services/types";

export interface ReceivingScanReview {
  message: "no_match" | "multiple_matches";
  candidates: ReceivingScanCandidate[];
  /** Best-effort qty parsed client-side from the raw label (may be null). */
  initialQty: number | null;
}

/** One editable item row in the multi-item scan review table. */
export interface MultiScanRow {
  partNo: string;
  qty: number | null;
}

export interface MultiApplyResult {
  partNo: string;
  ok: boolean;
  message?: string;
}

export type ReceivingScanOutcome =
  | { status: "applied" }
  | { status: "review" }
  | { status: "cancelled" }
  /** drawno_not_found 409 — the fallback mode activated (banner + prompt
   *  up); the next scan is the reel's parts-name barcode. */
  | { status: "fallback" }
  /** missing_required_fields 409 (spec 2026-12-17-brand-required-fields) —
   *  the page opens the supplement dialog and re-submits with the values. */
  | { status: "missing"; missing: string[]; parsed: Record<string, string | null> }
  | { status: "error"; message: string };

export interface UseReceivingScanOptions {
  onApplied?: () => void | Promise<void>;
  /**
   * The order's invoice items, used to detect a multi-item label client-side
   * before posting to the server (a raw OCR text scan with no QR-template
   * match would otherwise fail with a plain 400 qty error).
   */
  scanItems?: () => ReceivingScanCandidate[];
}

/**
 * Receiving-order scan flow against POST /receiving-orders/:id/scan: the
 * server parses/matches the raw label. A 409 {message, candidates} opens the
 * review modal; picking a candidate resends the scan with explicit
 * {partNo, qty} (the raw is kept so server-side serial dedup still works).
 * A raw label that parses into 2+ item rows opens the multi-item table UI
 * instead (applied row-by-row via applyRows).
 */
export function useReceivingScan(options: UseReceivingScanOptions = {}) {
  const warehouse = useWarehouse();
  const errorMessage = useErrorMessage();
  const { parseRawValue } = useLabelScan();
  const { t, te } = useI18n();
  const { showToast } = useToast();

  /** Translate a server snake_code message when an errors.* key exists. */
  function serverErrorMessage(err: unknown): string {
    if (err instanceof ApiError && te(`errors.${err.message}`)) {
      return t(`errors.${err.message}`);
    }
    return errorMessage(err);
  }

  const scanning = ref(false);
  const applying = ref(false);
  const review = ref<ReceivingScanReview | null>(null);
  const reviewOpen = ref(false);
  /** Multi-item label review (table UI): rows parsed from one raw capture. */
  const multiReview = ref<{
    rows: MultiScanRow[];
    candidates: ReceivingScanCandidate[];
  } | null>(null);
  const multiOpen = ref(false);

  // NCC drawno fallback (owner 2026-12-14, ad-hoc put-away / picking
  // unified parity): the server hard-fails a drawing-code label with 409
  // drawno_not_found — the fallback prompts for the reel's parts-name
  // barcode, learns it via POST /scan/drawno-learn (targets scope the
  // learning to this order's parts), then the ORIGINAL label replays
  // through the normal scan flow. drawnoPrompt is a separate state from
  // reviewOpen/multiOpen (owner 2026-12-16 rule): it never blocks the
  // scanner — the next scan dismisses it and runs the learning.
  const drawnoFallback = useDrawnoFallback(warehouse, () =>
    (options.scanItems?.() ?? []).flatMap((i) =>
      [i.partNo, i.wclItemNo].filter((v): v is string => !!v)
    )
  );
  const drawnoPrompt = ref<{ raw: string; reason: string } | null>(null);

  let lastOrderId = "";
  let lastRaw: string | undefined;
  let lastSupplierCode: string | undefined;
  /** The failed missing-fields attempt's input — re-submitted with the
   *  dialog values on confirm (raw preserved for server-side dedup). */
  let lastInput: ReceivingScanInput | undefined;

  function isMatchConflict(
    e: unknown
  ): e is ApiError & { body: { message: "no_match" | "multiple_matches"; candidates: unknown[] } } {
    if (!(e instanceof ApiError) || e.status !== 409 || !e.body) return false;
    const message = e.body.message;
    return (
      (message === "no_match" || message === "multiple_matches") &&
      Array.isArray(e.body.candidates)
    );
  }

  /** Structured 409 drawno_not_found (server-side NCC drawing-code scan,
   *  2026-12-14 owner decision): body {message, drawingNo} — no candidates,
   *  so the generic no_match review modal must NOT open; the PDA turns the
   *  scan into the parts-name fallback prompt instead. */
  function isDrawnoNotFound(e: unknown): e is ApiError & { body: { message: "drawno_not_found"; drawingNo?: string } } {
    return e instanceof ApiError && e.status === 409 && e.body?.message === "drawno_not_found";
  }

  /** Structured 409 missing_required_fields (spec
   *  2026-12-17-brand-required-fields): body {message, requiredFields,
   *  parsed} — the page opens the supplement dialog with the parsed prefill
   *  and re-submits the SAME input plus the filled values. */
  function isMissingRequiredFields(
    e: unknown
  ): e is ApiError & { body: { message: "missing_required_fields"; requiredFields: unknown } } {
    return (
      e instanceof ApiError &&
      e.status === 409 &&
      e.body?.message === "missing_required_fields" &&
      Array.isArray(e.body.requiredFields)
    );
  }

  async function submit(
    orderId: string,
    input: ReceivingScanInput,
    supplierCode?: string
  ): Promise<ReceivingScanOutcome> {
    // Multi-item label pre-check: a raw capture whose lines match 2+ of the
    // order's items opens the table UI without a server round-trip.
    if (input.raw && !input.partNo) {
      const items = options.scanItems?.() ?? [];
      if (items.length >= 2) {
        const rows = extractMultiItemRows(
          input.raw,
          items.map((i) => i.partNo)
        );
        if (rows.length >= 2) {
          lastOrderId = orderId;
          multiReview.value = {
            rows: rows.map((r) => ({ partNo: r.partNo, qty: r.qty ?? null })),
            candidates: items,
          };
          multiOpen.value = true;
          return { status: "review" };
        }
      }
    }
    try {
      await warehouse.scanReceiving(orderId, input);
      await options.onApplied?.();
      return { status: "applied" };
    } catch (e) {
      // NCC drawno fallback: a raw label whose drawing code has no
      // wcl_part_drawno row 409s drawno_not_found (no candidates) —
      // activate the fallback instead of the review modal / error toast.
      if (input.raw && isDrawnoNotFound(e)) {
        const started = drawnoFallback.start(
          new I18nError("drawno_not_found", { drawingNo: e.body.drawingNo ?? "" }),
          input.raw
        );
        if (started) {
          lastOrderId = orderId;
          if (input.raw) lastRaw = input.raw;
          lastSupplierCode = supplierCode;
          drawnoPrompt.value = {
            raw: input.raw.trim(),
            reason: t("picking.scanSession.drawnoFallbackPrompt", {
              drawingNo: drawnoFallback.fallback.value?.drawingNo ?? "",
            }),
          };
          return { status: "fallback" };
        }
      }
      if (isMatchConflict(e)) {
        const candidates = e.body.candidates as ReceivingScanCandidate[];
        // A label whose items table lists several parts parses into 2+ rows:
        // open the multi-item table UI instead of the single-candidate modal.
        if (input.raw) {
          const rows = extractMultiItemRows(
            input.raw,
            candidates.map((c) => c.partNo)
          );
          if (rows.length >= 2) {
            lastOrderId = orderId;
            multiReview.value = {
              rows: rows.map((r) => ({ partNo: r.partNo, qty: r.qty ?? null })),
              candidates,
            };
            multiOpen.value = true;
            return { status: "review" };
          }
        }
        let initialQty = input.qty ?? null;
        if (initialQty === null && input.raw) {
          try {
            const parsed = await parseRawValue(input.raw, supplierCode);
            initialQty =
              typeof parsed.parsed.qty === "number" ? parsed.parsed.qty : null;
          } catch {
            // best-effort prefill only — the modal lets the user type the qty
          }
        }
        lastOrderId = orderId;
        if (input.raw) lastRaw = input.raw;
        lastSupplierCode = supplierCode;
        review.value = {
          message: e.body.message,
          candidates,
          initialQty,
        };
        reviewOpen.value = true;
        return { status: "review" };
      }
      // Missing required batch fields (spec 2026-12-17-brand-required-fields):
      // snapshot the input so the dialog confirm re-submits the SAME scan
      // plus the supplemented values.
      if (isMissingRequiredFields(e)) {
        lastOrderId = orderId;
        lastInput = { ...input };
        return {
          status: "missing",
          missing: e.body.requiredFields as string[],
          parsed: ((e.body as Record<string, unknown>).parsed ?? {}) as Record<string, string | null>,
        };
      }
      return { status: "error", message: errorMessage(e) };
    }
  }

  /** Camera / manual-prompt capture, then submit the raw label. */
  async function scan(
    orderId: string,
    supplierCode?: string
  ): Promise<ReceivingScanOutcome> {
    scanning.value = true;
    try {
      const capture = await captureLabel();
      if (!capture) return { status: "cancelled" };
      const result = await submit(orderId, { raw: captureRawLabelValue(capture) }, supplierCode);
      if (result.status === "error") playScanError();
      else if (result.status !== "fallback") playScanSuccess();
      return result;
    } catch (e) {
      playScanError();
      return { status: "error", message: errorMessage(e) };
    } finally {
      scanning.value = false;
    }
  }

  /** Hardware / wedge scan entry point: submit an already-captured raw value. */
  async function submitRaw(
    orderId: string,
    raw: string,
    supplierCode?: string
  ): Promise<ReceivingScanOutcome> {
    scanning.value = true;
    try {
      return await submit(orderId, { raw }, supplierCode);
    } finally {
      scanning.value = false;
    }
  }

  /** Parts-name scan while the NCC drawno fallback is active (gun + camera
   *  share it): learn the drawing-code association; on success replay the
   *  ORIGINAL label through the normal scan flow; on failure keep the
   *  fallback active and surface the server reason in the prompt (same
   *  dialog, updated reason — it stays up for the next scan). Returns
   *  true when the learning succeeded (the caller buzzes only failures). */
  async function submitFallbackScan(orderId: string, rawValue: string): Promise<boolean> {
    drawnoPrompt.value = null;
    const drawingNo = drawnoFallback.fallback.value?.drawingNo ?? "";
    try {
      const outcome = await drawnoFallback.scanPartName(rawValue);
      if (!outcome.ok || !outcome.replay) {
        drawnoPrompt.value = {
          raw: rawValue.trim(),
          reason: t(`errors.${outcome.message ?? "part_not_found"}`),
        };
        return false;
      }
      showToast(t("picking.scanSession.drawnoLearned", { drawingNo }));
      const result = await submitRaw(orderId, outcome.replay, lastSupplierCode);
      if (result.status === "error") {
        showToast(result.message);
        return false;
      }
      return result.status === "applied";
    } catch (e) {
      // Network / request failure: the fallback stays active, report like
      // any other failed request.
      drawnoPrompt.value = { raw: rawValue.trim(), reason: errorMessage(e) };
      return false;
    }
  }

  /** Banner ✕ exit: cancel the fallback mode AND close the prompt dialog
   *  if it is still up (otherwise the dialog would linger with no banner). */
  function cancelFallback(): void {
    drawnoFallback.cancel();
    drawnoPrompt.value = null;
  }

  /** Review-modal pick: resend with the candidate's part number + chosen qty. */
  /** Dialog cancel / a page-driven path (manual entry bypasses submit):
   *  set the re-submit context explicitly before opening the dialog. */
  function setMissingContext(input: ReceivingScanInput): void {
    lastInput = { ...input };
  }

  /** Required-fields dialog confirm: re-submit the failed input plus the
   *  supplemented batch values. Returns the same outcome shape so the page
   *  can surface a follow-up error; success closes the page's dialog. */
  async function resubmitWithFields(
    values: { dateCode: string; coo: string; cow: string; lotCode: string }
  ): Promise<ReceivingScanOutcome> {
    if (!lastOrderId || !lastInput) return { status: "error", message: "missing scan context" };
    applying.value = true;
    try {
      const result = await submit(lastOrderId, {
        ...lastInput,
        dateCode: values.dateCode || undefined,
        coo: values.coo || undefined,
        cow: values.cow || undefined,
        lotCode: values.lotCode || undefined,
      }, lastSupplierCode);
      return result;
    } finally {
      applying.value = false;
    }
  }

  async function pickCandidate(
    candidate: ReceivingScanCandidate,
    qty: number
  ): Promise<ReceivingScanOutcome> {
    applying.value = true;
    try {
      const result = await submit(
        lastOrderId,
        { raw: lastRaw, partNo: candidate.partNo, qty },
        lastSupplierCode
      );
      if (result.status === "applied") {
        reviewOpen.value = false;
        review.value = null;
      }
      return result;
    } finally {
      applying.value = false;
    }
  }

  /**
   * Multi-item apply: send one explicit {partNo, qty} scan per row,
   * sequentially so the per-row guards (qty cap, duplicate part) report
   * cleanly. `raw` is intentionally not resent — a label serial would trip
   * the dedup check on the second row. Rows that already succeeded should be
   * filtered out by the caller before retrying.
   */
  async function applyRows(rows: MultiScanRow[]): Promise<MultiApplyResult[]> {
    applying.value = true;
    const results: MultiApplyResult[] = [];
    try {
      for (const row of rows) {
        try {
          await warehouse.scanReceiving(lastOrderId, {
            partNo: row.partNo,
            qty: row.qty ?? undefined,
          });
          results.push({ partNo: row.partNo, ok: true });
        } catch (err) {
          results.push({ partNo: row.partNo, ok: false, message: serverErrorMessage(err) });
        }
      }
      if (results.some((r) => r.ok)) {
        await options.onApplied?.();
      }
      return results;
    } finally {
      applying.value = false;
    }
  }

  function closeMulti() {
    multiOpen.value = false;
    multiReview.value = null;
  }

  return {
    scanning,
    applying,
    review,
    reviewOpen,
    multiReview,
    multiOpen,
    scan,
    submitRaw,
    pickCandidate,
    applyRows,
    closeMulti,
    drawnoFallback,
    drawnoPrompt,
    submitFallbackScan,
    cancelFallback,
    resubmitWithFields,
    setMissingContext,
  };
}
