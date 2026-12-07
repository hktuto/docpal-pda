// ---------------------------------------------------------------------------
// Built-in supplier QR label templates restored from the retired BVS system
// (BVSDB.dbo.RegPattern, Site_Code='WHHK', 2026-08-13 backup). Same content
// as scripts/sql/restore-supplier-profiles-whhk.sql — keep the two in sync
// (new_seed/check-seed-templates.mjs verifies the regexes are byte-identical).
// Verified against real BVSDB ScannedItem raws by new_seed/test-qr-templates.mjs.
//
// supplierCode is the ORACLE supplier code used on receiving_orders (the
// qr_template join goes receiving_orders.supplier_code -> suppliers.code ->
// supplier_profiles.supplier_code), NOT the text brand code on parts.
//
// barcodeTypes = PDA hardware-scanner symbology whitelist (xcheng display
// names, spec docs/superpowers/specs/2026-09-04-supplier-barcode-type-whitelist-design.md).
// undefined = no restriction. COPAL is left unrestricted (label symbology
// unconfirmed).
// ---------------------------------------------------------------------------

export interface BuiltinSupplierProfile {
  supplierCode: string;
  qrTemplate: string;
  qrType?: string;
  qtyEncoding?: string;
  /** Structured editor config for the template — carried to the brand-level
   *  qr_code_profiles row by the 2026-12 seed regrouping (the supplier-level
   *  QR columns are no longer seeded). */
  qrTemplateConfig?: unknown;
  /** dateCode/lotCode decoding rule, e.g. 'koa_month_counter' / 'ncc_lot_ymmdd'. */
  dateCodeEncoding?: string;
  barcodeTypes?: string[];
  /** parts.brand values this supplier covers — brand-scoped template lookup. */
  brands?: string[];
  remark: string;
}

// KOA: colon-delimited PDF417 reel label, e.g.
//   :SR732ERTTDR200F::153:K:19077387:S002:KOA/SR732ERTTDR200F:13FSJ564:01
//   :RK73H1ETTP1001F::54:X:1114T232:S606:KOA+RK73H1ETTP 1001F::::
//   :RK73H1ETTP1001F::54:X::S606:KOA+RK73H1ETTP 1001F          (no lot code)
// Segment 5 is the lot code (optional — some labels leave it empty):
// leading digits' first 4 = month counter + week, decoded by
// dateCodeEncoding 'koa_month_counter' ("1625H713" → WWYY "2626";
// counter 17 = 2026-07, increments monthly). The raw value is preserved as
// lotCode. Segment 7 is the WCL item no (newer reels; older reels carry a
// "KOA+<mpn>" marking there instead — itemId stays the match key for those).
// Trailing segments and an optional trailing delimiter are ignored.
// Segment 6 (serialNo) is captured for the duplicate-scan check but is NOT
// globally unique per label: one delivery reuses values across parts
// (observed 2026-10-21: 133J and 563J reels both "S603"), so the put-away/
// receiving serial dedup is scoped to (order, part), not the whole order.
const KOA_TEMPLATE = String.raw`^:(?<itemId>[^:]+):(?<subId>[^:]*):(?<qty>[^:]+):(?<ignore1>[^:]+):(?<lotCode>[^:]*):(?<serialNo>[^:]+):(?<wclItemNo>[^:]+)(?::[^:]*)*:?$`;

// NCC (Chemi-Con): fixed-width ITF reel barcode, all digits.
//   28-char: itemId(6) lot(13) qty(5) serial(4)
//   32-char (NCC_KTD): itemId(10) flag(3) lot(7) pack(2) qty(6) serial(4)
// The 13-digit lot starts with YMMDD (60309 = 2026-03-09), decoded by
// dateCodeEncoding 'ncc_lot_ymmdd', and is returned as 60309-0128010-26.
// itemId is the numeric NCC drawing code, NOT the MPN — the barcode carries no
// MPN; the old system mapped code -> MPN via dbo.RegItem (no equivalent here).
const NCC_TEMPLATE = String.raw`^(?=.{28}$|.{32}$)(?<itemId>\d{6}(?=.{22}$)|\d{10}(?=.{22}$))(?:(?<=^.{10})\d{3})?(?<lotCode>\d{13}(?=.{9}$)|\d{7}(?=.{12}$))(?:\d{2}(?=.{10}$))?(?<qty>\d{5,6})(?<serialNo>\d{4})$`;

