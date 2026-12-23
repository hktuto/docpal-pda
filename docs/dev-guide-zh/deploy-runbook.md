---
tags: [dev-guide-zh, ops, deploy]
aliases: [部署手册, Deployment Runbook, 代班部署]
---

# 部署手册（owner 不在时代班部署）

本手册供任何开发者/代班人在 owner 不在时完成一次安全部署。
三个仓库实例（HK / SZ / SH）各自独立：各自一台主机、一个 Postgres、一份 `.env`，
但**同一个 git 仓库、同一套部署命令**。

---

## 1. 三仓环境总览

| 实例 | 主机（部署机 = DB 机） | Web/Admin/PDA | Backend API (HTTPS) | Postgres | 仓代码 `WAREHOUSE_CODE` |
|---|---|---|---|---|---|
| **HK** | `192.168.3.99` | :8080 (admin) / :3000 (PDA) | `:9002`（HTTPS，`/health` 验活） | 同机 `:5432/warehouse_backend` | `HK1` |
| **SZ** | `192.168.6.99` | 同上端口 | 同上 | 同上 | `sz` |
| **SH** | `192.168.36.99` | 同上端口 | 同上 | 同上 | `sh` |

- 三台的 **8080（admin）/ 3000（PDA）/ 9002（backend，HTTPS）/ 5432（Postgres）** 端口一致。
- 生产对外域名：`https://wclwms-<city>.docpal.com.hk`（PDA 服务器目录 `SERVER_HOSTS` 用；9002 端口）。
- Print service（label-printing-center）：`http://<print host>:9003`（各仓 `.env` 的 `PRINT_API_BASE_URL`）。
- CN 上游（Remote CN DB，DocPal 生产库，用于 CN workflow 完成后拉数据）：
  `REMOTE_CN_DB_URL`（读账号，见各仓 `.env`；不要改动）。
- 三台机器都在内网（WCL VPN 后可达；Ping `192.168.x.99` 验证连通）。

> ⚠️ 部署机的 `.env` 是 gitignored，**永远不要覆盖/提交**。改配置只改 `.env`，重启 backend 生效。

---

## 2. 标准部署流程（每个仓库实例相同）

SSH 到目标部署机（或在其上打开终端），然后：

```bash
cd docpal-pda/
git pull
docker compose -f docker-compose.prod.yml up -d --build
```

就这么简单。三点说明：

1. `git pull` 前如报 **local changes**：先 `git stash`（不要 commit 到主 checkout），
   部署完再 `git stash pop`（通常无需 pop——生产机不该有本地改动）。
2. `--build` 会重建 backend / admin / PDA 三个镜像，**自动应用数据库迁移**（backend 启动时）。
3. 命令完成不等于服务正常——**必须验活**（见 §3）。

### 全部三仓一起部署（可选）

对每台机器依次执行 §2 即可。顺序无强制，但一次只动一台，
验活通过再下一台。

---

## 3. 部署后验活（必做）

对目标主机：

```bash
# 1. backend 活 + DB 连通（应返回 {"ok":true,"db":"ok"}）
curl -sk https://<host>:9002/health

# 2. admin console 出页面（HTTP 200）
curl -s -o /dev/null -w "%{http_code}\n" http://<host>:8080/

# 3. PDA 出页面（HTTP 200）
curl -s -o /dev/null -w "%{http_code}\n" http://<host>:3000/
```

再用浏览器人工过一遍——**必须用域名，不要用 IP**：

| 仓 | Admin（浏览器） | PDA（浏览器/WebView） | Backend API |
|---|---|---|---|
| HK | `https://wclwms-hk.docpal.com.hk:8080` | `https://wclwms-hk.docpal.com.hk:3000` | `https://wclwms-hk.docpal.com.hk:9002` |
| SZ | `https://wclwms-sz.docpal.com.hk:8080` | `https://wclwms-sz.docpal.com.hk:3000` | `https://wclwms-sz.docpal.com.hk:9002` |
| SH | `https://wclwms-sh.docpal.com.hk:8080` | `https://wclwms-sh.docpal.com.hk:3000` | `https://wclwms-sh.docpal.com.hk:9002` |

- 域名在 DNS/hosts 已指到对应主机 IP；`:9002` 的 TLS 证书只认这批域名（SAN：wclwms-{hk,sz,sh,gz}.docpal.com.hk）——**用 IP 访问 :9002 证书不匹配，浏览器/PDA WebView 会拦**。
- 需要在开发机临时访问时，把 `wclwms-<city>.docpal.com.hk` 加进本机 hosts 指到该仓 IP（或走公司 DNS/VPN DNS）。
- PDA 真机的 WebView origin 固定是 `wclwms-<city>` 域名（APK 构建时定死）——浏览器验活也用同一域名，跟真机行为一致。

人工检查：登录一次 admin 与 PDA，确认能进主页面；任开一张揀貨單 / 收貨單详情，确认数据正常。

---

