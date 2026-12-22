'use strict';

const { businessIds, actorPerspective } = require('./business-identity');

// Dependencies are explicit so the transaction contract can be tested offline.
function createIncidentAcknowledger({ sql, wfQuery, wfTransaction, hasColumn, logChangeEvent, getVisibleScope, scopeFilter, currentActorId }) {
  return async function acknowledgeIncident({ id, note, user, startUtc, ipAddress }) {
    const ids = businessIds(user);
    if (!ids.actor || !ids.effective) throw Object.assign(new Error('INCIDENT_AUDIT_IDENTITY_REQUIRED'), { status: 403 });
    if (ids.actor !== ids.effective && (currentActorId() !== ids.actor || !await hasColumn(wfQuery, 'wf.ChangeEvent', 'ActorUserId'))) {
      throw Object.assign(new Error('INCIDENT_ACTOR_AUDIT_UNAVAILABLE'), { status: 503 });
    }
    return wfTransaction(async tx => {
      const txQuery = async (statement, inputs = {}) => {
        const request = tx.request();
        for (const [key, { type, value }] of Object.entries(inputs)) request.input(key, type, value);
        return request.query(statement);
      };
      const effective = await getVisibleScope(user, txQuery);
      const actor = actorPerspective(user);
      const actorScope = actor === user ? effective : await getVisibleScope(actor, txQuery);
      const filterOptions = { userCol: 'e.SalesUserId', empCol: 'h.EmpID' };
      const visible = scopeFilter(effective, { ...filterOptions, prefix: 'incidentEffective' });
      const actorVisible = scopeFilter(actorScope, { ...filterOptions, prefix: 'incidentActor' });
      const request = tx.request()
        .input('id', sql.Int, id).input('by', sql.Int, ids.effective)
        .input('note', sql.NVarChar(500), note).input('globalStartUtc', sql.DateTime2, startUtc);
      for (const [key, { type, value }] of Object.entries({ ...visible.inputs, ...actorVisible.inputs })) request.input(key, type, value);
      const result = await request.query(`UPDATE i SET Status = 'ACK', AckBy = @by, AckAt = SYSUTCDATETIME(), AckNote = @note
          FROM wf.RuleIncident i
          LEFT JOIN dbo.SOHD h ON h.SOID = i.SOID
          LEFT JOIN wf.SalesOrderExt e ON e.SOID = CONVERT(VARCHAR(50), i.SOID)
          WHERE i.Id = @id AND i.Status = 'OPEN' AND i.OccurredAt >= @globalStartUtc
            AND (i.SOID IS NULL OR (${visible.sql} AND ${actorVisible.sql}));
          SELECT @@ROWCOUNT AS Affected;`);
      if (!Number(result.recordset?.[0]?.Affected)) return false;
      await logChangeEvent(tx, { entityType: 'RULE_INCIDENT', entityId: String(id), action: 'ACK',
        beforeJson: { status: 'OPEN' }, afterJson: { status: 'ACK' }, reasonCode: 'INCIDENT_ACK',
        reasonText: note, userId: String(ids.effective), ipAddress });
      return true;
    }, { isolationLevel: sql.ISOLATION_LEVEL.SERIALIZABLE });
  };
}

