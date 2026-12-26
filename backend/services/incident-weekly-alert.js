'use strict';

/**
 * incident-weekly-alert.js — Weekly net-operational rule incident threshold alert (>30 cases).
 *
 * Target roles: ADMIN, MANAGER, ACCOUNTING, COUNTER_SALES
 * Delivery channels:
 *   1) In-app Bell badge + popover (GET /api/incidents/weekly-alert + Socket.IO 'incident_weekly_alert')
 *   2) LINE OA Push to active wf.AppUser with LineUserId on primary identity DB (fail-safe per user)
 *   3) Alert Webhook via observability.alert()
 *
 * Persistent daily cooldown stored in wf.SystemSetting ('INCIDENT_WEEKLY_ALERT_STATE') — zero SQL migrations.
 */

const { INCIDENT_TYPES, TRIAGE_TIERS, getIncidentTriageTier } = require('./rule-incidents');

const WEEKLY_ALERT_ROLES = Object.freeze(['ADMIN', 'MANAGER', 'ACCOUNTING', 'COUNTER_SALES', 'C_LEVEL']);
const STATE_SETTING_KEY = 'INCIDENT_WEEKLY_ALERT_STATE';

function getCurrentBangkokIsoWeekBounds(now = new Date()) {
  const bkkMs = now.getTime() + 7 * 3600 * 1000;
  const bkk = new Date(bkkMs);
  const y = bkk.getUTCFullYear();
  const m = bkk.getUTCMonth();
  const d = bkk.getUTCDate();
  const todayBkk = `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

  // ISO week starts Monday (1); Sunday is 0 -> offset 6
  const dow = bkk.getUTCDay();
  const diffToMonday = dow === 0 ? 6 : dow - 1;
  const mondayBkkUtc = Date.UTC(y, m, d - diffToMonday);
  const mondayBkkDate = new Date(mondayBkkUtc);
  const weekStartBkkDate = `${mondayBkkDate.getUTCFullYear()}-${String(mondayBkkDate.getUTCMonth() + 1).padStart(2, '0')}-${String(mondayBkkDate.getUTCDate()).padStart(2, '0')}`;
  // Bangkok midnight (00:00 +07:00) in UTC
  const weekStartUtc = new Date(mondayBkkUtc - 7 * 3600 * 1000);

  // ISO week key
  const thu = new Date(mondayBkkUtc);
  thu.setUTCDate(thu.getUTCDate() + 3);
  const yearStart = new Date(Date.UTC(thu.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((thu - yearStart) / 86400000) + 1) / 7);
  const weekKey = `${thu.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;

  return { weekKey, todayBkk, weekStartUtc, weekStartBkkDate };
}

function parseAlertState(raw) {
  try {
    const parsed = JSON.parse(String(raw || '{}'));
    return {
      weekKey: String(parsed.weekKey || ''),
      lastSentDateBkk: String(parsed.lastSentDateBkk || ''),
      lastSentAt: parsed.lastSentAt ? String(parsed.lastSentAt) : null,
      lastCount: Number(parsed.lastCount || 0),
    };
  } catch {
    return { weekKey: '', lastSentDateBkk: '', lastSentAt: null, lastCount: 0 };
  }
}

async function readSettingsMap(queryFn, keys) {
  const res = await queryFn(`
    SELECT SettingKey, SettingValue
    FROM wf.SystemSetting WITH (NOLOCK)
    WHERE SettingKey IN (${keys.map(k => `'${k}'`).join(', ')})
  `);
  const map = {};
  for (const r of (res?.recordset || [])) {
    map[String(r.SettingKey)] = r.SettingValue;
  }
  return map;
}

async function getWeeklyIncidentAlertStatus(deps = {}) {
  const db = deps.db || require('../db');
  const sql = deps.sql || db.sql;
  const queryFn = deps.wfQuery || db.wfQuery;
  const readWindow = deps.readGlobalDataWindow || require('./global-data-window-store').readGlobalDataWindow;
  const now = deps.now instanceof Date ? deps.now : new Date();

  const bounds = getCurrentBangkokIsoWeekBounds(now);
  const dataWindow = await readWindow();
  const settings = await readSettingsMap(queryFn, [
    'INCIDENT_WEEKLY_ALERT_THRESHOLD',
    'INCIDENT_WEEKLY_ALERT_LINE_ENABLED',
    STATE_SETTING_KEY,
  ]);
  const rawThreshold = Number(settings.INCIDENT_WEEKLY_ALERT_THRESHOLD);
  const threshold = Number.isFinite(rawThreshold) && rawThreshold >= 1 ? Math.min(1000, Math.floor(rawThreshold)) : 30;
  const lineEnabled = String(settings.INCIDENT_WEEKLY_ALERT_LINE_ENABLED ?? 'true').trim().toLowerCase() !== 'false';
  const state = parseAlertState(settings[STATE_SETTING_KEY]);

  const weeklyRes = await queryFn(`
    SELECT i.IncidentType, i.Severity, i.Status, i.AckNote, COUNT(*) AS Cnt
    FROM wf.RuleIncident i WITH (NOLOCK)
    WHERE i.OccurredAt >= @weekStartUtc
      AND i.OccurredAt >= @globalStartUtc
      AND LEFT(ISNULL(i.AckNote, N''), 16) <> N'[FALSE_POSITIVE]'
      AND LEFT(ISNULL(i.AckNote, N''), 16) <> N'[CUTOVER_LEGACY]'
      AND LEFT(ISNULL(i.AckNote, N''), 23) <> N'[RESOLVED_BEFORE_WEIGH]'
      AND LEFT(ISNULL(i.AckNote, N''), 15) <> N'[CANCELLED_DOC]'
    GROUP BY i.IncidentType, i.Severity, i.Status, i.AckNote
  `, {
    weekStartUtc: { type: sql.DateTime2, value: bounds.weekStartUtc },
    globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant },
  });

  const resolvedBeforeWeighRes = await queryFn(`
    SELECT COUNT(*) AS Cnt
    FROM wf.RuleIncident i WITH (NOLOCK)
    WHERE i.OccurredAt >= @weekStartUtc
      AND i.OccurredAt >= @globalStartUtc
      AND LEFT(ISNULL(i.AckNote, N''), 23) = N'[RESOLVED_BEFORE_WEIGH]'
  `, {
    weekStartUtc: { type: sql.DateTime2, value: bounds.weekStartUtc },
    globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant },
  });

  const openRes = await queryFn(`
    SELECT i.IncidentType, i.Severity, COUNT(*) AS Cnt
    FROM wf.RuleIncident i WITH (NOLOCK)
    WHERE i.Status = 'OPEN'
      AND i.OccurredAt >= @globalStartUtc
    GROUP BY i.IncidentType, i.Severity
  `, {
    globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant },
  });

  let weeklyNetCount = 0;
  let weeklyOpenCount = 0;
  let weeklyHighCount = 0;
  let autoVerifiedWeeklyCount = 0;
  let statOnlyWeeklyCount = 0;
  let weeklyAllOperationalCount = 0;
  const byType = new Map();

  for (const r of (weeklyRes?.recordset || [])) {
    const cnt = Number(r.Cnt || 0);
    const tier = getIncidentTriageTier(r.IncidentType);
    weeklyAllOperationalCount += cnt;
    if (tier === TRIAGE_TIERS.AUTO_VERIFY) {
      autoVerifiedWeeklyCount += cnt;
      continue;
    }
    if (tier === TRIAGE_TIERS.STAT_ONLY) {
      statOnlyWeeklyCount += cnt;
      continue;
    }
    // Strictly Tier 1 (MANUAL_REVIEW) counts toward weekly alert & threshold trigger
    weeklyNetCount += cnt;
    if (r.Status === 'OPEN') weeklyOpenCount += cnt;
    if (String(r.Severity || '').toUpperCase() === 'HIGH') weeklyHighCount += cnt;
    const prev = byType.get(r.IncidentType) || { type: r.IncidentType, label: INCIDENT_TYPES[r.IncidentType]?.label || r.IncidentType, count: 0, openCount: 0 };
    prev.count += cnt;
    if (r.Status === 'OPEN') prev.openCount += cnt;
    byType.set(r.IncidentType, prev);
  }

  const topTypes = [...byType.values()]
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, 'th'))
    .slice(0, 3);

  let totalOpenCount = 0;
  let totalHighOpenCount = 0;
  let autoOpenCount = 0;
  for (const r of (openRes?.recordset || [])) {
    if (r.IncidentType !== undefined) {
      const cnt = Number(r.Cnt || 0);
      const tier = getIncidentTriageTier(r.IncidentType);
      if (tier === TRIAGE_TIERS.MANUAL_REVIEW) {
        totalOpenCount += cnt;
        if (String(r.Severity || '').toUpperCase() === 'HIGH') totalHighOpenCount += cnt;
      } else if (tier === TRIAGE_TIERS.AUTO_VERIFY) {
        autoOpenCount += cnt;
      }
    } else if (r.TotalOpen !== undefined) {
      // Back-compat with older mock stubs returning aggregate TotalOpen/TotalHighOpen
      totalOpenCount += Number(r.TotalOpen || 0);
      totalHighOpenCount += Number(r.TotalHighOpen || 0);
    }
  }

  const resolvedBeforeWeighWeeklyCount = Number(resolvedBeforeWeighRes?.recordset?.[0]?.Cnt || 0);

  return {
    triggered: weeklyNetCount > threshold,
    threshold,
    lineEnabled,
    weekKey: bounds.weekKey,
    todayBkk: bounds.todayBkk,
    weekStartBkkDate: bounds.weekStartBkkDate,
    weeklyNetCount,
    weeklyOpenCount,
    weeklyHighCount,
    totalOpenCount,
    totalHighOpenCount,
    autoVerifiedWeeklyCount,
    statOnlyWeeklyCount,
    resolvedBeforeWeighWeeklyCount,
    autoOpenCount,
    weeklyAllOperationalCount,
    topTypes,
    lastSentWeekKey: state.weekKey || null,
    lastSentDateBkk: state.lastSentDateBkk || null,
    lastSentAt: state.lastSentAt || null,
  };
}

