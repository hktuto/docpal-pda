import { sql } from "drizzle-orm";
import type { AppDb } from "../db.js";
import { queryAll } from "./query.js";

// ---------------------------------------------------------------------------
// Scan support: supplier QR templates for client-side label parsing. The
// receiving scan parses server-side (codecs.ts), but picking / put-away /
// picking/put-away scans validate labels on the client against these templates.
// ---------------------------------------------------------------------------

export interface ScanTemplateRow {
  supplierCode: string;
  qrTemplate: string | null;
  qtyEncoding: string | null;
  dateCodeEncoding: string | null;
  barcodeTypes: string[] | null;
  brands: string[] | null;
  /** "brand" = a qr_code_profiles row (brand-level template, spec
   *  2026-12-02-brand-config-qr-profiles-design.md); absent = supplier row. */
  source?: "brand";
  /** brand-profile row id (qr_code_profiles.id) — supplier rows omit it. */
  profileId?: string;
  /** Per-brand REQUIRED batch fields (spec
   *  2026-12-17-brand-required-fields-design.md) — brand rows only; clients
   *  pre-gate scans (e.g. the picking queue) before commit. */
  requiredFields?: string[] | null;
}

/**
 * Supplier-profile templates (ordered by supplier code) UNION brand-level
 * qr_code_profiles rows (active only, ordered by brand then priority). Brand
 * rows carry an empty supplierCode (never matches a real supplier code, so
 * the decode template loop's supplier priority stays supplier-only) and
 * source:"brand". Profiles without a template (null qr_template) are
 * included — clients filter them out when parsing.
 */
export async function listScanTemplates(db: AppDb): Promise<ScanTemplateRow[]> {
  const supplierRows = await queryAll<ScanTemplateRow>(
    db,
    sql`SELECT sp.supplier_code AS "supplierCode",
               COALESCE(pp.qr_template, sp.qr_template) AS "qrTemplate",
               COALESCE(pp.qty_encoding, sp.qty_encoding) AS "qtyEncoding",
               COALESCE(pp.date_code_encoding, sp.date_code_encoding) AS "dateCodeEncoding",
               sp.barcode_types AS "barcodeTypes", sp.brands
        FROM supplier_profiles sp
        LEFT JOIN qr_code_profiles pp ON pp.id = sp.qr_profile_id
        ORDER BY sp.supplier_code`
  );
  const brandRows = await queryAll<ScanTemplateRow>(
    db,
    sql`SELECT '' AS "supplierCode", p.qr_template AS "qrTemplate", p.qty_encoding AS "qtyEncoding",
               p.date_code_encoding AS "dateCodeEncoding", bc.barcode_types AS "barcodeTypes",
               ARRAY[bc.brand] AS brands, 'brand' AS "source", p.id AS "profileId",
               bc.required_fields AS "requiredFields"
        FROM qr_code_profiles p
        JOIN brand_config bc ON bc.id = p.brand_config_id
        WHERE p.active ORDER BY bc.brand, p.priority, p.name`
  );
  return [...supplierRows, ...brandRows];
}
