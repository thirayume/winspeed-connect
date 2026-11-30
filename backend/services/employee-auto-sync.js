'use strict';

const crypto = require('crypto');
const bcrypt = require('bcrypt');
const db = require('../db');
const activeDb = require('./active-database');
const { ensureRebateDocCode } = require('./rebate-doc-code');

let inFlight = null;
let lastRunAt = 0;

/**
 * Resolve initial password for newly synced WinSpeed employees.
 * Reads server-only env (`DEFAULT_EMPLOYEE_PASSWORD` / `DEFAULT_SEED_PASSWORD`).
 * Never falls back to a literal shared password or static hash in source control.
 */
function resolveInitialPassword() {
  const configured = String(
    process.env.DEFAULT_EMPLOYEE_PASSWORD || process.env.DEFAULT_SEED_PASSWORD || '',
  ).trim();
  if (configured && Array.from(configured).length >= 8 && Buffer.byteLength(configured, 'utf8') <= 72) {
    return { password: configured, mode: 'configured' };
  }
  return {
    password: crypto.randomBytes(15).toString('base64url'),
    mode: 'random',
  };
}

function defaultRunTransaction(fn) {
  return db.wfTransaction(async tx => {
    const queryFn = async (text, inputs = {}) => {
      const req = tx.request();
      for (const [k, v] of Object.entries(inputs)) {
        if (v && typeof v === 'object' && 'type' in v && 'value' in v) {
          req.input(k, v.type, v.value);
        } else {
          req.input(k, v);
        }
      }
      return req.query(text);
    };
    return fn(queryFn);
  });
}

async function runSyncCore(options = {}) {
  const queryFn = options.queryFn || db.wfQuery;
  const runTransaction = options.runTransaction || defaultRunTransaction;
  const rebateHook = options.ensureRebateDocCode || ensureRebateDocCode;
  const targetUsername = options.username ? String(options.username).trim().toLowerCase() : '';

  const findSql = `
    SELECT e.EmpID, LTRIM(RTRIM(e.EmpCode)) AS EmpCode, LTRIM(RTRIM(ISNULL(e.EmpName, e.EmpCode))) AS EmpName
    FROM dbo.EMEmp e WITH (NOLOCK)
    WHERE e.EmpID IS NOT NULL
      AND LTRIM(RTRIM(ISNULL(e.EmpCode, N''))) <> N''
      AND ISNULL(e.EmpStatus, '1') = '1'
      AND e.EmpResignDate IS NULL
      ${targetUsername ? 'AND LOWER(LTRIM(RTRIM(e.EmpCode))) = LOWER(@username)' : ''}
      AND NOT EXISTS (
        SELECT 1
        FROM wf.AppUser u WITH (NOLOCK)
        WHERE CONVERT(VARCHAR(20), u.EmpId) = CONVERT(VARCHAR(20), e.EmpID)
           OR LOWER(u.Username) = LOWER(LTRIM(RTRIM(e.EmpCode)))
      )
    ORDER BY e.EmpID ASC
  `;
  const findInputs = targetUsername
    ? { username: { type: db.sql.NVarChar(50), value: targetUsername } }
    : {};
  const missingRes = await queryFn(findSql, findInputs);
  const candidates = missingRes?.recordset || [];
  if (candidates.length === 0) {
    lastRunAt = Date.now();
    return {
      createdCount: 0,
      created: [],
      usedConfiguredDefaultPassword: false,
      skipped: false,
    };
  }

  const created = [];
  for (const emp of candidates) {
    const empCode = String(emp.EmpCode || '').trim();
    const empId = String(emp.EmpID || '').trim();
    if (!empCode || !empId) continue;

    const username = empCode.toLowerCase();
    const displayName = String(emp.EmpName || empCode).trim().slice(0, 100);
    const { password, mode } = resolveInitialPassword();
    const hash = await bcrypt.hash(password, 12);

    try {
      const inserted = await runTransaction(async txQuery => {
        const exists = await txQuery(
          `SELECT TOP 1 Id
           FROM wf.AppUser WITH (UPDLOCK, HOLDLOCK)
           WHERE CONVERT(VARCHAR(20), EmpId) = @empId
              OR LOWER(Username) = @username`,
          {
            empId: { type: db.sql.NVarChar(20), value: empId },
            username: { type: db.sql.NVarChar(50), value: username },
          },
        );
        if (exists?.recordset?.length) return null;

        const ins = await txQuery(
          `INSERT INTO wf.AppUser (Username, PasswordHash, DisplayName, Role, RoleCode, EmpId, IsActive, MustChangePassword)
           OUTPUT inserted.Id, inserted.Username, inserted.DisplayName, inserted.Role, inserted.EmpId
           VALUES (@username, @hash, @displayName, 'SALES', 'SALES', @empId, 1, 1)`,
          {
            username: { type: db.sql.NVarChar(50), value: username },
            hash: { type: db.sql.NVarChar(255), value: hash },
            displayName: { type: db.sql.NVarChar(100), value: displayName },
            empId: { type: db.sql.NVarChar(20), value: empId },
          },
        );
        const row = ins?.recordset?.[0];
        if (!row) return null;

        await txQuery(
          `IF NOT EXISTS (SELECT 1 FROM wf.UserRole WHERE UserId = @uid AND RoleCode = 'SALES')
             INSERT INTO wf.UserRole (UserId, RoleCode) VALUES (@uid, 'SALES')`,
          { uid: { type: db.sql.Int, value: Number(row.Id) } },
        );

        const actorId = Number(options.actorId);
        if (Number.isSafeInteger(actorId) && actorId > 0) {
          await txQuery(
            `INSERT INTO wf.AdminChangeAudit (ActorId, Action, Target, Detail)
             VALUES (@actorId, 'EMP_AUTO_SYNC', @target, @detail)`,
            {
              actorId: { type: db.sql.Int, value: actorId },
              target: { type: db.sql.NVarChar(100), value: String(row.Id) },
              detail: {
                type: db.sql.NVarChar(db.sql.MAX),
                value: JSON.stringify({
                  username,
                  empId,
                  empCode,
                  role: 'SALES',
                  passwordMode: mode,
                  reason: options.reason || 'manual',
                }),
              },
            },
          );
        }

        return row;
      });

      if (inserted) {
        try {
          await rebateHook(inserted.Id);
        } catch (err) {
          console.error('[employee-auto-sync] rebate doc code:', err.message);
        }
        created.push({
          id: Number(inserted.Id),
          username: inserted.Username || username,
          displayName: inserted.DisplayName || displayName,
          empId: String(inserted.EmpId || empId),
          empCode,
          role: inserted.Role || 'SALES',
          passwordMode: mode,
          ...(mode === 'random' && options.includeGeneratedPasswords
            ? { temporaryPassword: password }
            : {}),
        });
      }
    } catch (err) {
      if (err?.number === 2627 || err?.number === 2601) {
        continue;
      }
      throw err;
    }
  }

  lastRunAt = Date.now();
  return {
    createdCount: created.length,
    created,
    usedConfiguredDefaultPassword: created.some(c => c.passwordMode === 'configured'),
    skipped: false,
  };
}

