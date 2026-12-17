'use strict';

const { sql } = require('../db');

const SCOPE_TYPES = ['ANNUAL_SECTION', 'PROMO_CATEGORY', 'PROMO_BAG_ITEM', 'PROMO_CUSTOMER'];
const SCOPE_SET = new Set(SCOPE_TYPES);
const PROMO_CATEGORY_KEYS = ['promo_bag', 'promo_shirt', 'promo_event', 'promo_radio', 'promo_other'];

const bad = (message, status = 400, code = 'BUDGET_DISBURSEMENT_INVALID') =>
  Object.assign(Error(message), { status, code });

function text(value, max, required = false, errMsg = 'กรุณากรอกข้อมูลให้ครบถ้วน') {
  if (value != null && !['string', 'number'].includes(typeof value)) {
    throw bad('ชนิดข้อมูลข้อความไม่ถูกต้อง');
  }
  const s = String(value == null ? '' : value).trim();
  if (s.length > max) {
    throw bad(`ข้อมูลยาวเกิน ${max} ตัวอักษร`);
  }
  if (required && !s) {
    throw bad(errMsg);
  }
  return s;
}

function optionalPositiveInt(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw bad('รหัสอ้างอิงต้องเป็นจำนวนเต็มบวก');
  }
  return n;
}

function optionalQty(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 999999999 || Math.abs(n * 10000 - Math.round(n * 10000)) > 0.0001) {
    throw bad('จำนวนต้องเป็นตัวเลขไม่ติดลบ ไม่เกิน 4 ทศนิยม');
  }
  return Math.round(n * 10000) / 10000;
}

function positiveMoney(v) {
  const n = Number(v);
  if (
    v == null ||
    v === '' ||
    !Number.isFinite(n) ||
    n <= 0 ||
    n > 999999999999 ||
    Math.abs(n * 100 - Math.round(n * 100)) > 0.0001
  ) {
    throw bad('จำนวนเงินแต่ละรายการต้องมากกว่า 0 และไม่เกิน 2 ทศนิยม');
  }
  return Math.round(n * 100) / 100;
}

function optionalDate(v) {
  const s = text(v ?? '', 10, false);
  if (!s) return null;
  const dates = require('./so-pickup-policy');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || !dates.isValidDateString(s)) {
    throw bad('รูปแบบวันที่เอกสารต้องเป็น YYYY-MM-DD');
  }
  return s;
}

function validateDisbursementPayload(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw bad('รูปแบบข้อมูลตัดคุมงบไม่ถูกต้อง');
  }
  const disburseMonth = Number(input.disburseMonth);
  if (!Number.isInteger(disburseMonth) || disburseMonth < 1 || disburseMonth > 12) {
    throw bad('กรุณาเลือกเดือนที่ตัดงบ (1–12)');
  }
  const disburseDate = optionalDate(input.disburseDate);
  const pvNumber = text(input.pvNumber ?? '', 100, false);
  const scopeType = text(input.scopeType, 30, true, 'กรุณาระบุประเภทการตัดงบ').toUpperCase();
  if (!SCOPE_SET.has(scopeType)) {
    throw bad('ประเภทการตัดงบไม่ถูกต้อง');
  }
  const sectionKey = text(input.sectionKey ?? '', 60, false);
  const region = text(input.region ?? '', 100, ['PROMO_CUSTOMER', 'PROMO_BAG_ITEM'].includes(scopeType), 'กรุณาเลือกภาค / หน่วยงาน');
  const description = text(input.description, 300, true, 'กรุณาระบุรายละเอียดรายการ');
  const remark = text(input.remark ?? '', 500, false);

  if (!Array.isArray(input.items) || input.items.length < 1 || input.items.length > 200) {
    throw bad('ต้องระบุรายการตัดงบอย่างน้อย 1 รายการ (และไม่เกิน 200 รายการ)');
  }

  let totalSatang = 0;
  const items = input.items.map((raw, idx) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw bad(`รายการย่อยแถวที่ ${idx + 1} ไม่ถูกต้อง`);
    }
    const targetKey = text(raw.targetKey, 120, true, `กรุณาระบุเป้าหมายแถวที่ ${idx + 1}`);
    const targetLabel = text(raw.targetLabel, 200, true, `กรุณาระบุชื่อรายการแถวที่ ${idx + 1}`);
    const itemRegion = text(raw.region ?? region, 100, false);
    const custId = optionalPositiveInt(raw.custId);
    const custCode = text(raw.custCode ?? '', 50, false);
    const goodId = optionalPositiveInt(raw.goodId);
    const quantity = optionalQty(raw.quantity);
    const amount = positiveMoney(raw.amount);
    const note = text(raw.note ?? '', 300, false);
    totalSatang += Math.round(amount * 100);
    return {
      sortOrder: idx + 1,
      targetKey,
      targetLabel,
      region: itemRegion || null,
      custId,
      custCode: custCode || null,
      goodId,
      quantity,
      amount,
      note: note || null,
    };
  });

  if (totalSatang > 99999999999900) {
    throw bad('ยอดรวมเอกสารตัดงบเกินขอบเขตที่ระบบรองรับ');
  }

  return {
    disburseMonth,
    disburseDate,
    pvNumber: pvNumber || null,
    scopeType,
    sectionKey: sectionKey || null,
    region: region || null,
    description,
    remark: remark || null,
    totalAmount: Math.round(totalSatang) / 100,
    items,
  };
}

