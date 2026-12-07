-- ---------------------------------------------------------------------------
-- Restore WHHK supplier label-parsing profiles from the retired BVS system
-- (BVSDB.dbo.RegPattern, Site_Code='WHHK', 2026-08-13 backup) into the new
-- supplier_profiles.qr_template format (JS regex with named groups, executed
-- by apps/backend/src/db/scanParse.ts parseQrRaw).
--
-- supplier_code here is the ORACLE supplier code used on receiving_orders
-- (the qr_template join goes receiving_orders.supplier_code -> suppliers.code
-- -> supplier_profiles.supplier_code), NOT the text brand code on parts.
-- Mapping evidence: brand->supplier from prod receiving lines (KOA->32,
-- NCC->23) and user decision for the rest.
--
-- barcode_types = PDA hardware-scanner symbology whitelist (xcheng display
-- names, see docs/superpowers/specs/2026-09-04-supplier-barcode-type-whitelist-design.md).
-- NULL = no restriction. COPAL is left NULL (label symbology unconfirmed).
--
-- 10 old RegPattern rows collapse to 6 templates / 7 rows:
--   32    KOA ELECTRONICS (HK)        <- Id=161 (canonical 'Primary Key' row);
--                                      Id=192 KOA_NOLOTNO / Id=193 KOA_NOTKEY
--                                      are subsets of the same label layout.
--   23    HONGKONG CHEMI-CON (NCC)    <- Id=165 + Id=167 NCC+KOA (identical
--                                      28-char layout) + Id=195 NCC_KTD
--                                      (32-char; folded into one regex).
--   19915 NIDEC(H.K.) (COPAL)         <- Id=156 (fixed-width 111-char reel label)
--   70915 SII SEMICONDUCTOR HK        <- Id=173 ($-delimited reel QR)
--   84915 ABLIC HONG KONG             <- same template (SII renamed ABLIC)
--   15915 TE CONNECTIVITY HK          <- Id=194 (MH10.8.2 DataMatrix; photos)
--   69915 NDK ELECTRONICS (HK)        <- Id=170 NDK_16M (MH10.8.2 QR; photos)
--
-- Every template is verified against real scans exported from
-- BVSDB.dbo.ScannedItem (or photo-decoded raws for TE/NDK) by
-- new_seed/test-qr-templates.mjs — run `node new_seed/test-qr-templates.mjs`.
--
-- Idempotent: upserts on supplier_code. qr_template_config is intentionally
-- left NULL (hand-written legacy templates).
--
-- 2026-10 updates:
--   * KOA (32): segment 5 re-mapped lotCode -> dateCode; it is a month
--     counter + week date code decoded by date_code_encoding
--     'koa_month_counter' ("1723L789" -> WWYY "2326"; counter 17 = 2026-07,
--     increments monthly).
--   * iC-Haus (20) added: JSON Versandetikett QR (lookahead groups, key-order
--     independent); IANR = parts.part_no, CANR = parts.wcl_item_no. DC is a
--     YYWW date code (date_code_encoding 'yyww' swaps to WWYY); LTS captured
--     as serialNo for the put-away duplicate-scan check (2026-10-06).
-- 2026-11 updates:
--   * TE (15915): date_code_encoding 'yywwd' — DC is a 5-digit YYWWD date
--     code ("26432" = 2026 week 43 day 2 -> WWYY "4326", day dropped).
-- ---------------------------------------------------------------------------

BEGIN;

