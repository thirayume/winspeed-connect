'use strict';

const { sql, getTarget, getDbName } = require('../db');
const { advanceDocuNoCounter } = require('./winspeed-counter');
const { writeAudit, auditUser, SCREEN } = require('./winspeed-audit');

const procsCache = new Map();

function dbCacheKey() {
  return JSON.stringify([getTarget?.() || '', getDbName?.() || '']);
}

function txQuery(tx) {
  return (text, inputs = {}) => {
    const r = tx.request();
    for (const [k, { type, value }] of Object.entries(inputs)) r.input(k, type, value);
    return r.query(text);
  };
}

/**
 * Checks once per DB target whether migration 292 procedures are installed.
 * Allows older or mocked environments to skip native 103 draft sync cleanly.
 */
async function hasDraftNative103Procs(queryFn) {
  const key = dbCacheKey();
  if (procsCache.has(key)) return procsCache.get(key);
  try {
    const r = await queryFn(`
      SELECT CASE
        WHEN OBJECT_ID('wf.sp_SyncDraftNative103', 'P') IS NOT NULL
         AND OBJECT_ID('wf.sp_CancelDraftNative103', 'P') IS NOT NULL
        THEN 1 ELSE 0
      END AS HasProcs
    `);
    const present = Number(r.recordset?.[0]?.HasProcs || 0) === 1;
    if (present) procsCache.set(key, true);
    return present;
  } catch {
    return false;
  }
}

/**
 * Creates or updates the held WinSpeed 103 booking (OnHold='Y') for a draft bill
 * inside the caller's transaction, advancing WinSpeed's booking counter on creation.
 */
async function syncDraftNative103(tx, { soId, wfRef, deliveryDate, custId, user, isCreate = false }) {
  const query = txQuery(tx);
  if (!(await hasDraftNative103Procs(query))) {
    return { synced: false, reservedSoid: null };
  }

  const spReq = tx.request();
  spReq.input('SoId', sql.Int, Number(soId));
  spReq.output('ReservedSoid', sql.Int);
  const res = await spReq.execute('wf.sp_SyncDraftNative103');
  const reservedSoid = res.output?.ReservedSoid != null ? Number(res.output.ReservedSoid) : null;

  if (isCreate) {
    await advanceDocuNoCounter(wfRef, { query, strict: true });
    await writeAudit(
      {
        screen: SCREEN.SO_CONFIRM,
        action: 'I',
        docuNo: wfRef,
        docuDate: deliveryDate || new Date(),
        refId: reservedSoid != null ? String(reservedSoid) : String(soId),
        username: auditUser(user),
        note: `สร้างฉบับร่างและจองเลข 103 ใน WinSpeed (OnHold=Y · ลูกค้า ${custId || ''})`.trim(),
      },
      { query, strict: true }
    );
  } else {
    await writeAudit(
      {
        screen: SCREEN.SO_CONFIRM,
        action: 'U',
        docuNo: wfRef,
        docuDate: deliveryDate || new Date(),
        refId: reservedSoid != null ? String(reservedSoid) : String(soId),
        username: auditUser(user),
        note: `แก้ไขฉบับร่าง 103 ใน WinSpeed (OnHold=Y · ลูกค้า ${custId || ''})`.trim(),
      },
      { query, strict: true }
    );
  }

  return { synced: true, reservedSoid };
}

/**
 * Marks a draft's reserved WinSpeed 103 booking as cancelled (DocuStatus='C', OnHold='N')
 * so the reserved document number remains accounted for without numbering gaps.
 */
async function cancelDraftNative103(tx, { soId, wfRef, deliveryDate, user }) {
  const query = txQuery(tx);
  if (!(await hasDraftNative103Procs(query))) {
    return { cancelled: false, reservedSoid: null };
  }

  const spReq = tx.request();
  spReq.input('SoId', sql.Int, Number(soId));
  spReq.output('CancelledSoid', sql.Int);
  const res = await spReq.execute('wf.sp_CancelDraftNative103');
  const reservedSoid = res.output?.CancelledSoid != null ? Number(res.output.CancelledSoid) : null;

  if (reservedSoid != null) {
    await writeAudit(
      {
        screen: SCREEN.SO_CONFIRM,
        action: 'U',
        docuNo: wfRef,
        docuDate: deliveryDate || new Date(),
        refId: String(reservedSoid),
        username: auditUser(user),
        note: 'ยกเลิกฉบับร่าง 103 ใน WinSpeed (DocuStatus=C)',
      },
      { query, strict: true }
    );
  }

  return { cancelled: reservedSoid != null, reservedSoid };
}

function _resetDraftNative103Cache() {
  procsCache.clear();
}

module.exports = {
  hasDraftNative103Procs,
  syncDraftNative103,
  cancelDraftNative103,
  _resetDraftNative103Cache,
};