async function hasDisbursementTables(q) {
  const r = await q(
    `SELECT OBJECT_ID('wf.BudgetDisbursement', 'U') AS hdrOid, OBJECT_ID('wf.BudgetDisbursementItem', 'U') AS itemOid`
  );
  const row = r?.recordset?.[0];
  return Boolean(row?.hdrOid && row?.itemOid);
}

function assertCanRecordDisbursement(user) {
  const access = require('./secondary-budget-report-access');
  const identity = require('./business-identity');
  const allowed = (u) => access.hasPermission(u, 'budget.plan.create') || access.hasRole(u, 'ACCOUNTING');
  if (!allowed(user) || (user.isImpersonating && !allowed(identity.actorPerspective(user)))) {
    throw bad('ไม่มีสิทธิ์บันทึกหรือแก้ไขการตัดคุมงบ', 403, 'FORBIDDEN');
  }
  const ids = identity.businessIds(user);
  if (!ids.effective || !ids.actor) {
    throw bad('ยืนยันตัวตนผู้บันทึกไม่ได้', 401, 'UNAUTHORIZED');
  }
  return ids;
}

function mapDisbursementRows(headers = [], items = []) {
  const itemsByHdr = new Map();
  for (const it of items) {
    const hdrId = Number(it.DisbursementId);
    if (!itemsByHdr.has(hdrId)) itemsByHdr.set(hdrId, []);
    itemsByHdr.get(hdrId).push({
      itemId: Number(it.ItemId),
      disbursementId: hdrId,
      sortOrder: Number(it.SortOrder || 0),
      targetKey: String(it.TargetKey || ''),
      targetLabel: String(it.TargetLabel || ''),
      region: it.Region || '',
      custId: it.CustId == null ? null : Number(it.CustId),
      custCode: it.CustCode || '',
      goodId: it.GoodId == null ? null : Number(it.GoodId),
      quantity: it.Quantity == null ? null : Number(it.Quantity),
      amount: Number(it.Amount || 0),
      note: it.Note || '',
    });
  }
  return headers.map((h) => ({
    disbursementId: Number(h.DisbursementId),
    planId: Number(h.PlanId),
    disburseMonth: Number(h.DisburseMonth),
    disburseDate: h.DisburseDate || '',
    pvNumber: h.PvNumber || '',
    scopeType: String(h.ScopeType || ''),
    sectionKey: h.SectionKey || '',
    region: h.Region || '',
    description: String(h.Description || ''),
    remark: h.Remark || '',
    totalAmount: Number(h.TotalAmount || 0),
    createdBy: h.CreatedBy == null ? null : Number(h.CreatedBy),
    createdAt: h.CreatedAt || null,
    updatedAt: h.UpdatedAt || null,
    items: itemsByHdr.get(Number(h.DisbursementId)) || [],
  }));
}

