'use strict';

const { sql } = require('../db');
const { resolveUnitPrice, formatUnitPriceLabel } = require('./promotion-budget-document');

const TEMPLATE_TYPES = new Set(['BAG_SET', 'CUSTOMER_SET']);
const bad = (message, status = 400, code = 'BUDGET_TEMPLATE_INVALID') =>
  Object.assign(Error(message), { status, code });

function text(value, max, required = false) {
  if (value != null && !['string', 'number'].includes(typeof value)) {
    throw bad('รูปแบบข้อความเทมเพลทไม่ถูกต้อง');
  }
  const s = String(value == null ? '' : value).trim();
  if (s.length > max || (required && !s)) {
    throw bad(required ? 'กรุณากรอกข้อมูลที่จำเป็นให้ครบ' : 'ข้อความยาวเกินกำหนด');
  }
  return s;
}

function optionalPositiveInt(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n <= 0) throw bad('รหัสอ้างอิงในเทมเพลทไม่ถูกต้อง');
  return n;
}

function money(v) {
  if (v == null || v === '') return 0;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 999999999999 || Math.abs(n * 100 - Math.round(n * 100)) > 0.0001) {
    throw bad('ยอดงบเริ่มต้นในเทมเพลทต้องเป็นจำนวนเงินไม่ติดลบ');
  }
  return Math.round(n * 100) / 100;
}

function validateTemplatePayload(input = {}) {
  const templateType = text(input.templateType, 20, true).toUpperCase();
  if (!TEMPLATE_TYPES.has(templateType)) {
    throw bad('ประเภทเทมเพลทต้องเป็น BAG_SET หรือ CUSTOMER_SET');
  }
  const name = text(input.name, 200, true);
  const region = text(input.region ?? '', 100);
  const note = text(input.note ?? '', 500);
  const sortOrder = input.sortOrder == null || input.sortOrder === '' ? 0 : Number(input.sortOrder);
  if (!Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > 999999) {
    throw bad('ลำดับการแสดงเทมเพลทไม่ถูกต้อง');
  }

  const rawItems = Array.isArray(input.items) ? input.items : [];
  if (templateType === 'BAG_SET') {
    if (rawItems.length > 200) throw bad('รายการกระเป๋าในเทมเพลทได้ไม่เกิน 200 รายการ');
    const items = rawItems.map((it, idx) => {
      if (!it || typeof it !== 'object' || Array.isArray(it)) {
        throw bad(`รายการกระเป๋าแถวที่ ${idx + 1} ไม่ถูกต้อง`);
      }
      return {
        goodId: optionalPositiveInt(it.goodId),
        goodCode: text(it.goodCode ?? '', 50),
        brand: text(it.brand ?? '', 100),
        label: text(it.label, 200, true),
        isCustom: Boolean(it.isCustom),
      };
    });
    const rawMeta = input.meta && typeof input.meta === 'object' && !Array.isArray(input.meta) ? input.meta : {};
    let bagUnitPrice;
    try {
      bagUnitPrice = resolveUnitPrice(rawMeta.bagUnitPrice, rawMeta.bagUnitPriceLabel, 11, 'ราคาต่อหน่วยกระเป๋าในเทมเพลท');
    } catch (e) {
      throw bad(e.message);
    }
    const meta = {
      bagSectionSubtitle: text(rawMeta.bagSectionSubtitle ?? 'ขนาด 12x3x17', 100),
      bagUnitPrice,
      bagUnitPriceLabel: formatUnitPriceLabel(bagUnitPrice, 'ใบ'),
    };
    return {
      templateType,
      name,
      region,
      note,
      sortOrder,
      payloadObj: { version: 1, meta, items },
      items,
      meta,
    };
  }

  if (rawItems.length > 500) throw bad('รายการลูกค้าในเทมเพลทได้ไม่เกิน 500 รายการ');
  const items = rawItems.map((it, idx) => {
    if (!it || typeof it !== 'object' || Array.isArray(it)) {
      throw bad(`รายการลูกค้าแถวที่ ${idx + 1} ไม่ถูกต้อง`);
    }
    return {
      custId: optionalPositiveInt(it.custId),
      custCode: text(it.custCode ?? '', 50),
      custName: text(it.custName, 200, true),
      region: text(it.region ?? '', 100),
      defaultAmount: money(it.defaultAmount),
    };
  });
  return {
    templateType,
    name,
    region,
    note,
    sortOrder,
    payloadObj: { version: 1, items },
    items,
    meta: undefined,
  };
}