// COPAL: fixed-width 111-char reel label, e.g.
//   234101510021                CJS-1200TB1                             2000  2071  C6E      605220557MMJ805615383C
//   202821003211                FT-63 ES      10    2K   ohm(202)        1000  2142  C6J      609090084RR8J05741448C
// The model may be followed by an optional short numeric spec token (03/01/10
// — turns/positions, not part of the part no) and/or the resistance spec
// "\d+K ohm(resCode)" — "ohm" prints lowercase on newer reels and the
// resistance can be 3 digits (100K). Sub-kiloohm trimmers print without the
// K ("500 ohm(52)", "100 ohm(101)" — ST-32ETA 52 / ST-4ETB 101 reels,
// 2026-12-03), so the K itself is optional. For OHM-spec trimmer parts the resCode
// (104 of SM-3TW 104) is appended to the itemId by the parser so the scan
// matches parts.part_no, which stores the resistance code.
// The serial field leads with a 5-digit YMMDD date code (61013 = 2026-10-13)
// — captured as the lotCode group and decoded to WWYY by the 'ymmdd'
// dateCodeEncoding (same 1-digit-year rule as the NCC lot prefix).
// The model may print parentheses (CHS-04TB(34), DP1120Z(COLORCAP) — 22
// COPAL/NIDEC names in the parts master; 2026-11-06 BUG-040 widened the
// itemId class for it, re-validated vs the same 54 real raws: no field changes).
const COPAL_TEMPLATE = String.raw`^\d{12}\s+(?<itemId>[A-Z0-9][A-Z0-9 ./()-]*?)(?:\s{2,}\d{1,2})?(?:\s{2,}\d+[Kk]?\s+[Oo][Hh][Mm]\((?<resCode>\d+)\))?\s+(?<qty>\d+)\s+\d+\s+\S+\s+(?<serialNo>(?<lotCode>\d{5})?\S*).*$`;

// SII/ABLIC: $-delimited reel QR, e.g.
//   1$S-5743NBH1A-M3T4U$3000$VM3F6XA1761-0367$S-5743NBH1A-M3T4U$202607$67352039027
// fields: 1 $ MPN $ qty $ lot $ MPN-repeat $ yyyymm $ serial.
// The label prints no WCL item no — the single-brand `brands` list drives the
// "<brand>/<mpn>" wclItemNo derivation at parse time (spec
// docs/superpowers/specs/2026-10-27-scan-single-brand-wcl-item-no-derivation-design.md).
// dateCodeEncoding 'yyyymm_midmonth': the YYYYMM month is anchored on the
// 15th and decoded to the week date code ("202607" → 2026-07-15 → WWYY
// "2926").
const SII_TEMPLATE = String.raw`^1\$[^$]+\$(?<qty>\d+)\$(?<lotCode>[^$]+)\$(?<itemId>[^$]+)\$(?<dateCode>\d{6})\$(?<serialNo>[^$]+?)\s*$`;