async function loadSingleDisbursement(q, disbursementId) {
  const hdrRes = await q(
    `SELECT * FROM wf.BudgetDisbursement WHERE DisbursementId = @disbursementId`,
    { disbursementId: { type: sql.Int, value: disbursementId } }
  );
  const hdr = hdrRes?.recordset?.[0];
  if (!hdr) return null;
  const itemRes = await q(
    `SELECT * FROM wf.BudgetDisbursementItem WHERE DisbursementId = @disbursementId ORDER BY SortOrder ASC, ItemId ASC`,
    { disbursementId: { type: sql.Int, value: disbursementId } }
  );
  return mapDisbursementRows([hdr], itemRes?.recordset || [])[0];
}

async function listDisbursements(dbOrQueryFn, user, planId, filters = {}) {
  const q = typeof dbOrQueryFn === 'function' ? dbOrQueryFn : dbOrQueryFn.wfQuery;
  const budget = require('./promotion-budget');
  const id = Number(planId);
  const plan = await budget.load(q, id, false, false);
  if (!budget.canRead(user, plan)) {
    throw bad('ไม่มีสิทธิ์ดูข้อมูลแผนงบประมาณนี้', 403, 'FORBIDDEN');
  }
  const start = (await require('./global-data-window-store').readGlobalDataWindow()).businessDate;
  if (budget.year(plan.PeriodYear) < Number(start.slice(0, 4))) {
    throw bad('แผนอยู่ก่อนวันเริ่มข้อมูล', 404, 'BUDGET_NOT_FOUND');
  }
  if (!(await hasDisbursementTables(q))) {
    return { data: [], tableReady: false };
  }

  let where = 'PlanId = @planId AND IsVoided = 0';
  const inputs = { planId: { type: sql.Int, value: id } };

  if (filters.month != null && filters.month !== '') {
    const m = Number(filters.month);
    if (!Number.isInteger(m) || m < 1 || m > 12) throw bad('เดือนที่กรองไม่ถูกต้อง');
    where += ' AND DisburseMonth = @month';
    inputs.month = { type: sql.TinyInt, value: m };
  }
  if (filters.scopeType) {
    const sc = text(filters.scopeType, 30, true).toUpperCase();
    if (!SCOPE_SET.has(sc)) throw bad('ประเภทการตัดงบไม่ถูกต้อง');
    where += ' AND ScopeType = @scopeType';
    inputs.scopeType = { type: sql.VarChar(30), value: sc };
  }
  if (filters.region) {
    where += ' AND Region = @region';
    inputs.region = { type: sql.NVarChar(100), value: text(filters.region, 100, true) };
  }
  if (filters.pv) {
    const pv = text(filters.pv, 100, true);
    where += ' AND (PvNumber LIKE @pvSearch OR Description LIKE @pvSearch)';
    inputs.pvSearch = { type: sql.NVarChar(202), value: `%${pv}%` };
  }

  const [hdrRes, itemRes] = await Promise.all([
    q(
      `SELECT *
       FROM wf.BudgetDisbursement WITH (NOLOCK)
       WHERE ${where}
       ORDER BY DisburseMonth ASC, CASE WHEN DisburseDate IS NULL THEN 1 ELSE 0 END ASC, DisburseDate ASC, DisbursementId ASC`,
      inputs
    ),
    q(
      `SELECT i.*
       FROM wf.BudgetDisbursementItem i WITH (NOLOCK)
       INNER JOIN wf.BudgetDisbursement d WITH (NOLOCK) ON d.DisbursementId = i.DisbursementId
       WHERE d.PlanId = @planId AND d.IsVoided = 0
       ORDER BY i.DisbursementId ASC, i.SortOrder ASC, i.ItemId ASC`,
      { planId: { type: sql.Int, value: id } }
    ),
  ]);

  return {
    data: mapDisbursementRows(hdrRes?.recordset || [], itemRes?.recordset || []),
    tableReady: true,
  };
}