function mapTemplateRow(row) {
  let parsed = { items: [], meta: undefined };
  try {
    const raw = JSON.parse(String(row.ItemsJson || '{}'));
    if (Array.isArray(raw)) {
      parsed = { items: raw, meta: undefined };
    } else if (raw && typeof raw === 'object') {
      parsed = {
        items: Array.isArray(raw.items) ? raw.items : [],
        meta: raw.meta && typeof raw.meta === 'object' ? raw.meta : undefined,
      };
    }
  } catch {
    parsed = { items: [], meta: undefined };
  }
  let meta = parsed.meta;
  if (row.TemplateType === 'BAG_SET' && meta) {
    let bagUnitPrice = 11;
    try {
      bagUnitPrice = resolveUnitPrice(meta.bagUnitPrice, meta.bagUnitPriceLabel, 11, 'ราคาต่อหน่วยกระเป๋าในเทมเพลท');
    } catch {
      bagUnitPrice = 11;
    }
    meta = {
      ...meta,
      bagUnitPrice,
      bagUnitPriceLabel: formatUnitPriceLabel(bagUnitPrice, 'ใบ'),
    };
  }
  return {
    templateId: Number(row.TemplateId),
    templateType: row.TemplateType,
    name: row.Name,
    region: row.Region || '',
    note: row.Note || '',
    sortOrder: Number(row.SortOrder || 0),
    items: parsed.items,
    ...(meta ? { meta } : {}),
    updatedAt: row.UpdatedAt || row.CreatedAt || null,
  };
}

async function hasTemplateTable(q) {
  const r = await q(`SELECT OBJECT_ID('wf.BudgetPromoTemplate', 'U') AS oid`);
  return Boolean(r?.recordset?.[0]?.oid);
}

function assertTemplateCreatorPermission(user) {
  const { hasPermission } = require('./secondary-budget-report-access');
  const perspective = require('./business-identity').actorPerspective;
  if (!hasPermission(user, 'budget.plan.create') || (user.isImpersonating && !hasPermission(perspective(user), 'budget.plan.create'))) {
    throw bad('ไม่มีสิทธิ์จัดการเทมเพลทงบส่งเสริมการขาย', 403, 'FORBIDDEN');
  }
  const ids = require('./business-identity').businessIds(user);
  if (!ids.effective || !ids.actor) throw bad('ยืนยันตัวตนผู้บันทึกไม่ได้', 401, 'UNAUTHORIZED');
  return ids;
}

async function listTemplates(queryFn, rawType) {
  const type = rawType ? text(rawType, 20, true).toUpperCase() : '';
  if (type && !TEMPLATE_TYPES.has(type)) {
    throw bad('ประเภทเทมเพลทต้องเป็น BAG_SET หรือ CUSTOMER_SET');
  }
  const present = await hasTemplateTable(queryFn);
  if (!present) {
    return { data: [], tableReady: false };
  }
  const res = await queryFn(
    `SELECT TemplateId, TemplateType, Name, Region, ItemsJson, Note, SortOrder, CreatedAt, UpdatedAt
     FROM wf.BudgetPromoTemplate WITH (NOLOCK)
     WHERE IsActive = 1 AND (@type = '' OR TemplateType = @type)
     ORDER BY SortOrder ASC, UpdatedAt DESC, TemplateId DESC`,
    { type: { type: sql.VarChar(20), value: type } }
  );
  return {
    data: (res.recordset || []).map(mapTemplateRow),
    tableReady: true,
  };
}

