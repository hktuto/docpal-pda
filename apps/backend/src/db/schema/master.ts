import { pgTable, foreignKey, index, unique, uniqueIndex, text, varchar, bigint, integer, boolean, numeric, real, timestamp, date, jsonb } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { now } from "../now.js";
import type { RequiredField } from "../requiredFields.js";

// Local users table; a ucenter_user integration may replace this later
// (syncable by username). password_hash holds scrypt:N:r:p:salt:hash (see
// src/auth/password.ts); legacy plain-text rows are upgraded on login.
export const users = pgTable("users", {
  id: text("id").primaryKey(),
  username: text("username").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  displayName: text("display_name").notNull(),
  // From the DocPal profile at login (null when DocPal doesn't return one).
  email: text("email"),
  createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
});

// Per-user profile: PDA-local fields keyed by the username business key.
// No FK to users — a profile may be pre-created before the user's first
// login (the users row only exists after login), same rationale as
// supplier_profiles vs suppliers. sub_inventory_scopes: NULL/[] = the user
// sees every sub-inventory (spec 2026-09-11-user-subinventory-scope-design).
// date_format / date_time_format: Unicode-token display patterns
// (date-fns semantics), NULL = the app defaults
// (spec 2026-09-16-admin-date-format-setting-design.md).
export const userProfiles = pgTable("user_profiles", {
  id: text("id").primaryKey(),
  username: text("username").notNull().unique(),
  subInventoryScopes: jsonb("sub_inventory_scopes"), // [{ orgId: number, code: string }]
  dateFormat: text("date_format"),
  dateTimeFormat: text("date_time_format"),
  createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
});

// User groups (replaces the old users.role text column). Membership is
// many-to-many via user_group_members; tokens carry the full group-code list.
export const userGroups = pgTable("user_groups", {
  id: text("id").primaryKey(),
  code: text("code").notNull().unique(),
  label: text("label").notNull(),
  remark: text("remark"),
  createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
});

export const userGroupMembers = pgTable(
  "user_group_members",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    groupCode: text("group_code")
      .notNull()
      .references(() => userGroups.code, { onDelete: "cascade" }),
    createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => [uniqueIndex("user_group_members_user_group_unique").on(t.userId, t.groupCode)]
);

