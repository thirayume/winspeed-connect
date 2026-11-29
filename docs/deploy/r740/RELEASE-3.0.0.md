# Release 3.0.0 (November 2026)

Previous release: [2.0.0](RELEASE-2.0.0.md) (migrations through 253). Release **3.0.0** covers migrations through **299** (ledger **295**, with **246** and **250** excluded in `backend/migration-policy.json`). WinSpeed native writers v3 (`AI/104/116/107`, Direct116, and audited bridge) remain active on primary Company 9 (`dbwins_worldfert9` & `dbwins_worldfert9_uat`), while Company 2 (`dbwins_worldfert2`) receives schema updates and Budget Plan 1–3 secondary-company access with native document writers disabled.

## What changed since 2.0.0

- **Native Writers v3, Direct116 & Organization Scope (migrations 254–291):**
  - Full-loop WinSpeed writers v3 (`AI` / `104` / `116` / `107`), Direct116 save/recovery guardrails, and native print audit/log.
  - Organizational hierarchy, territory/province branch scope, custom role profiles, and dual identity checks (effective user + Access As actor).
- **Budget Plan Sections 1–3 & Policy Defaults 2569 (migrations 292–298):**
  - Complete Budget Plan Part 1 (annual budget approval & Word export), Part 2 (bag/formula promo breakdown & reusable `BAG_SET` / `CUSTOMER_SET` templates), and Part 3 (PV disbursements across 4 hierarchy levels + A4 landscape multi-page Matrix report & live Excel formulas), including scoped secondary-company (`dbwins_worldfert2`) support.
  - Unified Go-Live / data-window cutoff (`2026-01-01`), 120-day credit aging policy, `REBATE_DEFAULT_PRICING_MODE` (`POOL`), removed legacy VAT lines from operational reports, collapsed App Settings into 5 tabs + 6 Sidebar navigation groups, and retired `Set Zero` admin shortcuts from daily UI.
- **Rebate Pool Workspace & Control-Ticket Workflow:**
  - Unified top-level Rebate tab bar (`กองรีเบทลูกค้า`, `คำขอแปลงตั๋ว`, `คิว FIFO · ราคา 31 ต.ค.`, `ทดลองคำนวณราคา`, `คิวตรวจหลักฐาน`, `ประวัติและคำขอเดิม`).
  - Automatic progression `103 → AI → 104 (+ WFCoupon + 202)` on control-ticket trip confirmation, PaperTrail `Post Invoice (107)` action, and `รอ Post Invoice (107)` tab in Accounting.
- **Pricelist History, Costlist Alignment & Position-Based Approval Workflow (migration 299):**
  - Loads all general WinSpeed Pricelists (`CustID IS NULL`) from Go-Live (`2026-01-01`) newest-first with `ใช้งานปัจจุบัน` highlight; verified WinSpeed has no native Costlist master table (`ICCostDetail` only).
  - Position-based governance configurable in App Settings (`PRICING_MAKER_POSITION = EXEC-SALE`, `PRICING_APPROVER_POSITION = EXEC-PUR`, optional 1 assistant per side), `DRAFT → PENDING_APPROVAL → ACTIVE` workflow with auto-supersede & WinSpeed sync, and real-time `pricebook_updated` reload on Sales forms.
  - Costlist sorted and filtered identically to Pricelist with reference PriceBook status & selling price columns.
- **System-Wide Formatting, Live Excel Formulas & Unified 4-Page Sync:**
  - Standardized `ThaiNumberInput` / `ThaiMoneyInput` (thousand separators, right-aligned `tabular-nums`, 2-decimal accounting amounts), Buddhist Era (`dd/mm/yyyy`) + 24h (`HH:mm`), and live Excel formulas (`SUM`, `SUMIF`, `ROUND`, `IF`, subtraction) across Backend and Frontend exports.
  - Unified 30-day default window and `X บิล / Y ทริป` badges across Sales Portal, Paper Trail, Store Portal, and Aging; added dedicated `ตั๋วคุม` tab in Sales Portal (`plateFilter=ticket`), prefix matching `LIKE N'ตั๋วคุม%'`, automatic `" (ตัดตั๋ว)"` suffix within 30 chars on cut-ticket confirmations (with safe suffix stripping before matching `116`/`WGHD`), restored 180-day Dashboard overdue aging view with `PickupDueDate` and full truck plates, and per-bill customer display on every trip card across all views.

## Quality

- **Backend CI Suite (`REBATE_POOL_103_ENABLED=false`, `DB_MODE=local`, `npm --prefix backend test`):** 100% PASS (`unit-suites.json` updated with `excel-formulas-platform`, `plate-utils`, `price-cost-governance`, `thai-format`).
- **Offline Migration Rehearsal (`npm --prefix backend run test:rehearsal:offline`):** **99/99 PASS** (`0 fail`).
- **Frontend (`npm --prefix WSSale-App run test:trace` & `build`):** `test:trace` **2/2 PASS**, `tsc -b && vite build` **0 errors**.

## Deploying 3.0.0

Follow [README.md](README.md):
1. Fast-forward `origin/main` and `origin/uat`, push annotated tag `v3.0.0`.
2. Deploy UAT (`deploy-r740.ps1 -Environment uat`) -> applies pending migration `299` on `dbwins_worldfert9_uat`.
3. Create and verify COPY_ONLY + CHECKSUM backups (`sql/r740-prod-backup.sql` & `sql/r740-company-backup-dbwins_worldfert2.sql`) on R740-SRV.
4. Migrate Company 2 (`migrate-company.sh dbwins_worldfert2 plan` -> `apply`).
5. Deploy PROD (`deploy-r740.ps1 -Environment prod`) -> applies pending migration `299` on `dbwins_worldfert9`.
6. Verify `/api/health` (`version: "3.0.0"`, `ok: true`, `sqlserver: up`), SQL `SchemaMigration` (`295`, through `299`), and `wf.fn_IsNativeDocumentTarget()` (`1/0/1`).