## 4. 常见问题（按症状）

| 症状 | 处置 |
|---|---|
| `git pull` 冲突 / detached HEAD | 生产机不应有本地 commit。`git status` 看一眼，`git stash` 后重 pull；仍不行 → 停手，联系 owner |
| backend 起不来，日志报 `AUTH_SECRET` / `POSTGRES_PASSWORD` 缺失 | `.env` 被删/被改坏 → 从备份恢复 `.env`（部署机 `.env.bak` 或找 owner），**不要重新跑 `scripts/deploy-prod.sh`**（会重置 secrets） |
| `/health` 返回 `db:"error"` | Postgres 未起/密码不对：`docker compose -f docker-compose.prod.yml ps` 看 db 容器；`docker logs warehouse-prod-db-1` |
| 端口占用 / 容器起不动 | `docker compose -f docker-compose.prod.yml ps` + `docker logs <容器名>` 截图发 owner |
| 部署后功能行为异常（新版 bug） | **回滚**：`git log --oneline -5` 找上一个正常 commit → `git checkout <hash>` → 重跑 §2 的 docker compose 命令 → 验活。**注意 migrations**：如果新版带数据库迁移（`apps/backend/drizzle/`），回滚代码不会回滚 DB——联系 owner 判断 |

---

## 5. APK（PDA app）发布（仅 PDA 端改动才需要）

backend 容器通过 `GET /admin/app-download` 供应 APK，文件在部署机的
`docpal-pda/apps/backend/public/apk/`（volume 挂载）。更新流程：

1. 在**开发机**（owner 的 Mac）构建：
   `pnpm build:apk`（产物 `warehouse-pda-<city>.apk` + `version-<city>.json`）。
2. 把两个文件 **copy 到对应仓库实例部署机的同路径**：
   `docpal-pda/apps/backend/public/apk/`（scp 或共享盘均可）。
3. PDA 端 Settings → APK download 即可拉到新版（version.json 决定是否提示更新）。

> ⚠️ 每个仓库实例的 APK 是**各自**的（不同 WebView origin）；拷错仓等于发错版。
> 已知坑（2026-12-18）：SZ v40 build 后两个文件曾漏拷去 SZ 部署机——部署前检查文件时间戳。

---

## 6. 环境变量速查（`.env`，各仓独立）

需要改配置时：编辑部署机 `docpal-pda/.env` → `docker compose -f docker-compose.prod.yml up -d`（重启 backend，**无需 --build**）。

| 变量 | 作用 | 不设的后果 |
|---|---|---|
| `POSTGRES_PASSWORD` / `AUTH_SECRET` | DB / JWT 密钥 | **必须**（缺失 backend 拒绝启动，fail-closed） |
| `WAREHOUSE_CODE` | 仓选择（`HK1`/`sz`/`sh`） | 默认 HK1——**非 HK 实例必须设对** |
| `PRODUCTION_URL` | 对外域名（admin/PDA 的 API 地址生成用） | admin/PDA 连错 API |
| `DOCPAL_URL` | DocPal API（登录委托、workflow） | 本地密码模式（生产不用） |
| `DOCPAL_TENANT_ID` | DocPal tenant（workflow API header） | 默认 `demo` |
| `DOCPAL_CN_EXCEL_WORKFLOW_ID` / `DOCPAL_CN_PDF_WORKFLOW_ID` | CN 收货上传 workflow | CN 上传入口隐藏/报错 |
| `DOCPAL_CN_GIT_CONFIG_WORKFLOW_ID` | CN GIT confirm workflow（收货完成后自动 kick，2026-12-23 新增） | **未设 = 功能静默关闭**（不报错） |
| `PRINT_API_BASE_URL` | print service 地址（`:9003`） | 默认 LAN print host；搬机要改 |
| `REMOTE_CN_DB_URL` / `REMOTE_CN_DB_SCHEMA` | CN workflow 完成后直接拉上游 CN 数据 | 拉数功能关（等外部同步） |
| `ADHOC_PUTAWAY_DEFAULT_SUB` | PDA ad-hoc put-away 架位预选（`orgId:code` 或裸 code） | 无预选 |
| `FLOW_CONFIG` / `FLOW_STEPS_DISABLED` | 流程开关覆盖（主源是 DB 的 warehouse_config.flow） | 用默认流程 |
| `CORS_ORIGINS` | API 允许的浏览器来源（逗号分隔） | 默认 `*`（全放行） |
| `WAREHOUSE_SEED` / `WAREHOUSE_SEED_ORDERS` | 首启种子数据 | **生产必须 `off`（orders 默认已 off）** |
| `ALLOCATE_BACKUP` / `ALLOCATE_RECOVER` | 分配快照备份 / 恢复时间（带 UTC offset） | 内置默认 |
| `UAT_ALLOCATION_RECOVERY` | 快照恢复排程总开关 | 默认 off |
| `MACHINE_API_TOKEN` | 自动贴标机 API bearer | 自动贴标功能关 |
| `RECEIVING_CN_SYNC` | CN workflow 状态轮询 cron 开关 | 默认开；`off` 停轮询 |
| `RECEIVING_CN_FINALIZE_MAX_AGE_SEC` | CN workflow 完成后等多久没见到 CN 单算失败 | 默认 3600s |
| `NUXT_PUBLIC_SHOW_LOCAL_SERVER_HOST` | PDA 服务器目录显示 local 条目 | 生产不要设 |