// TE Connectivity: MH10.8.2 DataMatrix (GS=\x1d, RS=\x1e, EOT=\x04):
//   [)>RS06 GS LT... GS PN1903415-1 GS RVG GS QT1584 GS PO... GS BT... GS BX3 GS DC26055 RS EOT
// Separators accept GS, NBSP (\xA0), or plain space: some decoder/display
// pipelines sanitize the GS control char into a non-breaking space (and may
// drop the RS after "[)>"), e.g. "[)>06\xA0LT3SILJP00C4QSKH\xA0PN5172070-1\xA0...",
// and at least one TE COO variant prints the Data Matrix space-separated with
// no RS/EOT at all (2026-11-03: "[)>06 LT3SILJP00C651FT PN5172070-1 RVA
// QT720 PO2736213161 BT0 BX1 DC26385"). Space is safe as a separator despite
// lot codes containing real spaces ("20026 1F"): the field order is fixed, so
// greedy groups backtrack to the correct " <MARKER>" boundary. The trailer
// (RS/EOT) is optional.
const TE_TEMPLATE = String.raw`^\[\)>[\x1d\x1e\xA0 ]?06[\x1d\xA0 ]LT(?<serialNo>[^\x1d\xA0\x1e\x04]+)[\x1d\xA0 ]PN(?<itemId>[^\x1d\xA0\x1e\x04]+)[\x1d\xA0 ]RV[^\x1d\xA0]*[\x1d\xA0 ]QT(?<qty>\d+)[\x1d\xA0 ]PO[^\x1d\xA0]*[\x1d\xA0 ]BT(?<lotCode>[^\x1d\xA0\x1e\x04]*)[\x1d\xA0 ]BX[^\x1d\xA0]*[\x1d\xA0 ]DC(?<dateCode>[^\x1d\xA0\x1e\x04]+)[\x1e\x04]*$`; // 2026-12-02: BX value may be empty (observed "…BT2026072701 GS BX GS DC26312…")

// NDK: MH10.8.2 QR, e.g.
//   [)>RS06 GS PWEL-EXS00A-CS16279 GS 1TL5101564 GS Q9000 GS 1PEXS00A-CS16279 RS EOT
const NDK_TEMPLATE = String.raw`^\[\)>\x1e06\x1dP(?<custPn>[^\x1d\x1e\x04]+)\x1d1T(?<serialNo>[^\x1d\x1e\x04]+)\x1dQ(?<qty>\d+)\x1d1P(?<itemId>[^\x1d\x1e\x04]+)[\x1e\x04]*$`;

// iC-Haus: JSON "Versandetikett" QR, e.g.
//   {"type":"Versandetikett","version":"1","AC":"IRZ4248_6","VI":"<keine>","DC":"2337","Q":"10",
//    "ID":"50788","VID":"1","C":"WELTM","CANR":"ICHAUS/IC-RZ4248 OQFN38-7X5",
//    "IANR":"iC-RZ4248 oQFN38-7x5","CONR":"339084940.3","COO":"DE","LTS":"20260929-4"}
// Lookahead groups so JSON key order doesn't matter. IANR is the bare MPN
// (= parts.part_no, case/space-insensitive) and stays the itemId match key;
// CANR is the "ICHAUS/<mpn>" form (= parts.wcl_item_no). DC is a YYWW date
// code (decoded to WWYY via the 'yyww' dateCodeEncoding), Q the qty, AC the
// lot code, LTS the per-item unique serial (duplicate-scan check), COO the
// country of origin.
// OKAYA: `!`-delimited reel QR, two observed variants (2026-12-07, owner
// samples — NOT in the BVS RegPattern backup):
//   T6M-0971{RA-362M-V7-Y!3600
//   C26X30-4476{02LE334MXXT[LE334-MX      XT!4000^2026/12/1+0967058
// Left of `{` = lot code. Right of `{` = the part no without spaces — but on
// the second variant that segment carries a leading "02" and drops the hyphen
// ("02LE334MXXT") while the PRINTED part no follows after the `[` marker with
// run-of-space padding ("LE334-MX      XT"). The `[`-marked printed form is
// the part identity (normalizePartNo collapses its internal spaces, matching
// space-bearing parts.part_no values); the compact `{`-right segment is only
// the identity when no `[` segment exists (variant 1). `!` = qty (plain
// integer). The optional `^` tail = a slashed calendar date "YYYY/M/D" plus an
// optional `+` serial ("2026/12/1+0967058"), decoded by dateCodeEncoding
// 'ymd_slash' to the week date code ("2026/12/1" = 2026-12-01 → WWYY "4926").
// Spec: docs/superpowers/specs/2026-12-07-okaya-qr-decode-design.md.
const OKAYA_TEMPLATE = String.raw`^(?<lotCode>[^{]+)\{(?:[^!\[]+\[)?(?<itemId>[^!\^]+?)!(?<qty>\d+)(?:\^(?<dateCode>\d{4}/\d{1,2}/\d{1,2})(?:\+(?<serialNo>\S+))?)?$`;