async function preparePlanWriteContext(db, tx, user, planId, expectedDatabase) {
  const budget = require('./promotion-budget');
  if (
    expectedDatabase != null &&
    String(expectedDatabase).toLowerCase() !==
      String(db.getDbName?.() || require('./active-database').primaryDatabase() || '').toLowerCase()
  ) {
    throw bad('ฐานข้อมูลเปลี่ยน กรุณาโหลดแผนใหม่', 409, 'BUDGET_DATABASE_CHANGED');
  }
  const q = budget.query(tx, db.sql);
  const ids = assertCanRecordDisbursement(user);
  if (ids.actor !== ids.effective) {
    const context = require('./request-context');
    if (
      context.currentActorId() !== ids.actor ||
      !(await context.hasColumn(db.wfQuery, 'wf.ChangeEvent', 'ActorUserId'))
    ) {
      throw bad('ไม่สามารถบันทึกตัวตนผู้ทำแทนได้', 503, 'ACTOR_UNAVAILABLE');
    }
  }
  const localScopes = [];
  for (const u of new Set([user, require('./business-identity').actorPerspective(user)])) {
    localScopes.push(await require('./visible-scope').getVisibleScope(u, q, { includePositions: true }));
  }
  const scopedUser = { ...user, budgetRecordScopes: [...(user.budgetRecordScopes || []), ...localScopes] };
  const plan = await budget.load(q, Number(planId), true, false);
  const { businessDate } = await require('./global-data-window-store').readGlobalDataWindow();
  if (budget.year(plan.PeriodYear) < Number(businessDate.slice(0, 4))) {
    throw bad('แผนอยู่ก่อนวันเริ่มข้อมูล', 404, 'BUDGET_NOT_FOUND');
  }
  if (!budget.canRead(scopedUser, plan)) {
    throw bad('ไม่มีสิทธิ์ในแผนงบประมาณนี้', 403, 'FORBIDDEN');
  }
  if (plan.Status === 'CLOSED' || plan.DeletedAt) {
    throw bad('แผนถูกปิดหรือลบแล้ว ไม่สามารถบันทึกตัดคุมงบได้', 409, 'BUDGET_CLOSED');
  }
  if (!(await hasDisbursementTables(q))) {
    throw bad('ตารางตัดคุมงบยังไม่ได้ติดตั้งในฐานข้อมูล (ต้องรัน Migration 297)', 503, 'MIGRATION_297_REQUIRED');
  }
  return { q, ids, plan };
}

async function insertItems(q, disbursementId, items) {
  for (const it of items) {
    await q(
      `INSERT INTO wf.BudgetDisbursementItem
         (DisbursementId, SortOrder, TargetKey, TargetLabel, Region, CustId, CustCode, GoodId, Quantity, Amount, Note)
       VALUES
         (@disbursementId, @sortOrder, @targetKey, @targetLabel, @region, @custId, @custCode, @goodId, @quantity, @amount, @note)`,
      {
        disbursementId: { type: sql.Int, value: disbursementId },
        sortOrder: { type: sql.Int, value: it.sortOrder },
        targetKey: { type: sql.NVarChar(120), value: it.targetKey },
        targetLabel: { type: sql.NVarChar(200), value: it.targetLabel },
        region: { type: sql.NVarChar(100), value: it.region },
        custId: { type: sql.Int, value: it.custId },
        custCode: { type: sql.NVarChar(50), value: it.custCode },
        goodId: { type: sql.Int, value: it.goodId },
        quantity: { type: sql.Decimal(18, 4), value: it.quantity },
        amount: { type: sql.Decimal(18, 2), value: it.amount },
        note: { type: sql.NVarChar(300), value: it.note },
      }
    );
  }
}

