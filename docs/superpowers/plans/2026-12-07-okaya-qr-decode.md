# OKAYA QR decode — implementation plan

- 日期：2026-12-07；spec：`docs/superpowers/specs/2026-12-07-okaya-qr-decode-design.md`
- Branch：`feat/okaya-qr-decode`（worktree 自 master c943c19e）

1. `decode/codecs.ts`：`DATE_CODE_ENCODING_YMD_SLASH = "ymd_slash"` + `decodeYmdSlashDateCode`（YYYY/M/D → ISO week → label format）+ `parseQrRaw` 分支。
2. `db/seed-supplier-profiles.ts`：OKAYA_TEMPLATE（兩變體一條 regex；`[` 印刷段優先做身份）+ profile entry（supplier 47 / OKAYA / qrcode / ymd_slash / QR CODE）。
3. `new_seed/check-seed-templates.mjs`：改 SQL→TS 單向檢查（容許非 BVS 後加 template）；同步 SQL restore script 嘅 TE BX* drift。
4. `lab/labelBuilders.ts`：OKAYA builder（`47`），wclItemNo 輸入 = 印刷 part no（變體 2 形態）。
5. 測試：template.test.ts 兩條真實樣本 fixture + targets gate；labelBuilders.test.ts 兩變體 round-trip。
6. `apps/backend/scripts/add-okaya-brand-profile.mjs`：現有倉一次性 upsert（supplier_profiles 47 / brand_config OKAYA / qr_code_profiles OKAYA-47），可重跑；提醒 restart backend 清 decode cache。
7. UAT：`docs/uat/features/CR-086.json`；app-docs feature registry 補 OKAYA decode 一行。
8. 驗證：tsc、targeted node:test、check-seed-templates；PR（github remote）→ Vercel checks → merge commit → 刪分支。
