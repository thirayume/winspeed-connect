# Release 3.1.0 (December 2026)

Previous release: [3.0.0](RELEASE-3.0.0.md) (migrations through 299). Release **3.1.0** covers migrations through **318** (ledger **314**, with **246** and **250** excluded in `backend/migration-policy.json`) — **no new SQL migrations** are added in `3.1.0` beyond `318_sales_emp_attribution_and_3party_log.sql`.

## What changed in 3.1.0

- **Critical Production Hotfix — Single-Flight Transaction Execution in `sales-attribution.js`:**
  - Replaced `Promise.all` inside `resolveSalesAttribution` (`backend/services/sales-attribution.js`) with strictly sequential `await` calls so calling it with `txQueryFn(tx)` (single `mssql.Transaction`) during `POST /api/so`, `PUT /api/so/:id`, and `POST /api/quotation` never triggers `TransactionError: EREQINPROG`.
  - Added per-`(target, dbName)` positive-only schema caching for `hasAttributionColumns` and `hasSalesAttributionLogTable`, eliminating repeated metadata queries on `GET /api/trips/board` and SO/Quotation endpoints while keeping secondary-company databases isolated and never caching `false` or transient errors.
- **Transaction Rollback Hardening (`backend/services/transaction-execution.js`):**
  - Always captures `tx._acquiredConnection` regardless of whether `lockTimeoutMs` is configured.
  - On `tx.rollback()` failure (e.g., `EREQINPROG` with an active in-flight request): cancels `tx._activeRequest`, waits up to `rollbackRetryTimeoutMs` (500ms default) for it to settle, retries `tx.rollback()` once, and if rollback still cannot complete cleanly, marks `connection.hasError = true`, closes the physical connection (immediately terminating the SQL Server SPID and releasing all locks/applocks), detaches it from `tx`, and releases it back to `tx.parent` so `tarn` discards it and reclaims the pool slot.
  - Invalidates and closes the physical connection if driver-level `rollbackTransaction` fails after releasing back to the pool, while preserving `XACT_ABORT` (`EABORT`), `lockTimeoutMs`, 409 lock-conflict/native-stage rewrites, and `onRollbackConfirmed` semantics.
- **Repo-Wide Transaction Concurrency & Manual Rollback Audit Fixes:**
  - `backend/routes/so.js`: replaced 3 manual `await tx.rollback(); return res.status(403)...` blocks inside `wfTransaction` with `throw Object.assign(..., { status: 403 })` so `runTransaction` rolls back cleanly once without attempting `tx.commit()` on a rolled-back transaction.
  - `backend/routes/pricebook.js`: serialized `hasSyncColumns` and `hasSubmittedColumns` inside `withPriceBookRead` (runs inside a single `wfTransaction` on secondary databases).
  - `backend/services/promotion-budget.js`, `backend/services/budget-disbursements.js`, `backend/routes/auth.js`: serialized `Promise.all` loops executing against a single-transaction query wrapper (`resolveAnnualSigners`, Access-As `getVisibleScope` in budget/disbursement writes, and `organizationUserFilter` inside managed-user write transactions).
- **Regression Coverage:**
  - Extended `backend/tests/sales-attribution.test.js` with a strict single-flight `txQueryFn` mock (throws `EREQINPROG` on any overlapping query) and target/database cache-isolation tests.
  - Added `backend/tests/transaction-rollback-hardening.test.js` (registered in `backend/tests/unit-suites.json`) verifying `EREQINPROG` cancel+retry, stuck-request force-close with zero `tarn.Pool` (`max: 1`) leak, post-release rollback failure invalidation, `EABORT` 409 preservation, and commit failure cleanup.

## Deploying 3.1.0

Follow [README.md](README.md):
1. Fast-forward `origin/main` and `origin/uat`, push annotated tag `v3.1.0`.
2. Deploy UAT (`deploy-r740.ps1 -Environment uat`) and verify `/api/health` (`version: "3.1.0"`, `ok: true`, `sqlserver: up`).
3. Create and verify COPY_ONLY + CHECKSUM pre-deploy backup on R740-SRV.
4. Deploy PROD (`deploy-r740.ps1 -Environment prod`) — no pending SQL migrations (`unchanged=314, pending=0, drift=0`).
5. Verify `/api/health` (`version: "3.1.0"`, `ok: true`, `sqlserver: up`), zero `open_tran > 0` sessions on `dbwins_worldfert9`, and live smoke checks (`GET /api/trips/board`, `POST /api/so`).