/**
 * Automatically provision missing active WinSpeed employees (`dbo.EMEmp`) into `wf.AppUser`.
 */
async function syncNewWinSpeedEmployees(options = {}) {
  if ((process.env.NODE_ENV === 'test' || process.env.DISABLE_EMPLOYEE_AUTO_SYNC === 'true') && !options.force) {
    return { createdCount: 0, created: [], usedConfiguredDefaultPassword: false, skipped: true };
  }

  if (!options.allowAnyDb && activeDb.onpremEnabled() && db.getDbName() !== activeDb.primaryDatabase()) {
    return { createdCount: 0, created: [], usedConfiguredDefaultPassword: false, skipped: true };
  }

  const cooldownMs = Number(options.cooldownMs) || 0;
  if (cooldownMs > 0 && !options.bypassCooldown && !options.username && Date.now() - lastRunAt < cooldownMs) {
    return { createdCount: 0, created: [], usedConfiguredDefaultPassword: false, skipped: true };
  }

  if (inFlight) {
    if (!options.username) return inFlight;
    await inFlight.catch(() => null);
  }

  const run = runSyncCore(options).finally(() => {
    if (inFlight === run) inFlight = null;
  });
  inFlight = run;
  return run;
}

function startEmployeeAutoSyncWorker(intervalMs = 5 * 60 * 1000) {
  if (process.env.DISABLE_BACKGROUND_WORKERS === 'true' || process.env.NODE_ENV === 'test') {
    return null;
  }
  const tick = async reason => {
    try {
      const res = await syncNewWinSpeedEmployees({ reason });
      if (res.createdCount > 0) {
        console.log(`[employee-auto-sync] provisioned ${res.createdCount} new employee account(s)`);
      }
    } catch (err) {
      console.error('[employee-auto-sync] worker error:', err.message);
    }
  };
  const initialTimer = setTimeout(() => { void tick('startup'); }, 10000);
  if (typeof initialTimer.unref === 'function') initialTimer.unref();

  const periodicTimer = setInterval(() => { void tick('interval'); }, intervalMs);
  if (typeof periodicTimer.unref === 'function') periodicTimer.unref();

  return { stop() { clearTimeout(initialTimer); clearInterval(periodicTimer); } };
}

module.exports = {
  resolveInitialPassword,
  syncNewWinSpeedEmployees,
  startEmployeeAutoSyncWorker,
  __testing: {
    resetCooldown() {
      lastRunAt = 0;
      inFlight = null;
    },
  },
};