const ICHAUS_TEMPLATE = String.raw`^\{(?=.*"CANR"\s*:\s*"(?<wclItemNo>[^"]+)")(?=.*"IANR"\s*:\s*"(?<itemId>[^"]+)")(?=.*"Q"\s*:\s*"(?<qty>\d+)")(?=.*"DC"\s*:\s*"(?<dateCode>\d{4})")(?=.*"COO"\s*:\s*"(?<coo>[^"]+)")(?=.*"LTS"\s*:\s*"(?<serialNo>[^"]+)")(?=.*"AC"\s*:\s*"(?<lotCode>[^"]+)").*\}$`;

export const builtinSupplierProfiles: BuiltinSupplierProfile[] = [
  {
    supplierCode: "32", // KOA ELECTRONICS (HK) LTD
    qrTemplate: KOA_TEMPLATE,
    qrTemplateConfig: {
      version: 1,
      mode: "delimited",
      delimiter: ":",
      fields: [
        { role: "ignore" },
        { role: "itemId" },
        { role: "ignore" },
        { role: "qty" },
        { role: "ignore" },
        { role: "lotCode" },
        { role: "serialNo" },
        { role: "wclItemNo" },
      ],
    },
    qrType: "pdf417",
    qtyEncoding: "koa_zeros",
    dateCodeEncoding: "koa_month_counter",
    barcodeTypes: ["PDF417"],
    brands: ["KOA"],
    remark:
      "Restored from BVSDB RegPattern Id=161 (WHHK), 2026-08-13 backup; folds Id=192 KOA_NOLOTNO / Id=193 KOA_NOTKEY. Segment 5 re-mapped lotCode → dateCode 2026-10 (month counter + week, 'koa_month_counter'). Verified vs 96 real ScannedItem raws.",
  },
  {
    supplierCode: "20", // iC HAUS GMBH INTEGRIERTE SCHALTKREISE
    qrTemplate: ICHAUS_TEMPLATE,
    qrType: "datamatrix",
    dateCodeEncoding: "yyww",
    barcodeTypes: ["DATA MATRIX"],
    brands: ["ICHAUS"],
    remark:
      "Created 2026-10 from an iC-Haus Versandetikett JSON Data Matrix sample. itemId = IANR (bare MPN = parts.part_no), wclItemNo = CANR (ICHAUS/<mpn> = parts.wcl_item_no), DC = YYWW date code (decoded to WWYY via 'yyww' encoding), Q = qty, AC = lot code, LTS = per-item unique serial (put-away duplicate check), COO = country of origin.",
  },
  {
    supplierCode: "23", // HONGKONG CHEMI-CON LTD (NCC)
    qrTemplate: NCC_TEMPLATE,
    qrType: "itf",
    dateCodeEncoding: "ncc_lot_ymmdd",
    barcodeTypes: ["ITF25"],
    brands: ["NCC"],
    remark:
      "Restored from BVSDB RegPattern Id=165 (WHHK), 2026-08-13 backup; folds Id=167 NCC+KOA and Id=195 NCC_KTD (32-char). Corrected 2026-10-27: fixed 28/32-char boundary backtracking; 28-char layout is drawing(6) + lot(13) + qty(5) + serial(4); lot prefix YMMDD derives the ISO week date code and the lot renders in 5-7-2 groups. itemId is the NCC numeric drawing code, not the MPN.",
  },
  {
    supplierCode: "19915", // NIDEC(H.K.)CO.,LIMITED (COPAL)
    qrTemplate: COPAL_TEMPLATE,
    dateCodeEncoding: "ymmdd",
    brands: ["COPAL", "NIDEC"],
    remark:
      "Restored from BVSDB RegPattern Id=156 (WHHK), 2026-08-13 backup. Fixed-width reel label; the old .NET conditional regex (?(.+ohm.+)...|...) was adapted to an optional OHM group (JS has no conditionals). Updated 2026-10-28: tolerate lowercase 'ohm', 3-digit resistances (100K), and the optional numeric spec token after the model; the resCode group is appended to the itemId by parseQrRaw so OHM-spec parts match parts.part_no (e.g. 'SM-3 TW' + 104 → SM-3TW 104); the serial's 5-digit YMMDD prefix is captured as lotCode and decoded to WWYY by date_code_encoding 'ymmdd'. Verified vs 54 real ScannedItem raws + 3 new-layout reel scans.",
  },
  {
    supplierCode: "70915", // SII SEMICONDUCTOR HONG KONG LIMITED
    qrTemplate: SII_TEMPLATE,
    qrType: "qr",
    dateCodeEncoding: "yyyymm_midmonth",
    barcodeTypes: ["QR CODE"],
    brands: ["SII"],
    remark:
      "Restored from BVSDB RegPattern Id=173 (WHHK), 2026-08-13 backup. SII renamed ABLIC — same template also attached to supplier 84915. Verified vs 114 real ScannedItem raws.",
  },
  {
    supplierCode: "84915", // ABLIC HONG KONG LTD.
    qrTemplate: SII_TEMPLATE,
    qrType: "qr",
    dateCodeEncoding: "yyyymm_midmonth",
    barcodeTypes: ["QR CODE"],
    brands: ["ABLIC"],
    remark:
      "Restored from BVSDB RegPattern Id=173 (WHHK), 2026-08-13 backup — same template as supplier 70915 (SII renamed ABLIC). Verified vs 114 real ScannedItem raws.",
  },
  {
    supplierCode: "15915", // TE CONNECTIVITY HK LIMITED
    qrTemplate: TE_TEMPLATE,
    qrType: "datamatrix",
    dateCodeEncoding: "yywwd",
    barcodeTypes: ["DATA MATRIX"],
    brands: ["TE"],
    remark:
      "Restored from BVSDB RegPattern Id=194 (WHHK), 2026-08-13 backup. Photo-verified only (no BVSDB scans). Parts master stores the PN wrapped as AMP(<pn>) (legacy TE-AMP(<pn>)) while labels carry the bare PN — normalizePartNo unwraps the wrapper so scans match (2026-10-16). DC is a 5-digit YYWWD date code (day digit dropped, decoded to WWYY via 'yywwd', 2026-11-03). Separators accept GS, NBSP, or plain space — a COO variant prints the Data Matrix space-separated with no RS/EOT (2026-11-03).",
  },
  {
    supplierCode: "47", // OKAYA HONG KONG TRADING LIMITED
    qrTemplate: OKAYA_TEMPLATE,
    qrType: "qrcode",
    dateCodeEncoding: "ymd_slash",
    barcodeTypes: ["QR CODE"],
    brands: ["OKAYA"],
    remark:
      "Created 2026-12 from two owner-provided reel-QR samples (not in the BVS RegPattern backup). lot = left of '{'; the '[...]' printed (space-padded) part no wins as the identity when present, else the compact '{'-right part no; '!' = qty; the optional '^' tail is a YYYY/M/D date (+ optional serial) decoded to the week code by 'ymd_slash'. Neither variant-2 identity form (LE334-MXXT / 02LE334MXXT) currently matches a parts row — see spec 2026-12-07-okaya-qr-decode-design.md.",
  },
  {
    supplierCode: "69915", // NDK ELECTRONICS (HK) LTD.
    qrTemplate: NDK_TEMPLATE,
    qrType: "qr",
    barcodeTypes: ["QR CODE"],
    brands: ["NDK"],
    remark:
      "Restored from BVSDB RegPattern Id=170 NDK_16M (WHHK), 2026-08-13 backup. Photo-verified only; partial 1P values (STD-CSR-3) will not match composed parts.part_no.",
  },
];
