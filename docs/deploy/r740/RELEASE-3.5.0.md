# WorldFert Sale-App — Release v3.5.0 (Handover Baseline)

Release Date: **2026-12-27**  
Baseline commit prior to v3.5.0: `dd2538d5` (all prior migrations through **326**, ledger **322**, **zero new SQL migrations** in v3.5.0).

---

## 1. Defense-in-Depth Internal API Security

External scripts or third-party systems can **no longer** call the internal UI API (`/api/*`) even if they obtain a valid username and password. The **only** supported machine-to-machine integration interface is **`/api/v1/external/*`** using the **External API Keys** system.

| Security Layer | Implementation | Behavior in Production |
|---|---|---|
| **1. HttpOnly Cookie Session** | `wf_session` (`HttpOnly; SameSite=Strict; Secure`) in [`internal-api-guard.js`](../../../backend/middleware/internal-api-guard.js) | JWT is never exposed in JSON responses or stored in `localStorage` |
| **2. Double-Submit CSRF** | `wf_csrf` cookie + `X-CSRF-Token` header on `POST`/`PUT`/`PATCH`/`DELETE` | Blocks cross-site state changes (`403 CSRF_TOKEN_INVALID`) |
| **3. Browser-Only Origin & Sec-Fetch-Site** | `internalApiBrowserGuard` | Blocks direct script/non-browser calls to `/api/auth/login` and mutations (`403 BROWSER_ORIGIN_REQUIRED` / `CROSS_SITE_REQUEST_BLOCKED`) |
| **4. Bearer Token Rejection** | `DISABLE_BEARER_AUTH=true` in [`auth.js`](../../../backend/middleware/auth.js) | Rejects `Authorization: Bearer` on `/api/*` (`401 BEARER_AUTH_DISABLED`) |
| **5. Gateway Hop Secret** | `X-WF-Gateway-Secret` (`INTERNAL_GATEWAY_SECRET`) | Isolates backend host in both single-host and split-host modes (`403 GATEWAY_REQUIRED`); loopback `GET /api/health` remains available for Docker healthcheck |
| **6. Route & Rate-Limit Hardening** | [`server.js`](../../../backend/server.js), [`socket.js`](../../../backend/services/socket.js) | `GET /api/dbinfo` and `/uploads/*` require authentication; authenticated signature route `GET /api/auth/signatures/:filename`; `/api/auth/login` rate limit tightened from `2,000` → `30` per 15m; fail-closed `CORS_ORIGIN` (no `*` in prod); Socket.IO handshake verifies gateway secret + session cookie + active account |

---

## 2. Dormant / Preserved Features Registry

### Paper Trail 4-Color QR Copy Tracking & Overdue Alerts
- **Status in v3.5.0**: **Hidden (Dormant) — NOT deleted**
- **Reason**: Production usage audit (`dbwins_worldfert9`) showed 0 field QR scans across 862 bookings (19 bills printed, all 48 scans were one-time `ADMIN` cleanup), while generating stale overdue badges (`เครื่องมือ 20`).
- **Control Key**: `wf.SystemSetting` key **`PAPER_COPY_QR_TRACKING_ENABLED`** (default `false` in [`policy-contract.js`](../../../backend/services/policy-contract.js)).
- **Preserved Assets**:
  - Backend: `GET /api/papertrail/lost`, `POST /api/papertrail/:soId/print`, `POST /api/papertrail/scan`, `GET /api/papertrail/scan/:qrNonce` in [`backend/routes/papertrail.js`](../../../backend/routes/papertrail.js)
  - Database: `wf.PaperCopy`, `wf.PaperScan` (all historical rows preserved untouched)
  - Frontend: `ScanModal`, `LostPapersModal`, `PaperDocModal` in [`PaperTrailPage.tsx`](../../../WSSale-App/src/components/papertrail/PaperTrailPage.tsx)
- **How to Re-enable in the Future (Zero Code Deploy)**:
  ```sql
  IF EXISTS (SELECT 1 FROM wf.SystemSetting WHERE SettingKey = N'PAPER_COPY_QR_TRACKING_ENABLED')
    UPDATE wf.SystemSetting SET SettingValue = N'true', UpdatedAt = GETUTCDATE() WHERE SettingKey = N'PAPER_COPY_QR_TRACKING_ENABLED';
  ELSE
    INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description, UpdatedAt)
    VALUES (N'PAPER_COPY_QR_TRACKING_ENABLED', N'true', N'Enable Paper Trail 4-color QR tracking & overdue alerts', GETUTCDATE());
  ```
  (Takes effect within 5 seconds automatically; no server restart required.)

---

## 3. One-Command Fresh Server Installation (Single-Host & Split-Host)

### Single-Host (Default — All Services on One Server)
```powershell
docs\deploy\r740\Install-SaleApp.bat single prod -SqlServer 172.16.30.169 -DbName dbwins_worldfert9 -AppDomain 172.16.30.169 -PublicDomain worldfert.duckdns.org
```
Preview safely without modifying the server:
```powershell
docs\deploy\r740\Install-SaleApp.bat single prod -DryRun
```

### Split-Host (Isolated Backend Host + Separate Frontend/Edge Host)
1. **On the Backend + SQL Server Host** (never expose port 3000 to the internet — bind to private LAN/VPN IP):
   ```powershell
   docs\deploy\r740\Install-SaleApp.bat split-backend prod -SqlServer 172.16.30.169 -DbName dbwins_worldfert9 -BackendBindIp 172.16.30.169 -BackendPort 3000
   ```
   Compose files: `docker-compose.yml` + [`compose.split-backend.yml`](compose.split-backend.yml).
2. **On the Frontend / Ingress Host** (copy the exact `INTERNAL_GATEWAY_SECRET` from Backend `.env`):
   ```powershell
   docs\deploy\r740\Install-SaleApp.bat split-frontend prod -AppDomain worldfert.duckdns.org -BackendUpstreamUrl http://172.16.30.169:3000
   ```
   Compose file: [`compose.split-frontend.yml`](compose.split-frontend.yml) + [`Caddyfile.split-edge`](../onprem/Caddyfile.split-edge).

---

## 4. Safe Lean Repository Cleanup (23 Files Removed)
- Removed dead backend debug/legacy scripts: `_check_seq.js`, `_check_wf.js`, `_cleanup.js`, `_uat_cleanup.js`, `_uat_setup.js`, `check.js`, `check_admin.js`, `run-migration.js`, `run_migration.js`, `seed_data_backup.js`, `uat_results.json`, `update_view.sql`.
- Removed obsolete MySQL v2 / Sep-2026 artifacts: `db-init/v2-*.sql`, `db-init/verify-restored-20260906.sql`, `scripts/restore-local-approved-20260906.ps1`, `scripts/check-v2-docs.cjs`, `scripts/backup-uat-rebate-evidence-20261114.sql`, `docs/DEPLOYMENT-DATABASE-RUNBOOK-V1.7.0.md`, `tools/purge-history.ps1`.
- Preserved 100% of `backend/migrations/*`, `scripts/test-wsl-deploy-config.py`, `docs/deploy/r740/`, and all automated unit/browser tests.
