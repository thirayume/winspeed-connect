# R740 deployment and business acceptance

**21 December 2026 (`75398879` — Draft Auto-Promote from WinSpeed/Truckscale, P0 `ReservedSOID` Mutation Guards & Conditional `FM-WH-018` Weigh-Slip Button, Zero SQL Migrations / Zero `dbo.*` Writes) — Deployed to UAT & PROD + Exact-SHA Decoupled Native Writer Releases.**
Commit `7539887925a19495c8278f02d719a81491fd1a8e` (`75398879`, incl. `03c9df37`, fast-forward `uat -> main` across `origin/main` and `origin/uat`, 0 SQL migrations, 0 `dbo.*` writes):
1. **Root Cause & Fix**:
   - `T6912-0173` (`DraftId = 181`, `K69-03742`, `ReservedSOID = 292179`, `WGHD #7451` `MoveBill 6907347`) and **40 of 47** PROD `DRAFT`s (`8` Group A weighed while `AppvFlag='W'`, `11` Group B1 approved + `104` + weighed, `21` Group B2 approved + `104`) had drifted because Truckscale/WinSpeed operated directly on pre-reserved `dbo.SOHD` rows while Sale-App kept `Status='DRAFT'` and `TripSummaryModal` unconditionally rendered `พิมพ์ใบชั่ง (FM-WH-018)`.
   - Added [`draft-auto-promote.js`](file:///c:/MyWork/WorldFert/winspeed-frontend/backend/services/draft-auto-promote.js) (`3`-step SARGable `inspectReservedNativeState`, sequential `colCheck`, `wf.*`-only `promoteDriftedDraftInTx`, `sweepDriftedDrafts`), [`draft-auto-promote-worker.js`](file:///c:/MyWork/WorldFert/winspeed-frontend/backend/services/draft-auto-promote-worker.js) (Primary DB only, `10s` boot / `60s` interval), closed all **5 P0 mutation paths** (`PUT /api/so/:id`, `PATCH /api/so/:id/cancel`, `DELETE /api/so/:id`, `POST /api/so/bulk-cancel-delete`, `PUT /api/trips/:id` → `409 DRAFT_ALREADY_PROCESSED_IN_WINSPEED`; `confirmDraft` promotes in-place without `sp_ConfirmSalesOrder`/`usp_AutoIssueBookingAI`), added 2-step `countTripWeighSlips` (`weighSlipCount` on `GET /api/trips/:id`), and gated **`พิมพ์ใบชั่ง (FM-WH-018) · N ใบ`** + drifted-draft action locks in [`TripSummaryModal.tsx`](file:///c:/MyWork/WorldFert/winspeed-frontend/WSSale-App/src/components/sales/TripSummaryModal.tsx) via [`tripWeighSlipGuard.ts`](file:///c:/MyWork/WorldFert/winspeed-frontend/WSSale-App/src/utils/tripWeighSlipGuard.ts).
   - Caught & fixed `ETIMEOUT` (`OUTER APPLY` + nested `OR EXISTS`) and latent `Promise.all` on `SqlTransaction` during live UAT verification (`03c9df37` → `75398879`) before PROD was touched.
2. **Verification, Deploy & Exact-SHA Native Writer Releases (`75398879`)**:
   - Tests: Backend `1,707/1,707 PASS` (incl. `draft-auto-promote.test.js` w/ strict single-flight `tx` mock & zero `dbo.*` writes), offline rehearsal `99/99 PASS`, Frontend `tsc -b && vite build` **PASS** (`0` errors, `2,421` modules), Frontend unit `68/68 PASS` (incl. `tripWeighSlipGuard.test.mjs`), trace `2/2 PASS`.
   - UAT (`20261221-230345-uat-apply-7539887.txt`, `unchanged=319 pending=0 drift=0`): **40/40 drifted drafts promoted in ~1.5s**, `7` pure drafts untouched, `T6912-0173` (`TripId=191`) `HTTP 200` `513ms` (`CONFIRMED` / `292179:SHIPPED:wghd=3` / `weighSlipCount=1`), pure draft `TripId=190` `DRAFT` (`84ms`, `weighSlipCount=0`). Native Writer: `EventId = 1313`, `ReleaseId = 9AEA37F7-82D6-48ED-88DB-7F5CCD19F960`, `PlanHash = 8892c354...`.
   - PROD (`20261221-230636-prod-apply-7539887.txt`, `unchanged=319 pending=0 drift=0`): **40/40 drifted drafts promoted** (`SalesOrderAudit=40`, `ChangeEvent=40`), **7 pure drafts untouched** (`#17,#18,#21,#166,#167,#172,#180`), `T6912-0173` (`TripId=191`, `SOID=292179`) `CONFIRMED` / `ExtLineCnt=2` / `dbo.SOHD` untouched, all 4 coupon-linked drafts (`#38,#97,#164,#177`) migrated (`CarrierSoId` updated, `ExpiresAt=NULL`, `DupSettlementPairs=0`, `OverSettled=0`), `0` worker errors. Native Writer: `EventId = 1312`, `ReleaseId = 50E3E49F-F64E-4D64-B271-675B7D2272D2`, `PlanHash = 6d7e89a9...`.
   - 7-way SHA parity: `7539887925a19495c8278f02d719a81491fd1a8e`; `/api/health` UAT & PROD **HTTP 200** (`errors: 0`); `OpenTran = 0`, `BlockedReqs = 0`, `git worktree list` clean (`main` only). *(Kept local-only.)*

**21 December 2026 (`f44a63f7` — Hotfix Paper Trail 30s SQL Timeout Regression + Retry Banner, Zero SQL Migrations) — Deployed to UAT & PROD + Exact-SHA Decoupled Native Writer Releases.**
Commit `f44a63f712a478814d8c7f645a52a30c4b7fced3` (`f44a63f7`, 3 files, fast-forward `uat -> main` across `origin/main` and `origin/uat`, 0 SQL migrations, 0 `dbo.*` changes):
1. **Root Cause & Fix**:
   - Diagnosed live PROD `ETIMEOUT 30000ms` (`HTTP 500`) on `GET /api/papertrail/board` caused by `e96affbd` combining `LEFT JOIN wghdStatusBySoSql` + `WHERE w.Status IN (...)` (14.25s SQL 2008 R2 Nested-Loop plan cliff) with 6× re-evaluation of the unmaterialized `ActiveSO` CTE across `PaperCopyAgg` & `CouponMatches`.
   - Fixed [papertrail.js](file:///c:/MyWork/WorldFert/winspeed-frontend/backend/routes/papertrail.js): materialize `#WS` (clustered on `SPID`) and `#ActiveSO` once (with defensive temp-table drops before/after), move `BookingSoid` lookup after `RN <= 100`, keep single `OPTION (RECOMPILE)`.
   - Fixed [PaperTrailPage.tsx](file:///c:/MyWork/WorldFert/winspeed-frontend/WSSale-App/src/components/papertrail/PaperTrailPage.tsx): added non-blocking `loadError` alert banner with **"ลองโหลดใหม่"** button instead of silently leaving empty `0/0/0/0/0/0` columns after timeout or cancel.
   - Added regression test in [uat-papertrail.test.js](file:///c:/MyWork/WorldFert/winspeed-frontend/backend/tests/uat-papertrail.test.js).
2. **Verification, Deploy & Exact-SHA Native Releases (`f44a63f7`)**:
   - Tests: Backend `1,700/1,700 PASS` (1,699/1,700 full run + regex fix `24/24 PASS`), offline rehearsal `99/99 PASS`, Frontend `tsc -b && vite build` **PASS** (`0` errors, `2,420` modules), Frontend unit `66/66 PASS`, trace `2/2 PASS`.
   - UAT (`20261221-221622-uat-apply-f44a63f.txt`, `unchanged=319 pending=0 drift=0`): `30d` cold **`2,077 ms`** (`266` cards), warm **`54 ms`**, `ALL` cold **`2,199 ms`** (`347` cards). Native Writer: `EventId = 1272`, `ReleaseId = 4360F96B-E557-4D7F-A119-5FF016D92C21`, `PlanHash = bf6e15ca...`.
   - PROD (`20261221-221906-prod-apply-f44a63f.txt`, `unchanged=319 pending=0 drift=0`): `30d` cold **`1,414 ms`** (`266` cards, down from `> 30,000 ms ETIMEOUT`), warm **`46 ms`**, `ALL` cold **`2,054 ms`** (`347` cards). Native Writer: `EventId = 1271`, `ReleaseId = 9821391F-896D-4C14-93F4-0F7855CC5E4E`, `PlanHash = 7cd1c130...`.
   - 7-way SHA parity: `f44a63f712a478814d8c7f645a52a30c4b7fced3`; `/api/health` UAT & PROD **HTTP 200** (`errors: 0`); `OpenTran = 0`, `BlockedReqs = 0`, `git worktree list` clean (`main` only). *(Kept local-only.)*

**21 December 2026 (`79d5b9db` — Unified ISO Report Catalog & 15 Printable Paper Forms in 2-Tab Admin UI + Dynamic Word/Excel/Print ISO Stamps, Zero SQL Migrations) — Deployed to UAT & PROD + Exact-SHA Decoupled Native Writer Releases.**
Commit `79d5b9db2e39f4feee48c971df781e9f93b443eb` (`79d5b9db`, 33 files, fast-forward `uat -> main` across `origin/main` and `origin/uat`, 0 SQL migrations, 0 `dbo.*` changes):
1. **Delivered & Verified Locally**:
   - **Backend (`backend/routes/reports.js`, `iso-stamp-format.js`, `weigh-slip-service.js`, `secondary-budget-report-access.js`, `budget.js`, `promo-breakdown-workbook.js`, `budget-disbursement-workbook.js`)**: Registered all **15** printable paper forms (`hideFromReportCenter: true`, `isPrintForm: true`, `sourceGroup`, `sourcePageLabel`; `defaultIsoStamp` ONLY on `weigh-slip-fm-wh-018` = `FM-WH-018 Rev.00 2026-10-08`) across 7 source-page groups (53 total catalog entries; `/api/reports/types` & `/api/reports/admin/access-rules` remain **38**). Added `GET /api/reports/iso-stamps` (before `/:type`, `requireAuth` only, whitelisted for CO2 `dbwins_worldfert2`), shared `resolveIsoStamp()`, fixed isolated cache bug in `routes/budget.js`, and appended dynamic ISO footer rows to Budget Part 2 & Part 3 Excel exports.
   - **Frontend (`isoStampFormat.ts`, `isoStamp.ts`, `api.ts`, `AdminReportCatalogModal.tsx`, 14 print modals + `annualBudgetDocx.ts`)**: Built 2-tab grouped **Report Catalog & Access** UI (`รายงานในคลังรายงาน` 38 vs `แบบฟอร์มเอกสารพิมพ์กระดาษ` 15 under 7 source-page headers with filter pills, single Save, Report-Center controls hidden in Tab 2), coalesced 60s TTL `useDocumentIsoStamp` hook (cleared on save), and wired bottom-right `data-testid="doc-iso-stamp"` across all 14 remaining forms (`so-booking-a4`, `paper-trail-4color`, `quotation-a4`, `scale-delivery-note`, `budget-plan-approval` + `.docx`, `budget-promo-breakdown`, `budget-disbursement`, `accounting-summary-print`, `accounting-bill-detail`, `rebate-claim-form`, `native-doc-104`/`116`/`107`, `org-hierarchy-chart`).
   - **Tests (`@verifier`, 0 defects)**: Backend `1,699/1,699 PASS` (incl. `unified-print-iso-catalog.test.js`), offline rehearsal `99/99 PASS`, Frontend `tsc -b && vite build` **PASS** (`0` errors, `2,420` modules), Frontend unit `66/66 PASS` (incl. `isoStampFormat.test.mjs`), trace `2/2 PASS`.
2. **Nightly Backup Check, UAT & PROD Deploy, and Exact-SHA Native Releases (`79d5b9db`)**:
   - Verified 21:00 nightly tasks `Ready` (`LastRes = 0`): `AUTO Backup SQL2008`, `SaleApp Backup Retention`, `SaleApp DB Maintenance`.
   - UAT (`deploy-r740.ps1 -Environment uat -Auto`): `unchanged=319 pending=0 drift=0`, receipt `D:\SaleApp\uat\deploy-logs\20261221-211427-uat-apply-79d5b9d.txt`. UAT Native Writer `PlanEnable` `85f871ceadf566b38d5bf36599c76c646043a5a5c774c2d7b41ed34a6968853a` → `NATIVE_RELEASE_APPLIED=ENABLE` (`EventId = 1271`, `ReleaseId = EAF65D78-11C1-4DD4-8226-A7D91BBED4E3`).
   - PROD (`deploy-r740.ps1 -Environment prod`): `unchanged=319 pending=0 drift=0`, receipt `D:\SaleApp\prod\deploy-logs\20261221-211609-prod-apply-79d5b9d.txt`. PROD Native Writer `PlanEnable` `ea8ea946ec68675f574efde9498599f60ba46711030d231cfa9c5328bc3c2958` → `NATIVE_RELEASE_APPLIED=ENABLE` (`EventId = 1270`, `ReleaseId = F0EA22E6-71FE-4987-AB16-10728DE1F95C`).
3. **Post-Deploy Live R740-SRV Verification**:
   - `/api/health` on `https://wfuat.duckdns.org` and `https://worldfert.duckdns.org`: **HTTP 200** (`ok: true`, `errors: 0`, `sqlserver: "up"`, `weighing: "winspeed:WGHD"`); unauthenticated `GET /api/reports/iso-stamps`: **HTTP 401** on both.
   - 7-way SHA parity: local `HEAD === main === uat === origin/main === origin/uat === /mnt/d/SaleApp/uat/app === /mnt/d/SaleApp/prod/app === 79d5b9db2e39f4feee48c971df781e9f93b443eb` (worktree list clean: `main` only).
   - SQL Server: `wf.NativeWriterContract.IsEnabled = 1` (UAT & PROD, exact `SourceRevision = 79d5b9db...`), `wf.fn_IsNativeDocumentTarget() = 1 / 1 / 0` (UAT / PROD / CO2), custom `dbo.*` triggers `0 / 0 / 0` (2 WinSpeed-native `tD_WFRedemtionHD`, `tD_WFClearCouponHD`), `OpenTran = 0`, `BlockedReqs = 0`. *(Kept local-only so SHA parity stays exact at `79d5b9db`.)*

**21 December 2026 (`5a1b645c` — Coupon WGHD Authoritative Auto-Settlement & 3-Screen UX `70fbd5e5` + Decimal Fertilizer Giveaways Migration `323` & `FM-WH-018 Rev.00` Truckscale A4 Slip) — Deployed to UAT, CO2 & PROD + Exact-SHA Decoupled Native Writer Releases.**
Commit `5a1b645c5083493a1b100a6cc53ec131f12d5ba6` (`5a1b645c`, fast-forward `uat -> main` across `origin/main` and `origin/uat`):
1. **Delivered & Verified**:
   - **Coupon Double-Deduction Fix (`70fbd5e5`, Zero SQL Migrations)**: Stage 0 `WGHD_AUTHORITATIVE` matching (`WGType='SO' AND RTRIM(Status)='3' AND DateOut IS NOT NULL` + `dbo.WGDT` `isMulti=1`), `coupon-settlement-worker.js` (60s single-flight, Primary DB only), lifecycle cleanup (`WINSPEED_103_CANCELLED`, 120m unbound `DRAFT` TTL + `ExpiresAt=NULL` on Draft SO bind, `UNSAVED_DRAFT_EXPIRED`), `GET /api/coupons/settlement-queue`, `redeemedQty`/`consumedQty`/`activeReservations[]` on `GET /api/coupons`, `overrideBeneficiary`, `cancelReservation` RBAC split (`ACCOUNTING` unattached only), and 3-screen UX upgrades (`CouponPickerModal`, `ControlTicketPage`, `ReconciliationPage`).
   - **Decimal Fertilizer Giveaways (`5a1b645c`, Migration `323_fertilizer_giveaway_decimal_qty.sql` + `down/323`)**: `wf.SalesOrderLineExt.GiveawayQtyTon DECIMAL(12,3) NULL`, `wf.fn_FormatQtyTon`, updated `wf.v_AllSalesOrderLines`, `wf.sp_ConfirmSalesOrder`, `wf.usp_WriteBookingDescription` (all prior `312`/`315`/`316`/`318` logic preserved; all giveaways excluded from `dbo.SODT`; fertilizer giveaways skip group-1005 quota withdrawal; up to 3 decimals, step `0.05`t, included in total weight/split/load-sequence/truck-bed; group `1005`/`1000` remain integer `ชิ้น`/`ใบ` with `QtyTon=0`).
   - **`FM-WH-018 Rev.00 (8/10/2569)` Truckscale A4 Print Slip**: `backend/services/weigh-slip-service.js`, `GET /api/trips/:id/weigh-slips` (`trip.view` + `tripScopeSql`), enriched `GET /api/weighing/tickets/:id`, `FmWh018WeighSlipModal.tsx` (in `TripSummaryModal` + upgraded `WeighTicketPrint.tsx`), full A4 portrait layout with `GoodTon`, `STOCode`/`STOCode2` split sub-rows, `EMDriver.FullName`/`Address`, `Remark`, BKK wall-clock seconds, and multi-slip print-all.
   - **Tests & Rehearsals**: Backend `1,694/1,694 PASS` (re-check `11/11 PASS`), offline rehearsal `99/99 PASS`, Frontend `tsc -b && vite build` **PASS** (`2,418` modules, `0` errors), Frontend unit `58/58 PASS`, trace `2/2 PASS`, rolled-back `323` UP+DOWN SQL rehearsals on `dbwins_worldfert9_uat` & `dbwins_worldfert2` **PASS** (`@@TRANCOUNT=0`).
2. **Pre-Deploy Backups, UAT, CO2, PROD Rollout & Exact-SHA Native Releases (`5a1b645c`)**:
   - UAT (`deploy-r740.ps1 -Environment uat -Auto`): `70fbd5e5` (`20261221-144542-uat-apply-70fbd5e.txt`) → `5a1b645c` (`20261221-153317-uat-apply-5a1b645.txt`, `318 unchanged; 1 applied; 4 excluded`, `pending=0 drift=0`). UAT Native Writer `PlanEnable` `bf2859f0fe1ce85e5e9d76ca193a6afa50d0d54dea1dcb778f3ad78fe73da0b3` → `NATIVE_RELEASE_APPLIED=ENABLE` (`EventId = 1127`, `ReleaseId = 53D43578-92E9-4EF5-9AFF-64C761D3967D`).
   - Verified `COPY_ONLY` pre-deploy backups (`CHECKSUM` + `RESTORE VERIFYONLY`): `D:\MSSQL\MSSQL10_50.SQL2008\Backup\dbwins_worldfert9_predeploy_20261221-155214.bak` (`2,794.7 MB`) and `D:\MSSQL\MSSQL10_50.SQL2008\Backup\dbwins_worldfert2_predeploy_20261221-155214.bak` (`1,854.7 MB`).
   - CO2 (`migrate-company.sh dbwins_worldfert2 apply`): `SALEAPP_COMPANY_MIGRATED dbwins_worldfert2 pending=0 drift=0` (`318 unchanged; 1 applied; 4 excluded`).
   - PROD (`deploy-r740.ps1 -Environment prod`): applied `323` (`318 unchanged; 1 applied; 4 excluded`, `pending=0 drift=0`); receipt `D:\SaleApp\prod\deploy-logs\20261221-155543-prod-apply-5a1b645.txt`. PROD Native Writer `PlanEnable` `f3b0977526f4c8fb658d5e84049b418be4e15b97da4173f8e9d07f51e072d9d1` → `NATIVE_RELEASE_APPLIED=ENABLE` (`EventId = 1267`, `ReleaseId = C482E685-4FC1-4659-B779-7836D78C4A6E`).
3. **Post-Deploy Live R740-SRV Verification**:
   - `/api/health` on `https://wfuat.duckdns.org` and `https://worldfert.duckdns.org`: **HTTP 200** (`version: "3.1.0"`, `sqlserver: "up"`, `weighing: "winspeed:WGHD"`).
   - 5-way SHA parity: local `HEAD === origin/main === origin/uat === /mnt/d/SaleApp/prod/app === /mnt/d/SaleApp/uat/app === 5a1b645c5083493a1b100a6cc53ec131f12d5ba6`.
   - All 3 DBs (`dbwins_worldfert9`, `dbwins_worldfert9_uat`, `dbwins_worldfert2`): Ledger **`319`** (`MaxMig = 323_fertilizer_giveaway_decimal_qty.sql`), `GiveawayQtyTon ColLen = 9`, `fn_FormatQtyTon(0.050) = '0.05'`, `DboCustomTrig = 0 / 0 / 0`, `wf.fn_IsNativeDocumentTarget() = 1 / 1 / 0`, `OpenTran = 0`, `BlockedReqs = 0`.
   - Live PROD `coupon-settlement-worker` sweep (`15:56:31–15:56:48 BKK`): **`67` settlements (`28` coupons, `1,296.7500t`)**, `DuplicateResRedemPairs = 0`, `OverSettled = 0`, `SourceConflicts = 0`, **`HasShortfall = 0`** (down from 7), `I69-04524` all 5 tickets resolved (`C6908592` `CONSUMED`, `C6908591` avail `34.0t`, `C6908590` avail `23.5t`), `Res#53` partial cut `1.0/5.0t RESERVED`, 3 orphan `DRAFT`s (`Res#1/44/58`) `CANCELLED (UNSAVED_DRAFT_EXPIRED)` with `ChangeEvent`, 9 open rows untouched. *(Kept local-only so 5-way SHA parity stays exact at `5a1b645c`.)*

**18 December 2026 (`6a79af7f` — Performance Tuning Migration 321 + DBA WinSpeed Indexes 08/10, Bag Tab 1000 / Tiered Costlist Discount / Fertilizer Giveaway RBAC / Strict Approval Center RBAC Migration 322 & POS 20 Items/Page) — Deployed to UAT, CO2 & PROD + Exact-SHA Decoupled Native Writer Releases.**
Commit `6a79af7f827fe3ea453db180d5b041fa9ba84332` (`6a79af7f`, pushed fast-forward `uat -> main` across `origin/main` and `origin/uat`):
1. **Delivered & Verified**:
   - **Migration `321_performance_wf_indexes.sql` (+ `down/321`) + DBA Scripts (`08-proposed-winspeed-indexes-v2.sql`, `10-instance-tuning-sql2008.sql`)**: 7 non-clustered `IX_wf_*` indexes on `wf.*`, 8 non-clustered `IX_wf_*` indexes on `dbo.*` (including `GoodStockQty` on `dbo.ICStockDetail` and `WGHD`/`WGDT`), `optimize for ad hoc workloads = 1`, `templog` 64 MB, `readerPool (25)`/`ownerPool (20)` + `wfReadQuery`, 20s TTL `sessionProfile`/`getVisibleScope`, unified `GET /api/approvals/counts`, `/api/master/goods/:id/image` proxy (`24.9 MB -> 133 KB`), frontend `useSocketEvents` + `AbortController` + debounce (`300ms`). UAT Load Test: **30 VUs** `P95 898.5ms / Err 0.00% / RPS 47.84`; **50 VUs** `P95 1,398.3ms / Err 0.00% / RPS 66.94`.
   - **Migration `322_bag_tab_tiered_discount_and_approval_rbac.sql` (+ `down/322`)**: New POS tab `"กระสอบ (แถม)"` (`GoodGroupID = 1000`, `GET /api/master/bag-giveaway-goods`, ฿0, auto-approved, exempt from regional quota & `wf.GiveawayWithdrawal`, excluded from `dbo.SODT`) + customizable POS tab labels; tiered discount (`<=200` auto, `201..300` `MANAGER`, `>300` `EXECUTIVE` checked against daily Costlist with zero cost leakage to sales & fail-closed `422 COSTLIST_MISSING_FOR_APPROVAL`); `so.giveaway-fertilizer` capability enabled by default across operational roles; strict `MANAGER, C_LEVEL, ADMIN` Approval Center RBAC across price, native credit, trip multi-customer, and giveaway queues (`CREDIT_MANAGER_MAX_OVER_LIMIT_AMT`, `TRIP_MANAGER_MAX_CUSTOMERS`, `wf.TripMultiCustomerApproval` table fix).
   - **POS 20 Items/Page (`d4d74e8c`)**: `CreateSODialog.tsx` `itemsPerPage = 20` (4×5 desktop grid).
   - **Tests**: Backend `1,674/1,674 PASS`, offline rehearsal `99/99 PASS`, Frontend `tsc -b && vite build` **PASS** (`2,416` modules, `0` errors), Frontend unit `54/54 PASS`, trace `2/2 PASS`, rolled-back `321`/`322` UAT & CO2 SQL rehearsals **PASS**, Wave-2 independent audit **0 P0 / 0 P1 / 0 P2**.
2. **UAT, Pre-Deploy Backups, CO2, PROD Rollout & Exact-SHA Native Releases (`6a79af7f`)**:
   - UAT (`deploy-r740.ps1 -Environment uat -Auto`): `SALEAPP_PLAN unchanged=318 pending=0 drift=0`; receipt `D:\SaleApp\uat\deploy-logs\20261218-200136-uat-apply-6a79af7.txt`; UAT Native Writer `PlanEnable` `7120b13d3dd5abd2165a8278929028072017bb5c423b4d97835f5ce7f3db2730` -> `NATIVE_RELEASE_APPLIED=ENABLE` (`ReleaseId = 7D6808CB-E6E4-4EF6-AF48-CEC59F4D88C9`).
   - Verified `COPY_ONLY` pre-deploy backups (`CHECKSUM` + `RESTORE VERIFYONLY`): `D:\MSSQL\MSSQL10_50.SQL2008\Backup\dbwins_worldfert9_predeploy_20261218-200522.bak` (`2,706.1 MB`) and `D:\MSSQL\MSSQL10_50.SQL2008\Backup\dbwins_worldfert2_predeploy_20261218-200537.bak` (`1,808.1 MB`).
   - CO2 (`migrate-company.sh dbwins_worldfert2 apply`): `SALEAPP_COMPANY_MIGRATED dbwins_worldfert2 pending=0 drift=0` (`316 unchanged; 2 applied; 4 excluded` — `321` & `322`) + `08-proposed-winspeed-indexes-v2.sql` applied on `dbwins_worldfert2` and `dbwins_worldfert9`.
   - PROD (`deploy-r740.ps1 -Environment prod`): applied `321` & `322` (`316 unchanged; 2 applied; 4 excluded`, `pending=0 drift=0`); receipt `D:\SaleApp\prod\deploy-logs\20261218-201037-prod-apply-6a79af7.txt`; PROD Native Writer `PlanEnable` `ab5f7b173e5cb1814a398e9394de3c79031efa0122be8868de2bbfa88f9a311a` -> `NATIVE_RELEASE_APPLIED=ENABLE` (`ReleaseId = C2EC4859-FAB5-4AD6-9C4D-90E1C7C89051`).
3. **Post-Deploy Live R740-SRV Verification**:
   - `/api/health` on `https://wfuat.duckdns.org` and `https://worldfert.duckdns.org`: **HTTP 200** (`version: "3.1.0"`, `errors: 0`, `sqlserver: "up"`, `weighing: "winspeed:WGHD"`).
   - 5-way SHA parity: local `HEAD === origin/main === origin/uat === /mnt/d/SaleApp/prod/app === /mnt/d/SaleApp/uat/app === 6a79af7f827fe3ea453db180d5b041fa9ba84332`.
   - All 3 DBs (`dbwins_worldfert9`, `dbwins_worldfert9_uat`, `dbwins_worldfert2`): Ledger **`318`** (`MaxMig = 322_bag_tab_tiered_discount_and_approval_rbac.sql`), `PACols = 3`, `Settings = 6`, `FertRole = 10 / 10 / 9`, `CredMgr = 3 / 3 / 3`, `CredOth = 0 / 0 / 0`, `IxTotal = 36 / 36 / 32` (`IxDbo = 12 / 12 / 8`), `DboCustomTrig = 0 / 0 / 0`, `wf.fn_IsNativeDocumentTarget() = 1 / 1 / 0`, `OptAdHoc = 1`, `OpenTran = 0`, `Blocked = 0`. *(Kept local-only so 5-way SHA parity stays exact at `6a79af7f`.)*

**17 December 2026 (`06f025fc` — Device Audit Trail & Shared-Device / Credential-Sharing Detection, Migration 320) — Deployed to UAT, CO2 & PROD + Exact-SHA Decoupled Native Writer Releases.**
Commit `06f025fc5c95e5393c36748692b0e419a502141a` (`06f025fc`, 21 files, pushed fast-forward to `origin/main` and `origin/uat`):
1. **Delivered & Verified Locally**:
   - **Migration `320_device_audit_trail_and_shared_alerts.sql` (+ `down/320`)**: Creates `wf.ClientDevice`, `wf.UserDeviceBinding`, `wf.DeviceSecurityAlert`, adds `wf.ApiAuditLog.DeviceId` + `IX_ApiAuditLog_Device_Time`, and seeds `wf.SystemSetting` (`DEVICE_ALERT_LINE_PUSH_ENABLED='false'`) with SQL Server 2008 R2 compat-80 (`-- @transaction`, idempotent, zero filtered indexes, `wf.*` only).
   - **Backend (`backend/services/device-audit.js`, `apiAudit.js`, `server.js`, `auth.js`, `ops.js`)**: Multi-layer `X-Device-Id` + `HttpOnly; SameSite=Lax` `wf_did` cookie + `X-Device-Meta` + UA parser + `SignatureHash` anchored to Primary Identity DB; 30s single-flight buffered touch flush (zero `ownerPool` starvation); shared-device `CRITICAL` alert engine (`>= 2` non-`ADMIN` `actorSub` within 30 days, `Access-As` excluded, `ADMIN` & `IsAllowedShared=1` kiosks exempted, 1h cooldown, Webhook + optional LINE OA Push); `POST /api/auth/logout` audit; PDPA RBAC (`/api/ops/devices/*`: `ADMIN` read/write, `C_LEVEL` read-only, `MANAGER`/`SALES` 403).
   - **Frontend (`deviceIdentity.ts`, `DeviceAuditTab.tsx`, `OpsStatusPage.tsx`, `api.ts`, `auth-store.ts`, `LoginPage.tsx`, `socket.ts`, `CustomersManager.tsx`, `ProfilePage.tsx`)**: Persistent UUID in `localStorage` + `IndexedDB` (retained on logout), global `deviceHeaders()`, Observability Tab #3 (`อุปกรณ์ & ตรวจจับใช้เครื่องร่วม`) after HR Analytics, Critical Alerts + Soft Signature Hints, Per-User Primary/History, All Devices Registry + Forensic Modal, and HR Analytics cross-link badges.
   - **Pre-Deploy Verification**: Backend `1,653/1,653 PASS`, offline rehearsal `99/99 PASS`, Frontend `tsc -b && vite build` **PASS (`0` errors, 2,415 modules)**, Frontend unit `46/46 PASS`, trace `2/2 PASS`, rolled-back UAT & CO2 Migration `320` rehearsal **PASS (`UP 2x` + `DOWN 2x` + `ROLLBACK`, `@@TRANCOUNT = 0`)**, local UAT live verification **PASS**.
2. **UAT, Pre-Deploy Backups, CO2, PROD Rollout & Exact-SHA Native Releases (`06f025fc`)**:
   - UAT (`deploy-r740.ps1 -Environment uat -Auto`): `SALEAPP_PLAN unchanged=316 pending=0 drift=0` (`320` pre-applied cleanly during local UAT verification); receipt `D:\SaleApp\uat\deploy-logs\20261217-231021-uat-apply-06f025f.txt`; UAT Native Writer `PlanEnable` `40c0507c23fa704fc04894bcdb8d43c561995fba6ce3e8cedf764f38d679d0d6` -> `NATIVE_RELEASE_APPLIED=ENABLE` (`ReleaseId = d0777ffa-3ead-4d2a-8eb3-78550085e547`).
   - Verified `COPY_ONLY` pre-deploy backups (`CHECKSUM` + `RESTORE VERIFYONLY`): `D:\MSSQL\MSSQL10_50.SQL2008\Backup\dbwins_worldfert9_predeploy_20261217-231231.bak` (`2702.1 MB`) and `D:\MSSQL\MSSQL10_50.SQL2008\Backup\dbwins_worldfert2_predeploy_20261217-231231.bak` (`1807.4 MB`).
   - CO2 (`migrate-company.sh dbwins_worldfert2 apply`): `SALEAPP_COMPANY_MIGRATED dbwins_worldfert2 pending=0 drift=0` (`315 unchanged; 1 applied; 4 excluded`).
   - PROD (`deploy-r740.ps1 -Environment prod`): applied `320` (`315 unchanged; 1 applied; 4 excluded`, `pending=0 drift=0`); receipt `D:\SaleApp\prod\deploy-logs\20261217-231428-prod-apply-06f025f.txt`; PROD Native Writer `PlanEnable` `b8d5a3bdc737215fe927f3615e6ff3ee53233fbce245fb996840c30462530a1f` -> `NATIVE_RELEASE_APPLIED=ENABLE` (`ReleaseId = 4cad5f51-8b8e-45da-9421-54a80334f7af`).
3. **Post-Deploy Live R740-SRV Verification**:
   - `/api/health` on `https://wfuat.duckdns.org` and `https://worldfert.duckdns.org`: **HTTP 200** (`version: "3.1.0"`, `errors: 0`, `sqlserver: "up"`, `weighing: "winspeed:WGHD"`).
   - 5-way SHA parity: local `HEAD === origin/main === origin/uat === /mnt/d/SaleApp/prod/app === /mnt/d/SaleApp/uat/app === 06f025fc5c95e5393c36748692b0e419a502141a`.
   - All 3 DBs (`dbwins_worldfert9`, `dbwins_worldfert9_uat`, `dbwins_worldfert2`): Ledger **`316`** (`MaxMig = 320_device_audit_trail_and_shared_alerts.sql`), `HasDev/HasBind/HasAlert = 1/1/1`, `ColLen = 128`, `LinePush = false`, `DboCustomTrig = 0 / 0 / 0`, `wf.fn_IsNativeDocumentTarget() = 1 / 1 / 0`, `OpenTran = 0`, `Blocked = 0`. *(Kept local-only so 5-way SHA parity stays exact at `06f025fc`.)*

**17 December 2026 (`931fbc84` — Unified Org-Grouped Sales Report, Per-Report & Position-Based Costlist Access & Remain-Delivery Perf Fix, Migration 319) — Deployed to UAT, CO2 & PROD + Exact-SHA Decoupled Native Writer Releases.**
Commit `931fbc84abeff425ec9ae6c5ebde8c683996e28a` (`931fbc84`, 51 files, pushed fast-forward to `origin/main` and `origin/uat`):
1. **Delivered & Verified Locally**:
   - **Migration `319_unified_sales_report_and_access_control.sql` (+ `down/319`)**: Creates `wf.PositionAccessPolicy` (seeded `COSTLIST_ACCESS` for `EXEC-PUR`, `EXEC-SALE`, `MGR-ACC`, `ACC-COST-MAT`) and `wf.ReportAccessRule` (compat-80, `wf.*` only).
   - **Unified Sales Performance & Target Report (`sales-performance` #2, `remain-delivery-as-of` #1, 38 reports)**: 30-day default date range, Net Sales `107–110` + SO `103` + WinSpeed Target (exact full-period / pro-rata overlap), dynamic `wf.OrgPosition` scoping/grouping, A4 Landscape per-salesperson PDF, and 2-sheet Excel export with live formulas.
   - **Strict Position-Based Costlist Access (`COSTLIST_ACCESS`)**: Position-gated `/api/costbook/*`, `costlist_sheet`, Pricelist cost columns, and all UI surfaces (default `EXEC-PUR`/`EXEC-SALE`/`MGR-ACC`/`ACC-COST-MAT` + `ADMIN`) with zero leakage and Admin UI in App Settings.
   - **Per-Report Access Control (`wf.ReportAccessRule`)**: OR Role/Position access rules, `SALES` default `pricelist_sheet` only + dynamic `reports` menu visibility, and Admin UI in App Settings.
   - **Remain-Delivery Perf & UI Crash Fixes**: `remain-delivery-as-of` `OpenCoupons` CTE (`RemaQty > 0` fast path for current/future dates) + SARGABLE `wf.SalesOrderExt` join + Windows ODBC `requestTimeout: 30000`, and `ReportsPage`/`UnifiedSalesReportView`/`LegacyReportPdfModal` stale-data `.length` guards.
   - **Pre-Commit Verification**: Backend `1,648/1,648 PASS`, offline rehearsal `99/99 PASS`, Frontend `tsc -b && vite build` **PASS** (`0` errors), Frontend unit `42/42 PASS`, trace `2/2 PASS`, rolled-back UAT & CO2 Migration `319` rehearsal **PASS**.
2. **UAT, Pre-Deploy Backups, CO2, PROD Rollout & Exact-SHA Native Releases (`931fbc84`)**:
   - UAT (`deploy-r740.ps1 -Environment uat -Auto`): applied `319` (`314 unchanged; 1 applied; 4 excluded`, `pending=0 drift=0`); receipt `D:\SaleApp\uat\deploy-logs\20261217-213801-uat-apply-931fbc8.txt`; UAT Native Writer `PlanEnable` `8d8d9bd46e29698f35ff38c9d71a0d130efffd3dc009c5162380af26007e24f1` -> `NATIVE_RELEASE_APPLIED=ENABLE`.
   - Verified `COPY_ONLY` pre-deploy backups (`CHECKSUM` + `RESTORE VERIFYONLY`): `D:\MSSQL\MSSQL10_50.SQL2008\Backup\dbwins_worldfert9_predeploy_20261217-213938.bak` (`2702 MB`) and `D:\MSSQL\MSSQL10_50.SQL2008\Backup\dbwins_worldfert2_predeploy_20261217-214000.bak` (`1807 MB`).
   - CO2 (`migrate-company.sh dbwins_worldfert2 apply`): `SALEAPP_COMPANY_MIGRATED dbwins_worldfert2 pending=0 drift=0` (`314 unchanged; 1 applied; 4 excluded`).
   - PROD (`deploy-r740.ps1 -Environment prod`): applied `319` (`314 unchanged; 1 applied; 4 excluded`, `pending=0 drift=0`); receipt `D:\SaleApp\prod\deploy-logs\20261217-214632-prod-apply-931fbc8.txt`; PROD Native Writer `PlanEnable` `1d93b603b7edfe84418a5371f659c7589c445c1c90658a11bab569898f4b8df0` -> `NATIVE_RELEASE_APPLIED=ENABLE` (`ReleaseId = 9D402480-C11E-49ED-90BE-02022E756F74`).
3. **Post-Deploy Live R740-SRV Verification**:
   - `/api/health` on `https://wfuat.duckdns.org` and `https://worldfert.duckdns.org`: **HTTP 200** (`version: "3.1.0"`, `errors: 0`, `sqlserver: "up"`).
   - 5-way SHA parity: local `HEAD === origin/main === origin/uat === /mnt/d/SaleApp/prod/app === /mnt/d/SaleApp/uat/app === 931fbc84abeff425ec9ae6c5ebde8c683996e28a`.
   - All 3 DBs (`dbwins_worldfert9`, `dbwins_worldfert9_uat`, `dbwins_worldfert2`): Ledger **`315`** (`MaxMig = 319_unified_sales_report_and_access_control.sql`), `DboCustomTrig = 0 / 0 / 0`, `wf.fn_IsNativeDocumentTarget() = 1 / 1 / 0`, `OpenTran = 0`, `HasCostPol = 1 / 1 / 1`, `HasRptRule = 1 / 1 / 1`. *(Kept local-only so 5-way SHA parity stays exact at `931fbc84`.)*

**17 December 2026 (`c905c10c` — Release `v3.1.0`: Sequential `sales-attribution`, Transaction Rollback Leak Hardening & Repo-Wide Transaction Concurrency Audit) — Deployed to UAT & PROD + Exact-SHA Decoupled Native Writer Releases.**
Commit `c905c10c98413da0e920ddeb4603fb4563b39ba4` (`c905c10c`, annotated tag `v3.1.0`, 22 files, pushed fast-forward to `origin/main` and `origin/uat`, 0 new SQL migrations):
1. **Delivered & Verified Locally**:
   - **Sales Attribution Single-Flight Fix & Schema Cache (`backend/services/sales-attribution.js`)**: Replaced `Promise.all` inside `resolveSalesAttribution` with strictly sequential `await` calls so calling with `txQueryFn(tx)` (single `mssql.Transaction`) never triggers `EREQINPROG`; added per-`(target, dbName, table)` positive-only caching for `hasAttributionColumns` and `hasSalesAttributionLogTable`.
   - **Transaction Rollback Hardening (`backend/services/transaction-execution.js`)**: Always captures `tx._acquiredConnection`; added `recoverFailedRollback` to cancel `_activeRequest`, wait briefly, retry `tx.rollback()` once, and on persistent failure mark `hasError = true`, close the physical connection (immediately terminating the SQL Server SPID and releasing all locks/applocks), detach from `tx`, and release back to `tx.parent` so `tarn` discards it without leaking pool slots or `open_tran = 1` sessions.
   - **Repo-Wide Transaction Concurrency & Manual Rollback Audit**: Fixed 3 manual `tx.rollback()` + early `return` paths inside `wfTransaction` (`backend/routes/so.js`) to throw 403 cleanly, and serialized `Promise.all` calls executing on a single transaction in `backend/routes/pricebook.js`, `backend/services/promotion-budget.js`, `backend/services/budget-disbursements.js`, and `backend/routes/auth.js`.
   - **Release `v3.1.0` & Regression Tests**: Bumped version `3.0.0 -> 3.1.0` across 6 package/lock files, updated `CLAUDE.md` & `docs/deploy/r740/README.md`, added `docs/deploy/r740/RELEASE-3.1.0.md` (+ `.gitignore` whitelist), extended `backend/tests/sales-attribution.test.js` with a strict single-flight `txQueryFn` mock, and added `backend/tests/transaction-rollback-hardening.test.js`.
   - **Verification**: `DB_MODE=local REBATE_POOL_103_ENABLED=false npm --prefix backend test` **1,633/1,633 PASS**; `test:rehearsal:offline` **99/99 PASS**; `node --test WSSale-App/tests/*.test.mjs` **37/37 PASS**; `test:trace` **2/2 PASS**; `tsc -b && vite build` **PASS (`0` errors, 2,411 modules)**.
2. **UAT & PROD Rollout + Exact-SHA Native Releases (`c905c10c`, `v3.1.0`)**:
   - UAT (`deploy-r740.ps1 -Environment uat -Auto`): `unchanged=314 pending=0 drift=0`; receipt `D:\SaleApp\uat\deploy-logs\20261217-091321-uat-apply-c905c10.txt`; UAT Native Writer `PlanEnable` `f9d1484e2bc4e501a6e9959c64a536590d9847ec35e27eea261dc01081e23a94` -> `NATIVE_RELEASE_APPLIED=ENABLE` (`ReleaseId = D99CAB18-8E4E-4106-AD2D-AF93AA93DA2A`).
   - PROD (`deploy-r740.ps1 -Environment prod`): `unchanged=314 pending=0 drift=0`; receipt `D:\SaleApp\prod\deploy-logs\20261217-091706-prod-apply-c905c10.txt`; PROD Native Writer `PlanEnable` `e5a358bc83b531b64ed5c9010270090a87486c33812f3913743d1a9abf25a785` -> `NATIVE_RELEASE_APPLIED=ENABLE` (`ReleaseId = 25C6A289-C14C-4A7B-A091-91F04565ADB7`).
3. **Post-Deploy Live R740-SRV Verification**:
   - `/api/health` on `https://wfuat.duckdns.org` and `https://worldfert.duckdns.org`: **HTTP 200** (`version: "3.1.0"`, `ok: true`, `errors: 0`, `sqlserver: "up"`).
   - SQL Server live state: `OpenTran = 0`, `Blocked = 0`, `DboCustomTrig = 0`, `wf.fn_IsNativeDocumentTarget() = 1`, Ledger **`314`** (through `318`).
   - 5-way SHA parity: local `HEAD === origin/main === origin/uat === /mnt/d/SaleApp/prod/app === /mnt/d/SaleApp/uat/app === c905c10c98413da0e920ddeb4603fb4563b39ba4`. *(Kept local-only so 5-way SHA parity stays exact at `c905c10c` for tonight's 21:00 nightly UAT refresh.)*

**16 December 2026 (`53579035` — Fix Missing WinSpeed `EmpID` on `103 -> 107` & `Quotation 102 -> 113` via Customer Primary Fallback, 3-Party Attribution Logging & Dec 2569 Repair, Migration 318) — Deployed to UAT, CO2 & PROD + Exact-SHA Decoupled Native Writer Releases + Repaired on UAT & PROD.**
Commit `535790351dadadc9ec59fb09ac4b33872fd75c72` (`53579035`, 27 files, pushed fast-forward to `origin/main` and `origin/uat`):
1. **Delivered & Verified Locally**:
   - **Migration `318_sales_emp_attribution_and_3party_log.sql` (+ `down/`)**: Adds `CustomerPrimaryEmpId`, `CustomerPrimarySalesUserId`, `ResolvedEmpId`, and `EmpIdSource` to `wf.SalesOrder`, `wf.SalesOrderExt`, and `wf.Quotation`; creates append-only `wf.SalesAttributionLog` + 4 indexes; adds `wf.usp_ResolveCustomerPrimarySalesperson` (`dbo.EMCustMultiEmp` Default -> first `EMCustMultiEmp` -> `wf.CustomerExt` -> `dbo.EMCust.BillEmp`, each verified in `dbo.EMSales`) and `wf.usp_ResolveOrderSalesperson` (3-party rule: direct sales uses `SELF_SALES`, while non-sales direct or Access-As/on-behalf resolves to customer primary salesperson and aligns `SalesUserId` so WinSpeed targets, Rebate pool, and giveaway quotas stay consistent); updates `wf.sp_SyncDraftNative103` and `wf.sp_ConfirmSalesOrder` (preserving `315`/`316`) to persist snapshots, write `dbo.SOHD.EmpID`/`DeptID`, and log `CONFIRM`.
   - **Backend & Frontend**: Adds `backend/services/sales-attribution.js`, `GET /api/so/sales-attribution-preview`, draft/update/confirm integration in `so.js` and `draft-confirmation.js`, fixes `quotation.js` (`syncNativeQuotation` replaces hardcoded `empId || 1000` / `DeptID = 1000`), extends `record-trace.js` + `trips.js`, and updates `RecordTracePopover.tsx`, `CreateSODialog.tsx`, `QuotationPage.tsx`, and 6 portal views with 3-party owner/customer-primary/actor trace and live fallback warning banners.
   - **Repair Tooling**: Adds `backend/scripts/repair-dec2569-null-empid.js` (dry-run default / `--apply`) and one-off single-transaction admin T-SQL execution path for `dbo.SOHD`/`dbo.SOInvHD`.
   - **Verification**: `DB_MODE=local REBATE_POOL_103_ENABLED=false npm --prefix backend test` **1,626/1,626 PASS** (incl. `sales-attribution.test.js`); `test:rehearsal:offline` **99/99 PASS**; `node --test WSSale-App/tests/*.test.mjs` **37/37 PASS**; `test:trace` **2/2 PASS**; `tsc -b && vite build` **PASS (`0` errors)**; rolled-back UAT `wf.usp_ResolveOrderSalesperson` SQL suite **4/4 PASS (`@@TRANCOUNT = 0`)**.
2. **UAT, Pre-Deploy Backups, CO2, PROD Rollout, Exact-SHA Native Releases & Dec 2569 Repair (`53579035`)**:
   - UAT (`deploy-r740.ps1 -Environment uat -Auto`): applied `318` (`313 unchanged; 1 applied; 4 excluded`, `pending=0 drift=0`); receipt `D:\SaleApp\uat\deploy-logs\20261216-071150-uat-apply-5357903.txt`; UAT Native Writer `PlanEnable` `72c279701a551dd19639cb872ecaaac34782f80e36e60b140f94f1f6b6c1de5c` -> `NATIVE_RELEASE_APPLIED=ENABLE` (`ReleaseId = B00EB749-7E3D-4ACE-B498-79CB238A86D8`).
   - Verified `COPY_ONLY` pre-deploy backups (`CHECKSUM` + `RESTORE VERIFYONLY`): `D:\MSSQL\MSSQL10_50.SQL2008\Backup\dbwins_worldfert9_predeploy_20261216-071453.bak` and `D:\MSSQL\MSSQL10_50.SQL2008\Backup\dbwins_worldfert2_predeploy_20261216-071453.bak`.
   - CO2 (`migrate-company.sh dbwins_worldfert2 apply`): `SALEAPP_COMPANY_MIGRATED dbwins_worldfert2 pending=0 drift=0` (`313 unchanged; 1 applied; 4 excluded`).
   - PROD (`deploy-r740.ps1 -Environment prod`): applied `318` (`313 unchanged; 1 applied; 4 excluded`, `pending=0 drift=0`); receipt `D:\SaleApp\prod\deploy-logs\20261216-072000-prod-apply-5357903.txt`; PROD Native Writer `PlanEnable` `2c985572d3044f68e7b7f52b3a725e5127bf2fd7d307b418e98e5b2f75d5b932` -> `NATIVE_RELEASE_APPLIED=ENABLE` (`ReleaseId = 9300A9A2-DA27-4EF6-A0F5-E54BA249617A`).
   - **Dec 2569 Repair Applied (`UAT` & `PROD`)**: Dry-run (`repair-dec2569-null-empid.js`) found 59 affected Sale-App chains since `2026-12-01` (`null103=37`, `null104=7`, `null202=7`, `unresolvedChainCount=0`). Single-transaction admin T-SQL repair committed identically on UAT and PROD (`Applied103=37, AppliedExt=40, AppliedSo=19, Applied104=7, Applied202=7, AppliedLogs=51`); post-repair dry-run confirmed `null103Count=0, nullExtCount=0, null104Count=0, null202Count=0, null107Count=0, openDraftsMissingCount=0`.
3. **Post-Deploy Live R740-SRV Verification**:
   - Sample check: `I69-05649` (`103`), `I69-04996` (`104`), and `I69-04996` (`202`) all carry `EmpID = 8011` (`103`/`104` `DeptID = 1000`); remaining NULL `EmpID` on Sale-App Dec 2569 `103`/`104`/`202` = **0**; `wf.SalesAttributionLog` (`BACKFILL_REPAIR`) = **51 rows**.
   - `/api/health` on `https://wfuat.duckdns.org` and `https://worldfert.duckdns.org`: **HTTP 200** (`ok: true`, `sqlserver: "up"`, `weighing: "winspeed:WGHD"`).
   - 5-way SHA parity: local `HEAD === origin/main === origin/uat === /mnt/d/SaleApp/prod/app === /mnt/d/SaleApp/uat/app === 535790351dadadc9ec59fb09ac4b33872fd75c72`.
   - All 3 DBs (`dbwins_worldfert9`, `dbwins_worldfert9_uat`, `dbwins_worldfert2`): Ledger **`314`** (`MaxMig = 318_sales_emp_attribution_and_3party_log.sql`), `DboCustomTrig = 0 / 0 / 0`, `wf.fn_IsNativeDocumentTarget() = 1 / 1 / 0`, `NativeWriterContract.IsEnabled = 1` (PROD & UAT). *(Kept local-only so `origin/main === origin/uat === server HEAD` stays at `53579035`.)*

**16 December 2026 (`d031a9e4` — Fix `chk_SO_Status` `'DELETED'` Conflict on Sale Trip/SO Delete & Harden All `'DELETED'` Filters, Migration 317) — Deployed to UAT, CO2 & PROD + Exact-SHA Decoupled Native Writer Releases.**
Commit `d031a9e4bd001f136ca461c24df04e101783fdce` (`d031a9e4`, 12 files, pushed fast-forward to `origin/main` and `origin/uat`):
1. **Delivered & Verified Locally**:
   - **Migration `317_allow_deleted_so_status.sql` (+ `down/`)**: Safely drops `wf.chk_SO_Status` (plus any dynamic `Status` CHECK constraint on `wf.SalesOrder`) and recreates `chk_SO_Status` allowing `('DRAFT', 'CONFIRMED', 'PICKING', 'LOADED', 'SHIPPED', 'IMPORTED', 'CANCELLED', 'QUOTATION', 'DELETED')`. Rollback safeguards against active `Status = 'DELETED'` rows via `RAISERROR`.
   - **Backend Fixes (`so.js`, `coupon-service.js`, `quotation.js`, `master.js`, `reports.js`, `trip-record-scope.js`)**: Adds `releaseRebateOnCancel` in `POST /api/so/bulk-cancel-delete` (`op === 'DELETE'`), blocks `'DELETED'` in `PATCH /api/so/:id/cancel`, and excludes `'DELETED'` across legacy coupon validation, quotation cancel restore, truck stats/history, status report CTE, and `wf.v_TripMember` scope queries.
   - **Verification**: `DB_MODE=local REBATE_POOL_103_ENABLED=false npm --prefix backend test` **1,620/1,620 PASS** (incl. `so-status-deleted-constraint.test.js`); `test:rehearsal:offline` **99/99 PASS**; rolled-back UAT `317` `UPDATE Status='DELETED'` SQL test **PASS (`@@TRANCOUNT = 0`)**.
2. **UAT, Pre-Deploy Backups, CO2, PROD Rollout & Exact-SHA Native Releases (`d031a9e4`)**:
   - UAT (`deploy-r740.ps1 -Environment uat -Auto`): applied `317` (`312 unchanged; 1 applied; 4 excluded`, `pending=0 drift=0`); receipt `D:\SaleApp\uat\deploy-logs\20261216-054200-uat-apply-d031a9e.txt`; UAT Native Writer `PlanEnable` `17a4ddbfadeff4edbd5f83d81752f93de62b3033fa9741f511484f538972eae2` -> `NATIVE_RELEASE_APPLIED=ENABLE` (`ReleaseId = AB3BFCC6-78E7-498D-B476-094F01D896A0`).
   - Verified `COPY_ONLY` pre-deploy backups (`CHECKSUM` + `RESTORE VERIFYONLY`): `D:\MSSQL\MSSQL10_50.SQL2008\Backup\dbwins_worldfert9_predeploy_20261216-055514.bak` and `D:\MSSQL\MSSQL10_50.SQL2008\Backup\dbwins_worldfert2_predeploy_20261216-055532.bak`.
   - CO2 (`migrate-company.sh dbwins_worldfert2 apply`): `SALEAPP_COMPANY_MIGRATED dbwins_worldfert2 pending=0 drift=0` (`312 unchanged; 1 applied; 4 excluded`).
   - PROD (`deploy-r740.ps1 -Environment prod`): applied `317` (`312 unchanged; 1 applied; 4 excluded`, `pending=0 drift=0`); receipt `D:\SaleApp\prod\deploy-logs\20261216-055733-prod-apply-d031a9e.txt`; PROD Native Writer `PlanEnable` `e31b6e416ab523d972167de44f92b0f5d3161c0be2c37a4ceb1ce3b8002e4ccd` -> `NATIVE_RELEASE_APPLIED=ENABLE` (`ReleaseId = A93BED9F-71EB-476A-8633-D24E1A9C59C0`).
3. **Post-Deploy Live R740-SRV Verification**:
   - `/api/health` on `https://wfuat.duckdns.org` and `https://worldfert.duckdns.org`: **HTTP 200** (`ok: true`, `sqlserver: "up"`, `weighing: "winspeed:WGHD"`).
   - 5-way SHA parity: local `HEAD === origin/main === origin/uat === /mnt/d/SaleApp/prod/app === /mnt/d/SaleApp/uat/app === d031a9e4bd001f136ca461c24df04e101783fdce`.
   - All 3 DBs (`dbwins_worldfert9`, `dbwins_worldfert9_uat`, `dbwins_worldfert2`): Ledger **`313`** (`MaxMig = 317_allow_deleted_so_status.sql`), `chk_SO_Status` includes `'DELETED'`, `DboCustomTrig = 0 / 0 / 0`, `wf.fn_IsNativeDocumentTarget() = 1 / 1 / 0`, `NativeWriterContract.IsEnabled = 1` (PROD & UAT). `T6912-0055` (`TripId = 61`, `I69-05742` & `I69-05743`) preserved in `DRAFT` for user deletion test. *(Kept local-only so `origin/main === origin/uat === server HEAD` stays at `d031a9e4`.)*

**16 December 2026 (`144e0b1f` — Zero-Price Promotional Control-Ticket Bookings `ตั๋วคุมส่งเสริมการขาย 0 บาท`, Migration 316) — Deployed to UAT, CO2 & PROD + Exact-SHA Decoupled Native Writer Releases + Full Post-Deploy Verification.**
Commit `144e0b1fe59be74e60fd6af6d023048c2cc6e5cd` (`144e0b1f`, 27 files, pushed fast-forward to `origin/main` and `origin/uat`):
1. **Historical 2569 Audit & Delivered Changes**:
   - **Historical PROD Audit (`2026-01-01`..`2026-12-16`)**: Audited **307** zero-price promo/reward control-ticket `103`s (`237` Jan–Sep + `70` Oct–Dec): **100% `K` book**, **100% `FreeFlag = 'N'`**, `GoodPrice2 = 0`, `SOHDRemark` L1 = exact `TransRegistration` (40–58 chars) without `ไม่ใช้รถบรรทุก`, `198/198` issued `AI -> 104 -> WFCoupon(D, GoodPrice=0) -> 202(0)`.
   - **Migration `316_promo_zero_control_ticket.sql` (+ `down/`)**: Adds `IsPromoZeroControlTicket BIT` (`wf.SalesOrder`, `wf.SalesOrderExt`), widens `wf.SalesOrder.TruckPlate` & `wf.SalesTrip.TransRegistration` to `NVARCHAR(100)` + refreshes `wf.v_AllSalesOrders`, updates `wf.usp_WriteBookingDescription` to omit `ไม่ใช้รถบรรทุก` on `ตั๋วคุม%`, updates `wf.sp_SyncDraftNative103` & `wf.sp_ConfirmSalesOrder`, and extends `wf.usp_WarehouseStartPickingIssue104` / `wf.usp_WriteNativeDelivery` for verified `IsPromoZeroControlTicket = 1` + `K` book + `ตั๋วคุม%` orders.
   - **Backend & Frontend**: Server-verified price/cost/rebate exemptions (`price-authority.js`, `cost-authority.js`, `rebate-booking-decisions.js`, `plate-utils.js`), `SALES` draft creation / `so.control-ticket` confirm enforcement (`so.js`, `trips.js`, `draft-confirmation.js`), `104`/`107` 0-baht support (`native-document-plan.js`, `warehouse-picking-104.js`, `native-document-service.js`), POS preset selector + auto-sync + truck-picker overflow fix (`CreateSODialog.tsx`, `TripSummaryModal.tsx`, `SaleTripManager.tsx`, `bookingDescription.ts`, `plate.ts`).
   - **Verification**: `npm --prefix backend test` (`DB_MODE=local`, `REBATE_POOL_103_ENABLED=false`) **1,614/1,614 PASS** (incl. `promo-zero-control-ticket.test.js`); `test:rehearsal:offline` **99/99 PASS**; `WSSale-App/tests/*.test.mjs` **36/36 PASS**; `test:trace` **2/2 PASS**; `tsc -b && vite build` **PASS (0 errors, 2,411 modules)**; rolled-back live UAT E2E SQL smoke test **PASS** (`103 -> AI -> 104 -> WFCoupon D6907033 GoodPrice=0 -> 202`, negative control `ND_ZERO_LINE_UNVERIFIED` / `ND_DELIVERY_LINES_CHANGED`).
2. **UAT, Pre-Deploy Backups, CO2, PROD Rollout & Exact-SHA Native Releases (`144e0b1f`)**:
   - UAT (`deploy-r740.ps1 -Environment uat -Auto`): applied `316` (`311 unchanged; 1 applied; 4 excluded`, `pending=0 drift=0`); receipt `D:\SaleApp\uat\deploy-logs\20261216-031429-uat-apply-144e0b1.txt`; UAT Native Writer `PlanEnable` `49e9933db8f26e21767dc825900299dece50e30333a49baee2d03118f5e0f205` -> `NATIVE_RELEASE_APPLIED=ENABLE` (`ReleaseId = 39A97665-AB71-418F-AD77-2CBDA37979BB`).
   - Verified `COPY_ONLY` pre-deploy backups (`CHECKSUM` + `RESTORE VERIFYONLY`): `D:\MSSQL\MSSQL10_50.SQL2008\Backup\dbwins_worldfert9_predeploy_20261216-032658.bak` (`2699 MB`) and `D:\MSSQL\MSSQL10_50.SQL2008\Backup\dbwins_worldfert2_predeploy_20261216-032715.bak` (`1807 MB`).
   - CO2 (`migrate-company.sh dbwins_worldfert2 apply`): `SALEAPP_COMPANY_MIGRATED dbwins_worldfert2 pending=0 drift=0` (`311 unchanged; 1 applied; 4 excluded`).
   - PROD (`deploy-r740.ps1 -Environment prod`): applied `316` (`311 unchanged; 1 applied; 4 excluded`, `pending=0 drift=0`); receipt `D:\SaleApp\prod\deploy-logs\20261216-043104-prod-apply-144e0b1.txt`; PROD Native Writer `PlanEnable` `14e5c030a77d18d3478ab0879d66eabcc3e55db1b3ec61f7b72bae3298ce70e3` -> `NATIVE_RELEASE_APPLIED=ENABLE` (`ReleaseId = AA5CD8A1-CB53-461D-BCB2-DAD8DF2C20B6`).
3. **Post-Deploy Live R740-SRV Verification**:
   - `/api/health` on `https://wfuat.duckdns.org` and `https://worldfert.duckdns.org`: **HTTP 200** (`ok: true`, `sqlserver: "up"`, `weighing: "winspeed:WGHD"`).
   - 5-way SHA parity: local `HEAD === origin/main === origin/uat === /mnt/d/SaleApp/prod/app === /mnt/d/SaleApp/uat/app === 144e0b1fe59be74e60fd6af6d023048c2cc6e5cd`.
   - All 3 DBs (`dbwins_worldfert9`, `dbwins_worldfert9_uat`, `dbwins_worldfert2`): Ledger **`312`** (`MaxMig = 316_promo_zero_control_ticket.sql`), `HasCol = 1`, `TruckLen = 200`, `TripLen = 200`, `DboCustomTrig = 0 / 0 / 0`, `wf.fn_IsNativeDocumentTarget() = 1 / 1 / 0`, `NativeWriterContract.IsEnabled = 1` (PROD & UAT). Task `AUTO Backup SQL2008` is `Ready` (`NextRunTime: 12/16/2026 9:00:00 PM`). *(Kept local-only so `origin/main === origin/uat === server HEAD` stays at `144e0b1f`.)*

**16 December 2026 (`35406c3d` — Compact 3-Line WinSpeed `SOHDRemark` with `I`/`K` and `C`/`D` Refs, Migration 315) — Deployed to UAT, CO2 & PROD + Exact-SHA Decoupled Native Writer Releases + Dec 2569 Repair Applied (`@Apply = 1`, 29/29 Docs) on UAT & PROD.**
Commit `35406c3d5e91b255d6e77c06218ae8fc5c43fe5b` (`35406c3d`, 12 files, pushed fast-forward to `origin/main` and `origin/uat`):
1. **Delivered & Verified Locally**:
   - **Migration `315_compact_booking_description_3lines_and_refs.sql` (+ `down/`)**: Adds `wf.fn_ShortCutTicketGoodName`, `wf.fn_BookingNoteRowsMax`, and `wf.usp_AppendBookingTextMax` (120-char ceiling); updates `wf.usp_WriteBookingDescription` to combine mixed cut-ticket lines (`รับพร้อม ... ตัดตั๋ว`), emit grouped `อ้างอิง <I/K> (<C/D>, ...)` on both mixed and pure cut-ticket orders (with pre-312 `wf.CouponReservation` fallback), pack secondary items with `' / '` <= 120 chars (keeping standalone `ตั๋วคุม ...`), and updates `wf.sp_SyncDraftNative103` to enforce `(ตัดตั๋ว)` on pure cut-ticket `TransRegistration`.
   - **Backend & Frontend (`backend/routes/so.js`, `bookingDescription.ts`, `CreateSODialog.tsx`, tests)**: Exposes `RefCouponSourceDocuNo` (`I`/`K`) and pre-312 `IsCouponDrawn` fallback, aligns preview 1:1 with SQL (`/120` counter + >3-line overflow warning).
   - **Verification**: `npm --prefix backend test` (`DB_MODE=local`, `REBATE_POOL_103_ENABLED=false`) **1,604/1,605** (1 pre-existing 15s PowerShell timeout flake in `native-writer-release.test.js:12`, passed **37/37** on immediate re-run with remark suites); `test:rehearsal:offline` **99/99 PASS**; `node --test WSSale-App/tests/*.test.mjs` **34/34 PASS**; `test:trace` **2/2 PASS**; `tsc -b && vite build` **PASS (0 errors, 2,411 modules)**; rolled-back UAT 29-doc rehearsal **PASS**.
2. **UAT, Pre-Deploy Backups, CO2, PROD Rollout & Exact-SHA Native Releases (`35406c3d`)**:
   - UAT (`deploy-r740.ps1 -Environment uat -Auto`): applied `315` (`310 unchanged; 1 applied; 4 excluded`, `pending=0 drift=0`); receipt `D:\SaleApp\uat\deploy-logs\20261216-010014-uat-apply-35406c3.txt`; UAT Native Writer `PlanEnable` `c23e8c625f4c779fe2b9e11d74ae67944ace34e00baff927d2d9f48ccf135b9c` -> `NATIVE_RELEASE_APPLIED=ENABLE` (`ReleaseId = 42C6A3DB-80D4-400D-A209-2D349FC38C67`); Dec 2569 repair (`@Apply = 1`) updated **29/29** open docs (`Overflow = 0`), re-preview `Changed = 0`.
   - Verified `COPY_ONLY` pre-deploy backups (`CHECKSUM` + `RESTORE VERIFYONLY`): `D:\MSSQL\MSSQL10_50.SQL2008\Backup\dbwins_worldfert9_predeploy_20261216-012213.bak` (`2699 MB`) and `D:\MSSQL\MSSQL10_50.SQL2008\Backup\dbwins_worldfert2_predeploy_20261216-012230.bak` (`1807 MB`).
   - CO2 (`migrate-company.sh dbwins_worldfert2 apply`): `SALEAPP_COMPANY_MIGRATED dbwins_worldfert2 pending=0 drift=0` (`310 unchanged; 1 applied; 4 excluded`).
   - PROD (`deploy-r740.ps1 -Environment prod`): applied `315` (`310 unchanged; 1 applied; 4 excluded`, `pending=0 drift=0`); receipt `D:\SaleApp\prod\deploy-logs\20261216-012518-prod-apply-35406c3.txt`; PROD Native Writer `PlanEnable` `61e654ded66ae45f033ffa74123c42566c68861b68d19a8061c6df8ad2959d90` -> `NATIVE_RELEASE_APPLIED=ENABLE` (`ReleaseId = CD18F2B6-B244-4AD7-863B-7663366FFA53`).
3. **PROD Dec 2569 Repair (`@Apply = 1`) & Post-Deploy Live Verification**:
   - `sql/one-off/20261216_repair_dec_so_remark_3lines_and_refs.sql` (`@Apply = 0` dry-run: `29/29`, `Overflow = 0`; `@Apply = 1`: `REPAIR COMMITTED SUCCESSFULLY`, `29/29` updated; re-preview `@Apply = 0`: `Changed = 0`). Spot-checks: `I69-05734` (`292044`) 3 lines / max 87c with `อ้างอิง I69-04524 (C6908595, C6908592, C6908591)`; `I69-05728` (`292038`) `TransRegistration = ชบ74-5445 (ตัดตั๋ว)` + L2 `อ้างอิง I69-04903 (C6909238)`.
   - `/api/health` on `https://wfuat.duckdns.org` and `https://worldfert.duckdns.org`: **HTTP 200** (`ok: true`, `sqlserver: "up"`, `weighing: "winspeed:WGHD"`).
   - 5-way SHA parity: local `HEAD === origin/main === origin/uat === /mnt/d/SaleApp/prod/app === /mnt/d/SaleApp/uat/app === 35406c3d5e91b255d6e77c06218ae8fc5c43fe5b`.
   - All 3 DBs (`dbwins_worldfert9`, `dbwins_worldfert9_uat`, `dbwins_worldfert2`): Ledger **`311`** (`MaxMig = 315_compact_booking_description_3lines_and_refs.sql`), `DboCustomTrig = 0 / 0 / 0`, `wf.fn_IsNativeDocumentTarget() = 1 / 1 / 0`, `NativeWriterContract.IsEnabled = 1` (PROD & UAT). Task `AUTO Backup SQL2008` is `Ready` (`NextRunTime: 12/16/2026 9:00:00 PM`). *(Kept local-only so `origin/main === origin/uat === server HEAD` stays at `35406c3d`.)*

**10 December 2026 (`a99110f8` — Sale Owner & Creator/Last-Editor Trace across Trips, Orders & Quotations, Migration 314) — Deployed to UAT, CO2 & PROD + Exact-SHA Decoupled Native Writer Releases + Ready for 21:00 Nightly Backup/Restore.**
Commit `a99110f89737424e40defbd2d2a5416ead78779b` (`a99110f8`, 37 files, pushed fast-forward to `origin/main` and `origin/uat`):
1. **Delivered & Verified Locally**:
   - **Migration `314_record_owner_and_audit_trace.sql` (+ `down/`)**: Adds `wf.*`-only nullable trace columns (`CreatedActorUserId`, `EnteredByUserId`, `EnteredActorUserId`, `UpdatedBy`, `UpdatedActorUserId`, `UpdatedAt`) across `wf.SalesTrip`, `wf.SalesOrder`, `wf.SalesOrderExt`, and `wf.Quotation` (SQL Server 2008 R2 compat 80, zero `dbo.*` / `wf.sp_ConfirmSalesOrder` edits) plus idempotent backfill from `wf.SalesOrderAudit`, `SaleConfirmedBy`, `WarehouseAckBy`, and `SalesUserId`.
   - **Backend (`request-context.js`, `record-trace.js`, `trips.js`, `so.js`, `quotation.js`, `edit-requests.js`, services)**: Stamps creator/actor & last-editor on every mutation, normalizes `wf.SalesTrip.CreatedAt` (`GETDATE()` UTC+7) via `DATEADD(hour, -7, t.CreatedAt)` so API returns true UTC ISO, exposes `saleOwners[]` + `EMEmp` fallback + creator/updater/Access-As actor fields across all trip/SO/quotation read endpoints.
   - **Frontend (`RecordTracePopover.tsx`, `SaleOwnerBadge`, `recordTrace.ts`, 6 screens)**: Displays always-visible Sale Owner + compact `History` Trace popover (`เจ้าของบิล (ผู้ขาย)` + `สร้างแทน`, `สร้างโดย`, `แก้ไขล่าสุด`, Access-As actor) consistently for all roles across `SaleTripManager`, `SaleTripBoardPage`, `TripSummaryModal`, `SODetailsPanel`, `QuotationPage`, `StorePortal` & `PickingQueue`.
   - **Verification**: `npm --prefix backend test` (`DB_MODE=local`, `REBATE_POOL_103_ENABLED=false`) **1,598/1,598 PASS**; `test:rehearsal:offline` **99/99 PASS**; `node --test WSSale-App/tests/*.test.mjs` **25/25 PASS**; `WSSale-App run test:trace` **2/2 PASS**; `WSSale-App run build` **PASS (0 errors, 2,411 modules)**.
2. **UAT, Pre-Deploy Backups, CO2, PROD Rollout & Exact-SHA Native Releases (`a99110f8`)**:
   - UAT (`deploy-r740.ps1 -Environment uat -Auto`): applied `314` (`309 unchanged; 1 applied; 4 excluded`, `pending=0 drift=0`); receipt `D:\SaleApp\uat\deploy-logs\20261210-003235-uat-apply-a99110f.txt`; UAT Native Writer `PlanEnable` `f163ed196dcdf4f8f51012d1f47a3d7facd193bf00fef6dfbf0b4ccbf7f895cf` -> `NATIVE_RELEASE_APPLIED=ENABLE` (`ReleaseId = 9A180205-1845-4FCE-BDCE-ECC5270BE5B7`).
   - Verified `COPY_ONLY` pre-deploy backups (`CHECKSUM` + `RESTORE VERIFYONLY`): `D:\MSSQL\MSSQL10_50.SQL2008\Backup\dbwins_worldfert9_predeploy_20261210-003518.bak` (`2700 MB`) and `D:\MSSQL\MSSQL10_50.SQL2008\Backup\dbwins_worldfert2_predeploy_20261210-003534.bak` (`1807 MB`).
   - CO2 (`migrate-company.sh dbwins_worldfert2 apply`): `SALEAPP_COMPANY_MIGRATED dbwins_worldfert2 pending=0 drift=0` (`309 unchanged; 1 applied; 4 excluded`).
   - PROD (`deploy-r740.ps1 -Environment prod`): applied `314` (`309 unchanged; 1 applied; 4 excluded`, `pending=0 drift=0`); receipt `D:\SaleApp\prod\deploy-logs\20261210-003733-prod-apply-a99110f.txt`; PROD Native Writer `PlanEnable` `2067b209e05f8bb6f9704d4126c6f63778aceccd05af9c5aa31a29d1b4475c5d` -> `NATIVE_RELEASE_APPLIED=ENABLE` (`ReleaseId = 88875DD1-8E0B-48E8-94F4-2DB38D5EFE1B`).
3. **Post-Deploy Live R740-SRV Verification**:
   - `/api/health` on `https://wfuat.duckdns.org` and `https://worldfert.duckdns.org`: **HTTP 200** (`ok: true`, `sqlserver: "up"`, `weighing: "winspeed:WGHD"`).
   - 5-way SHA parity: local `HEAD === origin/main === origin/uat === /mnt/d/SaleApp/prod/app === /mnt/d/SaleApp/uat/app === a99110f89737424e40defbd2d2a5416ead78779b`.
   - All 3 DBs (`dbwins_worldfert9`, `dbwins_worldfert9_uat`, `dbwins_worldfert2`): Ledger **`310`** (`MaxMig = 314_record_owner_and_audit_trace.sql`), all 14 trace columns verified, `DboCustomTrig = 0 / 0 / 0`, `wf.fn_IsNativeDocumentTarget() = 1 / 1 / 0`, `NativeWriterContract.IsEnabled = 1`, `bridgeEnabled = false`.
   - Live data spot-check: `T6912-0020` preserved untouched (`DRAFT`, `CreatedAtUtc = 2026-12-09 07:56:22.180`), `16/16` confirmed Dec `SalesOrderExt` & `16/16` `SalesTrip` backfilled cleanly. Task `AUTO Backup SQL2008` is `Ready` (`NextRunTime: 12/10/2026 9:00:00 PM`). *(Kept local-only so `origin/main === origin/uat === server HEAD` stays at `a99110f8`.)*

**09 December 2026 (`f95ba079` — WinSpeed 103 ValidDays/ShipDate, Mixed Purchase + Cut-Ticket SODT/Remarks, and Configured AI Signer Position, Migrations 312–313) — Deployed to UAT, CO2 & PROD + Exact-SHA Decoupled Native Writer Releases + PROD Repair Applied (`@Apply = 1`).**
Commit `f95ba079b0582769ff6f79f841ff4e0834165425` (`f95ba079`, 28 files, pushed fast-forward to `origin/main` and `origin/uat`):
1. **Delivered & Verified Locally**:
   - **Migration `312_winspeed_103_valid_days_and_mixed_cut_ticket.sql` (+ `down/`)**: Sets `dbo.SOHD.ValidDays = ISNULL(CreditDays, 0)` (>= 0) and `ShipDate = DATEADD(day, ValidDays, DocuDate)` across draft sync, confirmation, and confirmed-edit refresh (`wf.usp_RefreshBookingHeader`); on mixed purchase + cut-ticket bills, keeps cut-ticket lines out of `dbo.SODT` in `wf.SalesOrderLineExt` (`v_AllSalesOrderLines`), uses plain plate without `(ตัดตั๋ว)`, and renders `รับพร้อม <สินค้า> <จำนวน> ตัน ตัดตั๋ว` in `dbo.SOHDRemark`.
   - **Migration `313_native_ai_approver_position.sql` (+ `down/`)**: Adds `wf.SystemSetting` key `NATIVE_AI_APPROVER_POSITION` (`EXEC-SALE`) + fail-closed `wf.usp_ResolveNativeAiApprover` (ignores `MustChangePassword`), updating all 3 AI writers (`usp_AutoIssueBookingAI`, `usp_WarehouseStartPickingIssue104`, `usp_WriteNativeBookingApproval`) while keeping actual operator in `dbo.SMAudit`.
   - **Verification**: `npm --prefix backend test` (`DB_MODE=local`, `REBATE_POOL_103_ENABLED=false`) **1,598/1,598 PASS**; `test:rehearsal:offline` **99/99 PASS**; `WSSale-App run test:trace` **2/2 PASS**; `WSSale-App run build` **PASS (0 errors, 2,409 modules)**.
2. **UAT, Pre-Deploy Backups, CO2, PROD Rollout & Exact-SHA Native Releases (`f95ba079`)**:
   - UAT (`deploy-r740.ps1 -Environment uat -Auto`): applied `312` & `313` (`307 unchanged; 2 applied; 4 excluded`, `pending=0 drift=0`); receipt `D:\SaleApp\uat\deploy-logs\20261209-215715-uat-apply-f95ba07.txt`; UAT Native Writer `PlanEnable` `4e3d20b867e00f851a18e53e4dbc34c3e978dd211e5b0a34b5a6d5846d35c6a8` -> `NATIVE_RELEASE_APPLIED=ENABLE` (`ReleaseId = 7FB53FA3-B32B-44B7-B5B2-D3B936CFA9A6`).
   - Verified `COPY_ONLY` pre-deploy backups (`CHECKSUM` + `RESTORE VERIFYONLY`): `D:\MSSQL\MSSQL10_50.SQL2008\Backup\dbwins_worldfert2_predeploy_20261209-220430.bak` and `D:\MSSQL\MSSQL10_50.SQL2008\Backup\dbwins_worldfert9_predeploy_20261209-220440.bak`.
   - CO2 (`migrate-company.sh dbwins_worldfert2 apply`): `SALEAPP_COMPANY_MIGRATED dbwins_worldfert2 pending=0 drift=0` (`307 unchanged; 2 applied; 4 excluded`).
   - PROD (`deploy-r740.ps1 -Environment prod`): applied `312` & `313` (`307 unchanged; 2 applied; 4 excluded`, `pending=0 drift=0`); receipt `D:\SaleApp\prod\deploy-logs\20261209-220615-prod-apply-f95ba07.txt`; PROD Native Writer `PlanEnable` `118621ec63bd3ced79f83ed1774d14381ee259d8c8467035d39534bdf01ef947` -> `NATIVE_RELEASE_APPLIED=ENABLE` (`ReleaseId = FF8D0AC2-E559-4889-AA72-21CCBDAB0A20`).
3. **Post-Deploy Live R740-SRV Verification & Read-Only Repair Preview (`@Apply = 0`)**:
   - `/api/health` on `https://wfuat.duckdns.org` and `https://worldfert.duckdns.org`: **HTTP 200** (`ok: true`, `sqlserver: "up"`, `weighing: "winspeed:WGHD"`).
   - Remote checkouts `/mnt/d/SaleApp/prod/app` and `/mnt/d/SaleApp/uat/app` both at `f95ba079b0582769ff6f79f841ff4e0834165425`.
   - All 3 DBs (`dbwins_worldfert9`, `dbwins_worldfert9_uat`, `dbwins_worldfert2`): Ledger **`309`** (`MaxMig = 313_native_ai_approver_position.sql`), `DboCustomTrig = 0 / 0 / 0`, `wf.fn_IsNativeDocumentTarget() = 1 / 1 / 0`, `wf.usp_ResolveNativeAiApprover` = `EXEC-SALE / 1007` on both PROD and UAT.
   - `sql/one-off/20261209_repair_dec_so_valid_days_mixed_and_ai_approver.sql` executed with **`@Apply = 1`** on BOTH `dbwins_worldfert9` (PROD) and `dbwins_worldfert9_uat` (UAT) (`REPAIR COMMITTED SUCCESSFULLY.` on both): applied 12 `SET_CONFIGURED_AI_SIGNER` (`Appvid -> 1007`), 1 `CLEAR_UNAPPROVED_APPVID` (`SOID=292018` cleared to `NULL`), 17 `SYNC_VALID_DAYS_TO_CREDIT`, and 2 mixed booking repairs (`SOID=292005` & `SOID=292016`). Post-repair 1:1 parity check across all 20 Dec 7–9 `103` docs showed **0 differences and 0 anomalies on both PROD and UAT**. Live rolled-back SQL end-to-end smoke tests on UAT (`Smoke Suite A`: mixed draft/confirm, multi-row `wf.usp_RefreshBookingHeader` passing `tU_SODT`, cash `CreditDays=0`, pure cut-ticket 0-baht line; `Smoke Suite B`: `usp_AutoIssueBookingAI` setting `Appvid=1007` while preserving `wf:smoke_operator` audit + fail-closed `ND_AI_APPROVER_UNCONFIGURED`/`UNRESOLVED`/`AMBIGUOUS`) all **PASSED** with zero delta (`MaxSoid=292019`, `TranCount=0`) and `/api/health` HTTP 200 on both environments. *(Kept local-only so `origin/main === origin/uat === server HEAD` stays at `f95ba079`.)*

**09 December 2026 (`84829b47` — Phase 2 WinSpeed Conflict Detection & UI + SMID Master ID Allocation, Migration 311) — Deploy to UAT, CO2 & PROD + Exact-SHA Decoupled Native Writer Releases + Ready for 21:00 Nightly Refresh.**
Commit `84829b476501892bc52d2c7c39b3d68dead3263c` (`84829b47`, fast-forward pushed to both `origin/main` and `origin/uat`) completes Phase 2:
1. **Delivered & Verified Locally + Rolled-Back Live UAT Checks**:
   - **Pillar 2A (Conflict Detection & UI)**: `coupon-service.js` (`getCouponsForCustomer`, `reconcileCoupon`), `control-ticket-list.js`, `WSSale-App/src/services/api.ts`, and `ControlTicketPage.tsx` now expose `hasShortfall`/`shortfallQty`/`hasConflict`, return window-safe `activeReservations` and WinSpeed `nativeMovements` (`WFCrCoupon` 109 / `WFClearCouponDT` / `WFRedemtionDT` 116), display a red conflict alert banner + Review tab count badge, and offer a `ปล่อยยอดจอง` reconciliation action.
   - **Pillar 2B (Migration `311_smid_master_id_allocation.sql` + `down/`)**: Upgrades `wf.usp_AllocateWinspeedId` (`EMGood`, `EMGoodGroup`, `EMSetPriceHD`), replaces substring `CHARINDEX` with exact `'%/' + LOWER(@CanonicalTable)` suffix match, enforces `(@MaxData / 1000) * 1000` floor checks, and updates `wf.sp_MasterCreatePrice`, `wf.sp_MasterSaveGoodGroup`, and `wf.sp_MasterCreateGood` from `MAX(ID)+1` to `dbo.SMID`.
   - **Verification**: `npm --prefix backend test` (`DB_MODE=''`, `REBATE_POOL_103_ENABLED=false`, `ONPREM_DB_NAME=dbwins_worldfert9`) **1,596/1,596 PASS**; `test:rehearsal:offline` **99/99 PASS**; `test-wsl-deploy-config.py` **34/34 OK**; `WSSale-App run build` **PASS (0 errors)**; `test:trace` **2/2 PASS**; rolled-back UAT SET-options verification **PASS (`DeltaNative116Stage = 0`, `FinalTranCount = 0`)**; rolled-back `311` dry-run **PASS (`NextGoodID = 36000`, `NextGoodGroupID = 3000`, `NextSetPriceID = 4000`)**.
2. **UAT, CO2, PROD Rollout & Exact-SHA Decoupled Native Writer Releases (`84829b47`)**:
   - UAT (`deploy-r740.ps1 -Environment uat -Auto`): applied `311_smid_master_id_allocation.sql` (`306 unchanged; 1 applied; 4 excluded`, `pending=0 drift=0`); receipt `D:\SaleApp\uat\deploy-logs\20261209-200033-uat-apply-84829b4.txt`.
   - Verified pre-deploy backups (`19:28:57` & `19:29:09`) within 120m (`33–34` min old).
   - CO2 (`migrate-company.sh dbwins_worldfert2 apply`): `SALEAPP_COMPANY_MIGRATED dbwins_worldfert2 pending=0 drift=0` (`306 unchanged; 1 applied; 4 excluded`).
   - PROD (`deploy-r740.ps1 -Environment prod`): applied `311_smid_master_id_allocation.sql` (`306 unchanged; 1 applied; 4 excluded`, `pending=0 drift=0`); receipt `D:\SaleApp\prod\deploy-logs\20261209-200336-prod-apply-84829b4.txt`.
   - Exact-SHA Decoupled Native Writer Releases (`bridgeEnabled = false`): PROD `PlanEnable` `d74adf8631b1980e61c1357c32bd0eca7365a815d316d179b5e5aaa4da0dbee1` → `NATIVE_RELEASE_APPLIED=ENABLE` (`ReleaseId = E6D653C8-1F02-4785-B0A6-771BB67EAE97`); UAT `PlanEnable` `d0705cf165b59ea535c6180f1ecd88908bcc20b0365a13dd7750f13c4514e0c4` → `NATIVE_RELEASE_APPLIED=ENABLE` (`ReleaseId = BEA22CA4-71BA-4643-8997-D964C4CBC594`).
3. **Post-Deploy Live R740-SRV Verification**:
   - `/api/health` on `https://wfuat.duckdns.org` and `https://worldfert.duckdns.org`: **HTTP 200** (`ok: true`, `sqlserver: "up"`, `weighing: "winspeed:WGHD"`).
   - Remote checkouts `/mnt/d/SaleApp/prod/app` and `/mnt/d/SaleApp/uat/app` both at `84829b476501892bc52d2c7c39b3d68dead3263c` (`origin/main === origin/uat`).
   - All 3 DBs (`dbwins_worldfert9`, `dbwins_worldfert9_uat`, `dbwins_worldfert2`): Ledger **`307`** (`MaxMig = 311_smid_master_id_allocation.sql`), Custom `WF_%` triggers on `dbo.*` = **`0 / 0 / 0`**, `Bridge = 0 / 0`, `wf.fn_IsNativeDocumentTarget() = 1 / 1 / 0`.
   - Scheduled Task `AUTO Backup SQL2008`: **`Ready`** (`NextRun: 12/9/2026 9:00:00 PM`) — tonight's restore will align `dbwins_worldfert9_uat` and `dbwins_worldfert9` cleanly under identical SHA `84829b47`. *(Kept local-only until after tonight's 21:00 refresh.)*

**09 December 2026 (`81806aba` — Phase 1 WinSpeed Native Trigger Decouple Hotfix: Zero Custom Triggers on `dbo.*`, Migration 310) — Deploy to UAT, CO2 & PROD + Exact-SHA Decoupled Native Writer Release.**
Commits `35736a27` → `81806abafa106e37e972b6faa1889149d8a4216c` (`81806aba`, pushed fast-forward to `origin/main` and `origin/uat`) resolve WinSpeed `NATIVE_116_BALANCE_SEQUENCE_INVALID` on Credit Note `คืนตั๋ว` (`109`/`WFCrCoupon`) and eliminate all synchronous custom-trigger blocking across WinSpeed `dbo.*` tables (`WinSpeed = Master 100%`):
1. **Pre-commit CI & guard checks**: `winspeed-trigger-decouple` + 6 native-document suites **51/51 PASS**, `npm --prefix backend test` (CI env `DB_MODE=''`, `REBATE_POOL_103_ENABLED=false`, `ONPREM_DB_NAME=dbwins_worldfert9`) **1,591/1,591 PASS**, `npm --prefix backend run test:rehearsal:offline` **99/99 PASS**, `python scripts/test-wsl-deploy-config.py` **34/34 OK**, plus `native-writer-release` + `winspeed-trigger-decouple` **19/19 PASS** after fixing PowerShell 5.1 empty-array serialization in `native-writer-release.ps1.template`.
2. **Pre-deploy backups, DBA prerequisite SQL, UAT, CO2, PROD rollout & exact-SHA decoupled release (`81806aba`)**:
   - Verified `COPY_ONLY` backups (`CHECKSUM` + `RESTORE VERIFYONLY`): `D:\MSSQL\MSSQL10_50.SQL2008\Backup\dbwins_worldfert9_predeploy_20261209-192857.bak` and `D:\MSSQL\MSSQL10_50.SQL2008\Backup\dbwins_worldfert2_predeploy_20261209-192909.bak`.
   - DBA prerequisite SQL ([`2026-12-09-decouple-winspeed-native-triggers.sql`](sql/one-off/2026-12-09-decouple-winspeed-native-triggers.sql)) executed on `dbwins_worldfert9_uat`, `dbwins_worldfert2`, and `dbwins_worldfert9`: all 3 returned `DECOUPLE_DBA_PREREQ_OK` (`RemainingCustomTriggers = 0`, `PendingNative116Stages = 0`, `UnreleasedPermits = 0`).
   - UAT: applied `310_decouple_winspeed_native_triggers.sql` (`20261209-193042-uat-apply-35736a2.txt`), synced to `81806aba` (`20261209-193657-uat-apply-81806ab.txt`, `unchanged=306 pending=0 drift=0`).
   - CO2 (`migrate-company.sh dbwins_worldfert2 apply`): `SALEAPP_COMPANY_MIGRATED dbwins_worldfert2 pending=0 drift=0` (`305 unchanged; 1 applied; 4 excluded`).
   - PROD: applied `310_decouple_winspeed_native_triggers.sql` (`20261209-193244-prod-apply-35736a2.txt`), synced to `81806aba` (`20261209-193757-prod-apply-81806ab.txt`, `unchanged=306 pending=0 drift=0`).
   - Exact-SHA Decoupled Native Writer Release (`bridgeEnabled = false`, `native116.enabled = false`): PROD `PlanEnable` `0c07fd133928ee23dc9a9d3ee23af1ec2bb3ba5953398468df90fd06f62195f5` → `NATIVE_RELEASE_APPLIED=ENABLE` (`ReleaseId = 56AD8037-1DD4-44D4-B800-3186B53231EA`, `ModulesHash = e37a7ba4e7cb32efc7c4e43022d9cbff05d0906c2a7a6bb6996860ea8480a46f`, `EventId = 549`); UAT `PlanEnable` `8e596edf4cd2db83026ae2b2102383222f9b5f62efc67877bf2f253edff2b67d` → `NATIVE_RELEASE_APPLIED=ENABLE`.
3. **Post-deploy live R740-SRV state**: `/api/health` on `https://wfuat.duckdns.org` and `https://worldfert.duckdns.org` **HTTP 200** (`ok: true`, `sqlserver: "up"`, `weighing: "winspeed:WGHD"`); all 3 DBs (`dbwins_worldfert9`, `dbwins_worldfert9_uat`, `dbwins_worldfert2`) hold ledger **`306`** (`MaxMig = 310_decouple_winspeed_native_triggers.sql`), **0 custom `WF_%` triggers on `dbo.*`**, `DirectOn = 0`, `BridgeOn = 0`, `WriterOn = 1` (PROD/UAT), `fn_IsNativeDocumentTarget() = 1 / 1 / 0`. *(Kept local-only until after the 21:00 nightly refresh so `origin/main` and `origin/uat` remain at `81806aba`.)*

**09 December 2026 (`0d2ccea0` — POS 1→N Item Ordering, Auto-Numbered & Reorderable Loading Sequence, and Packed Draft+Confirmed WinSpeed `Description`, Migration 309) — Deploy to UAT, CO2 & PROD + Exact-SHA Native Writer Renewal.**
Commit `0d2ccea08b9a59221d55bd0bd7fe9ec31109038a` (`0d2ccea0`, pushed fast-forward to `origin/main` and `origin/uat`) aligns POS & Quotation item ordering `1→N` top-to-bottom with WinSpeed `dbo.SODT`, auto-populates and syncs `ขึ้นของตามลำดับ` (sale lines only) with drag-and-drop / up-down / number reordering, adds a collapsible WinSpeed `Description` preview in `CreateSODialog`, writes `dbo.SOHDRemark` immediately on draft save (`wf.sp_SyncDraftNative103`) and every trip/load-plan/plate mutation, and packs `wf.usp_WriteBookingDescription` into `<= 100`-char lines (Line 1 plate+flags, Line 2 loading order, Line 3 deduplicated remarks, standalone `ตั๋วคุม`, Line 4+ greedy packed `ของแถม: ...`):
1. **Pre-commit CI & build checks (`DB_MODE=local`, `DB_NAME=dbwins_worldfert9`, `REBATE_POOL_103_ENABLED=false`)**: targeted 8 backend suites **49/49 PASS**, `npm --prefix backend run test:rehearsal:offline` **99/99 PASS**, `npm --prefix backend test` **1,586/1,586 PASS (`fail: 0`)**, `WSSale-App/tests/*.test.mjs` **19/19 PASS** (`bookingDescriptionAndOrder`: **9/9 PASS**), `test:trace` **2/2 PASS**, and `npm --prefix WSSale-App run build` **PASS (0 errors)**.
2. **UAT, Pre-Deploy Backups, CO2, PROD rollout & exact-SHA native renewal (`0d2ccea0`)**:
   - UAT (`deploy-r740.ps1 -Environment uat -Auto`): applied `309_packed_booking_description_and_draft_sync.sql` (`unchanged=304 pending=1 drift=0` -> `304 unchanged; 1 applied; 4 excluded`, `pending=0 drift=0`); receipt `D:\SaleApp\uat\deploy-logs\20261209-143702-uat-apply-0d2ccea.txt`; `https://wfuat.duckdns.org/api/health` **HTTP 200** (`ok: true`, `sqlserver: "up"`, `weighing: "winspeed:WGHD"`).
   - Pre-deploy verified backups (`COPY_ONLY`, `CHECKSUM` + `RESTORE VERIFYONLY`): `D:\MSSQL\MSSQL10_50.SQL2008\Backup\dbwins_worldfert9_predeploy_20261209-143935.bak` and `D:\MSSQL\MSSQL10_50.SQL2008\Backup\dbwins_worldfert2_predeploy_20261209-143950.bak` (`271G` free on `D:` prior to backup).
   - CO2 (`migrate-company.sh dbwins_worldfert2 apply`): applied `309_packed_booking_description_and_draft_sync.sql` (`304 unchanged; 1 applied; 4 excluded`, `pending=0 drift=0`).
   - PROD (`deploy-r740.ps1 -Environment prod`): applied `309_packed_booking_description_and_draft_sync.sql` (`unchanged=304 pending=1 drift=0` -> `304 unchanged; 1 applied; 4 excluded`, `pending=0 drift=0`); receipt `D:\SaleApp\prod\deploy-logs\20261209-144201-prod-apply-0d2ccea.txt`; `https://worldfert.duckdns.org/api/health` **HTTP 200** (`ok: true`, `sqlserver: "up"`, `weighing: "winspeed:WGHD"`).
   - PROD exact-SHA Native Writer Release (`-NativeWriterDirect116 -NativeWriterProgramName "Prosoft WINSpeed" -NativeWriterLoginSidHex "0x01"`): `PlanEnable` (`d80e9b42676669b7146c04609417b71e146cd949e9eb902c4eddada0d3248a28`) -> `Enable` (`NATIVE_RELEASE_APPLIED=ENABLE`, `EventId=465` in `dbwins_worldfert9.wf.ChangeEvent`, `SOURCE_REV=0d2ccea08b9a59221d55bd0bd7fe9ec31109038a`).
3. **Post-deploy live R740-SRV state**: `UAT_HEAD` & `PROD_HEAD` match `0d2ccea08b9a59221d55bd0bd7fe9ec31109038a`; all 3 DBs (`dbwins_worldfert9`, `dbwins_worldfert9_uat`, `dbwins_worldfert2`) hold ledger **`305`** (`MaxMig = 309_packed_booking_description_and_draft_sync.sql`, both `wf.usp_WriteBookingDescription` and `wf.sp_SyncDraftNative103` verified non-null); `wf.fn_IsNativeDocumentTarget() = 1` on PROD & UAT (`0` on CO2). *(Note: this `GO-LIVE-STATUS.md` update is kept local-only until after the 21:00 nightly backup/refresh so `origin/main` and `origin/uat` stay aligned at `0d2ccea0`.)*

**08 December 2026 (`1ffb7fb6` — Optional Sales Master/Child Split, Warehouse Truck Type Confirmation & Actuals Display, Migration 308) — Deploy to UAT, CO2 & PROD + Exact-SHA Native Writer Renewal.**
Commit `1ffb7fb68b78a32ffd227142054535cf08bab7ba` (`1ffb7fb6`, pushed fast-forward to `origin/main` and `origin/uat`) introduces optional Sales Master/Child weight split (`SplitSpecified`), permanent Warehouse truck-type verification (`wf.TruckPlateProfile.WarehouseVerifiedAt`/`WarehouseVerifiedBy`), single-line Warehouse `แบ่งแม่/ลูก` split & Sales-override confirmation (`SalesMasterQty`/`SalesChildQty`), non-trailer collapse (`ChildQty = 0`), and final-actual display/prints across Sale-App without modifying WinSpeed `dbo.*` schema or procedures:
1. **Pre-commit CI & build checks (`DB_MODE=local`, `DB_NAME=dbwins_worldfert9`, `REBATE_POOL_103_ENABLED=false`)**: `npm --prefix backend test` **1,576/1,576 PASS (`fail: 0`)**, `npm --prefix backend run test:rehearsal:offline` **99/99 PASS**, `WSSale-App/tests/*.test.mjs` **10/10 PASS**, `test:trace` **2/2 PASS**, and `npm --prefix WSSale-App run build` **PASS (0 errors)**.
2. **UAT, Pre-Deploy Backups, CO2, PROD rollout & exact-SHA native renewal (`1ffb7fb6`)**:
   - UAT (`deploy-r740.ps1 -Environment uat`): applied `308_explicit_split_and_warehouse_truck_verify.sql` (`unchanged=303 pending=1 drift=0` -> `pending=0 drift=0`); receipt `D:\SaleApp\uat\deploy-logs\20261208-202459-uat-apply-1ffb7fb.txt`; `https://wfuat.duckdns.org/api/health` **HTTP 200** (`ok: true`, `sqlserver: "up"`, `weighing: "winspeed:WGHD"`).
   - Pre-deploy verified backups (`CHECKSUM` + `RESTORE VERIFYONLY`): `D:\MSSQL\MSSQL10_50.SQL2008\Backup\dbwins_worldfert9_predeploy_20261208-202636.bak` and `D:\MSSQL\MSSQL10_50.SQL2008\Backup\dbwins_worldfert2_predeploy_20261208-202704.bak` (`283G` free on `D:`).
   - CO2 (`migrate-company.sh dbwins_worldfert2 apply`): applied `308_explicit_split_and_warehouse_truck_verify.sql` (`303 unchanged; 1 applied; 4 excluded`, `pending=0 drift=0`).
   - PROD (`deploy-r740.ps1 -Environment prod`): applied `308_explicit_split_and_warehouse_truck_verify.sql` (`unchanged=303 pending=1 drift=0` -> `pending=0 drift=0`); receipt `D:\SaleApp\prod\deploy-logs\20261208-202844-prod-apply-1ffb7fb.txt`; `https://worldfert.duckdns.org/api/health` **HTTP 200** (`ok: true`, `sqlserver: "up"`, `weighing: "winspeed:WGHD"`).
   - PROD exact-SHA Native Writer Release: `PlanEnable` (`f264b45691530f8d19b92f02c32020e473f05461c87db2ffd0dbbfd6abeb57b4`) -> `Enable` (`NATIVE_RELEASE_APPLIED=ENABLE`, `EventId=346` in `dbwins_worldfert9.wf.ChangeEvent`, `SOURCE_REV=1ffb7fb68b78a32ffd227142054535cf08bab7ba`).
3. **Post-deploy live R740-SRV state**: `UAT_HEAD` & `PROD_HEAD` match `1ffb7fb68b78a32ffd227142054535cf08bab7ba`; all 3 DBs (`dbwins_worldfert9`, `dbwins_worldfert9_uat`, `dbwins_worldfert2`) hold ledger **`304`** (`Max = 308_explicit_split_and_warehouse_truck_verify.sql`, all new columns verified non-null); `wf.fn_IsNativeDocumentTarget() = 1` on PROD & UAT (`0` on CO2). *(Note: this `GO-LIVE-STATUS.md` update is kept local-only until after the 21:00 nightly backup/refresh so `origin/main` and `origin/uat` stay aligned at `1ffb7fb6`.)*

**04 December 2026 (`921ad251` — Warehouse Visual Truck Loading Diagram, Live `WGHD` Status/Lock & Emergency HOLD Flow) — Direct Deploy to UAT & PROD, CO2 Migration Plan Verified (`pending=0`), and PROD Exact-SHA Native Writer Renewal.**
Commit `921ad251e53d90e5cea25bbd0ce795ffcdedbd93` (`921ad251`, pushed fast-forward to `origin/main` and `origin/uat`, no pre-deploy backup per owner instruction to verify after tonight's 21:00 run) restores and upgrades the Warehouse Visual Truck Loading Diagram (`MasterQty`/`ChildQty` linked split blocks, Pre-Sling indicator, truck-type confirmation, live read-only `dbo.WGHD` weighing status/lock, and `EMERGENCY_HOLD_DURING_LOADING` `wf.RuleIncident` + explicit `resumeFromHold` workflow across Backend `rule-incidents.js` / `edit-requests.js` / `trips.js` / `so.js` and Frontend `VisualTruckLoader.tsx` / `visualTruckPlan.ts` / `SaleTripBoardPage.tsx` / `StorePortal.tsx` / `TripSummaryModal.tsx` / `PaperTrailPage.tsx`):
1. **Pre-commit CI & build checks (`DB_MODE=local`, `DB_NAME=dbwins_worldfert9`, `REBATE_POOL_103_ENABLED=false`)**: `npm --prefix backend test` **1,570/1,570 PASS (`fail: 0`)**, `npm --prefix backend run test:unit` **995/995 PASS**, targeted 5 backend suites **21/21 PASS**, `WSSale-App/tests/*.test.mjs` **7/7 PASS**, `test:trace` **2/2 PASS**, and `npm --prefix WSSale-App run build` **PASS (`2.55s`, 0 errors)**.
2. **UAT, CO2 & PROD rollout + exact-SHA native renewal (`921ad251`)**:
   - UAT (`deploy-r740.ps1 -Environment uat`): `unchanged=303 pending=0 drift=0`; receipt `D:\SaleApp\uat\deploy-logs\20261204-145058-uat-apply-921ad25.txt`; `https://wfuat.duckdns.org/api/health` **HTTP 200** (`ok: true`, `sqlserver: "up"`, `weighing: "winspeed:WGHD"`).
   - PROD (`deploy-r740.ps1 -Environment prod`): `unchanged=303 pending=0 drift=0`; receipt `D:\SaleApp\prod\deploy-logs\20261204-150003-prod-apply-921ad25.txt`; `https://worldfert.duckdns.org/api/health` **HTTP 200** (`ok: true`, `sqlserver: "up"`, `weighing: "winspeed:WGHD"`).
   - CO2 (`migrate-company.sh dbwins_worldfert2 plan`): `pending=0 drift=0` (`apply` intentionally skipped due to >120m predeploy backup rule with no backup requested; 0 pending migrations exist).
   - PROD exact-SHA Native Writer Release: `PlanEnable` (`b19ebe2f5b606b36f9d23afbf16061eef9fd3925e063339cc75749cbb664fb5d`) -> `Enable` (`NATIVE_RELEASE_APPLIED=ENABLE`, `EventId=299` in `dbwins_worldfert9.wf.ChangeEvent`, `SOURCE_REV=921ad251e53d90e5cea25bbd0ce795ffcdedbd93`).
3. **Post-deploy live R740-SRV state**: `UAT_HEAD` & `PROD_HEAD` match `921ad251e53d90e5cea25bbd0ce795ffcdedbd93`; all 3 DBs (`dbwins_worldfert9`, `dbwins_worldfert9_uat`, `dbwins_worldfert2`) at **`303` migrations (`Max = 307_quotation_so_prefix.sql`)**; `wf.fn_IsNativeDocumentTarget() = 1` on PROD & UAT (`0` on CO2); `EXTERNAL_API_ENABLED` is `true` on UAT and `false` on PROD; Scheduled Task `AUTO Backup SQL2008` is `Ready` for `12/04/2026 21:00:00`.

**04 December 2026 (`5f5310fb` + nightly backup/refresh fix & doc sync) — Deploy `5f5310fb` to UAT + CO2 + PROD, Complete `Uat-ApiState` Integration, Install Updated `AUTO Backup SQL2008` Runner, and Verify Live `PROD → UAT` Refresh.**
Release commit `5f5310fbabafef9b30a214142a10391adf66cbab` (`5f5310fb`, pushed fast-forward to `origin/main` and `origin/uat`) merges External Read-Only Orders API v1 (`e3d0b447`, migration `300_external_api_keys.sql`, kept disabled on PROD via `EXTERNAL_API_ENABLED=false` and enabled on UAT via `EXTERNAL_API_ENABLED=true`) with POS giveaway/compartment & paper-trail/org-scope updates (`82a4e0f4`, migrations `306_relax_compartment_weight_rule.sql` and `307_quotation_so_prefix.sql`), and completes [`Uat-ApiState.ps1`](docs/deploy/r740/host/Uat-ApiState.ps1) integration into [`Invoke-NightlyBackup.ps1`](docs/deploy/r740/host/Invoke-NightlyBackup.ps1) and [`Set-NightlyBackupTask.ps1`](docs/deploy/r740/host/Set-NightlyBackupTask.ps1).
1. **Pre-push CI & build checks (`DB_MODE=local`, `DB_NAME=dbwins_worldfert9`, `REBATE_POOL_103_ENABLED=false`)**: targeted 5 backend suites `40/40 PASS`, `npm --prefix backend test` `1,568/1,568 PASS`, `npm --prefix backend run test:unit` `993/993 PASS`, `npm --prefix backend run test:rehearsal:offline` `99/99 PASS`, `python scripts/test-wsl-deploy-config.py` `33/33 PASS`, `WSSale-App` build `PASS (1.23s, 0 errors)`, `test:trace` `2/2 PASS`, and `WSSale-App/tests/*.test.mjs` `5/5 PASS`.
2. **UAT, CO2 & PROD rollout + PROD native renewal (`5f5310fb`)**:
   - UAT (`deploy-r740.ps1 -Environment uat`): applied `306`, `307` (`unchanged=301 pending=2 drift=0`); receipt `D:\SaleApp\uat\deploy-logs\20261204-014143-uat-apply-5f5310f.txt`; health HTTP `200`.
   - Pre-deploy backups: `D:\MSSQL\MSSQL10_50.SQL2008\Backup\dbwins_worldfert9_predeploy_20261204-014300.bak` and `dbwins_worldfert2_predeploy_20261204-014318.bak` (checksum verified).
   - CO2 (`migrate-company.sh dbwins_worldfert2 apply`): applied `300`, `306`, `307` (`300 unchanged; 3 applied; 4 excluded`, `pending=0 drift=0`).
   - PROD (`deploy-r740.ps1 -Environment prod`): applied `300`, `306`, `307` (`unchanged=300 pending=3 drift=0`); receipt `D:\SaleApp\prod\deploy-logs\20261204-014453-prod-apply-5f5310f.txt`; exact-SHA native writer renewal (`PlanEnable` hash `292b891a2e6e0f6e69fb844dc630e260ae609883b6c7197c43f1016057b4e6bf` -> `Enable`, `NATIVE_RELEASE_APPLIED=ENABLE`).
3. **Nightly PROD → UAT restore fix, installation & live refresh verification (`R740-SRV`)**:
   - Provisioned `D:\SaleApp\uat\api-state` with strict `SYSTEM` (`S-1-5-18`) + `Administrators` (`S-1-5-32-544`) ACL and passed isolated DPAPI `LocalMachine` + `SqlBulkCopy` roundtrip on scratch DB `dbwins_worldfert9_uat_apiqa` (`QA_DPAPI_BULK_ROUNDTRIP_OK keys=2 logs=2`, then cleaned up via `QA_DB_CLEANED`).
   - Ran `-BackupOnly -CopyOnly` rehearsal (manifest `D:\SaleApp\backup-logs\verified-20261204-014748-76535520.json`, `BACKUP_CYCLE_PASSED`) and installed both `D:\SaleApp\tools\Invoke-NightlyBackup.ps1` (`SHA256: CC85F974F92AD3B2808B643793375239248ED4AB66410FB2E7475C17EC11F772`) and `D:\SaleApp\tools\Uat-ApiState.ps1` (`SHA256: 4421F6A89D04D410B47346BDE500C09E89942A7C9B79C2D65E3D92FE6593B43E`) via `Set-NightlyBackupTask.ps1 -Apply` (`rollback=D:\SaleApp\tools\backup-task-recovery-20261204-014944`).
   - Ran full live `D:\SaleApp\tools\Invoke-NightlyBackup.ps1 -Apply`: manifest `D:\SaleApp\backup-logs\verified-20261204-015024-6be496b3.json` recorded `success: true`, `refresh: "passed"`, `failures: []`, `apiStateSaved: true`, `apiStateRestored: true`, checksum-verified backups for `dbwins_worldfert9`, `dbwins_worldfert2`, and pre-restore `dbwins_worldfert9_uat` recovery, UAT redeploy receipt `20261204-015326-uat-apply-5f5310f.txt`, copied native writer revalidation (`NATIVE_RELEASE_APPLIED=ENABLE`), preserved UAT Rebate settings, and `BACKUP_CYCLE_PASSED`.
   - Verified post-refresh state: `303` migrations (`MaxMigration = 307_quotation_so_prefix.sql`) across `dbwins_worldfert9`, `dbwins_worldfert9_uat`, and `dbwins_worldfert2`; `wf.fn_IsNativeDocumentTarget() = 1` on both PROD and UAT (`0` on `dbwins_worldfert2`); `AUTO Backup SQL2008` `State=Ready`, `NextRunTime=12/04/2026 21:00:00`; `D:` free `310.16 GiB`; `https://wfuat.duckdns.org/api/health` and `https://worldfert.duckdns.org/api/health` both returned `HTTP 200` (`ok: true`, `sqlserver: "up"`). Followed immediately by doc-sync deploy + exact-SHA PROD native renewal so `main`, `uat`, R740 PROD, R740 UAT, and PROD `NativeRelease` remain on one identical revision before tonight's 21:00 run.

**30 November 2026 (follow-up `94077e82` on `v3.0.0`) — Forward `DEFAULT_EMPLOYEE_PASSWORD` into Backend Container + Re-Deploy UAT & PROD + Exact-SHA Native Renewal.**
Follow-up commit `94077e82bbe8f94d52a5bfe80977e33306557b81` (`94077e82`, pushed fast-forward to `origin/main` and `origin/uat`) adds `DEFAULT_EMPLOYEE_PASSWORD: ${DEFAULT_EMPLOYEE_PASSWORD:-}` under `services.backend.environment` in [`docker-compose.yml`](../../../docker-compose.yml) (targeted tests `trust-proxy`, `employee-auto-sync`, `lock-shared-default-passwords`: **10/10 PASS**). After owner configured `DEFAULT_EMPLOYEE_PASSWORD` (`len = 9 >= 8`, unquoted) in `D:\SaleApp\uat\config\.env` and `D:\SaleApp\prod\config\.env`, both stacks were re-deployed via `docs/deploy/r740/deploy-r740.ps1` (UAT Receipt `20261130-221752-uat-apply-94077e8.txt`, PROD Receipt `20261130-222029-prod-apply-94077e8.txt`, `unchanged=295 pending=0 drift=0`), and PROD's exact-SHA native writer release binding was renewed (`PlanEnable` `1e25ff27d437cd967cdc7b2f464bdf3c624640c036a0f572e9a245201aa961e1` -> `Enable` `NATIVE_RELEASE_APPLIED=ENABLE`, `sourceRevision: 94077e82bbe8f94d52a5bfe80977e33306557b81`). Runtime verification inside both `saleapp-uat-backend-1` and `saleapp-prod-backend-1` confirms `configured: true, len: 9` (value never printed), and `https://wfuat.duckdns.org/api/health` + `https://worldfert.duckdns.org/api/health` return `HTTP 200` (`ok: true`, `sqlserver: "up"`).

**30 November 2026 (follow-up `5f2baab3` on `v3.0.0`) — WinSpeed Employee Auto-Sync (`dbo.EMEmp` -> `wf.AppUser`), Exact-SHA Native Renewal, Owner-Approved D: Backup Cleanup & Official PROD -> UAT DB Refresh.**
Follow-up commit `5f2baab3822a0248c15d3e6a8213c5dda7c88f66` (`5f2baab3`, direct fast-forward push to `origin/main` and `origin/uat`) is deployed on UAT (`origin/uat`, receipts `20261130-215448-uat-apply-5f2baab.txt` and post-refresh `20261130-220555-uat-apply-5f2baab.txt`) and PROD (`origin/main`, receipt `20261130-215858-prod-apply-5f2baab.txt`) via `docs/deploy/r740/deploy-r740.ps1` with zero pending migrations (`unchanged=295 pending=0 drift=0` on both `dbwins_worldfert9_uat` and `dbwins_worldfert9`). PROD's exact-SHA direct native writer release binding was renewed via `PlanEnable` (`76790a1e09ceb0aa5ac44aff21041dff79bff18c1f8246854d2d585974d299f4`) + `Enable` (`NATIVE_RELEASE_APPLIED=ENABLE`, `sourceRevision: 5f2baab3822a0248c15d3e6a8213c5dda7c88f66`). With explicit owner approval (`ask_question` A1), 42 `.bak` files strictly older than 15 days (`132.22 GB`, `D:\MSSQL\MSSQL10_50.SQL2008\Backup`) were removed from R740-SRV `D:` (`6.25 GiB -> 138.47 GiB` free, restoring headroom above the 15 GiB guard), followed by the official verified PROD -> UAT backup/refresh cycle (`Invoke-NightlyBackup.ps1 -Apply`, manifest `verified-20261130-220259-082bf048.json`: `success: true`, `refresh: "passed"`, `failures: []`, all 3 backups `checksumVerified: true`, `UAT_REFRESH_VERIFIED`, `BACKUP_CYCLE_PASSED`, `131.47 GiB` remaining free on `D:`). Read-only post-refresh verification confirms: `https://worldfert.duckdns.org/api/health` and `https://wfuat.duckdns.org/api/health` return `HTTP 200` (`ok: true`, `sqlserver: "up"`), `wf.fn_IsNativeDocumentTarget() = 1` on both PROD and UAT, and new active WinSpeed employee `EMP-00062` (`EmpId = 11000`) is provisioned in both PROD and UAT `wf.AppUser` (`Id = 67`, `Username = emp-00062`, `Role = SALES`, `RoleCode = SALES`, `IsActive = 1`, `MustChangePassword = 1`, synced automatically by the backend worker with random initial password since `DEFAULT_EMPLOYEE_PASSWORD` is unset in server `.env`).

**30 November 2026 (follow-up `fc147dba` on `v3.0.0`) — Reports Suite Overhaul, Active-Only Dropdowns, Landscape Fit-to-Page PDF, `unbilled-103-by-trip`, `ar-receipt-history` & `customer-dispatch` Fixes, Catalog Priority Order & R740 `WSLService` Recovery.**
Follow-up commit `fc147dbae18db6fc788072a02f3cb2b5b1614f38` (`fc147dba`, direct fast-forward push to `origin/main` and `origin/uat` after local CI/build verification passed 100%) is deployed on UAT (`origin/uat`, receipt `20261130-210628-uat-apply-fc147db.txt`) and PROD (`origin/main`, receipt `20261130-211129-prod-apply-fc147db.txt`) via `docs/deploy/r740/deploy-r740.ps1` with zero schema changes (`unchanged=295 pending=0 drift=0` on both `dbwins_worldfert9_uat` and `dbwins_worldfert9`). Pre-deploy incident recovery: R740-SRV Windows service `WslService` was found stuck in `STOP_PENDING` after a 19:15 `WSL exited with code 1` event; PID `3700` was cleared and `WSLService`/Ubuntu/Docker CE + portproxy recovered cleanly (SQL Server untouched) before running the UAT and PROD deploys. Verification: backend CI (`npm --prefix backend test` with `REBATE_POOL_103_ENABLED=false`, `DB_MODE=local`): **1,544/1,544 PASS**, full UAT 37-report live read-only audit: **37/37 OK** (`0` errors, `0` timeouts), frontend `test:trace`: **2/2 PASS**, `tsc -b && vite build`: **PASS** (`1.75s`, `0` errors), and post-deploy `/api/health` on both `https://wfuat.duckdns.org/api/health` and `https://worldfert.duckdns.org/api/health`: **HTTP 200** (`ok: true`, `sqlserver: "up"`). Key updates: (1) active-only master filters (`active-master-filters.js`, `activeRecords.ts`) excluding inactive/soft-deleted/resigned/`SEPARATION` records across dropdowns; (2) no code columns across reports, top-right salesperson badge & hidden duplicate `SalesName` when filtered, and `10,000` preview cap across reports; (3) `net-sales-detail`/`cn-returns` CN/DN doc numbers 1-per-line matched via `SONo` + `AmountPerTon`; (4) new `unbilled-103-by-trip` grouped by Sale Trip -> TruckPlate -> Booking No in A4 Landscape fit-to-page without `103`/`104` wording; (5) fixed `ar-receipt-history` ODBC `@p1` error + `customer-dispatch` timeout (`1,790 ms`), removed `CashAmount`, added per-line settled amounts and cheque/bank names; (6) prioritized 6 core reports + sales-first default catalog order. Note: `D:` free space on R740-SRV is ~6.7 GB; monitor/prune older artifacts during scheduled maintenance.

**30 November 2026 (follow-up `0711918a` on `v3.0.0`) — Paper Trail compact UI, `dbo.SMAudit` timestamps, On-Hold top pinning, and `WGHD` detail status sync.**
Follow-up commit `0711918afc09f232c7edd6bec9e82d5956bbce16` (`0711918a`) is deployed on UAT (`origin/uat`, receipt `20261130-062950-uat-apply-0711918.txt`) and PROD (`origin/main`, receipt `20261130-064158-prod-apply-0711918.txt`) with zero pending migrations (`unchanged=295 pending=0 drift=0` on both `dbwins_worldfert9_uat` and `dbwins_worldfert9`). Pre-commit verification passed backend CI (`1,538/1,538`, `REBATE_POOL_103_ENABLED=false`, `DB_MODE=local`), offline rehearsal (`99/99`), frontend `test:trace` (`2/2`), `tsc -b && vite build` (`1.17s`, `0` errors), and staged diff scan (`0` secrets or staff names). Key improvements: (1) compact single-row header/filter bar with **`เครื่องมือ ▾`** dropdown in [`PaperTrailPage.tsx`](../../../WSSale-App/src/components/papertrail/PaperTrailPage.tsx); (2) plain Thai action labels without DocuType numbers across card buttons; (3) Thai short date-time `วว/ดด/ปป HH:mm` using `dbo.SMAudit` (`audit_action IN ('I','U')`), `dbo.WGHD`, `wf.SalesOrder`/`Ext`/`Trip`, and `wf.EditRequest`; (4) `isOnHold` top-pinned red alert cards across all Kanban columns & pickup queue; (5) `enrichNativeOrdersWithBookingPlateAndWghd` + `reconcileStatusWithWghd` wired into `GET /api/so/:id`, `GET /api/trips/:id`, and `TripSummaryModal` so weighed-in/out trips never revert to pickable/editable 103 actions.

**29 November 2026 (Release `v3.0.0` · commit `a4230a25` · tag `v3.0.0`) — Full operational & pricing governance release deployed to UAT, CO2, and PROD (migration 299).**
Release `v3.0.0` (`a4230a25`, see [RELEASE-3.0.0.md](RELEASE-3.0.0.md)) is deployed on UAT (`origin/uat`, receipt `20261129-233012-uat-apply-a4230a2.txt`) and PROD (`origin/main`, receipt `20261129-233601-prod-apply-a4230a2.txt`). Pre-deploy verified `COPY_ONLY` + `CHECKSUM` + `RESTORE VERIFYONLY` backups were created on R740-SRV before database migrations (`dbwins_worldfert9_predeploy_20261129-233152.bak` and `dbwins_worldfert2_predeploy_20261129-233213.bak`). Company 2 (`dbwins_worldfert2`) was migrated first via `migrate-company.sh dbwins_worldfert2 apply` (`294 unchanged; 1 applied (299); 4 excluded`, `pending=0 drift=0`), followed by PROD apply (`294 unchanged; 1 applied (299); 4 excluded`). Post-deploy read-only verification confirms:
- All three databases (`dbwins_worldfert9_uat`, `dbwins_worldfert2`, `dbwins_worldfert9`) hold ledger **`295`** (`LastMig = 299_price_cost_approval_workflow.sql`, pending `0`, drift `0`), `PRICING_MAKER_POSITION = 'EXEC-SALE'`, `PRICING_APPROVER_POSITION = 'EXEC-PUR'`, and `wf.fn_IsNativeDocumentTarget() = 1` on UAT/PROD (`0` on CO2).
- Both `/api/health` endpoints (`https://172.16.30.169:8444/api/health` and `https://172.16.30.169/api/health`) return `HTTP 200` with `{"ok":true,"version":"3.0.0","db":{"sqlserver":"up","weighing":"winspeed:WGHD"}}`.
- Pre-commit CI-equivalent verification passed: backend CI suite `1,537/1,537` (`REBATE_POOL_103_ENABLED=false`, `DB_MODE=local`, including newly registered `excel-formulas-platform`, `plate-utils`, `price-cost-governance`, `thai-format`), offline migration rehearsal `99/99`, frontend `test:trace` `2/2`, `tsc -b && vite build` (`1.03s`, 0 errors), and staged diff hygiene check (`0` staff names/secrets; `Products/` and `pricelist.xlsx` kept untracked).
- Release `v3.0.0` consolidates: (1) full WinSpeed Go-Live Pricelist history (`CustID IS NULL`, newest-first with `ใช้งานปัจจุบัน` highlight), Costlist ordering/alignment, and position-based `DRAFT -> PENDING_APPROVAL -> ACTIVE` approval workflow (`EXEC-SALE` Maker / `EXEC-PUR` Approver + auto-supersede & realtime `pricebook_updated`); (2) system-wide `ThaiNumberInput`/`ThaiMoneyInput` thousand-separator inputs, 2-decimal accounting money, Buddhist Era `dd/mm/yyyy` + 24h `HH:mm`, and live Excel formulas across backend & frontend exports; (3) control-ticket auto progression `103 -> AI -> 104 (+ WFCoupon + 202)` & PaperTrail/Accounting `Post Invoice (107)` actions; (4) unified `30d`/`all` 4-page operations sync with dedicated `ตั๋วคุม` tab in Sales Portal, `X บิล / Y ทริป` badges, `LIKE N'ตั๋วคุม%'` matching, automatic `" (ตัดตั๋ว)"` suffix, Dashboard 180d overdue (`>30`/`>45` days) with `PickupDueDate` and full plates, and per-bill customer names on every card.

**29 November 2026 (follow-up `006e1836`) — Rebate page unified top-level tab navigation.**
Follow-up release `006e1836` is deployed on UAT (`origin/uat`, receipt `20261129-133930-uat-apply-006e183.txt`) and PROD (`origin/main`, receipt `20261129-134723-prod-apply-006e183.txt`) with zero schema changes (`unchanged=294 pending=0 drift=0`). Consolidated [`RebatePage.tsx`](../../../WSSale-App/src/components/rebate/RebatePage.tsx) and [`RebatePoolPanel.tsx`](../../../WSSale-App/src/components/rebate/RebatePoolPanel.tsx) into a single unified top-level tab bar (`กองรีเบทลูกค้า`, permission-gated `คำขอแปลงตั๋ว`, `คิว FIFO · ราคา 31 ต.ค.`, `ทดลองคำนวณราคา`, permission-gated `คิวตรวจหลักฐาน`, and `ประวัติและคำขอเดิม`) with customer quick-conversion shortcut and auto-opened evidence queue (`test:trace` `2/2`, `tsc -b && vite build` `1.01s`, 0 errors). Post-deploy `/api/health` returned `HTTP 200` on both `https://172.16.30.169:8444` (UAT) and `https://172.16.30.169` (PROD).

**29 November 2026 (follow-up `c3d65b27`) — Budget Plan Section 2 & 3 secondary-database support and Section 3 PV form UX polish.**
Follow-up release `c3d65b27` is deployed on UAT (`origin/uat`, receipt `20261129-005940-uat-apply-c3d65b2.txt`) and PROD (`origin/main`, receipt `20261129-011030-prod-apply-c3d65b2.txt`) with zero schema changes (`unchanged=294 pending=0 drift=0`). Admitted Budget Plan Section 2 & 3 routes (`/org-directory`, `/plans/previous-year`, `/promo-templates`, `/plans/:id/promo-breakdown`, `/plans/:id/disbursements`) in [`secondary-budget-report-access.js`](../../../backend/services/secondary-budget-report-access.js), propagated `expectedDatabase` for promo template writes, and upgraded [`BudgetDisbursementFormModal.tsx`](../../../WSSale-App/src/components/reports/BudgetDisbursementFormModal.tsx) with `ThaiDatePicker` (with month auto-sync), `ThaiMoneyInput`, and preset target highlighting (`17/17` targeted backend tests, frontend `test:trace` `2/2`, and `tsc -b && vite build` passed). Both `/api/health` endpoints remain `ok: true` (`sqlserver: up`, `weighing: winspeed:WGHD`).

**29 November 2026 — Budget Plan suites, unified 103/104/WGHD ops, 2569 policy defaults, and App Settings consolidation (migrations 292–298).**
Release `a5110af4` is deployed on UAT (`origin/uat`) and PROD (`origin/main`). Official apply receipts are `20261129-003031-uat-apply-a5110af.txt` (preceded by `20261129-002358-uat-apply-17822f9.txt`, where 292–297 committed and 298 was fixed to widen `wf.SystemSetting`) and `20261129-004045-prod-apply-a5110af.txt`. Both primary environments (`dbwins_worldfert9_uat`, `dbwins_worldfert9`) and company 2 (`dbwins_worldfert2`) have ledger 294, migrations through 298 (`292`–`298` applied), pending 0, and drift 0.

Pre-deploy verified `COPY_ONLY` + `CHECKSUM` + `RESTORE VERIFYONLY` backups were created and verified on R740-SRV before database migrations (`dbwins_worldfert9_predeploy_20261129-003206.bak` and `dbwins_worldfert2_predeploy_20261129-003224.bak`). Company 2 was migrated first via `migrate-company.sh dbwins_worldfert2` (`287 unchanged; 7 applied; 4 excluded`, `pending=0 drift=0`) with `wf.fn_IsNativeDocumentTarget() = 0` preserved. Post-deploy read-only checks confirm `https://172.16.30.169:8444/api/health` and `https://172.16.30.169/api/health` return `ok: true` (`sqlserver: up`, `weighing: winspeed:WGHD`), `wf.fn_IsNativeDocumentTarget() = 1` on UAT and PROD (`0` on CO2), and `GLOBAL_DATA_START_DATE = 2026-01-01` and `CREDIT_AGING_MAX_DAYS = 120` active in all three databases (`BUDGET_SECTION_SUPERVISORS_JSON` length 216 in primary UAT/PROD, resolved from active `wf.AppUser` records).

Pre-commit verification (CI-equivalent local mode) passed: backend `1,518/1,518`, 15 new backend suites `65/65`, global data window CI suite `427/427`, rebate authoritative price `142/142`, rebate customer overview `61/61`, offline migration rehearsal `99/99`, frontend trace `2/2`, `tsc -b && vite build` (0 errors), zero non-ASCII batch files, zero tracked secrets, and zero PII/staff names. Untracked local assets (`Products/`, `pricelist.xlsx`) remain excluded from Git.

**27 November 2026 — native116 numbering and admission remediation.**
Release777f22f is deployed on UAT and PROD. Hosted promotion CI45969897152
and CI45971757357 passed. Official apply receipts are
20261127-160943-uat-apply-777f22f.txt and
20261127-162250-prod-apply-777f22f.txt. Both environments and company2 have
ledger287, migrations through291, pending0 and drift0. Both primary native
activation audits bind the exact777f22f revision and retain all50 reviewed
fingerprints; native116 hooks are ready with no pending stages.

Post-deploy checks match three backend source blobs and public frontend assets,
preserve runtime flags, and pass trusted HTTPS/SQL health and actual branch-header
preflight with negative origin/auth checks. Native triggers and coupon, redemption
and invoice signatures match their pre-deploy baselines. Primary counters advance
to retained history; company2 counter and native/bridge-disabled isolation remain
unchanged. Fresh D: COPY_ONLY/CHECKSUM/VERIFY backups and hashes are retained.
No business document was created on either live environment and no Rebate Reset
was performed.

Authenticated read-only screens pass on both environments: upper-region604 and
east-region787 bills, all-branch8989 on PROD, and248 active tickets. Branch scope
was restored to all permitted branches. PROD also logged existing REQUEST_CANCELLED
messages when outstanding reads were replaced during navigation; completed branch
results were correct. These cancellation diagnostics are distinct from the repaired
CORS failure; do not claim that every console message is absent. A long-stdin SSH
postflight read timed out; the same read passed through a short staged invocation,
with the owned remote script removed. No failed attempt is counted as a pass.

Migration290 advances only the reviewed active redemption counter to retained
same-year document/audit numbers and keeps it current after completed native
and app saves. It never lowers a counter or renumbers a document. Company2
receives schema only; its native target and counter remain unchanged. Down
retains the advanced counter and audit. Migration291 retains289's admission
controls, rejects duplicate business numbers under the shared transaction lock,
and identifies unchecked lines, invoice state and quantity mismatches separately.
The app preserves nested SQL business codes and shows actionable Thai messages.
The existing development CORS allowlist now permits X-Org-Branch.

Pre-promotion acceptance: backend1511, offline99, frontend build and browser9
passed. v3 SQL counter11 and validation13 cases, four-line legacy partial
edit/adoption/cancel, and restricted UAT/company2 migrator rehearsals passed;
rollback baselines match. A verified D: v3 backup preceded persistent290–291.
Physical native automatic numbering produced a free number without the two
reported duplicate/search dialogs; a mixed C/D partial save completed with
matching balances, truthful audit and no pending stage. The original failed
input was not reproduced: do not claim its exact cause was proved. WinSpeed's
separate number-gap warning was observed and accepted for this QA document;
its module policy is retained, as are all invoice/reservation/quantity guards.
No Rebate Reset or live business-document test was performed for these gates.
Concurrent uncommitted Approval Center edits are excluded from this release.

**27 November 2026 — organization scope and native 116 release deployed.**
Feature baseline 0193af0 passed hosted UAT CI45890381479 and PROD
CI45937564625, including backend1,506, offline99 and the configured browser,
report and deploy gates. Official apply receipts are
20261127-033012-uat-apply-0193af0.txt and
20261127-111243-prod-apply-0193af0.txt. Both primary environments and company2
have migrations280–289: ledger285, pending0, drift0. Applied migration bytes
remain immutable. A documentation-only handover revision preserves this feature
baseline; the latest successful deploy/native receipts identify its exact SHA.

Authenticated UI acceptance passed all22 main screens on both UAT and PROD.
PROD additionally passed the reviewed-account secondary Budget/report switch,
then returned to the primary company, all permitted branches and the actual
administrator with Access As stopped. No business form was saved.

Both primary databases now have the reviewed seven employee/account links,
four distinct promotion positions, seven editable territories covering twenty
provinces per territory type, the upward supervisor chain, and the reserved
App admin linked to system Employee metadata EMP-00000. Real staff names and
setup manifests are private. Historical document owners/keys were preserved;
no WinSpeed credentials were created. The primary-to-secondary admin binding
was explicitly re-reviewed after the Employee link changed; no missing target
staff account was automatically created or reactivated.

Ten real effective identities in each primary environment passed independent
SQL customer-list equality, Employee/territory/bill/giveaway/Dashboard reads,
organization maps and branch filtering. Twenty outsider price/ticket requests
per environment returned404. UAT UI independently confirmed that the regional
manager sees own/descendant branches, branch narrowing works and Access As is
stopped after testing. Products and shared masters retain their role-based
permissions; customer-owned documents and financial records use branch scope.

Reviewed official direct116 activation passed on UAT and PROD, with50 native
metadata fingerprints, hooks ready and no pending recovery stages. Actual
WinSpeed operator identity and current native permissions authorize direct
create/edit/cancel; no Sale-App permit is required. Native SaveEmpID remains
separate from the operator identity. The App-only EMP-00000 admin is not a
native login. Existing reservations are retained, including a pre-existing
PROD reservation; native saves cannot consume reserved quantities.

Both live environments passed report catalog38:37 loaded and one approval
memo correctly requires a selected plan. Twelve real XLSX exports per
environment were parsed in memory on R740; only counts/hashes were retained.
Price cells213 matched WinSpeed;348 receipt headers and receipt/sales amounts
matched with zero-cent differences. Trusted HTTPS, six public JS/CSS assets
and six backend files matched the deployed release. Coupon balances, native
116/Invoice counts and all Reset participant baselines were unchanged.
Owned deployment automation accounts are disabled, their credentials and
staged helper files removed, and audit history retained. No Rebate Reset or
business document was created for live acceptance.

Company2 received schema only. Its native target/direct116/bridge remain off,
one reviewed account remains active, and Budget Plan/business data were not
seeded. Budget Plan and permitted report access still require current explicit
account bindings in both companies. Staff, preparer/Manager/C_Level accounts,
real annual plans and sales targets remain business-owner setup as applicable;
no automatic credential copying or staff activation is authorized.

The SQL15151 prerequisite is now applied: only the exact boolean readiness
function is owned by the existing restricted migrator, with its public boolean
EXECUTE restored. No dbo impersonation or broader role was granted. UAT restore
principal remapping validates its immutable body and approved owner. Actual
rollback rehearsal passed64 restricted migration batches, idempotence and
three rejection cases. This is distinct from a physical nightly restore of
this new release, which has not yet run. Last night's26November21:00 manifest
verified both company backups, but refused UAT refresh before any restore on
UAT_EXTERNAL_SESSIONS_PRESENT; task result1 is retained as a failed refresh,
not a failed backup. Close external UAT clients before21:00; never weaken the
guard or terminate unreviewed sessions automatically.

Fresh pre-PROD COPY_ONLY/CHECKSUM backups of company9 and company2 passed
RESTORE VERIFYONLY and SHA256 at11:02/11:03 ICT on R740's D: drive. The owner's
existing policy remains daily21:00 backup/guarded UAT refresh, with Friday21:00
cleanup of files older than15days and no extra weekly backup. The previous
company2 usage-counter repair and isolated restore check passed on24November;
this release performs no DBCC repair or retention deletion. Tonight's actual
backup/refresh/cleanup results must be checked after the scheduled run.

Before release, isolated v3 acceptance passed physical WinSpeed create/partial
edit/cancel, exact returned balances/audits, both native/App race orderings and
two authenticated ZERO/DISCOUNT Full Loops through quotation,103, SALES Trip
confirmation, AI,104, mixed partial116, J/N107, giveaway loans/return and Rebate
accrual/claim/use/replay. Four-line legacy adoption/edit/cancel was separately
rehearsed with SQL callbacks and full rollback. Transport evidence was simulated;
these are not physical shipment, real-staff training, printer or VAT/GL sign-offs.
Expired tickets continue to warn and remain usable under the owner's policy.
After a WinSpeed save error, close any print selection, reopen the document and
verify persisted quantities before retrying; print selection is not save proof.

Use [the deployment guide](README.md) and the private
[handover guide](../../sale-app/handover/README.md) for operation. Earlier entries
below are dated historical observations, not outstanding gates for this release.

## Historical checkpoints

Operational snapshot: **24 November 2026 (ICT)**. This page records observed results;
current source and the latest successful server receipts determine the running release.
**27 November — uncommitted candidate, v3 rehearsal only.** UAT/PROD remain
at the earlier release; this organization/direct-116 candidate is not deployed.
After a verified COPY_ONLY/CHECKSUM backup on R740's D: drive, migrations
280–289 and the reviewed direct protocol were installed only on
`dbwins_worldfert9_uat_v3`. The restricted QA runtime has no access to the three
live databases, uses loopback HTTP and disables background workers. No Reset,
live employee/territory update or public publication has occurred.

Latest clean backend regression passes **1,506/1,506** with the stricter audit
hook. Earlier offline migration checks 99, deploy configuration checks 31,
organization browser checks 11, Budget/PDF/Excel checks 12, bridge/recovery
browser checks 5 and frontend build passed. New SQL gates pass four legacy-SET
profiles, six retained-ID cases, fifteen create/edit/partial/cancel/recreate
phases, and four unstaged-audit cases, with rollback baseline equality. The
official prior-direct upgrade also passed rollback with all native hooks,
contracts, quantities, ID ranges and audit/release counts restored.

Two authenticated Sale-App Full Loops passed separately with ZERO and DISCOUNT:
quotation, booking/Trip confirmation by SALES without the Counter verification
step, credit approval, two-line 104s, mixed/partial 116s, J/N 107 closure,
reconciliation, giveaway loans/repayment, Rebate accrual, claim and use/replay.
Transport evidence in these runs is explicitly simulated QA evidence; these
results do not certify a real physical shipment. Both runs' fourteen owned
accounts were disabled and their organization fixtures retired; history remains.

Physical WinSpeed create and partial edits now have completed native receipts
and exact coupon reconciliation. The first failures exposed legacy SQL SET
options (288) and reuse of a cancelled native ID (289). Native node ranges now
rotate through a guarded audited wf procedure when retained history would be
reused; original keys and receipts remain intact. A native-first race observed
both SQL waits and rejected the App's excess reservation after rereading the
new balance. An App-first hold prevented the native increase and was then
released. That test also exposed WinSpeed opening print selection after a failed
write. The candidate now rejects unstaged I/U/D audits, while allowing print
audits. The strict hook was activated on v3 through the exact reviewed official
plan. The physical retest displayed `NATIVE_116_SAVE_NOT_RECORDED_REOPEN_DOCUMENT`
and preserved the prior document and quantities; its owned App hold was released.
WinSpeed still opens print selection after dismissing the error: close it, reopen
the document and verify its saved quantities before retrying. Print selection is
not proof of a successful save.

Physical cancellation then passed: both coupons returned to three tonnes, the
document header/details disappeared, the genuine native delete audit completed,
and the retained bridge history is CANCELLED. The native range advanced to its
next unused block automatically. A separate existing, unregistered four-line
legacy document passed partial edit/adoption and cancellation inside a full
rollback; quantities, audit counts, hooks and all selected native rows returned
to their baseline. Its audit callbacks were synthetic SQL rehearsal callbacks,
not a physical WinSpeed legacy-user test.

Authenticated ADMIN API setup on v3 aligned seven employee names and unique
links, four independent promotion positions, seven editable territories covering
twenty provinces per territory type, and the native supervisor chain. The
reserved App administrator now links to system Employee metadata on v3 only;
no WinSpeed login credentials were created. Existing inactive QA aliases were
not renamed. All changes have configuration audits. Ten Access As identities
passed customer-list equality against independent SQL, employee/territory/bill/
giveaway visibility, Dashboard statistics reads and three organization maps.
Twenty further real API negative checks returned 404 for out-of-branch customer
pricing and tickets across those ten identities. The initial negative-fixture
SQL used NULL-sensitive `NOT` and selected no outsiders; that skipped portion
was not counted as a pass and was replaced by explicit real outsider selection.
The primary price-indicator now checks customer scope too, and the organization
map limits positions and assigned counts to the actual/effective branch.
Explicit branch selection is checked before an endpoint runs, returning 403
for an unauthorized branch. An earlier rehearsal correctly hid data but exposed
the denial as HTTP 500; the corrected middleware and repeated API gate passed.

The release planner pins all 23 dependency hashes and accepts an upgrade only
from the exact previous direct fingerprints/module, the exact old bridge or the
pristine baseline. Actual UAT/PROD staff/admin setup, reviewed cross-company
binding renewal, remaining platform acceptance and a concrete publication/CI/
UAT→PROD release review remain outstanding. Do not describe the whole platform
as handed over yet. Real names and operational setup manifests remain private;
public migrations do not seed them.

Final local offline migration checks **99/99**, deploy configuration checks
**31/31**, and frontend build pass. After the QA configuration, the actual
restricted runtime verifies all **50** native metadata fingerprints, migration
289, hooks ready and an empty recovery queue. No actual UAT/PROD promotion is
implied by these v3 results.

**26 November — organization and native 116 review in progress.** The latest
read-only runtime check in this review found UAT and PROD at `65f1a2d` (schema
279 / bridge ledger 275). The uncommitted workspace includes the owner's earlier
bill/trip UI changes and new organization/territory controls; it is not a deployed
release. Migrations 280–282 were rehearsed on the named v3 copy with rollback,
including employee metadata, annual branch ownership, strict upward approval,
company/branch reporting and a limited SQL reader. The full clean backend suite
passed 1,487 tests and offline migration checks passed 99; organization/employee/territory browser checks passed 11,
and the earlier branch Budget workspace/PDF/synthetic Excel checks passed 12.
The frontend build passed. Additional write checks cover customer reassignment,
deactivation, trip scope changes inside transactions and audited approval withdrawal.
Trip-board dates now use native SOID/DocuType joins, with actual DocuDate separated
from draft creation dates; the query was verified against v3 without writes.

Candidate 283 adds read-only native PFC permission/operator resolution; it does
not install direct-save hooks or issue a permit. Twelve SQL permission cases,
unmapped-operator rejection, actual native operator mapping, idempotent apply,
down/reapply and rollback baseline/native-trigger equality passed on v3.
The native operator is distinct from the reserved WF-SaleApp administrator and
from the declared SaveEmpID. No credential columns were read. Native direct
create/edit/cancel/concurrency, real employee/admin configuration, the remaining
platform scope review, Full Loop and rollout are still pending. These partial
checks are not handover or native direct-save sign-off. No Rebate Reset or live
schema/business-data change was performed in this review.

See [deployment guide](README.md), [release 2.0.0](RELEASE-2.0.0.md), [public ingress](DUCKDNS-PUBLIC-INGRESS.md) and
[company PKI / ACME guide](TLS-DNS-PKI-ACME.md).

**25 November — reviewed secondary Budget Plan/report candidate (not deployed).**
Current UAT/PROD runtimes are aa96df3. This candidate admits exact Budget Plan
CRUD/workflow routes and report GET/template/export routes through the existing
cross-database fence. Every operation still needs the environment database
allowlist, database role restrictions and current reviewed bindings for both
actual and effective users. The target accounts and role permissions are loaded
fresh; a primary ADMIN does not override a removed target permission. JWT-supplied
module authorization is discarded. Unreviewed routes/methods remain fenced.

Budget actions use translated business IDs, assigned reviewers and separate
actor/effective identity in target ChangeEvent. A durable attempt audit records
both primary and business identities on the primary database before admission.
Budget document/lines/caps/status and business audit remain one serializable
target transaction; this is not a distributed cross-database transaction.
Secondary writes require expectedDatabase. The client captures the database
when opening a document/editor, receives mapped user/action context, and clears
old grants/selection if refresh is denied. Participant directories intersect
both company hierarchies and both Access As identities; primary team members
need current reviewed mappings before appearing in target-directory results.

Company-wide reports require all-record scope and the report's role/permission
rule independently for both identities in both databases. Read/print/Excel and
target template resolution work without opening report-configuration writes or
other administrative APIs on the secondary database. Existing publication,
ISO/template and business cutoff rules remain. UAT stays isolated from live
company2; its deployment allowlist is unchanged. Native writers/bridge on company2
remain excluded. No migration or Rebate flag/reset change is required.

Validation: backend1430/1430, frontend build, browser29/29 (Budget10, reports19).
Two isolated UAT copies used a dedicated SQL login with no access to the three
live databases. Five synthetic password logins, five actual reviewed-binding
API saves with different IDs and signed database switches passed. Real API
CRUD/delete/restore/cancel/return/resubmit/Manager/C_Level approval, simultaneous
one200/one409, stale-database denial in both directions, ownership, revoked
bindings/disabled target accounts and explicit permission removal passed.
Positive Access As create/cancel audits used distinct target actor/effective IDs;
the real preparer could not review through Access As. Target audit failure rolled
back metadata/version; failed primary attempt audit stopped business writes.
Catalog38 and six actual Excel exports were parsed on R740 with numeric/hash
proof. Target header/signatures and approved-only forecast matched the synthetic
data; the primary copy had no plans. All owned copies/login/transient backup,
protected config and temporary source were removed after acceptance.

Actual staff accounts and approver mappings require explicit owner setup; do not
reactivate accounts or infer identity from matching IDs/usernames. The annual
workflow still requires distinct preparer, reviewer and approver identities.
Actual staff training remains NOT RUN. Public release approval, CI, official
UAT rollout/acceptance and then PROD remain pending. Private aggregate/hash
evidence: scratch/secondary-budget-report-20261125/. Existing IT/DBA local edits
and the aa96df3 operational notes are preserved.

**Prior aa96df3 candidate notes below are historical; its rollout passed before this candidate.**

**25 November — unified annual Budget Plan candidate (not deployed).**
The two screens previously wrote different systems: RebatePlan held individual
promotion/financial-rule definitions, while BudgetPlan held annual regional caps
and the three-person approval chain. The owner approved one annual workspace,
using the richer project modal as the basis. Read-only UAT/PROD preflight found
zero plans in both systems, zero legacy allocations/linked ledger and zero estimates.
No automatic import, financial-rule activation, Rebate allocation or quota change
is performed. Historical Rebate rule/ledger reads and their report stay separate;
the old annual-metadata writer now returns410 so cached forms cannot create a
second annual-budget source. Three unused legacy form/approval/print components
were removed; the stored rebate-plan portal resolves to Budget Plan, subject to
its existing budget permissions and menu switch.

**User flow after rollout:** one annual plan per year/channel (general or sugar
factory), with regional/department caps and multiple projects. The modal has four
sections: annual plan/caps/assigned reviewers; projects with category, reference,
dates, requested budget, objective, product/benefit/NET references and notes;
internal/external participants (scoped staff/customer lookup or manual entry);
and estimate lines keyed to projects and regions. Product and benefit references
are descriptive and do not configure actual prices or Rebate rules.

The preparer saves/edits a draft and submits it to the assigned Manager reviewer,
then the assigned C_Level approver. Real/effective identity, assignment, active
permissions, optimistic EditVersion and distinct preparer/actor/reviewer/approver
identities are enforced. Returned plans restart the review chain. Approved plans
remain read-only. Delete is an audited soft delete for draft/returned plans, with
an archive filter and restore; cancel preserves details and audit. The annual
uniqueness constraint remains, including deleted plans: restore the old plan
instead of making a competing annual header. Metadata, estimates, allocations,
status and ChangeEvent commit together; audit failure rolls the write back.
Project/region/year caps, keyed references, dates and decimal arithmetic are
validated; legacy clients cannot erase rich project metadata.

**Reports:** budget-plan-approval (selected plan including workflow signatures,
project/participant appendices); budget-annual-estimate (approved plans only,
1January–31December with region pivot); budget-project-register (year/channel /
status/region/category filters). PDF uses server templates and per-report ISO;
appendices preserve Thai word boundaries, physical pagination and an ISO stamp
on each page. XLSX has typed numeric cells plus summary, project, participant
and signature sheets; the summary remains in the first sheet for compatibility.
Legacy CE/BE years and selected-plan periods normalize correctly. Legacy records
without project caps are explicitly marked; no project cap is inferred from an
annual cap. Actual expenditure remains distinct from estimates.

**Schema / gates:** additive migration279 adds only wf.BudgetPlan DocumentJson /
DeletedAt / DeletedBy and wf.PromotionBudgetLine ProjectKey. No dbo alteration,
Rebate reset, business writes to the secondary company or flag change. Migration
down refuses stored workspace history and retains additive columns. One actual
v3-copy rehearsal applied278/279 inside an outer serializable rollback, used the
QA app principal and synthetic distinct identities, exercised save/delete/restore /
submit/review/approve, rejected stale/out-of-order/unauthorized writes, verified
six audit events and audit-failure rollback, and parsed annual/request/project
reports and actual XLSX. Row/schema/permission-ledger/native-trigger baseline
matched after rollback and owned worker/session/files were removed. Later input,
identity and presentation guards have focused regressions; no SQL contract change.

Local gates: backend1424/1424; migration-runner14/14; browser42/42 (budget7,
report/PDF19, ticket7, Admin9); frontend build. Long-Thai request PDF contains all
40 synthetic participants and ISO on all six physical pages; real XLSX download
round-trips. These are automated/synthetic checks, not a real-staff UAT sign-off.
Fresh25Nov00:38ICT read-only check: actual UAT/PROD still4ef1311, both annual /
legacy plan counts and estimate lines0, migration279absent. Budget/targets are
still business setup after deployment. New candidate includes unpushed a38ee50;
exact public release approval, CI, official UAT deploy/authenticated acceptance,
then PROD remain pending. Evidence is private, aggregate/synthetic only:
scratch/budget-unification-20261125/. Unrelated host/DBA edits are preserved.

**24 November — unified ticket workspace candidate (not deployed).**
The owner approved merging expiry follow-up into Control Ticket Management and
renaming Aging to bills waiting to ship. Current live/public release remains
4ef1311; this candidate still needs exact-commit public publication approval,
CI, official UAT deployment and authenticated UI/API acceptance before PROD.

- One ticket reader now serves Control Tickets and the legacy worklist/customer
  coupon endpoints: effective/actor scope, opening balances, held reservations,
  recovery/source conflict checks and expiry use the same projection. Internal
  source dates used to calculate opening-ticket expiry are removed from responses.
- Expiry uses the exact coupon overlay, then CouponExpiry, then 104 date plus the
  configured life (default90); warning lead uses the existing ticket setting
  (default30). Bangkok past/today/near categories are disjoint. Expired tickets
  remain usable with the existing transactional warning/incident audit. Pending
  bookings and drafts receive no invented issue date. No business dates are changed.
- The single Control Tickets menu includes expiry warnings and a salesperson /
  customer / beneficiary drill-down. Existing menu grants remain separate: a
  hierarchy-only user gets a read-only warning view, without operational detail,
  Trace/edit actions or other control tabs. Legacy voucher links remain supported.
  Menu switches keep both grant keys; their labels describe the separate views.
- Aging is now **บิลค้างส่ง**, with the current-page card count explicitly distinct
  from the total bills, product lines and quantities. Its underlying queries stay
  unchanged. Native remaining, held quantity and available quantity stay distinct.

Validation: backend **1412/1412**, ticket browser **7/7** (real React application,
synthetic data; desktop/mobile, permissions, legacy links, beneficiaries, recovery
errors and stale responses), frontend typecheck/build. Ten exact candidate SQL
views passed aggregate-only reads on actual UAT: ACTIVE/OUTSTANDING222 each,
8015.400tons available, warning34 = past19 + today1 + near14; pending0, review0,
history15763. These are observations, not fixed assertions for future dates.
A test-only COUNT of untyped pending NULL initially failed, corrected by casting
its aggregate; no app/DB data change was needed. Large SSH stdin checks stalled;
short-file retry passed and its owned server script was removed.
No migration, runtime flag, Rebate reset, business document, balance adjustment or
secondary business write. No production promotion is claimed by these local tests.
Private aggregate/hash evidence: scratch/ticket-unification-20261124/.


**24 November — handover readiness and required business setup reviewed at 18:45 ICT.**
The timestamp/legacy-backup observations in this subsection describe the 18:45
baseline. A follow-up candidate below is being rehearsed; it is not yet deployed.
Read-only recheck still verifies both b287e32 runtimes, seven backend hashes each,
public assets/SQL health and unchanged feature flags/native scope. All three
schemas remain at 274 entries. The physical refresh acceptance above remains
valid; no new deploy, Reset, flag change or business write in this documentation task.

Operational readiness is scoped to the two company-9 primary environments, not
unqualified readiness of company 2 or every legacy PowerBuilder form. Current
native sales-target periods/rows and BudgetPlan rows are empty in all three DBs.
Business owners must enter real annual budgets/assigned reviewers/approvers and
native target periods/per-sales targets before those reports contain those data.
Company-9 quota rows are individually assigned, their owners active and native
goods present; current-year standing prices exist. Company-2 native writer/bridge
remain disabled, its operational staffing/quota-owner activation and standing-price
setup remain incomplete. Do not silently activate or sync that database.

The current source still has the known standing-price capture-time display issue:
SQL local 2026-11-23 17:07:58 is serialized by the driver as 17:07:58Z and rendered
in Bangkok as 24 November 00:07:58. This read-only reproduction confirms the
seven-hour presentation backlog; no price/ledger correction was performed.
IT should separately review the legacy backup's SQL password option, off-host
copies and disaster recovery. Owners should verify ISO codes/revisions/templates,
physical printing, opening-AR reconciliation and role assignments. Accounting's
VAT/GL continuation in WinSpeed is the agreed post-107 scope, not an app invoice
completion gate. The owner baseline acceptance and removed signoff UI are retained;
new trainee cases are not retrospectively marked passed.

A new private eight-page Prompt manual (handover file 20, b287e32) supersedes old
workflow text in the 00–14 legacy pack; handover and instructor indexes link it.
Existing slides and trainee results remain historical/versioned. Document rendered
through the packaged renderer with installed Word conversion because LibreOffice
is absent on this Windows host; every page visually inspected. Private counts and
QA evidence remain local. Current source/deployed/public HEAD stays b287e32.

**24 November — b287e32 deployed UAT/PROD; immediate physical UAT restore and official refresh passed.**
Owner explicitly approved publishing `b287e32760e9200bcde3f3e5583b0a280b16e782`
and continuing through CI, staged deployment and the repeated physical restore.
Exact-tree [UAT CI 45375102589](https://github.com/thirayume/winspeed-connect/actions/runs/45375102589)
and [PROD CI 45376897005](https://github.com/thirayume/winspeed-connect/actions/runs/45376897005)
passed. Both public branches and actual server checkouts match b287e32. Official
apply receipts: UAT `20261124-173637-uat-apply-b287e32.txt`, PROD
`20261124-174748-prod-apply-b287e32.txt`; 274 unchanged / pending 0 / drift 0,
no migration or secondary apply. Seven backend file hashes per environment,
public frontend assets, HTTPS health/SQL and unchanged feature flags verified.
Native approvals renewed on both primaries with 49 matching fingerprints and
all busy counts zero; backend-only pause with zero active writes and restart in
finally. PROD durable approval UTC 10:49:07. Company 2 remains excluded.

The warning fix is covered by seven actual Windows PowerShell cases, including
nonzero/missing/duplicate/stderr-only proof rejection; full local backend 1,398
and deploy configuration 31 pass. Hosted Linux CI passed 1,391 backend cases and
skipped the seven Windows-only cases; the Windows cases passed locally. The old
outer runner reproduces the warning failure in the negative control. On R740,
the new official wrapper also retained the real TLS warning and then correctly
rejected an old copied Production approval without adding release audit.
No warning suppression or metadata/authorization relaxation was used.

Pre-PROD public UAT acceptance: 37 typed reports, 12 actual XLSX, all 213 historical
price cells and native receipt/sales reconciliation (zero-cent differences).
After matching PROD approval, took new COPY_ONLY/CHECKSUM backups of PROD and
pre-test UAT; both RESTORE VERIFYONLY passed. Replaced only UAT ID 10, keeping the
recovery file. No WinSpeed session KILL or ROLLBACK IMMEDIATE. Ran the exact
scheduled action's official checked-out Refresh-UAT.ps1, including principal
remap, official UAT deploy, native rebind and Rebate relabel. It completed at
17:51:29 ICT; the guarded rehearsal passed at 17:51:30. Internal apply receipt:
`20261124-175104-uat-apply-b287e32.txt`; refresh log `refresh-20261124-175039.log`.
Recovery/source backups are named `dbwins_worldfert9_uat_manual-refresh-20261124-174932_recovery.bak`
and `dbwins_worldfert9_manual-refresh-20261124-174932_source.bak` in the SQL backup directory.
The failed 8300 rehearsal and successful recovery remain retained below as history.

Independent UAT audit UTC 10:51:28 links its parent to the actual PROD b287e32
release; both writer/bridge enabled and 49 fingerprints match. Rebate stays on.
All three participant environment/generation/phase/ResetId values match their
pre-release baseline, with generation 1 / READY and 274 ledger rows. No Reset,
company-2 business write or new WinSpeed business document. PROD remained online
through both manual UAT backup/restore rehearsals (its authorized deploy/native
renewal had their own brief backend maintenance window).

Post-restore public password-login acceptance: 36 report payloads plus the correct
missing-plan selection validation, 12 real XLSX parsed and copied/hash-verified,
213 native price cells and zero-cent receipt/sales differences. The approved
synthetic budget fixture was intentionally replaced by the fresh PROD copy;
no replacement approval or fabricated budget was created. The new synthetic UAT
login was disabled/revoked with create/close audit; active owned QA logins zero.
A3 receipt/cheque assignments remained intact. Actual deployed PROD read-only
price and finance checks also passed. Existing missing sales targets, single
CostBook period, staff accounting/physical-printer boundaries remain explicit.
This is not a newly executed transactional document Full Loop or trainee signoff.

The immediate manual refresh gate is now satisfied; there is no need to wait
until 21:00 to demonstrate this fix. The scheduled trigger/time itself was not
changed or run by this rehearsal, so its historical LastTaskResult is not falsely
cleared. That next scheduled execution remains a future event, not a claimed pass.
Private evidence and final state are in `scratch/report-price-followup-20261124/`.
Final status edits are local only: deployed/public/source HEAD remain b287e32.
No new branch/worktree, public private-evidence upload or owner-file deletion.

**24 November — Snapshot timestamp and verified-backup follow-up candidate.**
Owner requests UAT acceptance before PROD and defers real Budget Plans/sales targets
to the responsible departments. Snapshot `wf.Oct31StandingPrice.CapturedAt` is
Bangkok wall-clock SQL datetime. Its driver Date was serialized with Z and the
frontend added seven hours again. The candidate serializes this one field with
its actual +07:00 offset; stored timestamps, prices, cutoff and UTC audit fields
are unchanged. Local backend suite 1,400, targeted Snapshot/backup 27, browser 6
and deploy configuration 31 pass; frontend build passes. Windows backup tests
exercise failed first/second backup, refresh/copy failures, backup-only, plan-only
and rejected non-UNC destinations without SQL or host writes. Actual child stderr
warnings succeed with exit zero; a nonzero child exit is still rejected.

Read-only backup audit found the legacy 21:00 task used an Interactive/Limited
principal, a plaintext SQL-password batch, unchecked backups and a forced restore.
Its historical LastTaskResult was 1. The candidate runner uses Windows integrated
authentication, CHECKSUM/VERIFYONLY and SHA256 manifests, attempts both companies,
backs up pre-refresh UAT and invokes only the official refresh/deploy chain.
It preserves recovery files, refuses external UAT sessions, never restores PROD,
and propagates failures. A separate S4U/highest task proves actual SQL/WSL access
without an interactive sign-in. The exact-runner BackupOnly/COPY_ONLY rehearsal
completed 19:18:57 ICT with task result 0; both company files verified. This is a
new rehearsal task, not a falsified success for the original nightly task.

An isolated company-2 restore succeeded, but initial DBCC PHYSICAL_ONLY reported
16 usage-counter consistency errors in eight legacy tables. On a second isolated
copy, DBCC UPDATEUSAGE followed by PHYSICAL_ONLY passed. Both copies were removed
with exact DB/file guards. The original company-2 database was never corrected or
written. Keep the initial failure evidence and arrange a reviewed DBA maintenance
window for source counters; do not report the source as having a clean DBCC.

The approved off-host share currently returns Access denied; no off-host recovery
proof or unattended share authorization exists. The owner/IT destination question
is pending. Local backup success does not close off-host/disaster-recovery readiness.
No retention deletion is enabled, no SQL-password rotation was attempted, and no
BudgetPlan/target fixtures, Rebate Reset or secondary business writes were made.
The full S4U backup/UAT-restore rehearsal passed at 19:27:25 ICT with result 0:
both source backups and the pre-refresh UAT file verified, UAT-only restore,
official principal/deploy/native/Rebate refresh, health and target-state checks.
PROD stayed available throughout. This tests the new host runner against the
currently approved b287e32 app; it is not a deploy of the Snapshot fix. A subsequent
S4U negative control reused verified source files, injected an expected failure
after UAT restore and exercised the new runner's real recovery branch. Pre-test
UAT/config were restored through the official wrapper; health returned up and the
test task correctly reported success only after confirming expected failure and
successful recovery. The failure manifest remains unsuccessful with recovery=passed,
not relabelled as a successful backup cycle. Source and recovery files are retained.
The real UAT SQL driver then verified all 71 candidate DTO times/prices against
raw stored values. The actual Snapshot table browser regression shows the original
Bangkok date/time and unchanged price. All three standing-price digests, Reset
IDs/generations/phases, empty BudgetPlans and schema counts match pre-test values.
Both native approvals remain b287e32 / 49 fingerprints with UAT parent linked to
the actual PROD approval; secondary writer/bridge remain excluded. Installer plan
against the real task and exact successful BackupOnly manifest passed, without
changing the real task. Staged publication/deployment is pending.
Public and running app release remains b287e32. The original nightly task is not
yet replaced; its 21:00 trigger and historical failure result are untouched.
Private proof is retained under `scratch/snapshot-backup-20261124/` only.

**24 November — owner-approved manual restore rehearsal found a warning-handling defect; UAT recovered.**
At the owner's explicit approval, created fresh COPY_ONLY/CHECKSUM backups of PROD
and the pre-test UAT, both RESTORE VERIFYONLY passed. Paused only UAT; no external
WinSpeed sessions or active UAT writes, and no session KILL/ROLLBACK IMMEDIATE.
Restored the new PROD backup into the existing UAT database (ID 10) only. The strict
principal remap passed and official UAT deploy at 8300e0c passed with no migrations
(receipt `20261124-171859-uat-apply-8300e0c.txt`). The next native refresh step failed
because Windows PowerShell promoted Node DEP0123 stderr to a terminating error.
This manual refresh did not pass and must not be recorded as successful.

Automatic recovery restored the verified pre-test UAT backup and original config,
using the official UAT wrapper (receipt `20261124-172016-uat-apply-8300e0c.txt`).
Recovery completed at 17:20:36 ICT; SQL health and the original 8300e0c native audit
(49 fingerprints) were independently verified. PROD was never paused/restored;
no Reset or company-2 business write occurred. Recovery and source backups remain
on the server, private logs in `scratch/report-price-followup-20261124/`.

Prepared a hotfix that preserves native diagnostics but gates on the actual child
exit, one stdout proof and audited completion. No global warning suppression or
SQL/metadata-guard relaxation. Actual Windows PowerShell regression cases seven,
full backend 1,398 and deploy configuration 31 pass. The old outer boundary fails
the same warning in the negative control. Application routes/SQL/frontend unchanged.
Publication/CI and staged UAT/PROD rollout for this follow-up are still pending;
current source branches and both running environments remain 8300e0c. The copied
Production approval requires matching source revisions, so the final physical
restore/rebind must be repeated once both approved deployments match the hotfix.

**24 November — post-release operational closeout (read-only, 17:02 ICT).**
Both current stacks still match 8300e0c: SQL up, seven backend hashes each and
public assets verified; switches and native/company scope unchanged. Task history
shows maintenance at 02:00 completed with result 0. All three databases ONLINE;
data disk free 109 GiB. msdb records scheduled full backups for both companies on
23 November at 21:00 and newer COPY_ONLY backups on 24 November. The aggregate
backup task's result 1 is explained by the subsequent UAT refresh failure, not by
a claim that all backup steps failed. Last refresh log failed at the strict native
metadata-reader body check on 23 November; this is the already repaired code path.

Reviewed every scheduled action: action two calls the checked-out
`D:\SaleApp\uat\app\docs\deploy\r740\host\Refresh-UAT.ps1`, whose normalized
content and principal SQL match 8300e0c. The older tools copy differs but is not
called by this task; no copy/delete or task change was necessary. Tonight's 21:00
restore has not run at observation time and is not certified. Follow its task
result, terminal refresh log, health, exact SHA, native release rebind and UAT
participant after completion. No backup/restore/job was triggered in this review.
Existing legacy backup login handling was observed but not changed; no credentials
were copied into documentation. Private operational evidence stays in the same
ignored report-price-followup directory. Instructor notes and handover index were
updated locally to supersede the old Budget Plan GAP and document current report
controls; existing slides and 64 NOT RUN trainee results were preserved.

**24 November — 8300e0c deployed and accepted on UAT and PROD.**
Owner instructed continuation after the test-only publication request. Published
`8300e0c820524e21185a3d9fdb1f26bddfd98d75`, which retains the application/SQL code of
approved `a47de0c` and corrects the obsolete admin browser assertion. Exact-tree
hosted CI passed: [UAT 45362553694](https://github.com/thirayume/winspeed-connect/actions/runs/45362553694)
and [PROD 45365713246](https://github.com/thirayume/winspeed-connect/actions/runs/45365713246).
Official wrapper apply receipts:
`D:\SaleApp\uat\deploy-logs\20261124-161906-uat-apply-8300e0c.txt` and
`D:\SaleApp\prod\deploy-logs\20261124-163739-prod-apply-8300e0c.txt`.
Both plans/apply: unchanged 274 / pending 0 / drift 0. No migration or secondary
write. Actual server checkout SHAs, seven backend file hashes per environment
and public frontend assets match; both health endpoints return HTTP 200 / SQL up.

Native writer/bridge release audits renewed through the official reviewed actions:
49 fingerprints unchanged and all unfinished-work counts zero in each primary;
active app writes zero before a backend-only pause, always restarted in finally.
UAT's first apply was rejected because its evidence reason differed from its plan.
Comparison showed only the reason changed; fresh plan with identical apply reason
succeeded. PROD reused the exact reason from its reviewed JSON and passed first
attempt. Durable release/ChangeEvent audit revisions match 8300e0c (UAT UTC
09:23:35, PROD UTC 09:40:01). All three existing participant generations, phases,
ResetIds, native target/bridge scope and ledger counts remain unchanged. Company 2
remains excluded from native writer/bridge. No Reset or feature-switch changes.

Actual deployed public UAT password-login acceptance loaded 37 typed report JSON
responses and downloaded 12 real XLSX files, parsed values/types and verified
SHA256 after copying to the owner PC. Three preceding/current price periods
(1, 2, 9 November) reconcile in all 213 cells against native WinSpeed, preserving
missing prices as blanks. Monthly selection uses the latest native October period
(19 October). Current price/cost reports hide suspended products by default:
71 visible products versus 159 including suspended. Comparison, group/search,
ID sorting and one-period CostList disclosure passed. Receipt 348 headers and
sales actuals 13 employee rows reconcile independently with zero-cent differences.
The single synthetic UAT login was disabled and AuthVersion revoked; create/close
audits retained, active owned QA logins zero. No synthetic PROD login was created.

Real owner ADMIN UI passed on both sites: previous two price sets plus current,
71/159 suspension toggle, group/code search to one row and numeric ID ordering;
CostList explicitly discloses its single stored period. Approval memo starts with
a selection prompt and disables export without a plan; retired acceptance tab
absent while template settings remain. Existing browser HTML needed one explicit
reload to display the new controls on UAT. PROD filtered print preview contains
exactly the selected product/row and its three period prices using the existing
official Header Master; no physical print job was sent. Actual deployed PROD
application-driver read-only checks also passed native weekly/monthly prices,
two parsed workbooks, receipt/cheque/sales reports and zero-cent reconciliation.

CI includes backend 1,391 tests, admin browser nine, trip browser six, report/PDF
browser 19 and deployment configuration 31 cases, plus the other required groups.
Native sales targets remain unconfigured; actuals retain the explicit missing-target
label. No WinSpeed business document or new transactional Full Loop was created
in this report rollout. Physical-printer certification, staff accounting sign-off
and the next scheduled nightly restore are not inferred from these checks.

Private evidence: `scratch/report-price-followup-20261124/`, including successful
CI logs, UAT release gate, copied 12 workbooks, native audits, final runtime/fence
integrity, deployed PROD read-only proof and real ADMIN screenshots. No secrets,
customer rows or private evidence were published. Final status edits remain local;
source HEAD/main/uat stay 8300e0c. No new branch/worktree was created, and the
owner's original pricelist.xlsx and pre-existing worktrees remain untouched.
The entries below are historical and superseded by this running snapshot.

**24 November — approved a47de0c published; hosted CI held at obsolete admin browser assertion.**
Owner approved public publication of `a47de0c` and staged UAT/PROD deployment after
every gate. The existing work branch was fast-forwarded to that exact commit.
[Hosted UAT promotion 45349487662](https://github.com/thirayume/winspeed-connect/actions/runs/45349487662)
failed because the older admin-management browser suite still clicked the retired
acceptance tab. This regression fixture had not been updated alongside the report
suite. UAT was not pushed, and no server deployment or native activation occurred.
Public main/uat and both running environments remain `2f14daa`.

Prepared a test-only follow-up: replace the obsolete click/content expectation
with absence of the closed tab while preserving the remaining menu-switch,
policy-tab and mobile checks. Full admin suite nine cases, remaining trip suite
six cases and deployment config 31 cases pass locally. Application source, SQL,
permissions and feature settings are unchanged from the approved `a47de0c`.
Do not count the failed hosted CI as passed or bypass promotion. The follow-up
needs exact-commit public publication approval before a fresh CI attempt; finish
UAT public HTTP/UI/download and native release gates before PROD promotion.
Private CI log and follow-up proof remain in `scratch/report-price-followup-20261124/`.
The pre-deploy baseline matched seven backend hashes per environment, public
assets, SQL health, unchanged switches and all three Reset participant fences.
No schema/business write, QA account creation, Reset or secondary write in this
publication/CI attempt. The previous candidate results below remain scoped tests,
not evidence of a successful live rollout.

**24 November — follow-up candidate: historical price comparisons, report filters and closed acceptance UI.**
UAT and PROD still run `2f14daa`; the candidate below was published as `a47de0c` but has not been deployed.
Owner feedback identified that comparison used only the single imported wf.PriceBook,
although native WinSpeed holds older price sets. The report now reads those native
sets without reconciling/importing or writing master data, combines only identical
date ranges, and retains the existing current PriceBook suspension policy. Product
identity uses native ID/code rather than name; duplicate native product prices are
rejected explicitly. Both report endpoints preserve role/Access As cost controls.

PriceList/CostList now default to hiding suspended products, with an explicit toggle,
product-group filter, code/ID/name search and ascending/descending ordering by code,
ID or name within product groups. Screen, Excel and PDF share the filtered report
rows. Codes and IDs are visible in the screen. Export/print is disabled until the
loaded data matches the selected report/filters, including the debounce interval.
CostList has only one stored period: comparison stays in comparison mode and clearly
states that no second period is available, including print/Excel context.

The approval memo no longer sends a request without PlanId: it asks the user to select
a plan and disables print/export until selection. This was the error state in the
owner's screenshot, not a SQL column failure. Read-only UAT application-driver
inventory over the UI default date range (25 September–24 November) loaded all 37
reports with valid parameters. A separate real ADMIN screen recheck confirmed the
sequence-counter report loads; an initial rapid navigation observation carried the
previous approval-memo error and was not counted as a report failure.

Owner declares the prior handover accepted on 31 October 2026. The settings tab,
component mount and navigation/permission descriptions for the acceptance workflow
are removed; existing evidence, audit records and backend history are retained.
No historical sign-off results or technical test dates are backfilled.

Candidate proof: backend 1,391 tests, report browser/PDF 19 tests and frontend build.
Actual UAT read-only comparison shows 1/2/9 November periods, 71 visible products
versus 159 including suspended items. All 213 comparison cells reconcile with
native data (a missing native price remains blank); two real XLSX workbooks parse
successfully. Current and historical queries perform no business writes. Private
artifacts and visual proof remain in `scratch/report-price-followup-20261124/`.
Initial SQL key/fixture/absent-price assertion failures were corrected and retained
separately; they are not counted as passes. No deployment, Reset, feature-switch
change, secondary write, new branch or worktree in this follow-up. Exact-commit
public publication approval is required before hosted CI and staged rollout.

**24 November — 2f14daa deployed and report acceptance completed on UAT and PROD.**
Owner approved public publication of `2f14daa09e5cabcb7cb07d280616f8df28ce6eb5`
and deployment after every release gate. Hosted exact-tree promotion CI passed:
[UAT 45337522105](https://github.com/thirayume/winspeed-connect/actions/runs/45337522105)
and [PROD 45340220788](https://github.com/thirayume/winspeed-connect/actions/runs/45340220788).
Both server checkouts and public main/uat heads match this revision. Official apply receipts:
`D:\SaleApp\uat\deploy-logs\20261124-131428-uat-apply-2f14daa.txt` and
`D:\SaleApp\prod\deploy-logs\20261124-133416-prod-apply-2f14daa.txt`.
Both plans/apply: unchanged 274 / pending 0 / drift 0; no new migration. Six backend
file hashes per environment and public frontend assets match the release; both
health endpoints return HTTP 200 / SQL up. Official native writer/bridge release
audits renewed against 49 fingerprints per primary, with unfinished work and
active app writes zero, backend-only pause and finally restart. Audited revisions
match the independently checked server SHA. Company 2 remains excluded from
native writer/bridge. Final three-database checks confirm unchanged migration
ledger counts, Rebate participant generations/phases/ResetIds and writer scope.
No Reset, feature-switch change, native business document or secondary write.

All 37 report implementations are now available subject to existing RBAC,
publication and visible-scope controls. Public UAT password-login acceptance
verified 37 typed JSON report responses and nine actual downloaded XLSX files,
including copied-file hashes and cell values/types; no browser download-event
wait was used. Separate October native reconciliation: receipts 348 headers and
sales actuals 13 employee rows each differ from independent native sums by zero
cents. Cheque status is as of the selected end date, with nine rows including
three redacted opening groups and zero unknown statuses/invalid amounts.
PROD actual application-driver read-only acceptance passed these three new
reports and zero-cent reconciliations. Native target periods/targets are empty
in both primary datasets: actuals are shown with explicit missing-target labels;
no target amounts or achievement percentages are invented. All six owned UAT
export fixtures are disabled/revoked; six create and six close audits retained.

Real owner ADMIN sessions verified the three report screens on both sites and
created `TPL_FIN_REGISTER_A3` (A3 landscape, existing CORP_HQ header, page numbers,
no approval signatures). Only receipt/cheque report assignments use this new
template. Each environment has three durable ADMIN ChangeEvents for the new
template and two assignments. Existing global templates were not changed and
no company 2 report configuration was written. The Admin paper selector supports
A3/A4/A5/Letter/Legal through the existing audited/versioned API.

Hosted backend 1,385 tests and report browser/PDF 15 tests passed. Additional
exact-release isolated renderer tests used actual public UAT payloads and the
resolved A3 template: receipt 348 rows / 78 pages and cheque nine rows / three
pages; all rows retained, no overflowing bounds or wrapped money cells. Every
PDF page is A3 landscape (1190.55 x 841.89 pt); all 81 pages rendered with Poppler
and representative first/middle/last pages visually checked. These are renderer
PDF checks, not physical printer certification. The compact live browser preview
still responsively wraps nine long money cells; physical A3 PDF output has zero.
Real-staff accounting sign-off, a physical printer and the next scheduled nightly
restore have not been observed in this report-release acceptance. This does not
claim a new systemwide transactional Full Loop or VAT/GL accounting sign-off.

Private proof: `scratch/report-completion-20261124/` contains final acceptance,
runtime/native-audit/fence integrity, public download workbooks and hashes,
ADMIN template audit, screenshots and actual-data PDF checks. Customer-bearing
artifacts remain ignored/private. Final status documentation is local and does
not change the deployed source revision. No new branch or worktree was created;
pre-existing worktrees and the owner's original `pricelist.xlsx` are preserved.

The entries below are historical observations, superseded by the current snapshot above.

**Historical 24 November — UAT 7b818c7 passed API/download acceptance; PROD held at that stage.**
Owner approved publication and staged deployment of `7b818c7`. Hosted UAT promotion
[45331942701](https://github.com/thirayume/winspeed-connect/actions/runs/45331942701)
passed on that exact merged tree. Official receipt:
`D:\SaleApp\uat\deploy-logs\20261124-122745-uat-apply-7b818c7.txt`.
UAT plan/apply unchanged 274 / pending 0 / drift 0; health HTTP 200 / SQL up.
Actual server SHA, six backend file hashes and public assets matched. Native
writer/bridge audit renewed through the official plan/apply: 49 fingerprints,
all unfinished-work counts zero and active app writes zero; backend restarted
in finally. Rebate switches and participant fences are unchanged; company 2
remains outside writer/bridge scope.

Actual public UAT password-login acceptance loaded **37/37 reports** and retrieved
**nine XLSX files**, checking values/types and hashes after copying to the owner
PC. Receipts: 348 native headers, difference 0 cents; net sales/adjustment actuals:
difference 0 cents. All five synthetic export logins are disabled/revoked with
create/close audits. Renewed owner ADMIN session verified receipt 18 columns,
cheque 17 columns including three opening groups, and target seven columns with
13 explicit missing-target employee rows. PROD reader TOP 0 queries proved all
12 required native tables readable; native periods/targets are empty there too.

Live print review found a release gate: the default A4 portrait splits long
currency values in these wide registers. Existing finance A4 landscape also
reserves approval signatures and produces excessive pages. Only the two new
UAT register assignments were temporarily bound to the existing finance template
through the real ADMIN UI/audit; no new template or PROD setting was created.
The Admin template editor omitted PaperSize even though its existing API and
renderer support A3. The follow-up source adds the paper selector (A3/A4/A5/
Letter/Legal), keeps the existing reason/versioned save contract, and removes
incorrect hardcoded A4 from orientation captions. Frontend build and **15/15**
report browser cases pass, including create/edit paper round-trip and unbroken
large amounts in physical multipage A3 PDF. Backend report code is unchanged
from tested `7b818c7` (1,385 tests and deployed SQL proof remain applicable).

**PROD remains 422818d.** No PROD promotion/deploy has started. Publish the reviewed
follow-up only after exact-commit public approval, pass hosted CI, deploy UAT,
then create/assign a dedicated A3 landscape register template without approval
signatures through the normal audited ADMIN UI and recheck actual printing.
Only after that gate passes may PROD advance. No migration, Reset, Rebate switch
change, native business document or secondary write is part of this follow-up.
Private evidence remains in `scratch/report-completion-20261124/`, including
`deployed-downloads`, final UAT integrity/native audit and paper-selector tests.

**24 November — the remaining three reports are implemented and rehearsed; release not yet deployed.**
The running UAT/PROD release remains `422818d`. This candidate makes all 37 report
implementations available, retaining the existing role, visible-scope and ADMIN
publication/ISO/template controls. No schema migration is introduced.

- AR receipt history reads native `ARReceHD` documents 206/108 once per header.
  Invoice allocations and cheque references are read separately; cheque linkage
  uses `CQCheqList.FromID = ARReceHD.PostID`. It excludes 106 Rebate returns and
  does not label receipt totals as sales or outstanding receivables.
- Received-cheque register reads native paper cheques and their valid movement
  history **as of the selected end date**, as confirmed by the owner. Future
  movements and replacements do not rewrite a historical report. Initial status
  is H when no prior valid movement exists. Native H/S/B/R/C/P meanings and
  replacement amounts were checked against the current WinSpeed report source.
  Earlier cheques are opening aggregates with document/customer/bank identities
  redacted. Unknown states or invalid replacement balances suppress outstanding
  totals and explain the incomplete result.
- Sales versus target reads native `EMSalePeriod`/`EMSaleTarget`; actuals are
  signed 107/108 less 109 returns/credits plus 110 debits, excluding VAT, on each
  document's own date. A full matching target period is required; no daily
  proration, fixed invented targets or percentages for missing/duplicate targets.
  UAT has no native target rows, so actuals render with a missing-target label.
  A positive configured-target case passed SQL Server 2008 table-variable proof.

Validation: backend 1,385/1,385; report browser/PDF 14/14; frontend typecheck/build
and deploy-config 31/31 passed. CI now includes the report browser suite. Final
candidate ran in a separate UAT process using the existing app SQL identity and
an actual password login for an audited synthetic C_LEVEL user; the running
server route was not replaced. October receipts: 348 headers, native header sum
difference 0 cents. Sales actual sum versus native invoice/adjustment headers:
difference 0 cents. Cheque report: 9 rows including redacted opening groups;
sales target report: 13 employee rows, all target/percentage cells null because
native targets are absent. Native SQL fixtures proved historical status,
cancelled-movement exclusion, replacement cutoff and opening redaction without
persistent schema or business-table writes.

Bounded HTTP downloads replaced the failed browser download-event capture.
Nine actual XLSX files were parsed and verified (numeric cells, string identifiers,
row values, workbook headers and matching SHA256 after copying privately to the
owner's PC), including public PriceList/CostList/annual budget and six candidate
exports. This proves HTTP file retrieval, not the browser's save dialog or a
physical printer. Candidate receipt/cheque print references use continuation rows;
physical multipage PDF counts, horizontal bounds and ISO stamps passed.
All four synthetic UAT logins are disabled, authentication versions revoked and
create/close audits retained. No business test documents, Reset, Rebate flag
change, PROD write or company-2 write occurred in this rehearsal.

Private proof: `scratch/report-completion-20261124/` (final candidate HTTP/SQL
logs, downloaded workbooks and hashes, QA cleanup and local test logs). These
files contain private operational evidence and are not part of the release.
Next: exact-commit public publication approval, hosted CI, official UAT rollout
and authenticated acceptance, then PROD promotion/rollout and postchecks. Renew
the primary native-writer source bindings through the official wrapper for the
new SHA; do not install QA hooks or change company-2 writer scope.

The following deployment and earlier unavailable-report statements are historical.

**24 November — owner-approved hotfix `422818d` deployed to UAT and PROD.**
The owner authorized public publication and UAT→PROD deployment of this functional
fix. Both exact-release CI promotions passed: UAT `45305561596`, PROD `45308556484`.
The official wrapper verified unchanged 274 / pending 0 / drift 0 on each primary
database. No migration was applied in this hotfix rollout. Company 2's official
read-only plan also has pending 0 / drift 0; no company-2 writes were performed.
Apply receipts:

- UAT: `D:\SaleApp\uat\deploy-logs\20261124-083733-uat-apply-422818d.txt`.
- PROD: `D:\SaleApp\prod\deploy-logs\20261124-103641-prod-apply-422818d.txt`.

Public main/uat and both running server checkouts are `422818d`. Four running
backend file hashes match that exact tree, public frontend assets match their
containers, and both health endpoints return HTTP 200 / SQL up. Both primary
native-writer audit bindings were renewed with 49 matching metadata fingerprints,
unfinished work 0 and active app writes 0 before the brief backend-only pauses;
both backends restarted in finally. Native target/bridge remain enabled on the
two primary databases and disabled on company 2. Feature/worker flags are unchanged.
All three participant fences retain generation 1 / READY and their prior ResetId.
No Reset, new business test document or secondary business write was performed.

Authenticated UAT screens now render successfully: default giveaway table
(6 columns / 54 table rows including headers and total), PriceList, CostList,
Daily Invoice (24 columns / 17 invoice groups), adjusted net sales, annual budget
and selected budget approval. The 31 October Daily Invoice filter gives J=9 groups
and N=8 groups with the expected book labels. Future-year synthetic UAT budget
2642 remains readable: caps and estimates are separate; selected plan 1 has
three item rows and three workflow signatories. Annual and approval print previews
open using their assigned templates. No production plan was created for acceptance.

Browser Excel-event capture failed twice and reset the browser-control runtime;
even the retry with explicit timeout did not return within that bound. These are
failed tool attempts, not passed download checks or demonstrated application
errors. No more download-event retries were made. Workbook/export acceptance from
the backend/driver rehearsals remains separate; physical printing is not certified.
The application tab stayed intact. PROD deployment was still waiting at its normal
restart confirmation during the second tool stall; it was resumed through the
official wrapper and completed successfully afterwards. The PROD admin session
expired during that stall. The owner subsequently renewed the ADMIN login, and
**authenticated PROD report-screen review has now passed** for the supported
screens in this smoke test: default giveaway, PriceList, CostList, Daily Invoice,
adjusted net sales, annual budget and Budget Plan. Both price sheets render 82
table rows across their paired-column sections, with print/Excel controls enabled.
Daily Invoice shows 24 columns / 17 groups; J=9 and N=8 correctly filter by book.
Net sales shows 16 columns / 44 table rows including group headings and totals.
No new fatal column/iterability error appears in the reviewed browser error log.
The annual 2569 report correctly displays an empty-period message and opens its
assigned print template. The 2569 Budget Plan selector has no saved plan choice.
The approval memo requires a plan ID before printing, as designed; completed
memo content/signatures were verified on the existing synthetic UAT plan only.
No plan was created in PROD to force a populated result.

Private evidence: `scratch/report-release-20261124/hotfix-postdeploy-integrity.json`,
`hotfix-native-audit.json`, `hotfix-browser-review.json`,
`hotfix-prod-browser-review.json`, official receipts and CI logs.
The three intentionally unavailable reports, next scheduled physical UAT restore,
existing employee signoff and physical-printer acceptance remain the boundaries
listed below. The following prepared/not-deployed statements are historical.

**24 November earlier post-deploy admin review — report rendering hotfix prepared.**
After the owner renewed both ADMIN sessions, Budget Plan opened on both websites.
The report catalog then exposed a real rendering failure: plain node-mssql
recordset arrays have a `.columns` metadata map. `runReport` incorrectly treated
that map as the report's typed column array, causing `TypeError: e is not iterable`
and a blank report page. The earlier 34-report inventory verified HTTP status and
row arrays only; it did not validate column-array contracts or establish that
these reports rendered successfully. Those earlier counts must not be read as
screen acceptance. The failure has been recorded and is not a passed check.

The source fix allows column overrides only from structured report results;
native recordset arrays use the configured typed columns. It preserves dynamic
annual-budget region columns. Tests now model driver metadata on populated and
empty recordsets, and feed a real backend-generated payload into the browser.
Backend **1,370/1,370** and the report browser suite **9/9** pass. A read-only probe
using the actual UAT app SQL driver reproduces the old failure, passes the fixed
path and validates typed columns plus rows for all **34 supported reports**.
The candidate was evaluated in a separate process from private temporary files;
the running route was not overwritten and no business data was written.
Existing publication authorization names `01a5da4` and necessary CI fixes. This
new functional hotfix needs its own public-release approval before CI and the
official UAT→PROD rollout. Administrator report-screen acceptance remains open.

**24 November — report release `01a5da4` deployed to UAT and PROD.**
The owner explicitly approved public release publication and UAT→PROD deployment.
Promotion CI passed on the exact release: UAT run `45232996814`, PROD run
`45236362069`. Both server checkouts, running report/budget backend file hashes and
public frontend assets match that release. Both public health endpoints return
HTTP 200 with SQL up. The official wrapper produced these apply receipts:

- UAT: `D:\SaleApp\uat\deploy-logs\20261124-010530-uat-apply-01a5da4.txt`.
- PROD: `D:\SaleApp\prod\deploy-logs\20261124-012409-prod-apply-01a5da4.txt`.

Verified COPY_ONLY/CHECKSUM/RESTORE VERIFYONLY backups preceded migration 278.
Only 278 was pending: it is now applied on primary UAT, primary PROD and company 2;
the three new report tables and EditVersion column exist on all three. Final
official PROD/company-2 plans have pending 0 / drift 0; UAT's apply receipt also
verified pending 0 / drift 0. Company 2 was migrated first, schema only; its native
writer target and bridge remain off. No company-2 business data was written.

Deployed UAT acceptance passed **43 checks** using five synthetic roles with real
HTTP login/JWT/role profiles. Five competing request pairs each produced one
successful action and one 409, with exactly five corresponding workflow audits.
The tests cover submit/review/approve, role and same-person restrictions,
reject/resubmit/cancel, assigned reviewers, approved-only annual reports,
allocation versus estimate and numeric XLSX output. The report inventory loaded
**34/34 supported reports**; the three intentionally unavailable reports below
were skipped and are not counted as passes. PriceList and CostList each loaded
159 rows. This is deployed automated acceptance with synthetic identities,
not personal acceptance by existing employees or an authenticated administrator
screen review. The latter is pending renewed login on both public websites.

Both primary native-writer approvals have been renewed against `01a5da4`: all
49 metadata fingerprints matched, unfinished native work was zero and active app
writes were zero before the brief backend-only pause. Each backend restarted in
`finally`. The resulting ChangeEvent records bind writer and bridge enabled to
the exact release. No native business document was created for this report rollout.
Rebate/worker flags match the pre-deploy baseline; all three participant fences
remain generation 1 / READY, with the existing ResetId. **No Reset was run.**
The fixed nightly-principal reader and nested-transaction helper are deployed;
the next scheduled physical restore has not yet run and is not claimed as passed.

Full-October and YTD (1 January–23 November) read-only reconciliation on all three
databases found zero net/VAT/daily arithmetic differences and no missing details.
YTD document counts were 9,912 / 9,912 / 10,397 (UAT / PROD / company 2).
This verifies period-report arithmetic, not opening AR balances, independent
accountant signoff or positive-VAT GL posting. VAT/GL remains accounting work in
WinSpeed after Sale-App completes the 107s covering its 116s.

Remaining handover boundaries: `sales-target-comparison`, `ar-receipt-history`
and `cq-cheque-register` still have no complete native implementation and must not
be represented as working reports. No live catalog publication, ordering or ISO
value was changed by this release; ADMIN can configure supported reports. Staff
signoff and physical-printer checks remain separate from the passed automated
checks. The disposable report-QA database/login have been removed. The five
deployed UAT fixture users were disabled and their authentication versions revoked;
their future-year test plans and audit history remain until normal UAT restore.
Private evidence is under `scratch/report-release-20261124/` on the owner machine.

The following dated investigations are historical pre-deployment evidence. Their
pending/not-deployed statements describe those earlier checkpoints, not the current
live release recorded above.

**23 November — report handover extension was a source candidate at this checkpoint.**
The owner identified missing annual promotion-budget forms, Daily Invoice transport
references, adjusted net sales, ISO control and broken PriceList/CostList projections.
The earlier document-writer rollout below does **not** establish that this report scope
is ready for full handover. This extension has not been committed, pushed or deployed;
migration 278 has not been applied to either live environment. It was committed only
in the owner-authorized disposable QA database, which was subsequently dropped. No
live settings, Rebate reset or secondary business writes were performed for this work.

**24 November pre-deploy finding:** both server checkouts still report `830553e`.
PROD SQL is up; the 23 November 21:00 UAT refresh rolled principal remapping back
because the native metadata reader's catalog body starts with LF. Its statements
match immutable migration 277. The principal helper now normalizes leading LF and
expected CRLF before the same exact binary comparison. Eight real-SQL read-only
cases accept only reviewed formatting/identity variants and reject changed body,
extra text or a missing reader. Following a verified UAT COPY_ONLY/CHECKSUM backup,
the corrected official principal script recovered app/migrator access and proves
zero UAT-login access to either PROD database. This is UAT prerequisite recovery,
not a report deployment or native-writer activation. The report release and this
correction must pass CI and the staged UAT→PROD gates together.
The subsequent copied native approval refresh exposed a second prerequisite bug:
the release template's `$script:tx` addresses the wrapper scope when invoked in a
child ScriptBlock. SqlClient commands therefore lacked the pending transaction.
Use the template's local `$tx`; no native SQL/guard or migration is changed.
Real SqlClient negative/positive controls reproduce the old failure and corrected
binding. The complete 49-fingerprint plan also passes inside the corrected nested
transaction with apply forced false and rollback. A large-stdin/WSL transport attempt
timed out; the bounded file-based proof passed and its owned temporary files were
removed. This proof does not claim native activation succeeded on the running UAT.
Interim recovery subsequently used the ordinary official Enable action, from the
exact already-deployed `830553e` checkout and reviewed plan hash, rather than the
broken copied-refresh path. After verifying no app write transaction, only UAT's
backend was paused and restarted in finally. UAT native target is now 1 with its
release audit; official post-restore Rebate adopt completed, generation 1 READY,
without reset or switch changes. Both public health checks report SQL up. This
recovers the existing release only; the new report release is **not deployed**.
Final candidate `01a5da4` includes both restore corrections. Local gates pass:
backend 1367, extra groups 132/61/424, offline 99, browser 60+3+9+6, build,
deploy-config 31, shell parsing and batch ASCII. October and year-to-23-Nov
arithmetic reconciles across three databases (YTD documents 9912/9912/10397), with
zero net/VAT/Daily differences and no missing lines. Publication to the configured
public GitHub remote still awaits the owner's response for this new release;
previous public approvals were commit-specific. No hosted CI/promotion or report
migration 278 has run on live databases in this phase.

| Candidate scope | Implemented behavior | Acceptance boundary |
| --- | --- | --- |
| PriceList / CostList | Read `Note` as Remark; derive special-price status from actual approval columns | Actual read-only UAT loads: 159 rows each, no invalid-column error |
| Annual Budget Plan | Draft, submit, assigned Manager review, assigned C_Level approval, reject/resubmit/cancel; own-plan access, both identities, edit-version checks and atomic audit | Real SQL-password login, actual app pools, independent SQL races and real HTTP/browser workflow with synthetic roles pass; real staff acceptance pending |
| Annual estimate | Any supported year, Jan 1–Dec 31, approved plans, region/item matrix; annual allocation separate from estimated item spend | Real-source SQL on temporary fixtures validates allocation, estimate and three signatures; warns if old plans lack detail rather than treating them as zero |
| Daily Invoice | 107 rows grouped by J/N book and invoice; 103/104/202/ticket/116 references with dates and plates, without multiplying sales | Actual UAT sample: 17 invoices / 24 lines, 24 matched / 0 ambiguous / header totals reconcile |
| Cost and profit | Native PowerBuilder basis: ICStockDetail → ICCostDetail.PayAmnt. Profit uses net sales excluding VAT after allocated bill discount, less that posted stock cost | Same 24 UAT lines fully costed; incomplete costs stay unknown, with no cost/profit total until complete |
| Adjusted net sales | 107/108 sales, 109 monetary credit or physical return, 110 debit; adjustment-document date | Actual UAT samples cover 3 debit, 5 monetary-credit and 3 physical-return lines; 202 debt and 106 RB are excluded |
| Catalog and output | ADMIN order/publication/ISO per report, transactional audit, template assignment for new keys, configured paper size, Excel and print filter context | Real XLSX and eight browser regressions, including multipage PDF; no live catalog setting changed |

Financial allocation is performed across the complete invoice before product/plate
filtering, with cent rounding reconciled on the last line. Physical returns reduce
quantity; monetary credits/debits do not invent transported tons. Business cutoff
applies to document selection and hides older source document numbers/dates in the
trace. These are period transaction reports, not opening AR balances. Invoice-to-116
`MATCHED` describes that linkage; it is not an accounting signoff of every upstream
document. Trace queries are batched separately because coupon indexes are absent.
Preview caps at 1,000 complete documents, Excel at 50,000; truncation is explicitly
flagged. A capped period must not be signed off as a complete year.

Regression evidence is local, not hosted CI or an authenticated deployed Full Loop.
Latest backend suite passed **1,367/1,367**, frontend TypeScript/build passed and the
browser regression suite passed **8/8** (synthetic HTTP fixtures for that suite). Read-only source-query inventory covered all
37 catalog keys: **32 loaded**, three intentionally unavailable and two new budget
reports awaiting migration 278. The first inventory had one timeout and two test
transport date-conversion failures; targeted retries with correctly typed SQL
parameters loaded AR aging (153 rows), GL sales journal (30) and customer dispatch
(18). Keep both attempts; these counts are not full-period financial signoff.
The new tests cover cent allocation, partial/full discounts, credit/return signs,
multi-slip nonduplication, incomplete costing, preview/export caps, ISO preservation
and clearing, audit rollback, budget separation of duties, stale versions and
resubmission. The browser fixture exercises real components with synthetic API data,
including every Daily Invoice column on A3 landscape. This is distinct from using
three real accounts and reconciling a full accounting period.

Migration 278 rehearsed twice idempotently, with down refusing business history and
then succeeding after fixture removal, inside an outer rollback on the UAT v3 copy.
Postflight found no fixture users/plans/new schema or remaining QA SQL session;
native trigger metadata and migration ledger stayed unchanged. Identity counters
may advance even when SQL data is rolled back. The first real-service transport
attempt hung and was stopped by its exact owned process; it is a failed attempt,
not a pass. Automatic approval review initially rejected the replacement rehearsal;
the owner then explicitly authorized temporary schema/test identities/plans on
`dbwins_worldfert9_uat_v3`, with whole-transaction rollback and session cleanup.
That bounded real-source SQL rehearsal has now **passed**: save → submit → review
→ approve; SQL-raised audit failure rolls the edited plan and details back; stale
versions, out-of-order approval and SALES approval are rejected. Exactly four
temporary ChangeEvents correspond to the four successful actions. The annual
report distinguishes a synthetic 1,000 allocation from a 110 item estimate, and
the selected approval report resolves all three synthetic signatories correctly.

The first adapter pass exercises actual service SQL and SQL Server through savepoints inside
one SERIALIZABLE outer transaction. It uses the QA Windows-integrated principal,
not the deployed application login. It is **not** an authenticated browser test,
an app-login permission test, or a race between independent SQL transactions.
Intermediate transport/session-option attempts remain failures, with successful
cleanup checks. The final adapter retains sequenced responses so a failed SSH
read can retrieve the previous result without re-executing a SQL operation; its
ARITHABORT/ANSI_WARNINGS settings match the application connection settings.
SQL lock waits remain bounded at five seconds, commands at fifteen seconds.

**Follow-up acceptance, 23 November:** the full source service workflow and reports
also pass under `EXECUTE AS USER` for the existing QA application database
principal. It has no db_owner, database CONTROL or dbo.SOHD ALTER permission.
A separate read-only `EXECUTE AS LOGIN` inspection confirms that the QA login is
enabled, is not sysadmin/db_owner and cannot open either PROD database or the
primary UAT database. This checks the security context, not a SQL-password/TCP
authentication handshake.

A real loopback HTTP/browser rehearsal then passed with three separate synthetic
SALES/MANAGER/C_LEVEL accounts: real password login, JWT validation, database role
profiles, prepare → submit → review → approve → print, four ChangeEvents, and
whole-transaction rollback. No API response was mocked. The connection adapter
uses the QA application database principal; it serializes entire HTTP requests
inside one outer SQL transaction so savepoints cannot cross request boundaries.
It is not an independent-transaction race, a deployed-environment test or signoff
by existing staff. The ADO bridge's unzoned DateTime DTOs also do not establish
production-driver timestamp parity; the final print fixture separately verifies
UTC-to-Bangkok formatting.

The browser found and fixed a real loading race: selecting a plan left the reason
input editable, then cleared text typed before the load completed, so review was
never submitted. Plan/year selection and the reason input now wait while busy.
Saved/opened plan years stay aligned and legacy CE years display as BE. Budget
menus follow assigned/revoked permissions, including a custom reviewer. Budget
approval printing no longer repeats generic warehouse signature boxes below its
three workflow signatories. Current regression is **backend 1,366/1,366**, frontend
build passed, **six mocked browser cases passed**. The successful real HTTP case
preceded the print-only signature correction; that correction has separate visual
and browser acceptance. Earlier failed transport/encoding/timeout/UI attempts
remain evidence, not passes. Final postflight again confirms zero fixture
accounts/plans/new schema/sessions and an unchanged rollback baseline.

After final rollback the baseline matches: application-user/plan/audit/permission
row counts, migration-ledger count/checksum, BudgetPlan column metadata, absence
of all three new tables and SHA-256 of dbo trigger definitions/disabled state.
Temporary worker files were removed. An independent read-only postflight confirms
zero fixture users, fixture plans, new schema and remaining owned QA SQL sessions.
Evidence is private under `scratch/report-readiness-20261123/`, including
`budget-source-sql.json`, `qa-postflight.json` and failed-attempt logs. Migration
278 remains unapplied persistently everywhere; no deployment or live flag change
was made. Identity counters may still advance after a rollback.

Read-only inventory of the supplied Reports folder found 231 PBD and 19 PBL
PowerBuilder libraries; original files were not modified. Static extraction located
the native Daily Invoice cost expression. Inventory and selected expressions do not
mean every legacy form, filter and print layout has been ported or accepted.
The print preview no longer presents an unsigned title/timestamp QR as report
verification; there is no signed report-verification endpoint. Company footer
comes from the selected header rather than a fixed company name.

**Remaining handover gates:** obtain real staff acceptance, reconcile complete
selected periods and legacy budget details with the report owners, and confirm
official ISO codes/templates and physical print output against native forms.
Actual app pools and independent transactions now pass in the isolated rehearsal
below; synthetic long/multipage Thai PDFs pass but do not replace owner signoff;
review the final combined commit and migration permissions, then use the official
release/deploy gates. The three existing unavailable reports — AR receipt history,
cheque register and sales-vs-target — should remain unpublished until their native
sources and acceptance exist. Their APIs remain unavailable; this task did not
change live publication. Do not describe all reports, all APIs or all roles as fully
accepted from the previous sales-document Full Loop.

**Isolated committed rehearsal completed, 23 November (owner approved separate DB/login):**
The earlier rollback-only schema probe returned SQL 1222 and could not establish
independent transactions. The owner then explicitly authorized a disposable database
and limited SQL login. A fresh COPY_ONLY/CHECKSUM backup of v3 was verified and
restored to `dbwins_worldfert9_uat_reportqa`, without replacing an existing database.
Migration 278 and synthetic fixtures were committed only there. The runtime used
unmodified `backend/db.js` and the production `mssql`/tedious path with real SQL
password authentication over TCP, not the file-RPC/savepoint adapter.

- Restricted login: no sysadmin/db_owner/database CONTROL, no native ALTER/UPDATE,
  and no access to either PROD database or primary UAT. Both actual app pools pass
  their startup identity checks; no staff password was used.
- Independent SQL transactions overlapped on two distinct SPIDs. Duplicate create
  (CE/BE same year), same-version save, submit, review and approve each yield exactly
  one success and one 409, with one corresponding ChangeEvent per successful action.
- A real SQL audit-failure trigger rolls the plan header/version, lines, allocations
  and audit back together. Wrong-role and out-of-order approval are blocked.
- Three synthetic accounts in separate browser contexts pass real LoginPage/JWT/
  RoleProfile/API and prepare → submit → Manager review → C_Level approval → print.
  An additional five competing HTTP action pairs each have one success and one 409;
  five successful actions produce five audits. Requests are not serialized by a QA
  middleware. Actual driver timestamps are UTC Date objects/JSON with `Z`, and the
  Thai print shows the same Bangkok time as the browser clock.
- Annual report and real XLSX distinguish allocation 1,000 from estimate 110 and
  remaining 890. Fixed XLSX allocation summaries from concatenated text into labelled
  numeric cells so users can calculate with them; regression covers the actual file.
- Same driver/login validates Daily Invoice 17 documents/24 lines, reconciled header
  amounts/cost arithmetic, J/N and combined document/customer/plate filters, including
  an absent plate; net sales 17/24, 110 (3 lines), 109 monetary credit (5), physical
  return (3), PriceList/CostList 159 each, and exclusion before the configured cutoff.
  This is sample acceptance, not a full-period accounting reconciliation or opening AR.
- A new long-print test exposed an extra nearly empty PDF page caused by context
  pushing ISO/footer past a fixed row count. Pagination now measures content, including
  wrapped rows, summary and footer, before assigning page rows. Final annual fixture
  has 80 distinct rows/9 regions across 8 physical/logical pages; Daily Invoice has
  14 distinct invoices across 6 pages. Every physical page contains details and ISO;
  totals and global row numbers survive repagination. Poppler renders were inspected.
  These are synthetic A3 regressions, not a physical printer/native-form signoff.

Cleanup is complete: disposable DB/login/SQL sessions all zero; protected generated
credentials, owned backup/data files and remote QA working directory removed. Source
v3 users/plans/ledger count+checksum and BudgetPlan schema baseline match; native
trigger definitions/state and SystemSetting checksums match the untouched copy.
No deploy, public push, existing-database restore, native guard disable, user-session
kill, Rebate setting/reset or secondary business write occurred. Intermediate failed
harness assertions remain recorded: trigger error-chain handling, reused fixture year,
and the numeric-Excel finding. The initial sandboxed unit run could not fetch loopback;
its unsandboxed localhost rerun passed all 1,367 tests. Final source hashes and private
results are in `scratch/report-readiness-20261123/report-readiness-final-acceptance.json`.
The final frontend-only pagination change is separately covered by build, 8 browser
regressions and PDF verification; SQL/API acceptance precedes that print-only change.

**Prepared real-user report UAT (not yet executed on a deployed candidate):**

| Case | Participants / action | Required acceptance |
| --- | --- | --- |
| BP-01 | Actual preparer → assigned Manager → assigned C_Level | Separate identities; save/submit/review/approve and audit match; draft/rejected plans excluded from annual approved totals |
| BP-02 | Two browsers repeat save/review/approve; unauthorized staff try another plan | One successful change, stale/duplicate 409, denied access leaves no mutation/audit |
| BP-03 | Reject → change → resubmit; cancel unapproved draft; print selected plan | Re-review required; preserved history; correct three signatories and Bangkok times |
| RP-01 | Accounting chooses a complete agreed period; compare J/N and native invoices | Native header totals, discounts, costs/profit, linked 103/104/202/tickets/116 and plates reconcile without fanout |
| RP-02 | Credit/debit/physical return in a later month; choose cutoff boundaries | Adjustment counted on its own date; quantity only changes for physical return; period flow not mistaken for opening AR |
| RP-03 | Marketing owns annual plan/legacy details; ADMIN configures official ISO/template/publication | Jan–Dec year and allocation/estimate distinct; missing historical detail explicit; official codes and paper selected; numeric Excel/physical print approved |

The owner authorized acceptance and UAT/PROD deployment on 24 November 2026.
Proceed UAT first, then PROD only after its gates pass. This authorization is distinct
from the earlier isolated-test permission; no report release receipt exists yet.
Review the combined commit and migration 278 permissions/down behavior before the
normal release gates. Keep the three unavailable reports unpublished until their
own sources and acceptance are complete.

**23 November — UAT and PROD are now on `830553e`, v3/bridge active.**
The owner authorized the exact public release and UAT-first rollout, followed by
PROD after acceptance. [UAT promotion CI](https://github.com/thirayume/winspeed-connect/actions/runs/45142999229)
and [PROD promotion CI](https://github.com/thirayume/winspeed-connect/actions/runs/45147843473)
both passed. The tested backend tree remains `bd3ab1e7159a80067a61a74f4ac3347509630bd6`.
Both remote branch heads, both deployed checkouts and both healthy backends use
`830553ed568e9c60bc305c068b15d9f009691a1c`. Public HTTPS health is 200 with normal
certificate validation. The served frontend index artifacts match exactly.

| Final database | Applied in rollout | Final ledger | Native writer / bridge |
| --- | ---: | --- | --- |
| UAT | 18: 260–277 | 273 entries; pending 0 / drift 0 | Active, four reviewed custom hooks, one release audit |
| PROD main | 23: 255–277 | 273 entries; pending 0 / drift 0 | Active, four reviewed custom hooks, one release audit |
| PROD company 2 | 23: 255–277 | 273 entries; pending 0 / drift 0 | Inactive; no writer binding or native business-write activation |

COPY_ONLY/CHECKSUM backups for all three databases passed RESTORE VERIFYONLY
before their migration applies. All live operations used the official deploy
wrapper and the documented company migration helper. Main PROD receipts are
`20261123-163812-prod-apply-830553e.txt` and the final configuration reload
`20261123-165718-prod-apply-830553e.txt`; UAT receipt is recorded below.

Both primary application logins passed the fixed 49-hook metadata check,
including the 39 unchanged WinSpeed-native hooks. Neither login is sysadmin or
db_owner, sees native definitions directly, or can write the protected contract
or release journal. Both native contracts are bound to the actual release SHA.
SALES cannot issue new 104 tickets; its existing-ticket request and own-customer
Rebate permissions remain available. Counter ticket sale permission is enabled.

Initial PROD activation attempts hit SQL 1222 and rolled back completely: the
fresh plan retained the exact baseline hash and no release row. A bounded,
activation-only exception trace identified the timeout; read-only lock inspection
identified a Sale-App Rebate SELECT with zero transaction log writes. The new
backend was paused for activation, then restarted in `finally`; WinSpeed sessions
were not killed. Activation succeeded, with exactly one committed release audit.
The observer was stopped and its trace handle removed. Keep the ten-second lock
timeout; arrange application quiescence for future hook DDL.

Final functional environment flags match, including v3, bridge, all four stages,
Rebate approval/conversion/preview/reset controls/discovery and active workers.
PROD's two remaining differences (`REBATE_CONVERSION_ENABLED` and
`REBATE_RESET_ADMIN_ENABLED`) were aligned to UAT with a protected config backup
and an official wrapper reload. The old one-step conversion endpoint still
refuses with `REBATE_CONVERSION_APPROVAL_REQUIRED`; it cannot bypass the approved
request workflow. Enabling the Admin reset control did **not** execute a reset.
All current coordinator/participant generations remain 1 / READY.

Authenticated ADMIN browser smoke passed on both environments: sales/trip setup,
Paper Trail, Rebate requests/evidence, giveaway quota loans and settlement/bridge
queues. PROD also exposed the reset settings tab without submitting its protected
confirmation. No console error remained after the final reload. These are
read-only rollout checks, separate from QA ZERO 402/402, exact-source DISCOUNT
441/441 and the earlier real WinSpeed GUI concurrency acceptance. No live sales
documents or reset were created for acceptance; VAT-positive/GL posting remains
accounting's WinSpeed work.

Nightly task inspection resolved the apparent helper discrepancy: the actual
backup task invokes the reviewed helper **inside the UAT checkout**, whose
SHA-256 is `134e066640a56deef0b00ae2d2a4696cc0bedf335b5ed54e6cc4609176fd45ea`.
The older `tools` copy is not the action used by that task and was left untouched.
No real nightly restore/rebind was invoked during rollout. Future restore still
requires a copied enabled PROD approval with the exact source SHA and no
unfinished work, as described in the runbook.

Post-rollout data readiness found zero stored 2026 Oct-31 reference prices in
both primary environments. Read-only WinSpeed inspection found 71 unique
general announced-price products effective on that date, with zero ambiguous
latest-date groups. Authenticated ADMIN used the existing snapshot screen in
each environment; both transactions saved 71 references. Actual app-login SQL
verification found all 71 matched their source price-list ID, product, value
and effective date, with the authenticated recorder captured. No WinSpeed price
or secondary-company business record was changed.

**Known nonblocking display issue:** snapshot `CapturedAt` is a legacy SQL
`GETDATE()` local-time field, while the browser renders its driver timestamp as
UTC, adding another seven hours. Raw SQL capture times and the immutable
Oct-31 reference date were verified; price values and Rebate amounts are not
affected. Correct the response/display timezone in a separately reviewed code
change, with a regression against the raw SQL local timestamp. Do not rewrite
stored capture history to disguise the display issue. This is not a claim that
every historical API presentation issue has been eliminated.

**23 November, UAT rollout stage — `830553e` deployed and activated; PROD pending.**
Historical intermediate state; superseded by the final rollout above.
The owner approved public release publication and UAT-first rollout, with PROD
conditional on all gates. [Promotion CI 45142999229](https://github.com/thirayume/winspeed-connect/actions/runs/45142999229)
passed in 5m6s and fast-forwarded `uat` to the exact reviewed release. A fresh
COPY_ONLY/CHECKSUM backup of UAT passed RESTORE VERIFYONLY before deployment.
The official wrapper applied migrations 260–277 (18), verified pending 0/drift 0,
and returned healthy HTTP 200. Receipt: `20261123-160618-uat-apply-830553e.txt`.

The separate UAT activation plan verified all 49 metadata fingerprints, the
reviewed active ADMIN identities, exact ledger and no unfinished operations.
Its hash-approved ENABLE completed through the official wrapper. An actual
application-login read-only acceptance then passed: target and bridge ready,
49 reviewed hooks including all 39 unchanged native hooks, neither sysadmin nor
db_owner, zero direct native definitions, and no direct contract/release DML.
SALES ticket-sale denial, SALES draw/Rebate permissions and Counter ticket-sale
permission passed the deployed policy checks. UAT's reset epoch remains
generation 1 / READY; no reset was performed.

Authenticated browser acceptance is **pending the owner's UAT login**. Opening
and reloading the public page showed the login form, not an authenticated test.
Do not treat SQL/policy checks as a new browser or new WinSpeed GUI Full Loop.
PROD is still running `fbbc139`; neither PROD promotion/deployment/activation nor
company-2 migration has started. Both company databases have new verified
COPY_ONLY/CHECKSUM backups, whose 120-minute freshness must be rechecked before
apply. The installed `tools/Refresh-UAT.ps1` differs from this release's reviewed
helper; updating and verifying that copy remains a rollout gate before relying
on nightly v3 rebind. No secondary business write or Rebate reset occurred.

**23 November — readiness gaps implemented, isolated QA accepted; not deployed.**
This preparation snapshot predates the UAT rollout recorded above; PROD remains pending.
The source candidate is `7889f938458e9705a7fce6782eeef894af54c272`
(backend tree `bd3ab1e7159a80067a61a74f4ac3347509630bd6`). Final acceptance
`R740V3-20261123-16` repeated DISCOUNT against all 1,220 files from its Git archive,
with the nine original migration byte pins separately verified: **441/441,
15 phases, zero failed, closed**. Git-declared archive EOL filters were respected;
applied SQL and ledger bytes were not rewritten. The earlier ZERO run remains
402/402. This candidate has not been pushed or run through hosted CI.

The new source pins v3, the bridge and all four native document functions equally
for UAT/PROD, and Compose/its validator carry the bridge flag. Migration 277 adds
the fixed SELECT-only metadata reader and protected activation history. It was
backed up with COPY_ONLY/CHECKSUM/VERIFY, rehearsed up twice plus down refusal and
successful down in outer rollback, then applied only to the isolated QA copy.
The app there now has zero direct native trigger definitions visible and reads
all 49 through the fixed reader. No dbo/VIEW DEFINITION grant was added to live
application logins. Original applied migrations and their ledger hashes remain unchanged.

The official deploy wrapper now has separate read-only activation plans and
hash-approved enable/disable actions. It validates the deployed source, migration
bytes, live ADMIN identities, metadata, pending work and ordered locks. Contracts,
four existing custom hooks and business/release audit commit together; plan replay
is refused. New coupon reservations fail closed during activation gaps. A
history-bearing disable **pauses while retaining guards**, rather than reopening
a native bypass; actual QA API and WinSpeed-style SQL debit attempts were blocked
and the balance was unchanged. Resume passed. Only a pristine target can restore
the exact original four custom hooks. All 39 WinSpeed-native hooks remain intact.

UAT restore remaps only the exact reader body. The new restore rebind accepts an
already copied Production approval only when its audit names the exact deployed
source SHA, metadata/ledger and active reviewers still match, and unfinished work
is absent. It links the new binding to that copied approval without querying or
writing Production. A different release, missing approval or retained hold stops
the refresh for review. Unit cases and a copied-approval SQL simulation passed
inside QA rollback; the simulation substitutes only the target constant in an
ignored test copy. **No real UAT nightly restore/rebind was run.**
Fresh QA bootstrap also passed without an app-owned contract write; its extra
reviewer was immediately retired and its private password removed.

| New isolated acceptance | Result | Boundary |
| --- | --- | --- |
| ZERO, `R740V3-20261123-13` | 402/402, 15 phases, zero failed, closed | Normal mixed bill reserves at 103 and finalizes through 116/107; the incompatible legacy endpoint cannot debit it again |
| DISCOUNT, `R740V3-20261123-15` | 441/441, 15 phases, zero failed, closed | Normal ZERO bill still works with the live-style DISCOUNT setting; a separately labelled WinSpeed-shaped single-line fixture proves the configured posted-sale endpoint |
| Exact candidate DISCOUNT, `R740V3-20261123-16` | 441/441, 15 phases, zero failed, closed | Same flow repeated after checking all archived backend files against candidate `7889f93`; users retired and passwords removed |
| DISCOUNT financial chain | 104/202 before redemption; 500 gross / 500 footer discount; AR, net and VAT zero in 202/107; 107 book N; GL not posted | Fixture setup is SQL on QA, not a frontend footer editor or a positive-VAT/GL acceptance |
| Competing valid cut requests | Exactly one competing request succeeds, the other revalidates/refuses; remaining quantity closes once and concurrent 107 gives one invoice | Real authenticated API/SQL concurrency; prior actual WinSpeed GUI acceptance remains separate |
| Cleanup | All seven users retired and private passwords removed from each finished run, including failed trials | Trial runs 11, 12 and 14 retain their failures and are not clean acceptance |

Fresh read-only live plans now show UAT 18 pending (260–277), PROD main and
company 2 each 23 pending (255–277), zero drift and no orphan ledger entries.
Their migrator rights remain wf-only; no dbo ALTER grant was added.
Final read-only health checks still show UAT `9b42bdd` and PROD `fbbc139`
healthy with their previous container start times. QA has zero remaining owned
loop users, unreleased native saves or copied-approval simulation rows. Its app
is neither sysadmin nor db_owner and cannot access the three live databases.

Backend 1346/1346, runner 14/14, focused 19/19 and deployment configuration 31/31
passed. Frontend source is unchanged; its prior build/browser results remain
separate. Final live migration plans and the immutable candidate SHA are recorded
with the private evidence and final handover. Hosted CI, fresh live predeploy
backups, authorized rollout/activation and post-deploy business smoke remain
deployment gates. No push, live deployment, live migration/grant/flag/reset or
secondary business write occurred.

**23 November — read-only release review of `805fb71`: not yet a go-live approval.**
The following is the historical baseline review. Its source gaps are addressed
by the candidate and isolated acceptance above; live activation remains pending.
The exact candidate contains both running releases and the observed remote main head.
Previously recorded isolated QA acceptance remains valid, but deploying this commit unchanged
will not activate the tested unified writer. No live checkout, image, service, permission,
migration ledger, feature flag, reset or secondary business data was changed in this review.
The deployment wrapper's `-PlanOnly` was deliberately not run: it synchronizes the
server checkout and builds images. Instead, the exact hash-checked candidate runner
ran with `plan:true` in disposable read-only containers using the appropriate migrators.

| Read-only plan, 23 November | Running checkout | Unchanged | Pending | Drift |
| --- | --- | ---: | ---: | ---: |
| UAT | `9b42bdd` | 255 | 17: 260–276 | 0 |
| PROD main | `fbbc139` | 250 | 22: 255–276 | 0 |
| PROD company 2 | PROD stack | 250 | 22: 255–276 | 0 |

All three databases were ONLINE at compatibility 80, both live backends healthy and
their checkouts clean. No orphan ledger filenames were reported. All 22 candidate
migrations have an up transaction marker and a corresponding down script. Planning
does not execute their SQL against live data and is not live migration acceptance.
Migrators have wf schema control and the required CREATE permissions without db_owner;
they have no dbo ALTER permission. That separation is retained.

**Release blockers and acceptance gaps:**

- Both target files still pin `NATIVE_DOCUMENT_WRITER_VERSION=legacy`; the four
  native writer flags remain true in UAT and false in PROD. The root Compose backend
  does not forward `NATIVE_COUPON_BRIDGE_ENABLED`. A private-env change alone cannot
  activate the tested bridge.
- Migrations 263 and 270 leave the operational writer/bridge contracts disabled.
  The four-hook installer and contract bootstrap are QA-only. A reviewed,
  environment-pinned activation/deactivation path with current metadata hashes,
  real audit identities, partial-save holds and nightly UAT refresh handling is
  still needed. Do not point the QA installer at live databases or widen dbo rights
  on the application login.
- Actual application logins on all three databases can see the 49 trigger rows but
  **zero trigger definitions**. Candidate `verifyOperationalMetadata` requires all
  reviewed definitions; enabling v3 with current rights would fail closed. Supply
  a narrowly scoped reviewed metadata reader or exact object permissions and prove
  the actual app login passes before writer activation.
- The Rebate-on QA profile enforces ZERO treatment; live runtime is configured
  DISCOUNT. Since migration 258, ticket lines in a normal bill deliberately use
  ZERO independently of the separate redemption endpoint. Generic discount SQL
  tests do not certify the full live DISCOUNT endpoint plus the new bridge.
  Confirm the intended endpoint/UI policy and rehearse that exact configuration
  on a fresh copy, including legacy document financial-shape/adoption limits.
- No hosted CI run exists for exact `805fb71`; the candidate is not the remote
  release branch head. Local equivalent checks are recorded separately. Publishing,
  promotion and deployment have not been performed.
- Observed full backups were from 22 November around 21:00 ICT, approximately
  935–941 minutes old when inspected. They are not fresh predeploy acceptance.
  Take new COPY_ONLY/CHECKSUM backups and verify them in the authorized deployment
  window; retain distinct files/receipts for UAT and both PROD companies.

Migrator read-only checks matched all 49 expected trigger definitions/states in
each database. No active old native authorization or unreleased edit hold was found.
No PENDING/APPROVED legacy 104/116 request rows were found at inspection. Recheck
that state, outstanding permits/reviews and actual runtime flags at cutover;
these observations expire as users continue working.

**Proposed order after the blockers are resolved and deployment is authorized:**

1. Freeze one reviewed release SHA, verify immutable migration bytes, rerun CI and
   rehearse the activation/rollback kit plus the exact intended Rebate treatment
   on a fresh UAT copy. Preserve the prior 391-check QA result as separate evidence.
2. Arrange a bounded writer maintenance window, fresh verified backups and a new
   immutable plan. Use only `deploy-r740.ps1` and its reviewed company-migration
   procedure; do not execute pending SQL ad hoc or repair ledger checksums.
3. UAT applies 260–276 in order, then must report pending/drift zero. Apply approved
   metadata access/contracts/hooks separately with audit; verify native trigger
   hashes/states and run authenticated App + WinSpeed acceptance before PROD.
4. PROD main and company 2 each need 255–276 with their own backup, plan and ledger
   verification. The company migration uses the UAT backend image: verify that it
   contains the same reviewed release SHA, not the old running UAT image. They are
   separate transactions/databases: a successful main plan does not certify company 2.
   Hold affected cross-database mutations until both schemas and checks are complete.
   Company-2 schema migration does not authorize its
   business writers; v3 currently allows only primary PROD/UAT/QA.
5. Verify role ceilings, Access As, multi-line/partial cuts, both concurrency orders,
   recovery/release, invoice completion, balances/opening cutoff and business audit.
   Preserve issued tickets and the existing Rebate epoch; do not reset.
6. Keep forward recovery available. Down scripts intentionally refuse after native,
   loan, ticket or bridge history exists; for example 255, 258, 261, 263 and 270.
   Application rollback is not a safe schema/history rollback. Do not delete history
   to force a down script or restore over subsequent business transactions.

Local checks on this candidate passed: the three additional backend CI groups
132 + 61 + 424, offline rehearsal 99, frontend typecheck/build, browser resilience
52, date-window 3, admin 9, trip 6, deployment-config 31, three deploy-shell syntax
checks and tracked-file hygiene. These suites overlap the previously recorded
1341 backend/14 runner tests; do not add them into a distinct-test total. The first
browser attempt stalled at sandbox dev-server startup and was terminated; the
localhost-permitted repeat completed all four suites. No hosted CI result is claimed.

Private evidence: `scratch/codex-readiness-805fb71-20261123/` (ignored; no credentials).


**23 November — unified 116 bridge, isolated QA acceptance:** migrations 270–276 are applied only on the isolated QA copy, each after COPY_ONLY/VERIFY and migration rollback rehearsal. The final read-only plan reports 272 unchanged, zero pending and zero drift. Four existing Sale-App hooks are enabled there; the 39 native WinSpeed trigger definitions/states are preserved. The protocol retains explicit permits, current source/scope proofs, reservation holds, additive settlement returns, reviewed recovery and release. Bridge-on now requires the recorded native connection, final-detail, legacy SET-options and ID non-reuse protocols.

Actual WinSpeed initially exposed two different paths: a partial autocommit save, then a fresh edit with a single explicit transaction. Transaction-owned application locks cannot prove the first path. Protocol 273 binds it to the real connection GUID, login SID/time and SPID; another connection is rejected. Incomplete commits remain held. Protocol 274 can write the exact approved balance vector only when the whole physical 116 is complete, with settlement and audit in that last statement's transaction. It does **not** pretend the client's earlier autocommit statements roll back together. Protocol 275 sets required SQL options inside wf execution scope only. The owner then saved a freshly loaded two-line WinSpeed document successfully: seven callbacks shared one transaction, quantities/balances were unchanged, exactly one completion audit, and explicit review/release passed. SQL autocommit tests separately proved reduction/restoration, connection rejection, baseline/NET recovery, legacy caller option preservation, and cancellation with exact reservation returns. Legacy adoption observes current facts and never invents historical consumption or operators.

**Clean Rebate-on Full Loop round 10: 391/391 checks, 14 phases, zero failed checks; all seven owned test users retired and their private passwords removed.** Both books, distinct products, mixed C/D partial cuts, concurrent API apply, 202/107, report/Excel/print/trace, roles/Access As, giveaway loans/repayments, accrual, approval, conversion and ticket use passed. Round 09 remains the earlier clean baseline. Rounds 07/08 retain their failures and are not presented as clean acceptance. Final QA summary: no unreleased STARTED/COMPLETE native saves, no active loop users, no temporary pause objects and seven bridge migrations recorded. Backend 1341/1341 and migration-runner tests 14/14 passed. Earlier offline 98/98, UI regression 6/6 and frontend build results remain separate evidence for unchanged code.

**Direct WinSpeed acceptance now includes actual mixed C/D creation, quantity reduction, repeated save and deletion.** Each completed save has one completion audit and one transaction for its native callbacks. Reducing one line returned exactly 0.05 tonne; deletion returned the remaining 0.15 tonne. The additive return ledger retains the original settlements. Both coupons then had three tonnes available, original consumed quantities were zero, and all owned rehearsal reservations were cancelled through the API. Authenticated list/reconcile reads agreed and did not mutate the ledger. The bridge driver recorded 59 successful checks; these are separate from the 391 App Full Loop checks.

Both real-client concurrency orders passed. Native-first rejects an overlapping reservation with `COUPON_BRIDGE_REVIEW_REQUIRED` until explicit review/release; retry and replay then create one reservation/audit. App-first has measured `LCK_M_U` waiting behind the API transaction, after which both valid operations complete once. The bounded wf-only pause triggers were removed. Earlier missing-marker, unchanged-form and failed-activation attempts remain recorded as non-acceptance evidence. A missing error code in the reserve route was repaired and retested before the successful repeat.

The final artifact check exposed nine originals whose installed bytes had been normalized by a Git archive. Their unchanged local originals matched both ledger hashes exactly; normalized SQL text also matched the previous Git content. Explicit `-text` attributes and `immutable-artifact-bytes.json` now preserve those exact original blobs, including mixed endings. No SQL statements, schema or ledger checksums were changed. The staged archive passed all nine byte checks and the restored QA source reports **272 unchanged, zero pending/drift**.

**No UAT/PROD deployment, push, live feature/reset change or secondary business write occurred.** These are isolated QA simulations with synthetic transport evidence; VAT/GL remain accounting's WinSpeed work. Promotion still requires review of the combined release and its live migration/target plan, including legacy 104 financial-shape/adoption limits. Private logs/state and acceptance summaries remain on the isolated QA host and in the ignored local evidence directory. This is not a claim of 100% live parity.

**Observed on R740, 22 November:** UAT checkout `9b42bdd`, healthy backend, migration 259 applied;
Production checkout `fbbc139`, healthy backend, migration 254 applied on `dbwins_worldfert9`.
The second company's migration level was not rechecked in this review. Rebate Pool is already enabled on both stacks;
Production's Rebate reset admin and native 107 writer remain off. Production stays in mixed mode: AI, 104, 116 and 107
are issued in WinSpeed. No Production data, switches or deployment were changed in this review.

**Rebate ticket acceptance on UAT:** continued the existing price-zero ticket rehearsal through 107 from the browser.
The invoice date matches its 116; the 202 and 107 amounts and VAT are zero. One invoice receipt and one stock deduction
were found, the Rebate ticket remains FINAL with no remaining quantity, and reopening Post Invoice returns the same
invoice. The document-stage badge reads “ออกครบแล้ว · ปิดงานขาย”. VAT/GL accounting remains in WinSpeed; this case
does not establish positive-VAT or GL acceptance. Identifiers and screenshots stay in the private evidence folder
`scratch/codex-uat-review-20261122/`.

**Source fixes pending deployment:** remove the unavailable legacy Ledger/alert controls from the current Rebate Pool
screen, refresh customer/FIFO balances after evidence or conversion decisions, and harden the settlement worker against
returning tickets while a native delivery remains usable, overcuts and inconsistent balances. Mismatch incidents use
the business transaction; polling rotates through waiting receipts separately for each database. Local tests and UAT
SQL reads/incident-rollback checks cover these changes; the running UAT bundle does not yet contain them.
**Owner target and gaps, reviewed 22 November:** both environments must offer the same business functions and role rules.
Read-only runtime checks still find AI/104/116/107 switches true on UAT and false on PROD; direct conversion is true on
UAT and false on PROD, while Rebate conversion approval and evidence discovery are true on both. The current native
writers also pin the UAT database, require simulation evidence and support a restricted single-line case. Removing
those controls or switching PROD flags alone is not a Production implementation. The common release needs native
Production contracts and multi-line/mixed-ticket acceptance first.

**Further source work, not deployed:** migrations 260–262 separate `coupon.request116` from approval/recording,
enforce the ticket-sale role ceiling in JavaScript and SQL even for stale/custom grants, and add individual giveaway
quota loans and partial/full repayments. The requester may be SALES; the approved 116 is recorded by a different
authorized employee, with that recorder in WinSpeed and the approval audit. Native document actions now check both
Access As scopes. Role Management labels and the client follow the same permissions.

Individual quota transfers support the same region, conserve the two budgets' total, use SERIALIZABLE transactions
and ordered budget locks, and audit primary/business real/effective IDs. Pending requests move no quota. Approval
rechecks the lender's available quota; repayments cannot exceed the outstanding or unused quota. Mutations recheck
live account permissions inside the transaction. Linked budget identities and history cannot be deleted/reassigned;
quantity adjustments remain available. Legacy regional requests and their history are preserved. The Rebate history
tab no longer offers new legacy claims; existing claim details remain available, and the legacy server workflow has
not been retired without reviewing its outstanding obligations.

SQL UAT rehearsals passed migration up/down, service execution/audit rollback and history-preserving down refusal,
all inside an outer rollback. Separate simultaneous SQL connections passed duplicate requests/repayments, competing
approvals/returns and a withdrawal-lock case using uniquely named temporary tables only. These are integration
checks, not a real-user Full Loop or Production acceptance. No migration ledger entry, native document, business
quota, deployment, switch or secondary database was changed.

The Full Loop runner now uses a distinct listed AI employee, Counter for 104, SALES requests and a different 116
recorder, concurrent replay checks and an additional individual-quota loan/repayment phase. It creates seven isolated
accounts on an explicitly selected UAT target and disables its own accounts on close. Its new live phases have not
yet been executed against the proposed release. The old UAT invoice result above cannot certify these changes.

**Operational writer v3 candidate, isolated QA only:** the shared engine now has explicit primary PROD/UAT contracts,
multi-line 104/202, partial mixed C/D 116 and cumulative partial 107 allocation. These are source capabilities, not
live activation. `NATIVE_DOCUMENT_WRITER_VERSION=legacy` remains pinned in both release targets. No live deployment,
Rebate switch, reset or company-2 business write was performed. Migrations 260–268 were applied only to the isolated
`dbwins_worldfert9_uat_v3` copy through the runner; applied 263–267 were not edited. Migration 268 corrects future
audit associations: a 116 customer ID and a 107 delivery ID must resolve to the affected original bookings.

The QA app uses its own non-admin login, JWT and one-database allowlist. Actual access checks to PROD, company 2 and
live UAT return zero. The original QA profile keeps workers and Rebate off; the separate Rebate-on rehearsal below
explicitly opts in on this same isolated database. Hashes and enabled states of all 49
triggers on the affected native tables match across PROD, UAT and QA; that is metadata evidence, not a concurrency
or financial sign-off. Native triggers were neither changed nor disabled for these rehearsals.

| Candidate acceptance | Observed result | Limit |
| --- | --- | --- |
| Real authenticated Sale-App chain, both books | Run `R740V3-20261122-04`: 12 phases, 280/280 checks; two distinct products, quotation, Sale Trip, 103/AI, 104/202, four partial 116s including mixed C/D, 107 J/N, print/trace, report/Excel, role denials, Access As, individual quota loan/partial/full return, account cleanup | VAT 0; synthetic QA users; WinSpeed UI and Rebate workers were not participants |
| Same-key and competing-key submissions | One native ID and at most one create per same-key pair; an additional real API run allowed one of two approved competing cuts, rejected the other and preserved the exact balance | Does not prove a direct WinSpeed save honors an app reservation |
| SQL rollback integration | Actual QA app login: partial and full footer discount, two partial invoices, exact final amounts, reservation settlement/replay, changed-source/finance-hold rejection, expired-ticket warning plus one incident per cut, current cutoff replay rejection and booking-root audit | Outer rollback; fixture procedure is DBA-installed on QA only, not a real-user acceptance path |
| Migration 268 | Up twice, history-protecting down refusal and definition restoration after outer rollback; applied through ledger afterwards | No historical audit rows rewritten |
| Regression | Backend 1324, three CI groups 617, offline 98, frontend build; browser resilience 48, date-window 3, admin 9, trip 6; actual QA browser four roles plus exact ticket lookup | Local/mock suites are distinct from the authenticated QA run |

The final parent-document fingerprint/report-schema hardening also passed focused SQL/unit checks after the
authenticated run. The next release rehearsal must use the exact reviewed commit. Private run state and document
identifiers remain in the QA state directory and `scratch/codex-uat-review-20261122/`, never in reusable source.
All four runs' seven synthetic accounts were disabled; copied staff accounts were not altered.

**23 November QA checkpoint, not deployed:** migration 269 moves consumption of this request's own reservation,
settlement and audit before the native coupon debit, inside the same transaction. The unchanged reservation floor
can then validate the remaining holds. It does not enable native hooks. Up twice/down-history refusal/outer rollback
passed before applying 269 through the QA runner; final plan: 265 unchanged, zero pending/drift. Applied migrations
263–269 are immutable. Actual app-login SQL tests passed partial and full header discounts through 202/two partial
107s with the shared floor enabled transactionally; rollback restored its disabled state. A changed recipient on a
recorded 116 is now rejected before 107 by recomputing the whole cut's physical proof. All SQL fixture mutations
were rolled back, including that source-change test.

The isolated Rebate-on runtime validates the exact QA database/server, a one-database reset manifest, disabled
connection profiles/background workers, and actual non-owner/non-sysadmin SQL access with zero access to the three
live databases. The copied current coordinator/participant manifest was explicitly rebound to QA after a rollback
rehearsal, with an audit; no balance reset, ticket change or historical reset-journal rewrite was performed by that
preparation. The separate runtime uses only loopback ingress. This is not a live feature-switch change.

Run `R740V3-20261123-06` passed **391/391 checks, 14 phases** on the latest cut-proof service: two products, both
document books, quotation/Trip/103/AI/credit approval/104/202, mixed four-line C/D 116 and partial draws, 107 J/N,
application closure, trace/print/report/Excel, Access As, role denials and individual giveaway loans/repayments.
Ten reviewed simulated transport lines totaling 12 tonnes accrued exactly 2,400 baht from the 103 pricing
snapshots. SALES requested conversion, Manager approved, and the resulting ticket was used on a bill alongside
a paid product. Two simultaneous Trip confirmations deducted it once; subsequent partial 116s/107 completed it
as FINAL with one allocation to that newly issued ticket. Background workers remained off; the actual settlement
implementation was invoked explicitly for QA. These are simulated shipments, not real scale evidence.

An earlier Rebate-on run passed the same workflow with 399 recorded successful checks after fixing a runner
dispatch error; it is not the clean acceptance run. Its failed attempt is retained privately. Backend regression:
1328/1328. The first sandboxed run could not reach local HTTP stubs; the localhost-only rerun passed.
The real WinSpeed client opened the earlier mixed four-line receipt and displayed transport amounts matching SQL;
no native Save/Delete was performed in that check. All six runs' 42 accounts are disabled, private run passwords
removed, and their database password hashes replaced by a non-login sentinel with exact-fixture cleanup audit.
The private reviewer and QA schema remain for unfinished bridge work. Live deployment/switches/secondary writes
were untouched.

**Promotion gate:** the complete bridge and two concurrency orders have now passed isolated QA as recorded above.
Four reviewed bridge hooks are enabled only there; six superseded hooks remain disabled. Do not enable the old
hooks independently. The shared protocol uses the owner's warning-only expiry rule. Positive VAT still needs
the reviewed accounting mapping; VAT/GL work continues in WinSpeed after Sale-App closes at complete 107.
Existing cost/unsupported-shape guards remain. A v3 107 requires v3 delivery and cut receipts; arbitrary
old native deliveries/cuts need reviewed adoption or completion in WinSpeed. Existing pilot receipts remain
verifiable/replayable; new pilot writes are closed when v3 is selected, so pending pilot work must be resolved
before transition. Review company 2 before any role/schema migration there. The owner requires the remaining
combined-release readiness review before deployment; isolated QA acceptance does not establish 100% live parity.
See [current approval rules](../../sale-app/handover/APPROVAL-POLICIES.md).

Older paragraphs below are history.

**Bill-to-invoice rehearsal on UAT, 3 November 2026.** Bills were made in Sale-App and carried through WinSpeed over
Remote Desktop on `dbwins_worldfert9_uat`: AI, 104 with ticket, 116 and 107. Production still has every defect below.
Found and fixed in 1.0.6:

- A bill with a giveaway could not be approved in WinSpeed, which refuses a line with no quantity, and the piece count
  was lost at confirm. No real WinSpeed sales document has ever carried a giveaway line, so a giveaway now stays out of
  `dbo.SODT`; `wf.SalesOrderLineExt` keeps the item and pieces, numbered after the sale lines, and the booking remark
  names it (migration 165). Verified: the approval form shows the sale lines only, the Description tab names the
  giveaway with its pieces, Approve & Save passes, and the screens, delivery slip and booking print show pieces.
- A bill read CONFIRMED after WinSpeed had issued its 104, 116 and 107, and could still be cancelled or rewritten from
  the app. Every path now refuses and names the 104. Verified against a real chain on UAT.
- A booking cancelled after AI approval stayed in the lookup used to issue a 104 (migration 166). Verified: a booking
  cancelled after the fix is no longer offered. A booking with a live 104 is never touched.
- The warehouse could not record shipping for seven hours after a truck left the scale, because `WGHD.DateOut` is local
  time and was compared with UTC. On Production data every truck out in the previous seven hours failed that check.
  Verified with one test scale row on UAT: the warehouse role shipped with no exception and the weight came from the row.
- A salesperson could not open the document chain of their own ticket once it was cut.
- Also fixed earlier the same day: quotation save, credit days on a bill from a direct quotation, re-confirming an
  edited bill, an approved cancel request that left the bill live, and numbers bound to text parameters.

Passed with no change: quotation to bill, K and I bills, control ticket, partial trip confirm, draft edit and cancel,
prints, warehouse picking, load and acknowledgement, manager ship exception, 29 report types, a 40-route scope check as
SALES, and the rebate plan chain to tier 4, allocation and an accounting claim through tier 2. Claim tier 3 needs a
C_LEVEL account, closed on UAT until the 21:00 restore.

Owner decisions this rehearsal left open:

- Mixed mode keeps a bill open in Sale-App until the warehouse records shipping there, even after WinSpeed issues the
  107, and rebate accrual runs at that step. Either the warehouse records every truck, or a sync closes the bill.
- A salesperson can file a rebate claim only against accrual from bills shipped in the app with a NET price in effect.
  An allocated plan amount does not raise that cap and an allocation-only pool is hidden. Older deliveries go through
  accounting.
- Weight tolerance is set to +2% to +5%. In Production weighings since September, 85% fall between 0% and +1%, and the QA
  guides say plus or minus 2%. The status only labels a report and blocks nothing.
- WinSpeed's Post Invoice issues from whichever book is active. Accounting must keep I to J and K to N; the rehearsal
  got an N on an I bill by not switching. The 104 number follows the letter typed in its number field.

**Production check by role, 3 November 2026 00:40.** Six accounts were opened for a few minutes from the
owner's administrator session, with no password set, and closed again. Through Access As, the main read API of
every menu answered as each role's menu says, for SALES, WAREHOUSE, ACCOUNTING, MANAGER and C_LEVEL, and a sales
account saw only its own bills. The two refusals seen are by design: the rebate total for SALES and the
ADMIN-only report templates. No COUNTER_SALES, WEIGHBRIDGE or APPROVER account exists on Production. Two faults
came out: Access As into an account that must still change its password left the operator stuck on that account's
password screen, and the reconciliation list had no role check. Both are fixed in 1.0.4, on Production since 01:07
(receipt `20261103-010705-prod-apply-c04119a.txt`). The reconciliation list now answers 403 to SALES and WAREHOUSE.
The five roles were then walked on screen on UAT and on Production: 76 menus opened on each, with no failed request,
no script error, no write and no return trip stuck on the password screen. The first sign-in was checked on UAT with
a throwaway account: forced change, writes blocked until then, new token works. The check's administrator-reset step
could not run because UAT has no e2e account.

**Release 1.0.5 and rehearsal, 3 November 2026 05:47.** A bill was rehearsed on screen on UAT through Access As: sales
created it, a manager approved the price and verified it, sales confirmed the trip, and the 103 matched in the
tables. It was not opened in WinSpeed's own screens and the AI approval was not run. 1.0.5 limits today's shipments
to the Accounting menu's roles and the rebate accrual list to own and team records, removes a leftover debug route,
and uses the date in Thailand for defaults that lagged until 07:00. Receipt:
`20261103-054637-prod-apply-8333828.txt`. WinSpeed has no price list valid today, so every bill needs a manager's
price approval until prices are entered.

**Staff accounts, 3 November 2026 04:55.** The owner opened the 62 staff accounts on Production with the private
script. Read-only check: all active, each with its own password hash and the forced change still set, and Access As
works into every role. UAT's accounts stay closed until the owner opens them there or the 21:00 restore copies Production's.

**Native writers, 3 November 2026.** The owner asked to open real document issuing for 06:00, then chose mixed mode
after reading why it is not a switch: setting the flags only makes the buttons appear and fail on the target guards, and opening them means changing the guards that protect live accounting and building
multi-line, partial and other-tax support. Under half of the last 90 days' 104s are single-line, which is all the
current contract covers. `wf.sp_ConfirmSalesOrder` is identical on UAT and Production and has no target guard, so
bills and 103s are not blocked; a real one has still never run on Production.

## Production and UAT websites

Both stacks deployed DNS-01 release `cad0d542c78adfb97164bd774a638e50c309e474`:

- Production: https://worldfert.duckdns.org -> `dbwins_worldfert9`, DB ID 7.
- UAT: https://wfuat.duckdns.org -> `dbwins_worldfert9_uat`, DB ID 10.
- SQL instance: `R740-SRV\SQL2008`. The former hyphenated clone is retired.

UAT [promotion CI](https://github.com/thirayume/winspeed-connect/actions/runs/40857534673)
and Production [promotion CI](https://github.com/thirayume/winspeed-connect/actions/runs/40858332158)
passed on 29 October. Receipts:
`20261029-172817-uat-apply-cad0d54.txt` and
`20261029-173501-prod-apply-cad0d54.txt`, in each stack's deployment-log directory.
Both final migration plans were **157 unchanged, 0 pending, 0 drift**.
The earlier Production schema apply had a COPY_ONLY/CHECKSUM/VERIFYONLY backup and
committed 155-159; no schema migration was needed for DNS-01.

Trusted public TLS, hostname/chain/expiry checks, nonempty HTML and nine referenced
JS/CSS assets, HTTP redirects, CORS, SQL-ready health, exact database routing,
Socket.IO polling and WebSocket upgrade/welcome passed for both names. An intentionally
invalid nonexistent-user login returned 401; this is not acceptance of a real user's login.
Both login pages rendered in the browser without a certificate-warning bypass.
Public certificates expire on 27 January 2027 and are managed by Caddy automatic renewal.
Certificate keys and token values stay on R740; the protected token is mounted read-only
only in edge Caddy, outside Docker environment metadata and app/migrator containers.
The `/data` certificate volume persists across redeploys.

UniFi's incoming Thailand-only regional policy remains enabled. DNS-01 avoids incoming
CA validation without weakening that policy. LAN/VPN checks passed; the owner independently
confirmed both login pages open on Thai mobile data without certificate warnings.
Only edge Caddy joins both app networks.
Windows IP Helper's TCP portproxy remains in place; original WAN client-IP preservation
for audit/rate limiting has not been established. Unrelated Caddy ports 8080/8443 remain
untouched. SSRS is on 8888; authenticated report-user acceptance remains outstanding.

## Nightly restore, isolation and the Invoice metadata correction

The 29 October restore completed at 21:00:29 and unattended refresh at 21:02:18,
Task Scheduler result 0. Receipt `20261029-210205-uat-apply-cad0d54.txt` verifies
157/0/0 without migration apply. Both stacks remained healthy afterward.

The two isolated UAT v2 SQL logins can open only the UAT clone. Both Production
SQL identities retain their live-company permissions and have UAT-only DENY CONNECT.
These access results were rechecked after that scheduled restore. Production web-account
credentials intentionally replace UAT web accounts after refresh, as selected by the owner.
Do not preserve or reset a separate UAT admin password to hide this expected refresh behavior.

That first restore of the fully migrated Production database exposed a separate problem:
migration 157's copied metadata reader retained the Production migrator's resolved SELF
binding. The approved CONNECT denial correctly prevented this principal entering UAT;
Invoice 107 preview failed before any Invoice apply. The corrected UAT principal script
rebinds only the exact reviewed SELECT-only reader to the existing UAT migrator.
It normalizes the SQL2008 CREATE/ALTER catalog-header difference, rejects any body drift,
and leaves immutable migration bytes, native writer bodies and Production denials intact.

Live SQL rollback tests verified 26 nonempty metadata rows through the app identity,
unchanged other WF modules/permissions, idempotency, drift rejection and complete rollback.
The correction was then applied to UAT and both existing test chains resumed successfully.
The nightly principal setup contains the same repair. UAT was redeployed at `e9326e3` on
30 October 05:23 (receipt `20261030-052345-uat-apply-e9326e3.txt`, 157/0/0, health 200), so
the 21:00 refresh read the repaired principal script. **Observed on 30 October:** restore
21:00:30 from that evening's Production backup, principals re-mapped (both UAT identities OK,
both Production identities still denied), unattended deploy of `1e59a3d` with 157/0/0 and
health 200, and the Invoice metadata reader rebound to the UAT migrator automatically; called
as the UAT app identity it returned the expected 26 non-empty rows.

UAT was then deployed at `5f2116a` on 30 October 23:45 (receipt
`20261030-234503-uat-apply-5f2116a.txt`): 157 unchanged, migration 160 applied, health 200.
The UAT clone now has 158 migrations, the new 116 writer and the approver list (62 of 62
enabled).

The owner promoted `5f2116a` to `main` and deployed Production on 31 October 00:08 with a
fresh COPY_ONLY/CHECKSUM/VERIFYONLY backup (4 minutes old at apply; receipt
`20261031-000829-prod-apply-5f2116a.txt`): 157 unchanged, migration 160 applied, health 200.
Production now has 158 migrations and the approver list (62 of 62 enabled); the native
target guard returns 0 there and all five native writer flags remain false. From the next
nightly restore, UAT inherits Production's approver list, so the owner filters it in
Production.

## Restricted Full Loop evidence

**116 number = transport slip (owner decision 31 October; migrations 161 and 162).** With
the booking's completed scale record the 116 takes its MoveBill and vehicle; net weight
within 2% of the coupon is normal, outside 2% is an exception. Without a scale record the
requester types the 7-digit slip number, always an exception. Exceptions need a MANAGER,
C_LEVEL or ADMIN approver other than the requester. The writer no longer advances the stale
`redemption` counter. Migration 162 lets the ACCOUNTING-only 107 accept exactly the scale
record a 116 was numbered from. UAT deployed `fdb9f76` (161) at 00:45 and `06af2ea` (162)
at 00:55 on 31 October; both plans applied one migration with health 200.

Run `R740UAT-20261031-02` found the 107 gap (the I chain stopped at 107 preview). Run
`R740UAT-20261031-03` then passed every phase for both chains. Line I ran on one labelled
simulated scale record inserted on UAT only (test vehicle, test slip range, 1 004 kg for a
1-ton coupon); its 116 took the MoveBill with ACCOUNTING self-approval. Line K had no scale
record; the typed slip became an exception, the requester's self-approval was refused, and
a MANAGER approved. Both 107s posted. The audit additionally asserts that each 116 number
equals the slip, with the expected slip source and exception flag. The redemption counter
was unchanged. The test accounts were disabled.

The owner promoted `06af2ea` to `main` and deployed Production on 31 October 01:05 behind a
fresh verified copy-only backup (2 minutes old at apply; receipt
`20261031-010457-prod-apply-06af2ea.txt`): 158 unchanged, 161 and 162 applied, health 200.
Production carries the slip writer and the scale-slip 107 writer; the native target guard
returns 0 there and all five native writer flags remain false.

**W1-a native document log (`d4c83c3`, no migration).** Reports > ตรวจสอบ/Audit gains
"บันทึกเอกสาร WinSpeed ที่ Sale-App ออก": one row per app booking with its AI, 104 and
credit approval, 116 with slip number, slip source and exception flag, recorder/approver
employees and 107, showing the effective user and, under Access As, the real actor (ACCOUNTING,
MANAGER, C_LEVEL, ADMIN with company-wide scope; Excel export). Its SQL was checked against the
UAT chains first. When a dispatch of the promotion workflow left no run, the owner allowed a
direct fast-forward of `uat` to `d4c83c3` (the workflow's CI step was skipped; the same backend
and frontend checks had passed locally). UAT deployed at 09:00 on 31 October (receipt
`20261031-090032-uat-apply-d4c83c3.txt`, 160/0/0, health 200). The owner promoted it with run
#5 and deployed Production at 09:12 (receipt `20261031-091258-prod-apply-d4c83c3.txt`, 160/0/0,
no backup required, health 200); writer flags remain false.

**W2 WinSpeed prints (`dccfd71` + `92114ab`, no migration).** `GET /api/native-print/116|107/:docuNo`
reads dbo only and returns a 116 slip (ใบขน / ใบตัดตั๋วปุ๋ย: receiver, plate, recorder, approver,
coupon lines, the scale record when exactly one matches) or a 107 delivery note (ใบส่งของ:
Header Master company header, customer, terms, lines with the 104 reference, linked slips,
amount in words). Duplicate numbers return 409. Roles come from the capability map
(`native.print-116`, `native.print-107`); team-scoped users see only their team's documents.
Paper Trail has a "พิมพ์เอกสาร WinSpeed" launcher, and the 116/107 dialogs get a print button
once the document exists. Every 2026 native 107 is VATType 3 (fertilizer is VAT-exempt), so the
form is titled ใบส่งของ, not ใบกำกับภาษี, and the VAT row appears only when there is VAT; accounting
to confirm. The owner promoted `dccfd71` with the workflow and UAT deployed at 09:37 on
31 October (receipt `20261031-093754-uat-apply-dccfd71.txt`, 160/0/0, health 200). The
deployed loaders, run inside the UAT backend container against the round-3 test documents,
returned complete 116 and 107 data, but showed that `VATType` arrives as text, which hid the
VAT-exempt line; `92114ab` compares it as a number. The owner promoted `ebe3214` and UAT
deployed at 09:46 (receipt `20261031-094604-uat-apply-ebe3214.txt`, 160/0/0, health 200; the
UAT bundle compares `VATType` as a number). The owner promoted `ebe3214` to `main` and
deployed Production at 09:54 (receipt `20261031-095440-prod-apply-ebe3214.txt`, 160/0/0, no
backup required, health 200). Verified read-only: the Production bundle has the launcher and
the VAT fix, `/api/native-print` answers 401 without a login, the target guard returns 0 and
all five native writer flags are false.

**W2 WinSpeed form alignment (`18e6281`, `ac38952`, `7a8c191`, no migration).** The default print
forms were read from WinSpeed's form registry (`dbo.SMForm`) and form libraries, which the owner
copied read-only to the server (kept out of git). 107 now follows the default "ใบส่งของ" form
(header blocks, reference row, seven columns, plate / coupon / transport-slip footer, remarks,
retention clause, five signatures). 103 adds the delivery date and the customer's billing terms
in the form's wording, and the signature titles พนักงานขาย / ผู้จัดการฝ่ายขาย / พนักงานคลังสินค้า. 104
is new: `GET /api/native-print/104/:docuNo` (capability `native.print-104`) and a print that places
each value at the WinSpeed pre-printed form's positions on Letter paper (owner: same pre-printed
stock, check with a PDF printer); Chrome print-to-PDF gives one Letter page. 102 was left as is
(6 WinSpeed quotations since August). The owner promoted `7a8c191`; UAT deployed at 13:48 on
31 October (receipt `20261031-134810-uat-apply-7a8c191.txt`, 160/0/0, health 200). The deployed
104 and 107 loaders returned complete data for the UAT test documents. A UAT 104 printed from
WinSpeed (default form, Microsoft Print to PDF) was then compared with the Sale-App print of the
same document by text-run position: the detail band is `height.autosize`, so lines are 104 units,
not 96, and the amount in words keeps WinSpeed's padding. After `154eb65` every matched value is
within 0.4 pt of WinSpeed. WinSpeed logs each print in `SMAudit` (action P, form name); Sale-App
prints do not. The promotion dispatch left no run, so the owner allowed a direct fast-forward of
`uat` to `154eb65`; UAT deployed at 21:45 (receipt `20261031-214512-uat-apply-154eb65.txt`,
160/0/0, health 200). A Production promotion dispatch also left no run; at the owner's request
Claude fast-forwarded `main` to `154eb65` and deployed Production at 21:57 (receipt
`20261031-215747-prod-apply-154eb65.txt`, 160/0/0, no backup required, health 200). Verified
read-only: the Production bundle carries the 103/104/107 prints, the target guard returns 0 and
all five native writer flags are false. Still open: one print on the real pre-printed stock.

**W1-b/W1-c audit reports and W5 docs (`f322520`, `f380fc8`, no migration).** Reports > ตรวจสอบ/Audit
gains policy history, sequence counters, truck-hold log and control-ticket alert history (read-only,
Thai time, ACCOUNTING/MANAGER/C_LEVEL/ADMIN). The R740 runbook, the role guide (section 0 generated
from the capability map) and the changelog (Unreleased since 1.0.0-beta.6) were refreshed. The
promotion dispatch again left no run, so the owner allowed a direct fast-forward of `uat` to
`f380fc8`; UAT deployed at 23:19 on 31 October (receipt `20261031-231920-uat-apply-f380fc8.txt`,
160/0/0, health 200). In the deployed backend the reports returned 19 policy changes and 2 counters;
the truck-hold and alert tables are still empty. At the owner's request Claude then fast-forwarded
`main` to `f380fc8` and deployed Production at 01:52 on 1 November (receipt
`20261101-015255-prod-apply-f380fc8.txt`, 160/0/0, no backup required, health 200). Verified
read-only: Production serves the same bundle as UAT, the four reports run against
`dbwins_worldfert9` (19 policy changes, 2 counters, empty hold and alert history), the report API
answers 401 without a login, the target guard returns 0 and all five native writer flags are false.

**1.0.0-beta.7 on UAT (`0f3a231`, migrations 163 and 164).** UAT deployed at 09:48 on 1 November
(receipt `20261101-094805-uat-apply-0f3a231.txt`, 160 unchanged, 2 applied) and again after that
evening's restore (`20261101-210202-uat-apply-0f3a231.txt`). Run `R740UAT-20261101-01` then passed
every phase for both chains, 207 checks, with new ones proving the customer's default contact on the
103, 104, 202 and 107 (and on the 107 print), the 104/116/107 prints with one log row per press, the
denials for a sales user, and both audit reports. `R740UAT-20261101-02` repeated the whole loop with
the private harness's replacement, `backend/scripts/uat-full-loop.cjs` (224 checks including
prepare and close), so the loop no longer depends on a private copy. Line I again ran on one labelled
simulated scale record. All test accounts were disabled. WinSpeed was not open, so this run was
checked by API and SQL, without a GUI read-back.

**1.0.0 on UAT and Production (`966f1ab`, owner decision of 1 November).** The system code is the same
as `0f3a231`. UAT deployed at 22:45 (receipt `20261101-224544-uat-apply-966f1ab.txt`, 162/0/0, health
200), and run `R740UAT-20261101-03` passed every phase on that image, 225 checks. The owner allowed the
direct fast-forward of `uat` and `main` (this token cannot dispatch the promotion workflows); CI on
`main` passed for `966f1ab`, and the same checks passed locally before the push. Claude took the
COPY_ONLY/CHECKSUM/VERIFYONLY backup `dbwins_worldfert9_predeploy_20261101-224858.bak` and deployed
Production at the owner's request (receipt `20261101-225030-prod-apply-966f1ab.txt`): 160 unchanged,
163 and 164 applied, verify 162/0/0, health 200 reporting 1.0.0. Verified read-only: the Production
bundle equals UAT's, the target guard returns 0, all five native writer flags are false,
`ALLOW_TEST_NATIVE_WRITEBACK` is unset, the live confirm procedure carries the contact edit, no `dbo`
object changed, Production holds no test accounts or simulated scale records, and the checked routes
answer 401 without a login. No booking was confirmed on Production, so the contact on a real 103 is so
far proven on UAT only.

The backend test list grew from 38 to 90 files (`npm test` 473 tests, also passing in a Linux Node 22
container); 51 of them had never run in CI, and three needed test-only fixes. Ten database-backed
files stay outside the list.

Read-only on Production, 1 November: staff accounts are still locked since migration 154 (only the
owner's administrator is active), there were no drafts or confirmations in the last 7 days, and the
approver list is still fully enabled. **The website is deployed, but no staff use it yet.**

**Run of 31 October 00:14–00:25 (after migration 160 on UAT and Production).** A separate
dated copy of the private harness (new run label, user namespace and state folder) passed
every phase for both chains: prepare, booking/AI, 104, 116, 107, audit and close. The five
test accounts mapped to a general-staff (type-G) employee, as the owner decided. Besides
all earlier checks, the audit now asserts that each 116 carries that employee in
`SaveEmpID`, leaves `AppvEmpID` empty, and has exactly one matching
`wf.NativeDocumentApproval` row (requester, approver, real actors, self-approval); both
chains passed. Both 107 previews worked on the restored clone, confirming the metadata
reader repair in a real run. All five accounts were disabled afterwards and returned login
401/403. No backup was taken first because the clone is replaced every night. **WinSpeed
read-back (31 October 00:23, session verified on `dbwins_worldfert9_uat`, view only):** both
new 116s open in "ตัดตั๋วปุ๋ย (WF)" with the recorder showing the type-G employee's code and
name and the approver field blank, plus the expected slip, receiver, vehicle, coupon, 104,
product, warehouse and quantity; the native display gap is closed. No WinSpeed audit row was
written during the read-back.
The 116 numbers still come from the stale `redemption` counter (an old month range), while
real slips since mid-October use the scale's `MoveBill`; aligning app 116 numbers with the
transport slip is an open design item before live use.

The run of 30 October after the restore completed both I -> I/C/J and K -> K/D/N:
quotation, booking 103, AI, complete 104/coupon, manual simulation 116 and ACCOUNTING-only
107. It used a fresh COPY_ONLY/CHECKSUM/VERIFYONLY UAT backup, five separately generated
role-specific test accounts and existing master data. No Production business test document
was created. Operational document identifiers and screenshots stay in the private handoff.

API/SQL/Document Trace checks verified quantities, references, one receipt per stage,
concurrent create/replay behavior, credit approval's actual actor including Access As,
ACCOUNTING 116 self-approval, WAREHOUSE creation with MANAGER approval, forbidden role/date
requests, and one 107 stock row. Both 202 and 107 retain the expected coupon flags/amounts;
this is not a substitute for reconciliation against the accounting team's AR report.
All five test accounts were disabled and returned login 401; their generated passwords
were removed from the private fixture. Physical shipping remains held.

Native WinSpeed read-back of the fresh run is **complete** (30 October, WinSpeed session
verified on `dbwins_worldfert9_uat`; view only — no Save, Post or repair). Both 104s, both
116s and both 107s open with the expected references, coupon, receiver, vehicle, product,
warehouse, quantity, amount, date and credit terms. Each 107 shows `Post Invoice`, cites its
own 104, carries 0% VAT, and has no GL lines (Post GL unticked) — consistent with GL mapping
still being outstanding.

The one native-display gap is on both 116s: the recorder field is blank and the approver
shows a raw numeric ID. Read-only profiling of the restored clone explains both:

- **Recorder:** WinSpeed fills `WFRedemtionHD.SaveEmpID` with the operator's employee on
  virtually every native 116; the manual-116 procedure (migrations 156/158) never writes
  `SaveEmpID`, so the field is blank.
- **Approver:** native 116s almost never use `AppvEmpID` (two rows in the whole history).
  The procedure writes the approver's verified employee there, but the employee mapped to
  the Full Loop test accounts is a salesperson-type record (`EmpType` S, no group), while
  every employee WinSpeed itself uses on 116 is a general-staff type (`EmpType` G). The WF
  form's approver list most likely excludes type S, so it shows the raw ID. To be confirmed
  with the WinSpeed administrator.

App audit and `SMAudit` keep the actual actors.

**Owner decision, 30 October:** write `SaveEmpID` from the requester's own employee; stop
writing `AppvEmpID`; keep the approver in the app; map future test accounts to a type-G
employee. Migration 160 (`160_native_116_recorder_approver.sql`) implements it:

- the 116 writer body is migration 158's plus six exact edits (pinned by a test): it
  records `SaveEmpID`, never writes `AppvEmpID`, and refuses a requester without an
  employee (`MR_RECORDER_MAPPING_REQUIRED`) or an approver not enabled in the list
  (`MR_APPROVER_NOT_LISTED`);
- `wf.NativeDocumentApproval` keeps one row per native document: requester and approver
  users, both real actors (Access As), both employees, self-approval and time;
- `wf.NativeApproverEmployee` is seeded with every WinSpeed employee; ADMIN/C_LEVEL disable
  entries in Master Data > "ผู้อนุมัติ WinSpeed", with history in
  `wf.NativeApproverEmployeeHistory`.

It is portable to Production, where the writer stays held by the target guard and flags.
Verified on local SQL Server 2008 R2 in a rolled-back transaction. Until Production carries
160, each nightly refresh re-applies it to UAT and re-seeds the list, so the owner's
filtering only persists once Production has it. The next Full Loop must map its test
accounts to a type-G employee (the private harness still uses the earlier mapping).

## Business go-live limits

The Production website is deployed. **AI/104/116/107 writer flags remain false in
Production**, and independent JavaScript/SQL target guards reject live databases.
The current downstream contracts are restricted single-line, whole-coupon, zero-VAT
UAT simulations. They do not certify physical dispatch, general partial/multi-line or
other-tax cases, or live accounting business writers.

Read-only findings on the restored clone, 30 October (details and recommendations in the
private brief dated 30 October):

- **Scale/transport:** the TruckScale tables carry live weighings since mid-September.
  For sales trucks since 15 October, the scale header points at the booking (103), its
  `MoveBill` is the transport-slip number that WinSpeed uses as the 116 number, nearly every
  native 116 has a matching completed weighing, and every net weight is within 2% of the
  ordered tonnage. `WGDTReport` stopped in September and is not evidence. The app's
  reconciliation already matches on `MoveBill`; acceptance tolerance and exception approver
  remain to be confirmed.
- **GL:** WinSpeed posts every native coupon finance document (202) and every native 107,
  each as one two-line voucher with the document's number, date and amount: 202 moves the
  amount from the pending-delivery receivable to the customer receivable, and 107 moves it
  from pending-delivery to credit sales. Auto-post on save is off for 107. The app's 202
  and 107 are still unposted. Recommendation: the app keeps creating both unposted and
  accounting uses WinSpeed's own Post GL step, tried first on UAT with the latest test chain
  before that evening's restore; a read-only check of the resulting vouchers is prepared.
- **Print forms:** WinSpeed's form registry names a default form per document type (103,
  104, 107, receipts, credit notes); 116 has none. The company forms live on a file share
  that the R740 session cannot read, which explains the empty UAT preview.
- **AR report:** still deferred. The ledger shows the customer receivable is raised once,
  by the 202; the 107 only clears pending-delivery into sales. In the AR sub-ledger,
  however, every native 107 keeps its full amount outstanding and receipts settle only the
  202, so a report that adds both would double the balance; the correct report follows the
  202 (or excludes coupon 107s). App-created documents match the native fields. The form
  registry shows two company AR reports to confirm with accounting.
- **SSRS:** the R740 report server has no reports or data sources and no runs in 30 days,
  so there is nothing yet to accept with real users; the report list must come first.

Closed by the owner on 3 November 2026: the real-paper 104 (tested, use it as it is for now; Claude has not seen the
sheet), the off-host backup copy and the nightly job's sign-in (both stay as they are).

Deferred by the owner to after 1.0.0 (decision of 1 November 2026). Apart from stock case SO-19 below, none of these is software work; scale
tolerance and the exception approver were settled by the owner on 31 October:

| Owner | Item |
|---|---|
| Accounting | Countersign the checks Claude ran for them on UAT (below): the Post GL trial, the AR report, the 107 title and the RB series. The owner expects this to take a long time, so it comes back later as a filled-in workbook, kept privately |
| Warehouse | Accept stock case SO-19 during training: enter a figure for one product, then check the badge and the warning on the bill screen |
| Factory | The two blocked scale cases (SO-17, SHP-05) and physical shipment evidence |
| QA | Dry-run the three QA guides after the Production deploy: they need several roles, so staff accounts must be open first |
| Owner | Trim the approver list; say which document MO weighings belong to; decide when the native writers go live |
| Staff | Close the stale bookings listed in the private register |
| IT | SSRS report list |

**Stock case SO-19 was a software gap, not factory work (found 2 November 2026).** In 1.0.0 the stock
screen is hidden, the bill screen's badge reads field names the API does not return, and the reserved
figure hides about four fifths of the open tons, because it matches invoices to bookings by number while
the 103 and 104 counters overlap. The fix adds a stock screen for WAREHOUSE, MANAGER, ADMIN and C_LEVEL,
the badge, a shortage warning, and WinSpeed's own open quantity (`SODT.RemaQty`). It needs no migration.
Three limits remain: the warehouse types the figure until the owner decides
DG-04; a shortage warns but does not block a bill; and stale bookings count as reserved until staff close
them, so many goods will read short until then. The credit and PDPA tabs of the old screen stay hidden.

The fix is on UAT since 2 November 2026 12:09 (`45f5358`, receipt `20261102-120947-uat-apply-45f5358.txt`,
162/0/0) and is not on Production. A check in the UAT container ran the deployed route on the UAT database
with sign-in replaced: bad input and a SALES save were refused, reserved tons matched a separate query, all
four stock states read correctly, and the one test row was removed. UAT serves the new screens.

Claude then walked the screens at 16:30 on the same day, on real goods, in a session the owner signed in as
UAT Administrator. The stock screen saved a figure and its reserved tons matched a separate query. The bill
screen showed the badge, warned above the available figure, summed the same good across two bills, kept the
save button enabled, and read short once the figure fell below the reservations. No bill was saved. This
exercised the ADMIN role only and does not replace the warehouse's acceptance, so the case stays open. One
test figure and one empty draft trip remain on UAT until the 21:00 restore.

The warehouse was not ready to test, so the reserved figure was checked against documents WinSpeed has already
issued. On every open or closed booking line since 2019 the open quantity equals the ordered quantity less the 104s
that refer to it. That check found a defect in `45f5358`: a truck the scale had weighed out stayed reserved until its
104 was issued, about a fifth of the trucks and of the reserved tons. Release 1.0.1 drops those bookings; the old,
current and corrected routes were compared on the UAT database, and the corrected one matches a separate calculation
on every good. Fertilizer coupons sold but not drawn are still not netted, equal to about a
third of the reserved tons, and the stock screen says so; whether to net them is the owner's decision. Most of the
trucks weighed out without a 104 are more than two weeks old, which accounting should review. The private
verification record holds the documents, figures and recheck queries.

1.0.1 is on UAT since 2 November 2026 17:53 (`39973bc`, receipt `20261102-175326-uat-apply-39973bc.txt`, 162/0/0)
and is not on Production. The deployed route matched the separate calculation on every good, and the stock screen in
the owner's signed-in session showed the same reserved tons as the recheck query. The recheck queries gave zero on the
two checks that must stay zero. The push went straight to `uat`, so the CI steps ran locally first: backend tests,
rehearsal, trace tests, frontend build, batch, shell, deployment-config and secret-file checks all passed. Integration
test file `integration-so-06-07` still has not run in full. Its test accounts are locked, and its safety guard accepts
only the `remote_b` target by design, so R740 UAT is refused. It also inserts scale rows directly, so running it here
would mean loosening that guard, which is the owner's decision.

**Accounting's checks, run by Claude at the owner's request on UAT, 2 November 2026 evening.** WinSpeed's own Post GL
(Batch) posted two test sets, four documents: the vouchers have the same shape as real October ones and no other
document moved. WinSpeed's aging and outstanding-delivery reports count each ticket once, from its 202. A real
customer's report total equals GL account 112100, and the whole company equals it with zero difference once the test
documents not yet posted are added, starting from the ledger's own 31 December 2018 balance voucher; year ends 2021 to
2025 also show zero, while 2018 to 2020 are off by about the same fixed amount until 2021. The 107 prints the same
title and data as WinSpeed's default form, with four small differences in layout text. Series S and T go clearly with
the people in the register once the salesperson is taken per year. SO-19 passes at the API and on screen, including a
real save above the available figure, as a draft with no WinSpeed document; the warehouse role was checked at the API
only, because every warehouse account on UAT is closed. Two fixes came out of this:
the Sale-App AR aging report summed bookings and sales orders with no receipts, and the RB code assignment left S and
T a few documents apart, close enough to swap. Accounting has not countersigned, and the real-paper 104 print is open.

**Release 1.0.1 on UAT and Production, 2 November 2026 evening, on the owner's order.** UAT took `e26ad67` at 19:20
(receipt `20261102-191945-uat-apply-e26ad67.txt`) and Production at 19:23 (receipt
`20261102-192224-prod-apply-e26ad67.txt`), both 162 migrations with none pending, and CI passed on `main`. Both serve
the same frontend bundle. On Production, read only: the five writer flags are false, `ALLOW_TEST_NATIVE_WRITEBACK` is
unset, the target guard returns 0, the three checked APIs answer 401 without a login, no RB codes are assigned yet, the
stock recheck queries show zero differences, and the receivable report's source equals GL account 112100 with zero
difference. On UAT, the deployed routes matched the recheck on every good, the AR report on screen equals WinSpeed's
total, and a SALES call to it is refused. Production's screens have not been opened with a real account. The 104 on
UAT matches WinSpeed's PDF on one Letter page, with every value within 0.9 pt and the same data; the print rule hides
the dashed guides. Nobody has printed it on the real paper, so that row stays open and needs a person.

**Release 1.0.2 on UAT and Production, 2 November 2026 night, on the owner's order.** It changes printing and test
files only, with no migration and no backend route change, so the stock and AR results above still hold. Comparing the
107 with WinSpeed line by line found more differences than first reported; the form now matches, except a stray `0`
WinSpeed prints under its title and the amount in words sitting on its own line. A real PDF from Edge found what the
screen hid. The small-screen table rule also applied on paper, because A4 is narrower than 1024 px, so every printed
table collapsed to about 60% of the page. The 107, 116, delivery note and weigh ticket printed the modal's dark
backdrop as a grey frame. Long 107s spilled onto a second page. The longest 107 is now one clean A4 page, and a 116
and a weigh ticket also came out clean in real PDFs. Three wide reports fit their pages as measured in the layout. The
quotation, four-copy delivery note and booking form were checked in code only, because UAT had no bills at the time. No
physical printer has been used.

Full Loop run `R740UAT-20261102-01` passed every phase on `f57ca2a` through the real API with its own test accounts,
then closed them; later commits changed print only. After the 21:00 refresh, UAT held no test data, the stock route
matched the recheck on all 77 goods, and the AR report equalled GL 112100 with zero difference. Production took
`d74dfe1` at 22:18 (receipt `20261102-221718-prod-apply-d74dfe1.txt`, 162/0/0) with the same bundle as UAT; its five
writer flags are false, the target guard returns 0, the checked APIs answer 401 without a login, and CI passed. Production
screens have not been opened with a real account. A run of `integration-so-06-07` with a temporary sign-in on UAT was
refused by the agent's safety check, so it has not run.

**Release 1.0.3 on UAT, 2 November 2026 night; Production not yet.** Opening Production's screens with the owner signed
in showed the stock menu missing for every fresh session, because the backend menu list never gained it. The owner asked
for everything found to be fixed before any deploy. Fixed: that menu; sessions keeping old menus until the next sign-in;
the dashboard blocked behind the full-screen loader by the open-order list; three lookups comparing ids as text, which
took the list from about 20 seconds to 0.24 and the warehouse list from about 12 to 3.6, returning the same rows; the
quotation, delivery note and booking form printing customer names without their title; an approver's dashboard calling
an API it may not use; and the Sale Trip board showing a raw deadlock error. Every menu was opened in all eight roles
through Access As, on Full Loop test accounts with a role change for the four roles the harness has no account for, with
no failed request and no script error after the fixes. All printed forms that can be reached were checked as real PDFs.
Full Loop `R740UAT-20261102-05` passed all 225 checks on `ab6cc0e` and closed its accounts. Still open: the recon page and
the sales lists take 3 to 5 seconds; `integration-so-06-07` has not run; nobody has followed the guides by hand; no
physical printer has been used.

**Production took 1.0.3 on 3 November 2026 at 00:07, on the owner's order** (receipt
`20261103-000634-prod-apply-a3643aa.txt`, 162/0/0), with CI passing on `main` and the same bundle as UAT. Read only: the
five writer flags are false, `ALLOW_TEST_NATIVE_WRITEBACK` is unset, the target guard returns 0, the checked APIs answer
401 without a login, no RB codes are assigned, the stock recheck queries show zero differences, and the receivable source
equals GL 112100 with zero difference. In the owner's signed-in session every one of the 24 menus opened with no failed
request, no script error and no write, the stock menu among them. Other roles on Production were not opened, because
their accounts are closed.

The push
went straight to `uat`, so the promotion workflow's checks did not run; the backend tests, rehearsal, frontend
build and the batch, shell and secret-file checks passed locally first. Promoting to Production needs the
owner's request and a version decision; the changelog holds the fix under Unreleased.

Known limit: the original client IP is lost at the Windows portproxy, so audit and rate limits see
the Docker gateway. The private illustrated stakeholder brief lists the accounting questions with
WinSpeed menu references and clearly labelled original video images.
**Version 1.0.0 is the owner's release decision. It does not assert business acceptance of the deferred
items above or unrestricted go-live:** the native writers stay off in Production, and the downstream
contracts remain the restricted UAT simulations described above.

Never commit secret files, password hashes, private keys, customer records or operational
screenshots to the public repository.
