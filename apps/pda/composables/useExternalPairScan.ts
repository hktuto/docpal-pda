// External-template pairing state machine (owner decision 2026-12-11): the
// external (customer label) check pairs like the internal one — scan the
// product reel QR first (the part is marked 待配對), then the customer label
// QR; both sides must decode to the same part. The backend engine already
// enforces that pair (label parsed by the rule template + productRaw must
// decode to the target part, 409 product_mismatch otherwise) — this
// composable only drives the PDA scan order:
//
//   no pending product → the scan is tried as a LABEL first (pure budget
//   flow keeps working); a label_unparsable 409 means it is not a label →
//   decode it as the product reel and hold it 待配對.
//   pending product    → the scan is the LABEL; verify(raw, pendingProduct).
//   another product reel while pending (label_unparsable) → re-select it as
//   the pending product.
//   product_mismatch 409 → the label belongs to a different part — toast
//   and KEEP the pending product so the operator can scan the right label.
//
// All side effects are injected (verify / decode / toast / diff / reload) so
// the state machine is unit-testable without the Nuxt runtime.
import { ref, type Ref } from "vue";
import { normalizePartNo } from "~/utils/text";
import { extractVerifyDiff } from "~/utils/labelVerifyDiff";
import type { ExternalVerifyTarget, LabelingVerifyResult } from "~/services/types";

export interface ExternalPairScanDeps {
  /** The order's external qty-budget targets (per-package rows). */
  targets: () => ExternalVerifyTarget[];
  /** POST /labeling/verify-label. */
  verify: (raw: string, productRaw: string | null) => Promise<LabelingVerifyResult>;
  /** POST /scan/decode (+ the OCR fallback): matched + the decoded part key
   *  (normalized), or matched:false. */
  decode: (raw: string, targets: string[]) => Promise<{ matched: boolean; partKey: string | null }>;
  reload: () => Promise<void>;
  toast: (
    kind: "productSet" | "partMismatch" | "productUnknown" | "productAlreadyPaired" | "checkedOne" | "packageDone",
    part?: string
  ) => void;
  /** Structured verify 409 handler (diff overlay / unparsable toast);
   *  returns true when handled. */
  diff: (e: unknown) => boolean;
  /** Generic error toast for anything else. */
  error: (e: unknown) => void;
}

export interface ExternalPairScanState {
  /** The held product-reel raw (待配對). */
  pendingProduct: Ref<string | null>;
  /** Normalized part key of the held product (per-part row highlight). */
  pendingPart: Ref<string | null>;
  scanning: Ref<boolean>;
  onScan: (raw: string) => Promise<void>;
  clearPending: () => void;
}

export function useExternalPairScan(deps: ExternalPairScanDeps): ExternalPairScanState {
  const pendingProduct = ref<string | null>(null);
  const pendingPart = ref<string | null>(null);
  const scanning = ref(false);

  const targetKeys = (): string[] => {
    const set = new Set<string>();
    for (const t of deps.targets()) {
      for (const v of [t.partNo, t.wclItemNo]) {
        const k = normalizePartKeyOf(v);
        if (k) set.add(k);
      }
    }
    return [...set];
  };

  function isProductMismatch(e: unknown): boolean {
    const code = (e as { code?: unknown } | null)?.code;
    if (typeof code === "string") return code === "product_mismatch"; // I18nError
    const body = (e as { body?: { error?: unknown; message?: unknown } } | null)?.body;
    return body?.error === "product_mismatch" || body?.message === "product_mismatch";
  }

  /** The held reel was already paired elsewhere on the order (owner
   *  2026-12-21 product-reel dedup, 409 product_already_paired): toast and
   *  KEEP the pending product (唔清除 pending) so the operator can clear it
   *  manually or scan the right label — same recovery as partMismatch. */
  function isProductAlreadyPaired(e: unknown): boolean {
    const code = (e as { code?: unknown } | null)?.code;
    if (typeof code === "string") return code === "product_already_paired"; // I18nError
    const body = (e as { body?: { error?: unknown; message?: unknown } } | null)?.body;
    return body?.error === "product_already_paired" || body?.message === "product_already_paired";
  }

  function isUnparsable(e: unknown): boolean {
    return extractVerifyDiff(e)?.kind === "unparsable";
  }

  /** Decode the scan as this order's product reel; on success hold it
   *  待配對. A decode that lands on a part NOT on this order is the same
   *  錯 part signal as the server-side product_mismatch. */
  async function holdPendingFromProduct(raw: string): Promise<void> {
    try {
      const decoded = await deps.decode(raw, targetKeys());
      if (decoded.matched && decoded.partKey && targetKeys().includes(decoded.partKey)) {
        pendingProduct.value = raw;
        pendingPart.value = decoded.partKey;
        deps.toast("productSet", decoded.partKey);
        return;
      }
      if (decoded.matched) {
        deps.toast("partMismatch");
        return;
      }
    } catch {
      // Decode/network errors → fall through to the unknown-scan toast.
    }
    deps.toast("productUnknown");
  }

  async function applyPair(raw: string, productRaw: string | null): Promise<void> {
    const r = await deps.verify(raw, productRaw);
    pendingProduct.value = null;
    pendingPart.value = null;
    deps.toast(r.packageVerified ? "packageDone" : "checkedOne");
    await deps.reload();
  }

  function handlePairError(e: unknown): void {
    if (isProductMismatch(e)) {
      deps.toast("partMismatch"); // keep the pending product — scan the matching label
      return;
    }
    if (isProductAlreadyPaired(e)) {
      deps.toast("productAlreadyPaired"); // keep the pending product — 唔清除 pending
      return;
    }
    if (!deps.diff(e)) deps.error(e);
  }

  async function onScan(raw: string): Promise<void> {
    if (scanning.value) return;
    scanning.value = true;
    try {
      if (!pendingProduct.value) {
        try {
          await applyPair(raw, null);
          return;
        } catch (e) {
          if (!isUnparsable(e)) {
            handlePairError(e);
            return;
          }
        }
        await holdPendingFromProduct(raw);
        return;
      }
      try {
        await applyPair(raw, pendingProduct.value);
      } catch (e) {
        if (isUnparsable(e)) {
          await holdPendingFromProduct(raw); // probably the next product reel
        } else {
          handlePairError(e);
        }
      }
    } finally {
      scanning.value = false;
    }
  }

  function clearPending(): void {
    pendingProduct.value = null;
    pendingPart.value = null;
  }

  return { pendingProduct, pendingPart, scanning, onScan, clearPending };
}

/** Normalized part key for target matching — null-safe normalizePartNo
 *  (mirrors the backend's part-key comparisons). */
function normalizePartKeyOf(value: string | null | undefined): string {
  return value == null ? "" : normalizePartNo(value);
}