async function createTemplate(db, user, input, ip) {
  const ids = assertTemplateCreatorPermission(user);
  const v = validateTemplatePayload(input);
  const jsonStr = JSON.stringify(v.payloadObj);
  if (Buffer.byteLength(jsonStr, 'utf8') > 300000) throw bad('ข้อมูลเทมเพลทมีขนาดใหญ่เกินกำหนด');

  return db.wfTransaction(async tx => {
    const q = (s, values = {}) => {
      const r = tx.request();
      for (const [k, p] of Object.entries(values)) r.input(k, p.type, p.value);
      return r.query(s);
    };
    if (!(await hasTemplateTable(q))) {
      throw bad('ตารางเทมเพลทยังไม่ได้ติดตั้งในฐานข้อมูล (ต้องรัน Migration 296)', 503, 'MIGRATION_296_REQUIRED');
    }
    const ins = await q(
      `INSERT INTO wf.BudgetPromoTemplate (TemplateType, Name, Region, ItemsJson, Note, SortOrder, IsActive, CreatedBy, UpdatedBy)
       OUTPUT INSERTED.*
       VALUES (@type, @name, @region, @itemsJson, @note, @sortOrder, 1, @uid, @uid)`,
      {
        type: { type: sql.VarChar(20), value: v.templateType },
        name: { type: sql.NVarChar(200), value: v.name },
        region: { type: sql.NVarChar(100), value: v.region || null },
        itemsJson: { type: sql.NVarChar(sql.MAX), value: jsonStr },
        note: { type: sql.NVarChar(500), value: v.note || null },
        sortOrder: { type: sql.Int, value: v.sortOrder },
        uid: { type: sql.Int, value: ids.effective },
      }
    );
    const created = mapTemplateRow(ins.recordset[0]);
    try {
      await require('./policy-contract').logChangeEvent(tx, {
        entityType: 'BUDGET_PROMO_TEMPLATE',
        entityId: String(created.templateId),
        action: 'CREATE',
        afterJson: created,
        reasonCode: 'BUDGET_TEMPLATE_CREATE',
        reasonText: v.name,
        userId: ids.effective,
        ipAddress: ip,
      });
    } catch {
      /* audit best-effort inside tx if schema differs */
    }
    return created;
  }, { isolationLevel: sql.ISOLATION_LEVEL.SERIALIZABLE });
}