async function createDisbursement(db, user, planId, input = {}, ip) {
  assertCanRecordDisbursement(user);
  const v = validateDisbursementPayload(input);
  return db.wfTransaction(async (tx) => {
    const { q, ids, plan } = await preparePlanWriteContext(db, tx, user, planId, input.expectedDatabase);
    const ins = await q(
      `INSERT INTO wf.BudgetDisbursement
         (PlanId, DisburseMonth, DisburseDate, PvNumber, ScopeType, SectionKey, Region, Description, Remark, TotalAmount, IsVoided, CreatedBy, CreatedActorId, UpdatedBy)
       OUTPUT INSERTED.DisbursementId
       VALUES
         (@planId, @disburseMonth, @disburseDate, @pvNumber, @scopeType, @sectionKey, @region, @description, @remark, @totalAmount, 0, @uid, @actor, @uid)`,
      {
        planId: { type: sql.Int, value: plan.PlanId },
        disburseMonth: { type: sql.TinyInt, value: v.disburseMonth },
        disburseDate: { type: sql.VarChar(10), value: v.disburseDate },
        pvNumber: { type: sql.NVarChar(100), value: v.pvNumber },
        scopeType: { type: sql.VarChar(30), value: v.scopeType },
        sectionKey: { type: sql.VarChar(60), value: v.sectionKey },
        region: { type: sql.NVarChar(100), value: v.region },
        description: { type: sql.NVarChar(300), value: v.description },
        remark: { type: sql.NVarChar(500), value: v.remark },
        totalAmount: { type: sql.Decimal(18, 2), value: v.totalAmount },
        uid: { type: sql.Int, value: ids.effective },
        actor: { type: sql.Int, value: ids.actor },
      }
    );
    const disbursementId = Number(ins.recordset[0].DisbursementId);
    await insertItems(q, disbursementId, v.items);
    const after = await loadSingleDisbursement(q, disbursementId);
    await require('./policy-contract').logChangeEvent(tx, {
      entityType: 'PROMOTION_BUDGET',
      entityId: String(plan.PlanId),
      action: 'DISBURSEMENT_CREATE',
      beforeJson: null,
      afterJson: after,
      reasonCode: 'BUDGET_DISBURSEMENT_CREATE',
      reasonText: `${v.pvNumber ? v.pvNumber + ' · ' : ''}${v.description}`,
      userId: ids.effective,
      ipAddress: ip,
    });
    return after;
  }, { isolationLevel: db.sql.ISOLATION_LEVEL.SERIALIZABLE });
}

async function updateDisbursement(db, user, planId, disbursementId, input = {}, ip) {
  assertCanRecordDisbursement(user);
  const did = optionalPositiveInt(disbursementId);
  if (!did) throw bad('รหัสเอกสารตัดคุมงบไม่ถูกต้อง');
  const v = validateDisbursementPayload(input);
  return db.wfTransaction(async (tx) => {
    const { q, ids, plan } = await preparePlanWriteContext(db, tx, user, planId, input.expectedDatabase);
    const before = await loadSingleDisbursement(q, did);
    if (!before || Number(before.planId) !== Number(plan.PlanId)) {
      throw bad('ไม่พบรายการตัดคุมงบนี้ในแผน', 404, 'DISBURSEMENT_NOT_FOUND');
    }
    const hdrRow = (
      await q(`SELECT IsVoided FROM wf.BudgetDisbursement WHERE DisbursementId = @did`, {
        did: { type: sql.Int, value: did },
      })
    ).recordset?.[0];
    if (hdrRow?.IsVoided) {
      throw bad('รายการนี้ถูกยกเลิกแล้ว ไม่สามารถแก้ไขได้', 409, 'DISBURSEMENT_VOIDED');
    }
    await q(
      `UPDATE wf.BudgetDisbursement
       SET DisburseMonth = @disburseMonth,
           DisburseDate = @disburseDate,
           PvNumber = @pvNumber,
           ScopeType = @scopeType,
           SectionKey = @sectionKey,
           Region = @region,
           Description = @description,
           Remark = @remark,
           TotalAmount = @totalAmount,
           UpdatedBy = @uid,
           UpdatedAt = GETUTCDATE()
       WHERE DisbursementId = @did`,
      {
        did: { type: sql.Int, value: did },
        disburseMonth: { type: sql.TinyInt, value: v.disburseMonth },
        disburseDate: { type: sql.VarChar(10), value: v.disburseDate },
        pvNumber: { type: sql.NVarChar(100), value: v.pvNumber },
        scopeType: { type: sql.VarChar(30), value: v.scopeType },
        sectionKey: { type: sql.VarChar(60), value: v.sectionKey },
        region: { type: sql.NVarChar(100), value: v.region },
        description: { type: sql.NVarChar(300), value: v.description },
        remark: { type: sql.NVarChar(500), value: v.remark },
        totalAmount: { type: sql.Decimal(18, 2), value: v.totalAmount },
        uid: { type: sql.Int, value: ids.effective },
      }
    );
    await q(`DELETE FROM wf.BudgetDisbursementItem WHERE DisbursementId = @did`, {
      did: { type: sql.Int, value: did },
    });
    await insertItems(q, did, v.items);
    const after = await loadSingleDisbursement(q, did);
    await require('./policy-contract').logChangeEvent(tx, {
      entityType: 'PROMOTION_BUDGET',
      entityId: String(plan.PlanId),
      action: 'DISBURSEMENT_UPDATE',
      beforeJson: before,
      afterJson: after,
      reasonCode: 'BUDGET_DISBURSEMENT_UPDATE',
      reasonText: `${v.pvNumber ? v.pvNumber + ' · ' : ''}${v.description}`,
      userId: ids.effective,
      ipAddress: ip,
    });
    return after;
  }, { isolationLevel: db.sql.ISOLATION_LEVEL.SERIALIZABLE });
}