完整运行时配置（流程开关、子库规则、date code 格式等）在 **admin console 的 flow-config**，
存 DB（`warehouse_config`），不在 `.env`——见 `docs/backend/flow-config.md`。

### 6b. 配置一个新仓（新 warehouse 实例）怎么做

每个新仓 = 一台新部署机 + 一份独立 `.env` + 一次初始化。步骤：

1. **主机准备**：新机装 Docker（compose v2）、内网可达（VPN/路由）、放好 `docpal-pda` 目录（`git clone https://github.com/hktuto/docpal-pda`）。
2. **DNS/域名**：为新仓建 `wclwms-<city>.docpal.com.hk` 指到新机 IP。**:9002 的 TLS 证书 SAN 要含新城市**——HK 机现证书 SAN 含 hk/sz/sh/gz，新城市（如 bj）要先更新证书 SAN 再接入，否则浏览器/WebView 会拦。
3. **写 `.env`**（编辑后 `chmod 600`）：
   - `POSTGRES_PASSWORD` / `AUTH_SECRET`：**新随机值**（`openssl rand -hex 24` / `-hex 32`），不复用其它仓；
   - `WAREHOUSE_CODE=<新仓小写>`（如 `gz`）——决定 shelf 布局种子与 CN org 映射（gz→14）；
   - `PRODUCTION_URL=https://wclwms-<city>.docpal.com.hk`（scheme+host 无端口）；
   - `DOCPAL_URL` 照其它仓；CN workflow id 三项（GIT confirm 要新 definition id 时向 DocPal 申请）；
   - `PRINT_API_BASE_URL`（新仓 print host 或沿用现有）；`REMOTE_CN_DB_URL`（要直拉才填）；
   - `WAREHOUSE_SEED=on` **仅首次**（建库+种子），验证后立即改回 `off`；`WAREHOUSE_SEED_ORDERS` 恒 `off`。
4. **首次启动**：`docker compose -f docker-compose.prod.yml up -d --build`——空数据目录自动：建库→sync role→全部 migrations→按 WAREHOUSE_CODE 种 shelf/flow config/master data。**要从其它仓带 master 数据就用 pg_dump/restore，不要靠种子**。
5. **验活 + 初始化**（照 §3）：`/health` → admin/PDA 登录（DocPal 账号+组映射）→ admin flow-config 按新仓业务调（子库规则、date code 格式、picking shelf scan、允许 org 等）→ shelves/master data 核对 → APK：新仓独立 WebView origin 要单独 build（`pnpm build:apk`，build 脚本里 origin 指向 `wclwms-<city>.docpal.com.hk:3000`）。
6. **登记**：新仓 IP / `WAREHOUSE_CODE` / 域名更新进本文件 §1 表＋PDA `SERVER_HOSTS`（`apps/pda/utils/serverHost.ts`）→ APK 重新 build——**server picker 要看得见新仓，现场才能选**。

> ⚠️ 若上游 sync 也会写新仓 DB，确认 sync 服务侧同步登记；本系统侧无额外注册。

---

## 7. 部署机上的备份与快照（被动安全网）

- HK：每日 20:30 backup / 21:30 restore（GPD 排程机跑，`scripts/allocation-backups/`）。
- SZ / SH：无夜间 wipe/restore（2026-12-21 起 SZ 取消；SH 同样无）。
- DB 快照/备份文件在 repo `scripts/allocation-backups*/`（gitignored，只存部署机/开发机）。

**部署不需要碰这些**——但如果部署后数据行为怪异，第一时间对照最新 backup 时间戳，
并通知 owner（不要自行 restore）。

---

## 8. 一页速记（代班版）

```
连通:   ping 192.168.x.99  (HK=3.99 / SZ=6.99 / SH=36.99)
部署:   cd docpal-pda/ && git pull && docker compose -f docker-compose.prod.yml up -d --build
验活:   curl -sk https://<host>:9002/health        → {"ok":true,"db":"ok"}
        curl -s http://<host>:8080/  与  :3000/     → 200
        浏览器登录 admin + PDA 各一次（用 wclwms-<city>.docpal.com.hk 域名，不用 IP）
出问题: docker logs <容器> 截图 → 通知 owner；严重时回滚 git checkout <上一hash> 重部署
铁律:   .env 不要动 / 不要提交；一次只部署一台；验活不过不要部署下一台
```

---

*维护：owner（Sean）。流程或环境有变请更新本文件；不确定时宁可停下问，不要猜。*
