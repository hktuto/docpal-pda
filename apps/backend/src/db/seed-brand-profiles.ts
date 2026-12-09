// ---------------------------------------------------------------------------
// Built-in brand-level config + QR profiles (spec 2026-12-02-brand-config-qr-
// profiles-design.md): derived by grouping the BVS-restored supplier profiles
// (seed-supplier-profiles.ts) on their `brands` coverage, so the template
// strings keep ONE source of truth and the brand tables seed WITHOUT the
// suppliers sync (qr_code_profiles FKs only brand_config — a fresh warehouse
// gets its QR decode working before suppliers arrive).
//
// Grouping rules:
//   - one brand_config row per distinct parts.brand value across the profiles
//   - barcode_types: the first supplier's value per brand (a disagreement
//     would console.warn — the current data has none)
//   - qr_code_profiles: one row per DISTINCT template string per brand,
//     priority = order of first appearance (SII 70915 and ABLIC 84915 share
//     the SII template but are separate brands; COPAL+NIDEC share one supplier
//     row and become two brand rows with the same COPAL template)
//   - outdated_limit_months: left NULL at brand level — admins set the
//     per-brand limit (HK/SZ: the 8 scan brands at 24, ICHAUS/OKAYA NULL).
//     The per-supplier supplier_profiles.outdated_limit_months is RETIRED:
//     since 2026-12-16 the runtime check reads brand_config only
//     (spec docs/superpowers/specs/2026-12-02-brand-config-qr-profiles-design.md).
// ---------------------------------------------------------------------------

import { sql } from "drizzle-orm";
import type { AppDb } from "../db.js";
import { brandConfig, qrCodeProfiles } from "./schema/index.js";
import { newId } from "./id.js";
import { now } from "./now.js";
import { builtinSupplierProfiles } from "./seed-supplier-profiles.js";

export interface BuiltinBrandConfig {
  brand: string;
  barcodeTypes?: string[];
  remark: string;
}

export interface BuiltinQrProfile {
  brand: string;
  name: string;
  qrTemplate: string;
  qrTemplateConfig?: unknown;
  qrType?: string;
  qtyEncoding?: string;
  dateCodeEncoding?: string;
  priority: number;
  remark: string;
}

const brandGroups = new Map<
  string,
  { barcodeTypes?: string[]; barcodeTypesConflict: boolean; profiles: BuiltinQrProfile[]; seenTemplates: Set<string> }
>();

for (const p of builtinSupplierProfiles) {
  for (const brand of p.brands ?? []) {
    let g = brandGroups.get(brand);
    if (!g) {
      g = { barcodeTypesConflict: false, profiles: [], seenTemplates: new Set() };
      brandGroups.set(brand, g);
    }
    if (p.barcodeTypes) {
      if (g.barcodeTypes === undefined) g.barcodeTypes = p.barcodeTypes;
      else if (JSON.stringify(g.barcodeTypes) !== JSON.stringify(p.barcodeTypes)) g.barcodeTypesConflict = true;
    }
    if (!g.seenTemplates.has(p.qrTemplate)) {
      g.seenTemplates.add(p.qrTemplate);
      g.profiles.push({
        brand,
        name: `${brand}-${p.supplierCode}`,
        qrTemplate: p.qrTemplate,
        qrTemplateConfig: p.qrTemplateConfig,
        qrType: p.qrType,
        qtyEncoding: p.qtyEncoding,
        dateCodeEncoding: p.dateCodeEncoding,
        priority: g.profiles.length + 1,
        remark: p.remark,
      });
    }
  }
}

if (typeof process !== "undefined" && process.env.NODE_ENV !== "test") {
  for (const [brand, g] of brandGroups) {
    if (g.barcodeTypesConflict) {
      console.warn(`[seed-brand-profiles] ${brand}: suppliers disagree on barcode_types — kept the first`);
    }
  }
}

export const builtinBrandConfigs: BuiltinBrandConfig[] = [...brandGroups.entries()].map(([brand, g]) => ({
  brand,
  barcodeTypes: g.barcodeTypes,
  remark: "Derived from the BVS-restored supplier profiles (seed-supplier-profiles.ts).",
}));

export const builtinQrProfiles: BuiltinQrProfile[] = [...brandGroups.values()].flatMap((g) => g.profiles);

/** Seed brand_config + qr_code_profiles (fresh databases only — skipped when
 *  brand_config already has rows, mirroring the warehouse_config guard). */
export async function seedBrandProfiles(db: AppDb): Promise<void> {
  const existing = await db.execute(sql`SELECT id FROM brand_config LIMIT 1`);
  if (Array.from(existing as Iterable<unknown>).length > 0) return;
  const idByBrand = new Map<string, string>();
  await db.insert(brandConfig).values(
    builtinBrandConfigs.map((b) => {
      const id = newId();
      idByBrand.set(b.brand, id);
      return {
        id,
        brand: b.brand,
        barcodeTypes: b.barcodeTypes ?? null,
        remark: b.remark,
        creationDate: now(),
        lastUpdateDate: now(),
      };
    })
  );
  await db.insert(qrCodeProfiles).values(
    builtinQrProfiles.map((p) => ({
      id: newId(),
      brandConfigId: idByBrand.get(p.brand)!,
      name: p.name,
      qrTemplate: p.qrTemplate,
      qrTemplateConfig: p.qrTemplateConfig ?? null,
      qrType: p.qrType ?? null,
      qtyEncoding: p.qtyEncoding ?? null,
      dateCodeEncoding: p.dateCodeEncoding ?? null,
      priority: p.priority,
      active: true,
      creationDate: now(),
      lastUpdateDate: now(),
    }))
  );
}