function createBulkIncidentAcknowledger({ sql, wfQuery, wfTransaction, hasColumn, logChangeEvent, getVisibleScope, scopeFilter, currentActorId }) {
  return async function acknowledgeIncidentsBulk({ ids: rawIds, note, user, startUtc, ipAddress }) {
    const ids = businessIds(user);
    if (!ids.actor || !ids.effective) throw Object.assign(new Error('INCIDENT_AUDIT_IDENTITY_REQUIRED'), { status: 403 });
    if (ids.actor !== ids.effective && (currentActorId() !== ids.actor || !await hasColumn(wfQuery, 'wf.ChangeEvent', 'ActorUserId'))) {
      throw Object.assign(new Error('INCIDENT_ACTOR_AUDIT_UNAVAILABLE'), { status: 503 });
    }
    const cleanNote = String(note || '').trim();
    if (cleanNote.length < 5) {
      throw Object.assign(new Error('กรุณาระบุผลการตรวจสอบอย่างน้อย 5 ตัวอักษร'), { status: 400, code: 'INVALID_ACK_NOTE' });
    }
    const uniqueIds = [...new Set((Array.isArray(rawIds) ? rawIds : []).map(Number).filter(n => Number.isSafeInteger(n) && n > 0))];
    if (!uniqueIds.length || uniqueIds.length > 500) {
      throw Object.assign(new Error('กรุณาเลือกระหว่าง 1 ถึง 500 รายการต่อครั้ง'), { status: 400, code: 'INVALID_BULK_IDS' });
    }
    return wfTransaction(async tx => {
      const txQuery = async (statement, inputs = {}) => {
        const request = tx.request();
        for (const [key, { type, value }] of Object.entries(inputs)) request.input(key, type, value);
        return request.query(statement);
      };
      const effective = await getVisibleScope(user, txQuery);
      const actor = actorPerspective(user);
      const actorScope = actor === user ? effective : await getVisibleScope(actor, txQuery);
      const filterOptions = { userCol: 'e.SalesUserId', empCol: 'h.EmpID' };
      const visible = scopeFilter(effective, { ...filterOptions, prefix: 'bulkEffective' });
      const actorVisible = scopeFilter(actorScope, { ...filterOptions, prefix: 'bulkActor' });

      const idParams = {};
      const idNames = uniqueIds.map((id, i) => {
        const k = `bid${i}`;
        idParams[k] = { type: sql.Int, value: id };
        return `@${k}`;
      });
      const baseInputs = {
        ...idParams,
        ...visible.inputs,
        ...actorVisible.inputs,
        globalStartUtc: { type: sql.DateTime2, value: startUtc },
      };

      const checkReq = tx.request();
      for (const [k, { type, value }] of Object.entries(baseInputs)) checkReq.input(k, type, value);
      const candidates = (await checkReq.query(`
        SELECT i.Id, i.Status, i.IncidentType,
               CASE WHEN i.SOID IS NULL OR (${visible.sql} AND ${actorVisible.sql}) THEN 1 ELSE 0 END AS InScope
        FROM wf.RuleIncident i WITH (UPDLOCK, HOLDLOCK)
        LEFT JOIN dbo.SOHD h ON h.SOID = i.SOID
        LEFT JOIN wf.SalesOrderExt e ON e.SOID = CONVERT(VARCHAR(50), i.SOID)
        WHERE i.Id IN (${idNames.join(', ')})
          AND i.OccurredAt >= @globalStartUtc
      `)).recordset || [];

      let skippedReconcileRequired = 0;
      let skippedAlreadyAcked = 0;
      let skippedOutOfScope = Math.max(0, uniqueIds.length - candidates.length);
      const eligibleIds = [];

      for (const row of candidates) {
        if (Number(row.InScope) !== 1) {
          skippedOutOfScope += 1;
          continue;
        }
        if (row.Status !== 'OPEN') {
          skippedAlreadyAcked += 1;
          continue;
        }
        if (row.IncidentType === 'BOOKING_CHANGED_IN_WINSPEED') {
          skippedReconcileRequired += 1;
          continue;
        }
        eligibleIds.push(Number(row.Id));
      }

      if (!eligibleIds.length) {
        return {
          ackedCount: 0,
          ackedIds: [],
          skippedReconcileRequired,
          skippedAlreadyAcked,
          skippedOutOfScope,
          skippedCount: skippedReconcileRequired + skippedAlreadyAcked + skippedOutOfScope,
        };
      }

      const updReq = tx.request()
        .input('by', sql.Int, ids.effective)
        .input('note', sql.NVarChar(500), cleanNote)
        .input('globalStartUtc', sql.DateTime2, startUtc);
      const updNames = eligibleIds.map((id, i) => {
        const k = `uid${i}`;
        updReq.input(k, sql.Int, id);
        return `@${k}`;
      });
      await updReq.query(`
        UPDATE wf.RuleIncident
        SET Status = 'ACK', AckBy = @by, AckAt = SYSUTCDATETIME(), AckNote = @note
        WHERE Id IN (${updNames.join(', ')})
          AND Status = 'OPEN'
          AND IncidentType <> 'BOOKING_CHANGED_IN_WINSPEED'
          AND OccurredAt >= @globalStartUtc;
      `);

      const entityId = eligibleIds.length === 1
        ? String(eligibleIds[0])
        : `BULK:${eligibleIds[0]}+${eligibleIds.length - 1}`;
      await logChangeEvent(tx, {
        entityType: 'RULE_INCIDENT',
        entityId,
        action: 'BULK_ACK',
        beforeJson: { status: 'OPEN', count: eligibleIds.length },
        afterJson: { status: 'ACK', count: eligibleIds.length, ids: eligibleIds },
        reasonCode: 'INCIDENT_BULK_ACK',
        reasonText: cleanNote,
        userId: String(ids.effective),
        ipAddress,
      });

      return {
        ackedCount: eligibleIds.length,
        ackedIds: eligibleIds,
        skippedReconcileRequired,
        skippedAlreadyAcked,
        skippedOutOfScope,
        skippedCount: skippedReconcileRequired + skippedAlreadyAcked + skippedOutOfScope,
      };
    }, { isolationLevel: sql.ISOLATION_LEVEL.SERIALIZABLE });
  };
}

async function acknowledgeIncident(args) {
  const { sql, wfQuery, wfTransaction } = require('../db');
  return createIncidentAcknowledger({ sql, wfQuery, wfTransaction,
    hasColumn: require('./request-context').hasColumn,
    currentActorId: require('./request-context').currentActorId,
    logChangeEvent: require('./policy-contract').logChangeEvent,
    ...require('./visible-scope') })(args);
}

async function acknowledgeIncidentsBulk(args) {
  const { sql, wfQuery, wfTransaction } = require('../db');
  return createBulkIncidentAcknowledger({ sql, wfQuery, wfTransaction,
    hasColumn: require('./request-context').hasColumn,
    currentActorId: require('./request-context').currentActorId,
    logChangeEvent: require('./policy-contract').logChangeEvent,
    ...require('./visible-scope') })(args);
}

module.exports = {
  acknowledgeIncident,
  createIncidentAcknowledger,
  acknowledgeIncidentsBulk,
  createBulkIncidentAcknowledger,
};