async function voidDisbursement(db, user, planId, disbursementId, input = {}, ip) {
  assertCanRecordDisbursement(user);
  const did = optionalPositiveInt(disbursementId);
  if (!did) throw bad('รหัสเอกสารตัดคุมงบไม่ถูกต้อง');
  const reasonText = text(input?.reason || 'ยกเลิกรายการตัดคุมงบ', 500, false) || 'ยกเลิกรายการตัดคุมงบ';
  return db.wfTransaction(async (tx) => {
    const { q, ids, plan } = await preparePlanWriteContext(db, tx, user, planId, input?.expectedDatabase);
    const before = await loadSingleDisbursement(q, did);
    if (!before || Number(before.planId) !== Number(plan.PlanId)) {
      throw bad('ไม่พบรายการตัดคุมงบนี้ในแผน', 404, 'DISBURSEMENT_NOT_FOUND');
    }
    const hdrRow = (
      await q(`SELECT IsVoided FROM wf.BudgetDisbursement WHERE DisbursementId = @did`, {
        did: { type: sql.Int, value: did },
      })
    ).recordset?.[0];
    if (hdrRow?.IsVoided) {
      throw bad('รายการนี้ถูกยกเลิกแล้ว', 409, 'DISBURSEMENT_VOIDED');
    }
    await q(
      `UPDATE wf.BudgetDisbursement
       SET IsVoided = 1,
           VoidedBy = @uid,
           VoidedAt = GETUTCDATE(),
           UpdatedBy = @uid,
           UpdatedAt = GETUTCDATE()
       WHERE DisbursementId = @did`,
      {
        did: { type: sql.Int, value: did },
        uid: { type: sql.Int, value: ids.effective },
      }
    );
    await require('./policy-contract').logChangeEvent(tx, {
      entityType: 'PROMOTION_BUDGET',
      entityId: String(plan.PlanId),
      action: 'DISBURSEMENT_VOID',
      beforeJson: before,
      afterJson: { ...before, isVoided: true },
      reasonCode: 'BUDGET_DISBURSEMENT_VOID',
      reasonText,
      userId: ids.effective,
      ipAddress: ip,
    });
    return { disbursementId: did, voided: true };
  }, { isolationLevel: db.sql.ISOLATION_LEVEL.SERIALIZABLE });
}

module.exports = {
  SCOPE_TYPES,
  PROMO_CATEGORY_KEYS,
  validateDisbursementPayload,
  hasDisbursementTables,
  listDisbursements,
  createDisbursement,
  updateDisbursement,
  voidDisbursement,
};