async function updateTemplate(db, user, templateId, input, ip) {
  const ids = assertTemplateCreatorPermission(user);
  const tid = Number(templateId);
  if (!Number.isSafeInteger(tid) || tid <= 0) throw bad('รหัสเทมเพลทไม่ถูกต้อง');
  const v = validateTemplatePayload(input);
  const jsonStr = JSON.stringify(v.payloadObj);
  if (Buffer.byteLength(jsonStr, 'utf8') > 300000) throw bad('ข้อมูลเทมเพลทมีขนาดใหญ่เกินกำหนด');

  return db.wfTransaction(async tx => {
    const q = (s, values = {}) => {
      const r = tx.request();
      for (const [k, p] of Object.entries(values)) r.input(k, p.type, p.value);
      return r.query(s);
    };
    if (!(await hasTemplateTable(q))) {
      throw bad('ตารางเทมเพลทยังไม่ได้ติดตั้งในฐานข้อมูล (ต้องรัน Migration 296)', 503, 'MIGRATION_296_REQUIRED');
    }
    const existing = (await q(
      `SELECT TOP 1 * FROM wf.BudgetPromoTemplate WITH (UPDLOCK, HOLDLOCK) WHERE TemplateId = @id AND IsActive = 1`,
      { id: { type: sql.Int, value: tid } }
    )).recordset?.[0];
    if (!existing) throw bad('ไม่พบเทมเพลทนี้', 404, 'NOT_FOUND');

    const up = await q(
      `UPDATE wf.BudgetPromoTemplate
       SET Name = @name,
           Region = @region,
           ItemsJson = @itemsJson,
           Note = @note,
           SortOrder = @sortOrder,
           UpdatedBy = @uid,
           UpdatedAt = GETUTCDATE()
       OUTPUT INSERTED.*
       WHERE TemplateId = @id AND IsActive = 1`,
      {
        id: { type: sql.Int, value: tid },
        name: { type: sql.NVarChar(200), value: v.name },
        region: { type: sql.NVarChar(100), value: v.region || null },
        itemsJson: { type: sql.NVarChar(sql.MAX), value: jsonStr },
        note: { type: sql.NVarChar(500), value: v.note || null },
        sortOrder: { type: sql.Int, value: v.sortOrder },
        uid: { type: sql.Int, value: ids.effective },
      }
    );
    const updated = mapTemplateRow(up.recordset[0]);
    try {
      await require('./policy-contract').logChangeEvent(tx, {
        entityType: 'BUDGET_PROMO_TEMPLATE',
        entityId: String(tid),
        action: 'UPDATE',
        beforeJson: mapTemplateRow(existing),
        afterJson: updated,
        reasonCode: 'BUDGET_TEMPLATE_UPDATE',
        reasonText: v.name,
        userId: ids.effective,
        ipAddress: ip,
      });
    } catch {
      /* ignore */
    }
    return updated;
  }, { isolationLevel: sql.ISOLATION_LEVEL.SERIALIZABLE });
}

async function deleteTemplate(db, user, templateId, ip) {
  const ids = assertTemplateCreatorPermission(user);
  const tid = Number(templateId);
  if (!Number.isSafeInteger(tid) || tid <= 0) throw bad('รหัสเทมเพลทไม่ถูกต้อง');

  return db.wfTransaction(async tx => {
    const q = (s, values = {}) => {
      const r = tx.request();
      for (const [k, p] of Object.entries(values)) r.input(k, p.type, p.value);
      return r.query(s);
    };
    if (!(await hasTemplateTable(q))) {
      throw bad('ตารางเทมเพลทยังไม่ได้ติดตั้งในฐานข้อมูล (ต้องรัน Migration 296)', 503, 'MIGRATION_296_REQUIRED');
    }
    const existing = (await q(
      `SELECT TOP 1 * FROM wf.BudgetPromoTemplate WITH (UPDLOCK, HOLDLOCK) WHERE TemplateId = @id AND IsActive = 1`,
      { id: { type: sql.Int, value: tid } }
    )).recordset?.[0];
    if (!existing) throw bad('ไม่พบเทมเพลทนี้', 404, 'NOT_FOUND');

    await q(
      `UPDATE wf.BudgetPromoTemplate SET IsActive = 0, UpdatedBy = @uid, UpdatedAt = GETUTCDATE() WHERE TemplateId = @id`,
      { id: { type: sql.Int, value: tid }, uid: { type: sql.Int, value: ids.effective } }
    );
    try {
      await require('./policy-contract').logChangeEvent(tx, {
        entityType: 'BUDGET_PROMO_TEMPLATE',
        entityId: String(tid),
        action: 'DELETE',
        beforeJson: mapTemplateRow(existing),
        reasonCode: 'BUDGET_TEMPLATE_DELETE',
        reasonText: existing.Name,
        userId: ids.effective,
        ipAddress: ip,
      });
    } catch {
      /* ignore */
    }
    return { ok: true, templateId: tid };
  }, { isolationLevel: sql.ISOLATION_LEVEL.SERIALIZABLE });
}

module.exports = {
  validateTemplatePayload,
  listTemplates,
  createTemplate,
  updateTemplate,
  deleteTemplate,
};