// Synced from AP_SUPPLIERS — keep this a pure sync mirror; PDA-local fields
// live in supplier_profiles.
export const suppliers = pgTable("suppliers", {
  id: text("id").primaryKey(),
  code: text("code").notNull().unique(),
  name: text("name").notNull(),
  shortName: text("short_name"), // 供应商简称（来自 AP_SUPPLIERS 同步）
  creationDate: timestamp("creation_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
});

// PDA-local supplier profile: additional fields that do not come from the sync.
export const supplierProfiles = pgTable("supplier_profiles", {
  id: text("id").primaryKey(),
  // business key — survives id churn if the sync re-creates supplier rows
  supplierCode: text("supplier_code").notNull().unique().references(() => suppliers.code),
  name: text("name"), // local display-name override; null = use suppliers.name
  qrTemplate: text("qr_template"), // qrcode template (regex with named groups)
  // structured definition the admin QR-template editor generates qr_template
  // from ({version, mode: delimited|fixed|advanced, delimiter, fields}) —
  // null for hand-written legacy templates (editor opens in advanced mode)
  qrTemplateConfig: jsonb("qr_template_config"),
  qrType: text("qr_type"), // qrcode type, e.g. isbn, ban 14, ban 16
  qtyEncoding: text("qty_encoding"), // qty decoding rule, e.g. 'koa_zeros'
  // dateCode decoding rule applied to the template's dateCode/lotCode group:
  // 'koa_month_counter' (KOA lot), 'ncc_lot_ymmdd' (13-digit NCC lot prefix),
  // or 'yyww' (iC-Haus dateCode)
  dateCodeEncoding: text("date_code_encoding"),
  // Hard override pinning this supplier to one brand qr_code_profiles row
  // (spec 2026-12-02-brand-config-qr-profiles-design.md); null = the
  // supplier's own qr_template above (legacy) then the brand's profiles apply.
  qrProfileId: text("qr_profile_id").references(() => qrCodeProfiles.id),
  barcodeTypes: text("barcode_types").array(), // allowed barcode types whitelist; null = no restriction
  // parts.brand values this supplier covers — scan pages try this supplier's QR
  // template first when the order's items carry a matching brand; null = unknown
  brands: text("brands").array(),
  // Max acceptable label date-code age in months for picking/put-away scans;
  // null = no outdated check (spec 2026-10-07-supplier-outdated-datecode-warning-design.md)
  outdatedLimitMonths: integer("outdated_limit_months"),
  remark: text("remark"), // other remark for extension
  creationDate: timestamp("creation_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
});

// Brand-level config (spec docs/superpowers/specs/2026-12-02-brand-config-qr-profiles-design.md):
// one row per parts.brand — QR templates live in qr_code_profiles (N rows per
// brand), symbology/outdated/date-code-display moved here from
// supplier_profiles / flow config dateCodeBrandFormats.
export const brandConfig = pgTable("brand_config", {
  id: text("id").primaryKey(),
  // Same text domain as parts.brand / supplier_profiles.brands.
  brand: text("brand").notNull().unique(),
  // Allowed hardware-scanner symbology whitelist (from supplier_profiles); null = no restriction.
  barcodeTypes: text("barcode_types").array(),
  // Max acceptable label date-code age in months; null = no check.
  outdatedLimitMonths: integer("outdated_limit_months"),
  // Per-brand DISPLAY date-code format migrated from flow config
  // dateCodeBrandFormats ("wwyy"|"yyww"|"yymm"|"yymmdd"); null = fall back to dateCodeFormat.
  dateCodeFormat: text("date_code_format"),
  // Per-brand REQUIRED batch fields (spec
  // docs/superpowers/specs/2026-12-17-brand-required-fields-design.md): scans
  // missing any listed field are rejected with 409 missing_required_fields and
  // the PDA prompts for the values. Enum is locked to the four batch fields;
  // null / empty array = no enforcement (current behavior).
  requiredFields: jsonb("required_fields").$type<RequiredField[]>(),
  remark: text("remark"),
  creationDate: timestamp("creation_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
});

// Brand-level QR label template (moved from supplier_profiles.qr_template). A
// brand may carry MULTIPLE profiles — decode tries them in `priority` order
// and the first regex match wins; active=false retires an old format.
export const qrCodeProfiles = pgTable("qr_code_profiles", {
  id: text("id").primaryKey(),
  brandConfigId: text("brand_config_id")
    .notNull()
    .references(() => brandConfig.id),
  // Human-facing label, e.g. "TE-ban16-v2".
  name: text("name").notNull(),
  // Regex with named groups (same semantics as supplier_profiles.qr_template).
  qrTemplate: text("qr_template").notNull(),
  // Structured editor definition ({version, mode, delimiter, fields}) or null
  // for hand-written templates — same shape as supplier_profiles.qr_template_config.
  qrTemplateConfig: jsonb("qr_template_config"),
  qrType: text("qr_type"), // e.g. isbn, ban 14, ban 16
  qtyEncoding: text("qty_encoding"), // e.g. 'koa_zeros'
  dateCodeEncoding: text("date_code_encoding"), // e.g. 'koa_month_counter', 'ncc_lot_ymmdd', 'yyww'
  // Try order among the brand's profiles (lower first); ties break by name.
  priority: integer("priority").notNull().default(1),
  active: boolean("active").notNull().default(true),
  creationDate: timestamp("creation_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
});

// Part master. Kept in this database (the upstream system may or may not
// provide one). part_no is NOT unique (the same supplier part number can
// appear under several WCL item numbers) — wcl_item_no is the unique business
// key and the ingest dedup key. Other tables carry part_no as plain text (no
// FK — Postgres requires a unique FK target).
export const parts = pgTable("parts", {
  id: text("id").primaryKey(),
  brand: text("brand").notNull(), // 品牌（供应商业务代码的纯文本拷贝，无 FK — 一个供应商有多个 part，不唯一）
  partNo: text("part_no").notNull(), // 供应商 part number — 不唯一
  wclItemNo: text("wcl_item_no").notNull().unique(), // WCL Part No（唯一业务 key — ingest/sync dedup key；同 receiving_invoice_items.wcl_item_no）
  description: text("description"),
  // Minimum order qty from upstream (nullable). Lookup falls back to description MOQ=.
  moq: numeric("moq"),
  // Minimum packaging qty (MPQ) from upstream (nullable). Column created by
  // the upstream sync — lookup falls back to description MPQ= (extractMpq).
  mpq: numeric("mpq"),
  creationDate: timestamp("creation_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
},
(t) => ({
  // part_no is not unique — plain lookup index (ingest existence checks, stock search)
  partNoIdx: index("idx_parts_part_no").on(t.partNo),
  // Expression indexes mirroring normalizePartNo (decode/codecs.ts) — the
  // scan-time canonical lookup (lookupAdHocPutAwayPart, decodeScan TE branch)
  // compares on this expression; without them it seq-scans the whole parts
  // master (~1 s at production size, reported 2026-11-04). The expression
  // text must stay byte-identical to the queries in src/db/adhocPutaway.ts.
  normPartNoIdx: index("idx_parts_norm_part_no").on(
    sql`regexp_replace(upper(regexp_replace(part_no, '\\s', '', 'g')), '^(TE-)?AMP\\((.+)\\)$', '\\2')`
  ),
  normWclItemNoIdx: index("idx_parts_norm_wcl_item_no").on(
    sql`regexp_replace(upper(regexp_replace(wcl_item_no, '\\s', '', 'g')), '^(TE-)?AMP\\((.+)\\)$', '\\2')`
  ),
  // Trigram indexes for the TE partial-MPN lookup (`LIKE '%<scanned>%'`) —
  // decodeScan TE branch; without gin_trgm_ops the substring step seq-scans.
  partNoTrgmIdx: index("idx_parts_part_no_trgm").using("gin", sql`part_no gin_trgm_ops`),
  wclItemNoTrgmIdx: index("idx_parts_wcl_item_no_trgm").using("gin", sql`wcl_item_no gin_trgm_ops`),
})
);

export const shelves = pgTable("shelves", {
  id: text("id").primaryKey(),
  code: text("code").notNull().unique(),
  // Presentation-only display alias (admin UI); `code` stays the scan/FK key.
  displayName: text("display_name"),
  zone: text("zone"),
  // 货架偏好子库存列表 (advisory, org-scoped) — [{ orgId: number, code: string }]
  // pairs (same shape as user_profiles.sub_inventory_scopes), since
  // sub-inventory codes repeat across orgs. Ranks put-away shelf suggestions
  // for parts with no stock history; NULL/empty = shared / any sub-inventory.
  // Not enforced at scan time
  // (spec 2026-08-12-put-away-shelf-org-suggestion-design.md).
  subInventoryScopes: jsonb("sub_inventory_scopes"),
  // Advisory operator warning shown wherever an allocation points at this
  // shelf (e.g. outdated-stock shelves). NULL/empty = no warning; display
  // metadata only — allocation still picks the shelf
  // (spec 2026-09-17-shelf-warning-design.md).
  warning: text("warning"),
  createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
});

// ------------------------------------------------------------------
// Lookup / reference tables
// ------------------------------------------------------------------

// Country lookup: short code → display name (destination country, COO, etc.)
// shortCode: warehouse-editable single char used by the date-code display
// template's [coo_short]/[cow_short] placeholders (CN→C, JP→J).
export const countryList = pgTable("country_list", {
  id: text("id").primaryKey(),
  code: text("code").notNull().unique(), // ISO 3166-1 alpha-2, e.g. HK, CN, JP
  name: text("name").notNull(),
  shortCode: text("short_code"),
  createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
});

// Label date-code month-counter periods (spec
// docs/superpowers/specs/2026-10-16-koa-date-code-periods-design.md). A
// supplier label encoding like 'koa_month_counter' maps a 2-digit month
// counter to a year/month via one or more period rows; a counter value can
// appear in several periods (rotation era), and the decoder picks the latest
// candidate not in the future relative to the scan date. Managing a counter
// rotation = inserting a new row here (admin CRUD) — never a code change.
// period_start is the first-of-month date that counter_from represents;
// direction 'backward' rows have counter_from > counter_to.
export const dateCodeCounterPeriods = pgTable("date_code_counter_periods", {
  id: text("id").primaryKey(),
  encoding: text("encoding").notNull(), // date-code encoding rule, e.g. 'koa_month_counter'
  direction: text("direction").notNull(), // 'forward' (+1 month per counter step) | 'backward' (−1)
  counterFrom: integer("counter_from").notNull(), // first counter of the run (inclusive)
  counterTo: integer("counter_to").notNull(), // last counter of the run (inclusive)
  periodStart: date("period_start").notNull(), // YYYY-MM-DD, day must be 01
  createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
});

// Keyed sequence counters issuing atomic, gap-free integer blocks (plan
// docs/superpowers/plans/2026-11-12-seq-counters.md; first consumer: the
// custom-label CSV converter's REEL NO serial). Reset is lazy — evaluated on
// each POST /admin/sequences/next, no cron. reset_schedule + reset_interval:
// 'weekly' (interval = weekday 1–7, 1=Mon), 'monthly' (interval = day of
// month 1–28), 'days' (interval = every N≥1 days since last_reset_on),
// 'never' (interval NULL). Rows are seeded, never auto-created — unknown
// keys 404.
export const seqCounters = pgTable("seq_counters", {
  id: text("id").primaryKey(),
  key: text("key").notNull().unique(),
  value: integer("value").notNull().default(0), // last issued number (first issue = 1)
  resetSchedule: text("reset_schedule").notNull().default("never"),
  resetInterval: integer("reset_interval"),
  lastResetOn: date("last_reset_on", { mode: "string" }), // YYYY-MM-DD period start of the last reset
  createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
});

// Synced customer account master (party/account data from upstream).
// Not yet linked to customer_profiles — the relation is still being designed.
export const customerAccounts = pgTable(
  "customer_accounts",
  {
    custAccountId: bigint("cust_account_id", { mode: "number" }).primaryKey(),
    partyId: bigint("party_id", { mode: "number" }).notNull(),
    partyName: varchar("party_name", { length: 360 }).notNull(),
    partyType: varchar("party_type", { length: 30 }).notNull(), // PERSON / ORGANIZATION / GROUP
    accountNumber: varchar("account_number", { length: 30 }).notNull(),
    accountStatus: varchar("account_status", { length: 1 }).notNull(), // A=Active, I=Inactive
    lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => [
    index("idx_customer_accounts_party_id").on(t.partyId),
    index("idx_customer_accounts_account_number").on(t.accountNumber),
    index("idx_customer_accounts_status").on(t.accountStatus),
  ]
);

export const customerProfiles = pgTable("customer_profiles", {
  id: text("id").primaryKey(),
  code: text("code").notNull().unique(),
  label: text("label").notNull(),
  rule: jsonb("rule").$type<Record<string, unknown>>(), // structured customer requirements (stored, not interpreted)
  remark: text("remark"),
  // Party names (customer_accounts.party_name) this profile applies to; a party
  // name appears in at most one profile (enforced at the app layer).
  customers: jsonb("customers").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
});

// Warehouse sub-inventories: logical partitions of stock inside one org
// (Oracle EBS organization + subinventory — the pair org_id +
// Org info group table (formerly sub_inventories): the (org_id,
// secondary_inventory_name) GROUP level that all stock/doc tables reference
// (composite FK — referencing columns keep the name sub_inventory_code).
// Column names mirror the upstream DocPal/Oracle org_info schema; office_code /
// organization_id are upstream fields the PDA does not use (nullable).
// Cross-store sharing for allocation is declared per warehouse in
// sub_inventory_share_members below.
export const subInventories = pgTable(
  "org_info",
  {
    id: text("id").primaryKey(),
    officeCode: text("office_code"), // upstream office code (unused locally)
    organizationId: integer("organization_id"), // upstream org id (Oracle NUMBER → integer here)
    orgId: integer("org_id").notNull(), // 所属办公室 — 与 secondary_inventory_name 配对识别库存分区
    secondaryInventoryName: text("secondary_inventory_name").notNull(), // 子库存 (group level), e.g. STORE1
    subinvDescription: text("subinv_description"),
    creationDate: timestamp("creation_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => ({
    // table-level UNIQUE constraint (not a bare index) so composite FKs to
    // (org_id, secondary_inventory_name) resolve — the constraint lands inline
    // in CREATE TABLE, before the FK ALTERs in the migration.
    orgSubinvUq: unique("org_info_org_subinv_unique").on(t.orgId, t.secondaryInventoryName),
  })
);

// Warehouse-declared stock sharing between sub-inventories: members of the
// same share_group may serve each other's picking demands (allocation still
// matches org_id + sub_inventory_code — the group widens the code match to
// sibling members). UNIQUE (org_id, code): a sub-inventory joins at most one
// group. Configured per warehouse via /admin/sub-inventory-share-groups;
// lookup-only for everything except the allocation engine.
export const subInventoryShareMembers = pgTable(
  "sub_inventory_share_members",
  {
    id: text("id").primaryKey(),
    orgId: integer("org_id").notNull(),
    code: text("code").notNull(),
    shareGroup: text("share_group").notNull(), // free-text group code, e.g. HK
    createdDate: timestamp("created_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
    lastUpdateDate: timestamp("last_update_date", { mode: "date" }).notNull().defaultNow().$defaultFn(now),
  },
  (t) => ({
    orgCodeUq: uniqueIndex("sub_inv_share_members_org_code_unique").on(t.orgId, t.code),
    groupIdx: index("idx_sub_inv_share_members_group").on(t.shareGroup),
    groupFk: foreignKey({
      name: "sub_inventory_share_members_group_fk",
      columns: [t.orgId, t.code],
      foreignColumns: [subInventories.orgId, subInventories.secondaryInventoryName],
    }),
  })
);