INSERT INTO supplier_profiles (id, supplier_code, name, qr_template, qr_template_config, qr_type, qty_encoding, date_code_encoding, barcode_types, brands, remark)
VALUES
  -- KOA (supplier 32, KOA ELECTRONICS (HK) LTD): colon-delimited PDF417 reel
  -- label, e.g. :SR732ERTTDR200F::153:K:19077387:S002:KOA/SR732ERTTDR200F:13FSJ564:01
  -- or the older :RK73H1ETTP1001F::54:X:1114T232:S606:KOA+RK73H1ETTP 1001F::::
  -- itemId = field 1 MPN, wclItemNo = field 7 WCL item no (newer reels; older
  -- reels carry a "KOA+<mpn>" marking there — itemId stays the match key).
  -- Trailing fields and an optional trailing ':' are ignored.
  -- qty = field 3, koa_zeros ("54" -> 50000).
  -- lotCode = field 5 (optional, raw preserved), koa_month_counter derives
  -- WWYY dateCode ("1625H713" -> "2626"; first 4 leading digits = month
  -- counter + day).
  -- Verified: 96/96 real scans.
  (
    '00000000-0000-7000-8000-000000009001', '32', NULL,
    $re$^:(?<itemId>[^:]+):(?<subId>[^:]*):(?<qty>[^:]+):(?<ignore1>[^:]+):(?<lotCode>[^:]*):(?<serialNo>[^:]+):(?<wclItemNo>[^:]+)(?::[^:]*)*:?$$re$,
    NULL, 'pdf417', 'koa_zeros', 'koa_month_counter', ARRAY['PDF417'], ARRAY['KOA'],
    'Restored from BVSDB RegPattern Id=161 (WHHK), 2026-08-13 backup; folds Id=192 KOA_NOLOTNO / Id=193 KOA_NOTKEY (same layout, fewer captured fields). Identical to the seeded KOA demo template. Field 7 captured as wclItemNo (2026-09-29); field 5 captured as lotCode (raw preserved) with koa_month_counter deriving the WWYY dateCode (2026-10). Verified vs 96 real ScannedItem raws.'
  ),

  -- iC-Haus (supplier 20, iC HAUS GMBH INTEGRIERTE SCHALTKREISE): JSON
  -- "Versandetikett" QR, e.g.
  --   {"type":"Versandetikett","version":"1","AC":"IRZ4248_6","VI":"<keine>","DC":"2337","Q":"10","ID":"50788","VID":"1","C":"WELTM","CANR":"ICHAUS/IC-RZ4248 OQFN38-7X5","IANR":"iC-RZ4248 oQFN38-7x5","CONR":"339084940.3","COO":"DE","LTS":"20260929-4"}
  -- Lookahead groups so JSON key order doesn't matter. itemId = IANR (bare
  -- MPN = parts.part_no, case/space-insensitive), wclItemNo = CANR
  -- ("ICHAUS/<mpn>" = parts.wcl_item_no), dateCode = DC (YYWW, decoded to
  -- WWYY by date_code_encoding 'yyww'), qty = Q, lotCode = AC, serialNo = LTS
  -- (per-item unique in the order; put-away duplicate-scan check), coo = COO.
  (
    '00000000-0000-7000-8000-000000009008', '20', NULL,
    $re$^\{(?=.*"CANR"\s*:\s*"(?<wclItemNo>[^"]+)")(?=.*"IANR"\s*:\s*"(?<itemId>[^"]+)")(?=.*"Q"\s*:\s*"(?<qty>\d+)")(?=.*"DC"\s*:\s*"(?<dateCode>\d{4})")(?=.*"COO"\s*:\s*"(?<coo>[^"]+)")(?=.*"LTS"\s*:\s*"(?<serialNo>[^"]+)")(?=.*"AC"\s*:\s*"(?<lotCode>[^"]+)").*\}$$re$,
    NULL, 'datamatrix', NULL, 'yyww', ARRAY['DATA MATRIX'], ARRAY['ICHAUS'],
    'Created 2026-10 from an iC-Haus Versandetikett JSON Data Matrix sample. itemId = IANR (bare MPN = parts.part_no), wclItemNo = CANR (ICHAUS/<mpn> = parts.wcl_item_no), DC = YYWW date code (decoded to WWYY via yyww encoding), Q = qty, AC = lot code, LTS = per-item unique serial (put-away duplicate check), COO = country of origin.'
  ),

  -- NCC (supplier 23, HONGKONG CHEMI-CON LTD): fixed-width ITF reel barcode,
  -- all digits.
  --   28-char: itemId(6) lot(13) qty(5) serial(4)
  --   e.g. 5928846030912801026002000460 -> lot 60309-0128010-26, qty 200, serial 0460
  --   32-char (NCC_KTD, TND/TNR varistors): itemId(10) flag(3) lot(7) pack(2) qty(6) serial(4)
  --   e.g. 06711422706071038400210015000024 (qty 1500)
  -- The 13-digit lot starts with YMMDD (60309 = 2026-03-09), decoded to the
  -- ISO week date code by ncc_lot_ymmdd. itemId is the numeric NCC drawing
  -- code, NOT the MPN. The old system resolved code -> MPN via dbo.RegItem
  -- (Secondary_Key -> Search_Key, e.g. 264878 -> EKZN101ETD271MK30S-R); the new
  -- system has no such lookup, so receiving-match relies on the upstream
  -- invoice lines carrying this code (or a future code->MPN mapping table).
  (
    '00000000-0000-7000-8000-000000009002', '23', NULL,
    $re$^(?=.{28}$|.{32}$)(?<itemId>\d{6}(?=.{22}$)|\d{10}(?=.{22}$))(?:(?<=^.{10})\d{3})?(?<lotCode>\d{13}(?=.{9}$)|\d{7}(?=.{12}$))(?:\d{2}(?=.{10}$))?(?<qty>\d{5,6})(?<serialNo>\d{4})$$re$,
    NULL, 'itf', NULL, 'ncc_lot_ymmdd', ARRAY['ITF25'], ARRAY['NCC'],
    'Restored from BVSDB RegPattern Id=165 (WHHK), 2026-08-13 backup; folds Id=167 NCC+KOA and Id=195 NCC_KTD (32-char). Corrected 2026-10-27: fixed 28/32-char boundary backtracking; 28-char layout is drawing(6) + lot(13) + qty(5) + serial(4); lot prefix YMMDD derives the ISO week date code and the lot renders in 5-7-2 groups. itemId is the NCC numeric drawing code, not the MPN.'
  ),

  -- COPAL (supplier 19915, NIDEC(H.K.)CO.,LIMITED): fixed-width 111-char reel
  -- label, e.g.
  --   234101510021                CJS-1200TB1                             2000  2071  C6E      605220557MMJ805615383C
  --   202661004111                CT-9  4EW           10K  OHM(103)       100   646   C6F      606220290PPZ205648146C
  --   202821003211                FT-63 ES      10    2K   ohm(202)        1000  2142  C6J      609090084RR8J05741448C
  -- itemId = printed part name (whitespace-collapsed by normalizePartNo ->
  -- e.g. CJS-1200TB1, SD-2011, CT-94EW). The model may be followed by an
  -- optional short numeric spec token (03/01/10 — turns/positions, not part
  -- of the part no). For OHM-spec trimmer parts the resistance code (104 ->
  -- SM-3TW 104 in the parts master) lands in the resCode group; parseQrRaw
  -- APPENDS it to the itemId so OHM parts match parts.part_no (updated
  -- 2026-10-28 — previously dropped). "ohm" prints lowercase on newer reels
  -- and the resistance can be 3 digits (100K); sub-kiloohm trimmers print
  -- without the K ("500 ohm(52)" — ST-32ETA 52 reels, 2026-12-03), so the K
  -- itself is optional. The serial field leads with a
  -- 5-digit YMMDD date code (61013 = 2026-10-13), captured as lotCode and
  -- decoded to WWYY by date_code_encoding 'ymmdd'.
  -- Verified: 54/54 distinct real scans (qty + structure) + 3 new-layout reels.
  (
    '00000000-0000-7000-8000-000000009003', '19915', NULL,
    $re$^\d{12}\s+(?<itemId>[A-Z0-9][A-Z0-9 ./()-]*?)(?:\s{2,}\d{1,2})?(?:\s{2,}\d+[Kk]?\s+[Oo][Hh][Mm]\((?<resCode>\d+)\))?\s+(?<qty>\d+)\s+\d+\s+\S+\s+(?<serialNo>(?<lotCode>\d{5})?\S*).*$$re$,
    NULL, NULL, NULL, NULL, 'ymmdd', ARRAY['COPAL', 'NIDEC'],
    'Restored from BVSDB RegPattern Id=156 (WHHK), 2026-08-13 backup. Fixed-width reel label; the old .NET conditional regex (?(.+ohm.+)...|...) was adapted to an optional OHM group (JS has no conditionals). Updated 2026-10-28: tolerate lowercase ''ohm'', 3-digit resistances (100K), and the optional numeric spec token after the model. Updated 2026-12-03: the K is optional — sub-kiloohm trimmers print without it (''500 ohm(52)'' → ST-32ETA 52, ''100 ohm(101)'' → ST-4ETB 101). The resCode group is appended to the itemId by parseQrRaw so OHM-spec parts match parts.part_no (e.g. ''SM-3 TW'' + 104 → SM-3TW 104); the serial''s 5-digit YMMDD prefix is captured as lotCode and decoded to WWYY by date_code_encoding ''ymmdd''. Verified vs 54 real ScannedItem raws + 3 new-layout reel scans + 2 sub-kiloohm reel scans.'
  ),

  -- SII (supplier 70915, SII SEMICONDUCTOR HONG KONG): $-delimited reel QR,
  -- e.g. 1$S-5743NBH1A-M3T4U$3000$VM3F6XA1761-0367$S-5743NBH1A-M3T4U$202607$67352039027
  -- fields: 1 $ MPN $ qty $ lot $ MPN-repeat $ yyyymm $ serial.
  -- itemId = field 4 (the old Primary_Key); field 1 is the same MPN except on
  -- U3/U4 tape-variant labels. dateCode = field 5 (YYYYMM — decoded to the
  -- week date code anchored on the 15th via date_code_encoding
  -- 'yyyymm_midmonth').
  -- The scanned parts exist in the parts master under brand 'ABLIC' (SII was
  -- renamed ABLIC); the same template is also attached to supplier 84915
  -- (ABLIC HONG KONG LTD.) below.
  -- Verified: 114/114 real scans (itemId == recorded Part_Num, qty match).
  (
    '00000000-0000-7000-8000-000000009004', '70915', NULL,
    $re$^1\$[^$]+\$(?<qty>\d+)\$(?<lotCode>[^$]+)\$(?<itemId>[^$]+)\$(?<dateCode>\d{6})\$(?<serialNo>[^$]+?)\s*$$re$,
    NULL, 'qr', NULL, 'yyyymm_midmonth', ARRAY['QR CODE'], ARRAY['SII'],
    'Restored from BVSDB RegPattern Id=173 (WHHK), 2026-08-13 backup. itemId = field 4 (old Primary_Key; field 1 carries the same MPN except U3/U4 variants). Scanned parts are under brand ABLIC in the parts master (SII renamed ABLIC); same template also attached to supplier 84915. Verified vs 114 real ScannedItem raws.'
  ),

  -- ABLIC (supplier 84915, ABLIC HONG KONG LTD.): same SII template as 70915.
  (
    '00000000-0000-7000-8000-000000009007', '84915', NULL,
    $re$^1\$[^$]+\$(?<qty>\d+)\$(?<lotCode>[^$]+)\$(?<itemId>[^$]+)\$(?<dateCode>\d{6})\$(?<serialNo>[^$]+?)\s*$$re$,
    NULL, 'qr', NULL, 'yyyymm_midmonth', ARRAY['QR CODE'], ARRAY['ABLIC'],
    'Restored from BVSDB RegPattern Id=173 (WHHK), 2026-08-13 backup — same $-delimited reel QR template as supplier 70915 (SII); SII was renamed ABLIC. Verified vs 114 real ScannedItem raws.'
  ),

  -- TE Connectivity (supplier 15915, TE CONNECTIVITY HK LIMITED): MH10.8.2
  -- DataMatrix, e.g. (GS=\x1d, RS=\x1e, EOT=\x04)
  --   [)>RS06 GS LT3S0852E2072351 GS PN1903415-1 GS RVG GS QT1584 GS PO200233391894 GS BT26055D GS BX3 GS DC26055 RS EOT
  -- itemId = PN (supplier part no), qty = QT, lotCode = BT (batch),
  -- serialNo = LT (lot trace no), dateCode = DC (YYWWD).
  -- No WHHK scans exist in BVSDB for TE — verified against 5 raws decoded
  -- from label photos (docs/Supplier Sample Documents/TE -MCI/TE-01..05).
  -- Separators accept GS, NBSP (\xA0), or plain space (2026-11-03: a COO
  -- variant prints the Data Matrix space-separated with no RS/EOT, e.g.
  -- "[)>06 LT3SILJP00C651FT PN5172070-1 RVA QT720 PO2736213161 BT0 BX1
  -- DC26385"; space is safe because the field order is fixed, so greedy
  -- groups backtrack to the correct boundary even for space-containing lots
  -- like "20026 1F").
  -- The parts master stores the PN wrapped as AMP(<pn>) (legacy TE-AMP(<pn>))
  -- while labels carry the bare PN — normalizePartNo unwraps the wrapper so
  -- scans match (2026-10-16).
  (
    '00000000-0000-7000-8000-000000009005', '15915', NULL,
    $re$^\[\)>[\x1d\x1e\xA0 ]?06[\x1d\xA0 ]LT(?<serialNo>[^\x1d\xA0\x1e\x04]+)[\x1d\xA0 ]PN(?<itemId>[^\x1d\xA0\x1e\x04]+)[\x1d\xA0 ]RV[^\x1d\xA0]*[\x1d\xA0 ]QT(?<qty>\d+)[\x1d\xA0 ]PO[^\x1d\xA0]*[\x1d\xA0 ]BT(?<lotCode>[^\x1d\xA0\x1e\x04]*)[\x1d\xA0 ]BX[^\x1d\xA0]*[\x1d\xA0 ]DC(?<dateCode>[^\x1d\xA0\x1e\x04]+)[\x1e\x04]*$$re$,
    NULL, 'datamatrix', NULL, 'yywwd', ARRAY['DATA MATRIX'], ARRAY['TE'],
    'Restored from BVSDB RegPattern Id=194 (WHHK), 2026-08-13 backup. No TE scans in BVSDB — template verified against 5 DataMatrix raws decoded from label photos TE-01..05 (MH10.8.2: LT/PN/RV/QT/PO/BT/BX/DC). Separators accept GS, NBSP (\xA0), or plain space — decoder pipelines that sanitize GS emit NBSP and may drop the RS (2026-10-16), and a COO variant prints the label space-separated with no RS/EOT at all (2026-11-03). Parts master stores the PN wrapped as AMP(<pn>) (legacy TE-AMP(<pn>)) while labels carry the bare PN — normalizePartNo unwraps the wrapper so scans match (2026-10-16). DC is a 5-digit YYWWD date code (day digit dropped, decoded to WWYY via date_code_encoding ''yywwd'', 2026-11-03). BX value may be empty (observed "…BT2026072701 GS BX GS DC26312…", 2026-12-02).'
  ),

  -- NDK (supplier 69915, NDK ELECTRONICS (HK) LTD.): MH10.8.2 QR on the
  -- reel/box label, e.g.
  --   [)>RS06 GS PWEL-EXS00A-CS16279 GS 1TL5101564 GS Q9000 GS 1PEXS00A-CS16279 RS EOT
  -- itemId = 1P (NDK P/N), qty = Q, serialNo = 1T (label control number),
  -- custPn = P (customer part number, ignored by the parser).
  -- The old NDK_16M row (Id=170) targeted an older label revision (delimiter
  -- 'T'/'Q' spec, 17-char fixed key, e.g. NX3225SC-16.000M-STD-CRS-1); no
  -- scans of either revision exist in BVSDB. Verified against 2 raws decoded
  -- from label photos (NDK-01/02). NOTE: some labels carry only a partial P/N
  -- in 1P (e.g. 'STD-CSR-3' where parts.part_no is the composed
  -- 'NX3225SA-12.000M-STD-CSR-3') — those will not auto-match.
  (
    '00000000-0000-7000-8000-000000009006', '69915', NULL,
    $re$^\[\)>\x1e06\x1dP(?<custPn>[^\x1d\x1e\x04]+)\x1d1T(?<serialNo>[^\x1d\x1e\x04]+)\x1dQ(?<qty>\d+)\x1d1P(?<itemId>[^\x1d\x1e\x04]+)[\x1e\x04]*$$re$,
    NULL, 'qr', NULL, NULL, ARRAY['QR CODE'], ARRAY['NDK'],
    'Restored from BVSDB RegPattern Id=170 NDK_16M (WHHK), 2026-08-13 backup. No NDK scans in BVSDB; old row targeted an older label revision. Template matches the current MH10.8.2 QR, verified against 2 raws decoded from label photos NDK-01/02. Partial 1P values (STD-CSR-3) will not match composed parts.part_no (NX3225SA-12.000M-STD-CSR-3).'
  )
ON CONFLICT (supplier_code) DO UPDATE SET
  name = EXCLUDED.name,
  qr_template = EXCLUDED.qr_template,
  qr_type = EXCLUDED.qr_type,
  qty_encoding = EXCLUDED.qty_encoding,
  date_code_encoding = EXCLUDED.date_code_encoding,
  barcode_types = EXCLUDED.barcode_types,
  brands = EXCLUDED.brands,
  remark = EXCLUDED.remark,
  last_update_date = now();

COMMIT;

-- Verification: expect 8 rows.
SELECT supplier_code, qr_type, qty_encoding, date_code_encoding, barcode_types, left(qr_template, 60) AS template_head
FROM supplier_profiles
WHERE supplier_code IN ('32', '23', '19915', '70915', '84915', '15915', '69915', '20')
ORDER BY supplier_code;