function buildWeeklyAlertMessage(status) {
  const topLines = (status.topTypes || [])
    .map((t, idx) => `${idx + 1}. ${t.label}: ${t.count} เคส (ค้าง ${t.openCount})`)
    .join('\n');
  return [
    `⚠️ แจ้งเตือนเหตุการณ์ผิดกฎรายสัปดาห์เกินเกณฑ์ (${status.weekKey})`,
    `ยอดปฏิบัติการจริงสัปดาห์นี้: ${status.weeklyNetCount} เคส (เกณฑ์ ${status.threshold} เคส)`,
    `รอตรวจสัปดาห์นี้: ${status.weeklyOpenCount} เคส · HIGH สัปดาห์นี้: ${status.weeklyHighCount} เคส`,
    `รวมค้างทั้งระบบ: ${status.totalOpenCount} เคส (HIGH ค้าง ${status.totalHighOpenCount} เคส)`,
    topLines ? `\nTop 3 ประเภท:\n${topLines}` : '',
    `\nกรุณาตรวจสอบในเมนู "เหตุการณ์ผิดกฎ" หรือ "รายงานผู้บริหาร (rule-incidents)"`,
  ].filter(Boolean).join('\n');
}

async function pushRoleLineAlerts(queryFn, messageText, pushLineFn) {
  const token = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  const sender = pushLineFn || (token ? require('../routes/line').pushLine : null);
  if (!sender) return 0;
  try {
    const res = await queryFn(`
      SELECT DISTINCT LTRIM(RTRIM(u.LineUserId)) AS LineUserId
      FROM wf.AppUser u WITH (NOLOCK)
      WHERE u.IsActive = 1
        AND NULLIF(LTRIM(RTRIM(ISNULL(u.LineUserId, N''))), N'') IS NOT NULL
        AND (
          UPPER(ISNULL(u.Role, '')) IN ('ADMIN', 'MANAGER', 'ACCOUNTING', 'COUNTER_SALES', 'C_LEVEL')
          OR UPPER(ISNULL(u.RoleCode, '')) IN ('ADMIN', 'MANAGER', 'ACCOUNTING', 'COUNTER_SALES', 'C_LEVEL')
        )
    `);
    const recipients = (res?.recordset || []).map(r => String(r.LineUserId || '').trim()).filter(Boolean);
    let sent = 0;
    for (const lineUserId of recipients) {
      try {
        await sender(lineUserId, messageText);
        sent += 1;
      } catch {
        // fail-safe per recipient
      }
    }
    return sent;
  } catch {
    return 0;
  }
}

