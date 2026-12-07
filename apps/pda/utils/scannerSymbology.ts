/**
 * Scanner-symbology helpers for brand-scoped scan gates (ad-hoc put-away,
 * BUG-072).
 *
 * The hardware decoder whitelist (useBrandSymbologyScope) is device-side
 * defense; it deliberately keeps the shelf-code symbologies decodable, so a
 * scan CAN arrive whose symbology the locked brand never expects (e.g. a QR
 * label while the batch is locked to KOA = PDF417-only). This module is the
 * software-side gate: it normalizes the symbology each scan source reports
 * (camera ML Kit format ints, hardware-gun platform strings, AIM code ids)
 * to the xcheng display names used by brand_config/supplier_profiles
 * barcode_types, and decides whether a known symbology violates the locked
 * brand's expected set.
 *
 * Unknown symbology (source reports nothing, or an unmapped name) is NEVER
 * gated — the whitelist itself stays the only constraint in that case, so
 * devices whose firmware reports no symbology keep today's behavior.
 */

/** Canonical xcheng display names keyed by lowercase, punctuation-stripped alias. */
const SYMBOLOGY_ALIASES: Record<string, string> = {
  "qr code": "QR CODE",
  qrcode: "QR CODE",
  qr: "QR CODE",
  pdf417: "PDF417",
  "pdf 417": "PDF417",
  "pdf-417": "PDF417",
  "data matrix": "DATA MATRIX",
  datamatrix: "DATA MATRIX",
  aztec: "AZTEC",
  hanxin: "HANXIN",
  "han xin": "HANXIN",
  "grid matrix": "Grid Matrix",
  code128: "Code128",
  "code 128": "Code128",
  code39: "Code39",
  "code 39": "Code39",
  code93: "Code93",
  "code 93": "Code93",
  code11: "Code11",
  "code 11": "Code11",
  codabar: "Codabar",
  "codablock f": "CODABLOCK F",
  dotcode: "DOTCODE",
  "ean 8": "EAN-8",
  ean8: "EAN-8",
  "ean 13": "EAN-13",
  ean13: "EAN-13",
  "upc a": "UPC-A",
  upca: "UPC-A",
  "upc e": "UPC-E",
  upce: "UPC-E",
  "gs1 128": "GS1-128",
  gs1128: "GS1-128",
  "gs1 databar": "GS1 DATABAR",
  itf25: "ITF25",
  itf: "ITF25",
  "interleaved 2 of 5": "ITF25",
  interleaved2of5: "ITF25",
  i2of5: "ITF25",
  "industrial 25": "INDUSTRIAL 25",
  "matrix 25": "MATRIX 25",
  hk25: "HK25",
  iata25: "IATA25",
  msi: "MSI",
  telepen: "TELEPEN",
  maxicode: "MAXICODE",
  micropdf: "MICROPDF",
  "korea post": "Korea POST",
};

/**
 * AIM Code Identifier prefixes ("]Qm" style) — Honeywell DCS and some
 * firmwares report the symbology as an AIM id. Only unambiguous mappings;
 * the EAN/UPC family (]E…) stays null — too coarse to gate safely.
 */
const AIM_PREFIX_MAP: [string, string][] = [
  ["]Q", "QR CODE"],
  ["]L", "PDF417"],
  ["]d", "DATA MATRIX"],
  ["]z", "AZTEC"],
  ["]C", "Code128"],
  ["]A", "Code39"],
  ["]G", "Code93"],
  ["]F", "Codabar"],
  ["]I", "ITF25"],
  ["]e", "GS1-128"],
];

/**
 * Normalize a raw symbology string reported by a scan source (Honeywell DCS
 * barcode event fields, xcheng/Urovo broadcast extras, AIM code ids) to the
 * xcheng display name used in barcode_types whitelists. Returns null when
 * the value is missing or unmapped — the caller then skips the gate.
 */
export function normalizeSymbologyName(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // AIM Code Identifier ("]Q1", "]L0", "]d2", …).
  if (trimmed.startsWith("]") && trimmed.length >= 2) {
    const prefix = trimmed.slice(0, 2);
    // ]X0 is AIM's "unknown/other" family — not a symbology, no gate.
    if (prefix === "]X") return null;
    for (const [aim, name] of AIM_PREFIX_MAP) {
      if (prefix === aim) return name;
    }
    return null;
  }
  const alias = SYMBOLOGY_ALIASES[trimmed.toLowerCase()];
  return alias ?? null;
}

/**
 * Map an ML Kit barcode format int (serialized as a string, e.g. the
 * `format` field of camera captures from OcrBarcodeProcessor) to the xcheng
 * display name. '4' is QR per the fleet observation documented in
 * useLabelScan.ts (QR_CODE_FORMAT) — ML Kit's documented constant table
 * labels 4 as CODE_93, so a genuine Code 93 camera scan is misread as QR;
 * accepted because the fleet whitelists never reference Code 93 and the
 * existing QR fast path already relies on the same constant. '0' (unknown /
 * OCR-only captures) → null.
 */
export function mlKitFormatToSymbology(format: string | null | undefined): string | null {
  switch (format) {
    case "1": return "Code128";
    case "2": return "Code39";
    case "4": return "QR CODE"; // fleet-observed QR (see header comment)
    case "8": return "Codabar";
    case "16": return "DATA MATRIX";
    case "32": return "EAN-13";
    case "64": return "EAN-8";
    case "128": return "ITF25";
    case "256": return "QR CODE"; // ML Kit documented FORMAT_QR_CODE
    case "512": return "UPC-A";
    case "1024": return "UPC-E";
    case "2048": return "PDF417";
    case "4096": return "AZTEC";
    default: return null;
  }
}

/**
 * The gate decision: should a scan with this (already normalized or raw)
 * symbology be rejected given the locked brand's expected whitelist?
 * - expected null/empty → no gate (brand has no whitelist data).
 * - symbology null/unmapped → no gate (source didn't report it).
 * Otherwise the symbology must be one of the expected names (compared after
 * normalizing both sides so an alias spelling in the data still matches).
 */
export function isUnexpectedSymbology(
  symbology: string | null | undefined,
  expected: readonly string[] | null | undefined
): boolean {
  if (!expected || expected.length === 0) return false;
  const actual = normalizeSymbologyName(symbology);
  if (!actual) return false;
  const allowed = new Set(
    expected
      .map((name) => normalizeSymbologyName(name) ?? name)
      .filter((name): name is string => !!name)
  );
  return !allowed.has(actual);
}