async function evaluateWeeklyIncidentAlert(deps = {}) {
  const db = deps.db || require('../db');
  const sql = deps.sql || db.sql;
  const queryFn = deps.wfQuery || db.wfQuery;
  const txFn = deps.wfTransaction || db.wfTransaction;
  const logChangeEvent = deps.logChangeEvent || require('./policy-contract').logChangeEvent;
  const broadcastFn = deps.broadcast || require('./socket').broadcast;
  const obsModule = deps.obsModule || require('./observability');
  const now = deps.now instanceof Date ? deps.now : new Date();

  const status = await getWeeklyIncidentAlertStatus(deps);
  if (!status.triggered) {
    return { alerted: false, reason: 'BELOW_THRESHOLD', status };
  }
  if (status.lastSentWeekKey === status.weekKey && status.lastSentDateBkk === status.todayBkk) {
    return { alerted: false, reason: 'COOLDOWN_TODAY', status };
  }

  const nowIso = now.toISOString();
  const nextState = {
    weekKey: status.weekKey,
    lastSentDateBkk: status.todayBkk,
    lastSentAt: nowIso,
    lastCount: status.weeklyNetCount,
  };

  await txFn(async tx => {
    await tx.request()
      .input('key', sql.NVarChar(100), STATE_SETTING_KEY)
      .input('val', sql.NVarChar(500), JSON.stringify(nextState))
      .input('desc', sql.NVarChar(500), 'Persistent daily dedup state for weekly rule incident alert')
      .query(`
        IF EXISTS (SELECT 1 FROM wf.SystemSetting WHERE SettingKey = @key)
          UPDATE wf.SystemSetting SET SettingValue = @val, UpdatedAt = GETUTCDATE() WHERE SettingKey = @key
        ELSE
          INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description, UpdatedAt)
          VALUES (@key, @val, @desc, GETUTCDATE())
      `);

    await logChangeEvent(tx, {
      entityType: 'INCIDENT_WEEKLY_ALERT',
      entityId: status.weekKey,
      action: 'ALERT_SENT',
      beforeJson: { lastSentDateBkk: status.lastSentDateBkk },
      afterJson: nextState,
      reasonCode: 'WEEKLY_THRESHOLD_EXCEEDED',
      reasonText: `Weekly net operational incidents ${status.weeklyNetCount} exceeded threshold ${status.threshold}`,
      userId: 'SYSTEM',
      ipAddress: '127.0.0.1',
    });
  }, { isolationLevel: sql.ISOLATION_LEVEL.SERIALIZABLE });

  const enrichedStatus = { ...status, lastSentWeekKey: status.weekKey, lastSentDateBkk: status.todayBkk, lastSentAt: nowIso };

  try {
    broadcastFn('incident_weekly_alert', enrichedStatus);
  } catch { /* non-fatal */ }

  const msg = buildWeeklyAlertMessage(enrichedStatus);
  let lineSent = 0;
  if (status.lineEnabled) {
    if (deps.pushLineFn) {
      lineSent = await pushRoleLineAlerts(queryFn, msg, deps.pushLineFn);
    } else {
      try {
        const identityDb = require('./active-database').primaryDatabase();
        lineSent = await (typeof db.runWithTarget === 'function' && identityDb
          ? db.runWithTarget('onprem', () => pushRoleLineAlerts(db.wfQuery, msg), identityDb)
          : pushRoleLineAlerts(queryFn, msg));
      } catch {
        lineSent = 0;
      }
    }
  }

  try {
    if (obsModule && typeof obsModule.alert === 'function') {
      obsModule.alert(msg, 'incident_weekly_threshold', 'warn');
    }
  } catch { /* non-fatal */ }

  return { alerted: true, lineSent, status: enrichedStatus };
}

module.exports = {
  WEEKLY_ALERT_ROLES,
  STATE_SETTING_KEY,
  getCurrentBangkokIsoWeekBounds,
  getWeeklyIncidentAlertStatus,
  evaluateWeeklyIncidentAlert,
  buildWeeklyAlertMessage,
  pushRoleLineAlerts,
};
