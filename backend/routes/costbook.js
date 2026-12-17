'use strict';

/**
 * costbook.js — Costlist Management (wf.CostBook, wf.CostBookLine, wf.CostBookAudit)
 *
 * Strictly restricted by cost.view / cost.manage permissions.
 * Costlist serves as the confidential minimum price floor across all sales,
 * quotations, and special prices.
 */

const router = require('express').Router();
const { sql, wfQuery, wfTransaction } = require('../db');
const { requireAuth } = require('../middleware/auth');
const { getBangkokDateString } = require('../services/so-pickup-policy');
const { businessIds } = require('../services/business-identity');
const {
  getCostlistAllowedPositions,
  canAccessCostlistAcrossPerspectives,
} = require('../services/costlist-access');
const {
  resolveUserPricingAuthority,
  requirePricingMaker,
  requirePricingApprover,
} = require('../services/price-cost-governance');
const { randomUUID } = require('node:crypto');

router.use(requireAuth);

async function requireCostlistAccess(req, res, next) {
  try {
    // Fast-path: pure ADMIN across all perspectives always passes without extra DB lookup.
    if (canAccessCostlistAcrossPerspectives(req.user, [])) {
      return next();
    }
    const allowedPositions = await getCostlistAllowedPositions();
    if (canAccessCostlistAcrossPerspectives(req.user, allowedPositions)) {
      return next();
    }
    return res.status(403).json({
      code: 'FORBIDDEN_COST_VIEW',
      message: 'ไม่มีสิทธิ์เข้าถึงข้อมูล Costlist (จำกัดตามตำแหน่งในผังองค์กร)',
    });
  } catch (e) {
    console.error('[costbook/access]', e);
    return res.status(e.status || 503).json({
      code: e.code || 'COSTLIST_ACCESS_UNAVAILABLE',
      message: 'ไม่สามารถตรวจสอบสิทธิ์เข้าถึงข้อมูล Costlist ได้ชั่วคราว',
    });
  }
}

const requireCostView = requireCostlistAccess;
const requireCostManage = requireCostlistAccess;

async function hasCostSubmittedColumns(queryFn = wfQuery) {
  try {
    const r = await queryFn(`SELECT COL_LENGTH('wf.CostBook', 'SubmittedBy') AS HasSub`);
    return Boolean(r?.recordset?.[0]?.HasSub);
  } catch {
    return false;
  }
}

function assertCostBookEditable(book, authority) {
  if (!book) return { statusCode: 404, message: 'ไม่พบ Costlist' };
  if (book.Status === 'ARCHIVED') return { statusCode: 400, message: 'ไม่สามารถแก้ไข Costlist ที่เก็บเข้าคลังแล้ว' };
  if (book.Status === 'PENDING_APPROVAL') {
    return { statusCode: 409, message: 'Costlist นี้อยู่ระหว่างรออนุมัติ กรุณาดึงกลับเป็นฉบับร่างก่อนแก้ไข' };
  }
  if (book.Status === 'ACTIVE' && !authority?.canApprove) {
    return { statusCode: 403, message: 'Costlist ประกาศใช้งานแล้ว กรุณาสร้างรอบใหม่เป็นฉบับร่างเพื่อส่งขออนุมัติ' };
  }
  return null;
}

function markCurrentActiveCostBook(list, todayStr) {
  const active = list.filter(b => b.Status === 'ACTIVE');
  if (active.length === 0) return;
  const startOf = b => String(b.EffectiveFrom || `${b.EffectiveMonth}-01`).slice(0, 10);
  const endOf = b => String(b.EffectiveTo || b.EffectiveFrom || '9999-12-31').slice(0, 10);
  const exact = active.find(b => startOf(b) <= todayStr && endOf(b) >= todayStr);
  const latestStarted = active
    .filter(b => startOf(b) <= todayStr)
    .sort((a, b) => startOf(b).localeCompare(startOf(a)) || Number(b.Id) - Number(a.Id))[0];
  const chosen = exact || latestStarted || active[0];
  if (chosen) chosen.IsCurrentActive = true;
}

async function logAudit(queryFn, costBookId, action, fromStatus, toStatus, user, note, batchId = null) {
  const ids = businessIds(user);
  if (!ids.actor || !ids.effective) throw new Error('COSTBOOK_AUDIT_IDENTITY_REQUIRED');
  await queryFn(
    `INSERT INTO wf.CostBookAudit (CostBookId, Action, FromStatus, ToStatus, ByUser, Note)
     VALUES (@id, @a, @f, @t, @u, @n)`,
    {
      id: { type: sql.Int, value: costBookId },
      a: { type: sql.VarChar(40), value: action },
      f: { type: sql.VarChar(20), value: fromStatus || null },
      t: { type: sql.VarChar(20), value: toStatus || null },
      u: { type: sql.Int, value: ids.effective },
      n: { type: sql.NVarChar(500), value: note || null },
    }
  );
  // CostBookAudit stores only the effective user. Record the real actor as
  // well, in the same transaction; a missing audit schema or insert rolls
  // back the business change instead of losing accountability.
  await queryFn(`INSERT INTO wf.ChangeEvent
    (EntityType, EntityId, Action, BeforeJson, AfterJson, UserId, ActorUserId)
    VALUES ('COSTBOOK', @entityId, @action, @before, @after, @user, @actor)`, {
    entityId: { type: sql.VarChar(100), value: String(costBookId) },
    action: { type: sql.VarChar(30), value: String(action).slice(0, 30) },
    before: { type: sql.NVarChar(sql.MAX), value: JSON.stringify({ status: fromStatus || null }) },
    after: { type: sql.NVarChar(sql.MAX), value: JSON.stringify({ status: toStatus || null, auditBatchId: batchId }) },
    user: { type: sql.VarChar(50), value: String(ids.effective) },
    actor: { type: sql.VarChar(50), value: String(ids.actor) },
  });
}

// Cost values stay in CostBookAudit, which is only exposed through cost.view.
// A batch ID joins both snapshots to the normal actor/effective ChangeEvent.
async function snapshotPrices(queryFn, costBookId, user, batchId, phase, selector = {}) {
  const ids = businessIds(user);
  if (!ids.actor || !ids.effective) throw new Error('COSTBOOK_AUDIT_IDENTITY_REQUIRED');
  await queryFn(`INSERT INTO wf.CostBookAudit (CostBookId, Action, ByUser, Note)
    SELECT @book, @action, @user,
      N'batch=' + @batch + N';line=' + CONVERT(NVARCHAR(20), Id) + N';good=' + GoodId +
        N';price=' + COALESCE(CONVERT(NVARCHAR(40), CostPrice), N'NULL')
    FROM wf.CostBookLine WHERE CostBookId=@book
      AND (@line IS NULL OR Id=@line) AND (@good IS NULL OR GoodId=@good)`, {
    book: { type: sql.Int, value: costBookId },
    action: { type: sql.VarChar(40), value: phase === 'before' ? 'PRICE_BEFORE' : 'PRICE_AFTER' },
    user: { type: sql.Int, value: ids.effective },
    batch: { type: sql.NVarChar(36), value: batchId },
    line: { type: sql.Int, value: selector.lineId || null },
    good: { type: sql.NVarChar(20), value: selector.goodId || null },
  });
}

// GET /api/costbook — list CostBooks
router.get('/', requireCostView, async (_req, res) => {
  try {
    const subCols = await hasCostSubmittedColumns();
    const subSql = subCols ? ', c.SubmittedAt, su.DisplayName AS SubmittedByName' : '';
    const subJoin = subCols ? 'LEFT JOIN wf.AppUser su ON su.Id = c.SubmittedBy' : '';
    const r = await wfQuery(`
      SELECT c.Id, c.Name, c.EffectiveMonth,
             CONVERT(VARCHAR(10), c.EffectiveFrom, 23) AS EffectiveFrom,
             CONVERT(VARCHAR(10), c.EffectiveTo, 23) AS EffectiveTo,
             c.Status, c.Note, c.CreatedAt, c.ApprovedAt, c.ActivatedAt, c.UpdatedAt${subSql},
             cu.DisplayName AS CreatedByName,
             au.DisplayName AS ApprovedByName,
             act.DisplayName AS ActivatedByName,
             (SELECT COUNT(*) FROM wf.CostBookLine l WHERE l.CostBookId = c.Id) AS LineCount,
             (SELECT COUNT(*) FROM wf.CostBookLine l WHERE l.CostBookId = c.Id AND l.CostPrice IS NOT NULL AND l.CostPrice > 0) AS PricedCount
      FROM wf.CostBook c
      LEFT JOIN wf.AppUser cu ON cu.Id = c.CreatedBy
      LEFT JOIN wf.AppUser au ON au.Id = c.ApprovedBy
      LEFT JOIN wf.AppUser act ON act.Id = c.ActivatedBy
      ${subJoin}
      ORDER BY COALESCE(c.EffectiveFrom, CAST(c.EffectiveMonth + '-01' AS DATE)) DESC, c.Id DESC
    `);
    const list = (r.recordset || []).map(row => ({ ...row, IsCurrentActive: false }));
    markCurrentActiveCostBook(list, getBangkokDateString());
    res.json(list);
  } catch (e) {
    console.error('[costbook/list]', e);
    res.status(500).json({ message: e.message });
  }
});

// GET /api/costbook/active-map?asOfDate=YYYY-MM-DD — confidential active cost map (only cost.view/cost.manage)
router.get('/active-map', requireCostView, async (req, res) => {
  try {
    const targetDate = req.query.asOfDate ? String(req.query.asOfDate).slice(0, 10) : getBangkokDateString();
    const bookRes = await wfQuery(`
      SELECT TOP 1 Id, Name, EffectiveMonth,
             CONVERT(VARCHAR(10), EffectiveFrom, 23) AS EffectiveFrom,
             CONVERT(VARCHAR(10), EffectiveTo, 23) AS EffectiveTo
      FROM wf.CostBook WITH (NOLOCK)
      WHERE Status = 'ACTIVE'
        AND COALESCE(EffectiveFrom, CAST(EffectiveMonth + '-01' AS DATE)) <= @d
      ORDER BY
        CASE
          WHEN (EffectiveTo IS NULL OR EffectiveTo >= @d) THEN 0
          ELSE 1
        END,
        COALESCE(EffectiveFrom, CAST(EffectiveMonth + '-01' AS DATE)) DESC,
        Id DESC
    `, { d: { type: sql.Date, value: targetDate } });

    const book = bookRes.recordset?.[0] || null;
    if (!book) return res.json({ costBook: null, items: {} });

    const linesRes = await wfQuery(`
      SELECT GoodId, GoodCode, CostPrice
      FROM wf.CostBookLine WITH (NOLOCK)
      WHERE CostBookId = @id AND CostPrice IS NOT NULL AND CostPrice > 0
    `, { id: { type: sql.Int, value: book.Id } });

    const items = {};
    for (const l of linesRes.recordset || []) {
      items[String(l.GoodId)] = Number(l.CostPrice);
    }
    res.json({ costBook: book, items });
  } catch (e) {
    console.error('[costbook/active-map]', e);
    res.status(500).json({ message: e.message });
  }
});

// GET /api/costbook/:id — book details + lines + audit
router.get('/:id', requireCostView, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ message: 'Invalid id' });
    let window;
    try { window = await require('../services/global-data-window-store').readGlobalDataWindow(); }
    catch { return res.status(503).json({ code:'DATA_WINDOW_UNAVAILABLE', message:'ไม่สามารถตรวจวันเริ่มข้อมูลได้' }); }

    const subCols = await hasCostSubmittedColumns();
    const subSql = subCols ? ', cb.SubmittedBy, cb.SubmittedAt, su.DisplayName AS SubmittedByName' : '';
    const subJoin = subCols ? 'LEFT JOIN wf.AppUser su ON su.Id = cb.SubmittedBy' : '';
    const book = (await wfQuery(`
      SELECT cb.Id, cb.Name, cb.EffectiveMonth,
             CONVERT(VARCHAR(10), cb.EffectiveFrom, 23) AS EffectiveFrom,
             CONVERT(VARCHAR(10), cb.EffectiveTo, 23) AS EffectiveTo,
             cb.Status, cb.Note, cb.CreatedBy, cb.CreatedAt, cb.ApprovedBy, cb.ApprovedAt, cb.ActivatedBy, cb.ActivatedAt, cb.UpdatedAt${subSql},
             cu.DisplayName AS CreatedByName, au.DisplayName AS ApprovedByName, act.DisplayName AS ActivatedByName
      FROM wf.CostBook cb
      LEFT JOIN wf.AppUser cu ON cu.Id = cb.CreatedBy
      LEFT JOIN wf.AppUser au ON au.Id = cb.ApprovedBy
      LEFT JOIN wf.AppUser act ON act.Id = cb.ActivatedBy
      ${subJoin}
      WHERE cb.Id = @id
    `, { id: { type: sql.Int, value: id } })).recordset[0];
    if (!book) return res.status(404).json({ message: 'ไม่พบ Costlist' });

    const lines = (await wfQuery(`
      SELECT l.Id, l.CostBookId, l.GoodId,
             COALESCE(l.GoodCode, g.GoodCode) AS GoodCode,
             COALESCE(NULLIF(l.GoodName, ''), g.GoodName1) AS GoodName,
             COALESCE(l.GoodGroupId, g.GoodGroupID) AS GoodGroupId,
             COALESCE(l.GoodGroupName, gg.GoodGroupName) AS GoodGroupName,
             l.Unit, l.CostPrice, l.Note, l.UpdatedAt
      FROM wf.CostBookLine l
      LEFT JOIN dbo.EMGood g WITH (NOLOCK) ON CAST(g.GoodID AS NVARCHAR(20)) = l.GoodId
      LEFT JOIN dbo.EMGoodGroup gg WITH (NOLOCK) ON gg.GoodGroupID = g.GoodGroupID
      WHERE l.CostBookId = @id
      ORDER BY COALESCE(l.GoodGroupId, g.GoodGroupID, 9999), COALESCE(NULLIF(l.GoodName, ''), g.GoodName1, l.GoodId)
    `, { id: { type: sql.Int, value: id } })).recordset || [];

    const audit = (await wfQuery(`
      SELECT a.Action, a.FromStatus, a.ToStatus, u.DisplayName AS ByName, a.Note, a.At
      FROM wf.CostBookAudit a
      LEFT JOIN wf.AppUser u ON u.Id = a.ByUser
      WHERE a.CostBookId = @id AND a.At >= @globalStartUtc
      ORDER BY a.At DESC, a.Id DESC
    `, { id: { type: sql.Int, value: id }, globalStartUtc: { type: sql.DateTime2, value: window.utcInstant } })).recordset || [];

    res.json({ ...book, lines, audit });
  } catch (e) {
    console.error('[costbook/get]', e);
    res.status(500).json({ message: e.message });
  }
});

// POST /api/costbook — create new Costlist DRAFT (optionally seed from current active CostBook or active sellable goods)
router.post('/', requireCostManage, requirePricingMaker, async (req, res) => {
  try {
    const {
      name,
      effectiveMonth,
      effectiveFrom,
      effectiveTo,
      note,
      seedFromCurrent = true,
      seedAllGoods = false,
      seedFromBookId = null,
    } = req.body || {};

    if (!name || !String(name).trim()) {
      return res.status(400).json({ message: 'กรุณาระบุชื่อ Costlist' });
    }
    const cleanFrom = effectiveFrom ? String(effectiveFrom).slice(0, 10) : null;
    const cleanTo = effectiveTo ? String(effectiveTo).slice(0, 10) : null;
    if (cleanFrom && cleanTo && cleanFrom > cleanTo) {
      return res.status(400).json({ message: 'วันที่เริ่มต้นต้องไม่มากกว่าวันที่สิ้นสุด' });
    }
    const monthStr = effectiveMonth || (cleanFrom ? cleanFrom.slice(0, 7) : getBangkokDateString().slice(0, 7));

    const newId = await wfTransaction(async tx => {
      const tq = async (text, inputs = {}) => {
        const r = tx.request();
        for (const [k, { type, value }] of Object.entries(inputs)) r.input(k, type, value);
        return r.query(text);
      };

      const ins = await tq(`
        INSERT INTO wf.CostBook (Name, EffectiveMonth, EffectiveFrom, EffectiveTo, Note, CreatedBy)
        OUTPUT inserted.Id
        VALUES (@n, @m, @ef, @et, @note, @u)
      `, {
        n: { type: sql.NVarChar(120), value: String(name).trim() },
        m: { type: sql.Char(7), value: String(monthStr).slice(0, 7) },
        ef: { type: sql.Date, value: cleanFrom },
        et: { type: sql.Date, value: cleanTo },
        note: { type: sql.NVarChar(500), value: note || null },
        u: { type: sql.Int, value: businessIds(req.user).effective },
      });
      const id = ins.recordset[0].Id;

      let seededCount = 0;
      if (seedFromBookId) {
        const seedRes = await tq(`
          INSERT INTO wf.CostBookLine (CostBookId, GoodId, GoodCode, GoodName, GoodGroupId, GoodGroupName, Unit, CostPrice, Note)
          SELECT @newId, GoodId, GoodCode, GoodName, GoodGroupId, GoodGroupName, Unit, CostPrice, Note
          FROM wf.CostBookLine WHERE CostBookId = @srcId
        `, { newId: { type: sql.Int, value: id }, srcId: { type: sql.Int, value: Number(seedFromBookId) } });
        seededCount = Number(seedRes.rowsAffected?.[0] || 0);
      } else if (seedFromCurrent) {
        const cur = (await tq(`
          SELECT TOP 1 Id FROM wf.CostBook
          WHERE Id <> @id AND Status IN ('ACTIVE', 'APPROVED', 'ARCHIVED')
          ORDER BY CASE WHEN Status = 'ACTIVE' THEN 0 WHEN Status = 'APPROVED' THEN 1 ELSE 2 END, Id DESC
        `, { id: { type: sql.Int, value: id } })).recordset[0];
        if (cur) {
          const seedRes = await tq(`
            INSERT INTO wf.CostBookLine (CostBookId, GoodId, GoodCode, GoodName, GoodGroupId, GoodGroupName, Unit, CostPrice, Note)
            SELECT @newId, GoodId, GoodCode, GoodName, GoodGroupId, GoodGroupName, Unit, CostPrice, Note
            FROM wf.CostBookLine WHERE CostBookId = @srcId
          `, { newId: { type: sql.Int, value: id }, srcId: { type: sql.Int, value: cur.Id } });
          seededCount = Number(seedRes.rowsAffected?.[0] || 0);
        }
      }

      if (seededCount === 0 && seedAllGoods) {
        await tq(`
          INSERT INTO wf.CostBookLine (CostBookId, GoodId, GoodCode, GoodName, GoodGroupId, GoodGroupName, Unit, CostPrice)
          SELECT @newId,
                 CAST(g.GoodID AS NVARCHAR(20)),
                 g.GoodCode,
                 g.GoodName1,
                 g.GoodGroupID,
                 gg.GoodGroupName,
                 ISNULL(u.GoodUnitName, N'ตัน'),
                 NULL
          FROM dbo.EMGood g WITH (NOLOCK)
          LEFT JOIN dbo.EMGoodGroup gg WITH (NOLOCK) ON gg.GoodGroupID = g.GoodGroupID
          LEFT JOIN dbo.EMGoodUnit u WITH (NOLOCK) ON u.GoodUnitID = g.MainGoodUnitID
          WHERE g.GoodGroupID IN (1003, 1004)
            AND ISNULL(g.Inactive, 'A') = 'A'
        `, { newId: { type: sql.Int, value: id } });
      }

      await logAudit(tq, id, 'CREATE', null, 'DRAFT', req.user, note || name);
      return id;
    });

    res.json({ id: newId });
  } catch (e) {
    console.error('[costbook/create]', e);
    res.status(500).json({ message: e.message });
  }
});

// PUT /api/costbook/:id — update Costlist header (Name, EffectiveFrom, EffectiveTo, Note)
router.put('/:id', requireCostManage, requirePricingMaker, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const { name, effectiveFrom, effectiveTo, note } = req.body || {};
    const cleanFrom = effectiveFrom ? String(effectiveFrom).slice(0, 10) : null;
    const cleanTo = effectiveTo ? String(effectiveTo).slice(0, 10) : null;
    if (cleanFrom && cleanTo && cleanFrom > cleanTo) {
      return res.status(400).json({ message: 'วันที่เริ่มต้นต้องไม่มากกว่าวันที่สิ้นสุด' });
    }
    const result = await wfTransaction(async tx => {
      const tq = async (text, inputs = {}) => {
        const request = tx.request();
        for (const [key, { type, value }] of Object.entries(inputs)) request.input(key, type, value);
        return request.query(text);
      };
      const book = (await tq(`SELECT Id, Status, Name FROM wf.CostBook WITH (UPDLOCK, HOLDLOCK) WHERE Id = @id`,
        { id: { type: sql.Int, value: id } })).recordset[0];
      const errState = assertCostBookEditable(book, req.pricingAuthority);
      if (errState) return errState;
      const cleanName = name != null && String(name).trim() ? String(name).trim() : book.Name;
      await tq(`UPDATE wf.CostBook
        SET Name = @name, EffectiveMonth = COALESCE(@em, EffectiveMonth),
            EffectiveFrom = COALESCE(@ef, EffectiveFrom), EffectiveTo = COALESCE(@et, EffectiveTo),
            Note = @note, UpdatedAt = GETUTCDATE()
        WHERE Id = @id`, {
        id: { type: sql.Int, value: id },
        name: { type: sql.NVarChar(120), value: cleanName },
        em: { type: sql.Char(7), value: cleanFrom ? cleanFrom.slice(0, 7) : null },
        ef: { type: sql.Date, value: cleanFrom },
        et: { type: sql.Date, value: cleanTo },
        note: { type: sql.NVarChar(500), value: note ?? null },
      });
      await logAudit(tq, id, 'UPDATE_HEADER', book.Status, book.Status, req.user, `${cleanName} (${cleanFrom || '-'} ถึง ${cleanTo || '-'})`);
      return {};
    });
    if (result.statusCode) return res.status(result.statusCode).json({ message: result.message });
    res.json({ ok: true });
  } catch (e) {
    console.error('[costbook/update-header]', e);
    res.status(500).json({ message: e.message });
  }
});

// POST /api/costbook/:id/lines — bulk replace lines
router.post('/:id/lines', requireCostManage, requirePricingMaker, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const { lines } = req.body || {};
    if (!Array.isArray(lines)) return res.status(400).json({ message: 'ต้องระบุรายการสินค้า lines' });

    for (const l of lines) {
      if (!l.goodId) return res.status(400).json({ message: 'รหัสสินค้า (goodId) จำเป็นทุกรายการ' });
      if (l.costPrice !== null && l.costPrice !== undefined && l.costPrice !== '') {
        const p = Number(l.costPrice);
        if (!Number.isFinite(p) || p <= 0) {
          return res.status(400).json({ message: `ราคาทุนของ ${l.goodName || l.goodId} ต้องเป็นตัวเลขมากกว่า 0` });
        }
      }
    }

    const result = await wfTransaction(async tx => {
      const tq = async (text, inputs = {}) => {
        const r = tx.request();
        for (const [k, { type, value }] of Object.entries(inputs)) r.input(k, type, value);
        return r.query(text);
      };

      const book = (await tq(`SELECT Id, Status FROM wf.CostBook WITH (UPDLOCK, HOLDLOCK) WHERE Id = @id`, { id: { type: sql.Int, value: id } })).recordset[0];
      const errState = assertCostBookEditable(book, req.pricingAuthority);
      if (errState) return errState;

      const batchId = randomUUID();
      await snapshotPrices(tq, id, req.user, batchId, 'before');
      await tq(`DELETE FROM wf.CostBookLine WHERE CostBookId = @id`, { id: { type: sql.Int, value: id } });

      for (const l of lines) {
        const cp = (l.costPrice !== null && l.costPrice !== undefined && l.costPrice !== '') ? Number(l.costPrice) : null;
        await tq(`
          INSERT INTO wf.CostBookLine (CostBookId, GoodId, GoodCode, GoodName, GoodGroupId, GoodGroupName, Unit, CostPrice, Note)
          SELECT @cbId, @gid,
                 COALESCE(@gc, g.GoodCode),
                 COALESCE(NULLIF(@gn, ''), g.GoodName1),
                 COALESCE(@ggId, g.GoodGroupID),
                 COALESCE(@ggName, gg.GoodGroupName),
                 @u, @cp, @note
          FROM (SELECT 1 AS dummy) x
          LEFT JOIN dbo.EMGood g WITH (NOLOCK) ON CAST(g.GoodID AS NVARCHAR(20)) = @gid
          LEFT JOIN dbo.EMGoodGroup gg WITH (NOLOCK) ON gg.GoodGroupID = g.GoodGroupID
        `, {
          cbId: { type: sql.Int, value: id },
          gid: { type: sql.NVarChar(20), value: String(l.goodId) },
          gc: { type: sql.NVarChar(50), value: l.goodCode || null },
          gn: { type: sql.NVarChar(200), value: l.goodName || null },
          ggId: { type: sql.Int, value: l.goodGroupId != null ? Number(l.goodGroupId) : null },
          ggName: { type: sql.NVarChar(100), value: l.goodGroupName || null },
          u: { type: sql.NVarChar(30), value: l.unit || 'ตัน' },
          cp: { type: sql.Decimal(12, 2), value: cp },
          note: { type: sql.NVarChar(255), value: l.note || null },
        });
      }

      await tq(`UPDATE wf.CostBook SET UpdatedAt = GETUTCDATE() WHERE Id = @id`, { id: { type: sql.Int, value: id } });
      await snapshotPrices(tq, id, req.user, batchId, 'after');
      await logAudit(tq, id, 'EDIT_LINES', book.Status, book.Status, req.user, `${lines.length} รายการ`, batchId);
      return {};
    });
    if (result.statusCode) return res.status(result.statusCode).json({ message: result.message });

    res.json({ ok: true, count: lines.length });
  } catch (e) {
    console.error('[costbook/lines]', e);
    res.status(500).json({ message: e.message });
  }
});

// PATCH /api/costbook/:id/lines/:lineId — inline single-line cost update
router.patch('/:id/lines/:lineId', requireCostManage, requirePricingMaker, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const lineId = Number(req.params.lineId);
    const { costPrice, note } = req.body || {};

    const cp = (costPrice === null || costPrice === undefined || costPrice === '') ? null : Number(costPrice);
    if (cp !== null && (!Number.isFinite(cp) || cp <= 0)) {
      return res.status(400).json({ message: 'ราคาทุนต้องเป็นตัวเลขมากกว่า 0' });
    }

    const result = await wfTransaction(async tx => {
      const tq = async (text, inputs = {}) => {
        const r = tx.request();
        for (const [key, { type, value }] of Object.entries(inputs)) r.input(key, type, value);
        return r.query(text);
      };
      const book = (await tq(`SELECT Id, Status FROM wf.CostBook WITH (UPDLOCK, HOLDLOCK) WHERE Id = @id`, { id: { type: sql.Int, value: id } })).recordset[0];
      const errState = assertCostBookEditable(book, req.pricingAuthority);
      if (errState) return errState;
      const batchId = randomUUID();
      await snapshotPrices(tq, id, req.user, batchId, 'before', { lineId });
      const r = await tq(`
      UPDATE wf.CostBookLine
      SET CostPrice = @cp,
          Note = COALESCE(@note, Note),
          UpdatedAt = GETUTCDATE()
      WHERE Id = @lineId AND CostBookId = @cbId
    `, {
      cp: { type: sql.Decimal(12, 2), value: cp },
      note: { type: sql.NVarChar(255), value: note === undefined ? null : (note || null) },
      lineId: { type: sql.Int, value: lineId },
      cbId: { type: sql.Int, value: id },
    });
      if (!r.rowsAffected?.[0]) return { statusCode: 404, message: 'ไม่พบรายการสินค้านี้' };
      await snapshotPrices(tq, id, req.user, batchId, 'after', { lineId });
      await logAudit(tq, id, 'EDIT_LINE', book.Status, book.Status, req.user, `Line ${lineId} -> Cost ${cp ?? '-'}`, batchId);
      return {};
    });
    if (result.statusCode) return res.status(result.statusCode).json({ message: result.message });
    res.json({ ok: true, costPrice: cp });
  } catch (e) {
    console.error('[costbook/edit-line]', e);
    res.status(500).json({ message: e.message });
  }
});

// POST /api/costbook/:id/lines/item — upsert single formula line into Costlist
router.post('/:id/lines/item', requireCostManage, requirePricingMaker, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const { goodId, goodCode, goodName, unit = 'ตัน', costPrice, note } = req.body || {};
    if (!goodId) return res.status(400).json({ message: 'กรุณาเลือกสินค้า' });

    const cp = (costPrice === null || costPrice === undefined || costPrice === '') ? null : Number(costPrice);
    if (cp !== null && (!Number.isFinite(cp) || cp <= 0)) {
      return res.status(400).json({ message: 'ราคาทุนต้องมากกว่า 0' });
    }

    const result = await wfTransaction(async tx => {
      const tq = async (text, inputs = {}) => {
        const r = tx.request();
        for (const [key, { type, value }] of Object.entries(inputs)) r.input(key, type, value);
        return r.query(text);
      };
      const book = (await tq(`SELECT Id, Status FROM wf.CostBook WITH (UPDLOCK, HOLDLOCK) WHERE Id = @id`, { id: { type: sql.Int, value: id } })).recordset[0];
      const errState = assertCostBookEditable(book, req.pricingAuthority);
      if (errState) return errState;
      const batchId = randomUUID();
      await snapshotPrices(tq, id, req.user, batchId, 'before', { goodId: String(goodId) });
      const existing = (await tq(`SELECT Id FROM wf.CostBookLine WITH (UPDLOCK, HOLDLOCK) WHERE CostBookId = @cbId AND GoodId = @gid`, {
      cbId: { type: sql.Int, value: id },
      gid: { type: sql.NVarChar(20), value: String(goodId) },
    })).recordset[0];

    if (existing) {
      await tq(`
        UPDATE wf.CostBookLine
        SET CostPrice = @cp, Note = COALESCE(@note, Note), UpdatedAt = GETUTCDATE()
        WHERE Id = @lineId
      `, {
        cp: { type: sql.Decimal(12, 2), value: cp },
        note: { type: sql.NVarChar(255), value: note ?? null },
        lineId: { type: sql.Int, value: existing.Id },
      });
    } else {
      await tq(`
        INSERT INTO wf.CostBookLine (CostBookId, GoodId, GoodCode, GoodName, GoodGroupId, GoodGroupName, Unit, CostPrice, Note)
        SELECT @cbId, @gid,
               COALESCE(@gc, g.GoodCode),
               COALESCE(NULLIF(@gn, ''), g.GoodName1),
               g.GoodGroupID,
               gg.GoodGroupName,
               @u, @cp, @note
        FROM (SELECT 1 AS dummy) x
        LEFT JOIN dbo.EMGood g WITH (NOLOCK) ON CAST(g.GoodID AS NVARCHAR(20)) = @gid
        LEFT JOIN dbo.EMGoodGroup gg WITH (NOLOCK) ON gg.GoodGroupID = g.GoodGroupID
      `, {
        cbId: { type: sql.Int, value: id },
        gid: { type: sql.NVarChar(20), value: String(goodId) },
        gc: { type: sql.NVarChar(50), value: goodCode || null },
        gn: { type: sql.NVarChar(200), value: goodName || null },
        u: { type: sql.NVarChar(30), value: unit },
        cp: { type: sql.Decimal(12, 2), value: cp },
        note: { type: sql.NVarChar(255), value: note || null },
      });
    }

      await snapshotPrices(tq, id, req.user, batchId, 'after', { goodId: String(goodId) });
      await logAudit(tq, id, existing ? 'EDIT_LINE' : 'ADD_LINE', book.Status, book.Status, req.user, `${goodName || goodId}: ${cp ?? '-'}`, batchId);
      return {};
    });
    if (result.statusCode) return res.status(result.statusCode).json({ message: result.message });
    res.json({ ok: true });
  } catch (e) {
    console.error('[costbook/add-item]', e);
    res.status(500).json({ message: e.message });
  }
});

// POST /api/costbook/:id/submit — ส่งฉบับร่าง Costlist ขออนุมัติ (DRAFT -> PENDING_APPROVAL)
router.post('/:id/submit', requireCostManage, requirePricingMaker, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const result = await wfTransaction(async tx => {
      const tq = async (text, inputs = {}) => {
        const request = tx.request();
        for (const [key, { type, value }] of Object.entries(inputs)) request.input(key, type, value);
        return request.query(text);
      };
      const book = (await tq(`SELECT Id, Status, EffectiveMonth FROM wf.CostBook WITH (UPDLOCK, HOLDLOCK) WHERE Id = @id`,
        { id: { type: sql.Int, value: id } })).recordset[0];
      if (!book) return { statusCode: 404, message: 'ไม่พบ Costlist' };
      if (book.Status !== 'DRAFT') {
        return { statusCode: 409, message: `ต้องเป็นสถานะฉบับร่าง (DRAFT) ก่อนส่งขออนุมัติ (ปัจจุบัน: ${book.Status})` };
      }
      const lineCnt = (await tq(`SELECT COUNT(*) AS cnt FROM wf.CostBookLine WITH (UPDLOCK, HOLDLOCK) WHERE CostBookId = @id AND CostPrice IS NOT NULL AND CostPrice > 0`,
        { id: { type: sql.Int, value: id } })).recordset[0]?.cnt || 0;
      if (lineCnt === 0) return { statusCode: 400, message: 'ต้องกรอกราคาทุนอย่างน้อย 1 รายการก่อนส่งขออนุมัติ' };

      const subCols = await hasCostSubmittedColumns(tq);
      const subSql = subCols ? ', SubmittedBy = @uid, SubmittedAt = GETUTCDATE()' : '';
      await tq(`UPDATE wf.CostBook SET Status = 'PENDING_APPROVAL', UpdatedAt = GETUTCDATE() ${subSql} WHERE Id = @id`, {
        id: { type: sql.Int, value: id },
        uid: { type: sql.Int, value: businessIds(req.user).effective },
      });
      await logAudit(tq, id, 'SUBMIT', book.Status, 'PENDING_APPROVAL', req.user, req.body?.note || 'ส่งขออนุมัติประกาศใช้ Costlist');
      return {};
    });
    if (result.statusCode) return res.status(result.statusCode).json({ message: result.message });
    res.json({ ok: true, status: 'PENDING_APPROVAL' });
  } catch (e) {
    console.error('[costbook/submit]', e);
    res.status(500).json({ message: e.message });
  }
});

// POST /api/costbook/:id/reject — ส่งกลับแก้ไข / ดึงกลับเป็นฉบับร่าง (PENDING_APPROVAL -> DRAFT)
router.post('/:id/reject', requireCostManage, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const authority = await resolveUserPricingAuthority(req.user);
    if (!authority.canApprove && !authority.canMake) {
      return res.status(403).json({
        code: 'FORBIDDEN_PRICING_APPROVER',
        message: 'ไม่มีสิทธิ์ส่งกลับแก้ไขหรือดึงกลับฉบับร่าง Costlist',
      });
    }
    const actionLabel = authority.canApprove ? 'REJECT' : 'WITHDRAW';
    const noteText = req.body?.note ? String(req.body.note).trim() : (authority.canApprove ? 'ผู้อนุมัติส่งกลับแก้ไข' : 'ผู้จัดทำดึงกลับฉบับร่าง');

    const result = await wfTransaction(async tx => {
      const tq = async (text, inputs = {}) => {
        const request = tx.request();
        for (const [key, { type, value }] of Object.entries(inputs)) request.input(key, type, value);
        return request.query(text);
      };
      const book = (await tq(`SELECT Id, Status, EffectiveMonth FROM wf.CostBook WITH (UPDLOCK, HOLDLOCK) WHERE Id = @id`,
        { id: { type: sql.Int, value: id } })).recordset[0];
      if (!book) return { statusCode: 404, message: 'ไม่พบ Costlist' };
      if (book.Status !== 'PENDING_APPROVAL') {
        return { statusCode: 409, message: `ต้องเป็นสถานะรออนุมัติ (PENDING_APPROVAL) (ปัจจุบัน: ${book.Status})` };
      }
      await tq(`UPDATE wf.CostBook SET Status = 'DRAFT', UpdatedAt = GETUTCDATE() WHERE Id = @id`, {
        id: { type: sql.Int, value: id },
      });
      await logAudit(tq, id, actionLabel, book.Status, 'DRAFT', req.user, noteText);
      return {};
    });
    if (result.statusCode) return res.status(result.statusCode).json({ message: result.message });
    res.json({ ok: true, status: 'DRAFT' });
  } catch (e) {
    console.error('[costbook/reject]', e);
    res.status(500).json({ message: e.message });
  }
});

// Workflow: approve | activate | archive
for (const [action, baseFromStatuses, toStatus, col] of [
  ['approve', ['PENDING_APPROVAL', 'DRAFT'], 'APPROVED', 'ApprovedBy'],
  ['activate', ['PENDING_APPROVAL', 'APPROVED'], 'ACTIVE', 'ActivatedBy'],
  ['archive', ['ACTIVE', 'PENDING_APPROVAL', 'APPROVED', 'DRAFT'], 'ARCHIVED', null],
]) {
  router.post(`/:id/${action}`, requireCostManage, requirePricingApprover, async (req, res) => {
    try {
      const id = Number(req.params.id);
      const allowedFrom = (action === 'activate' && req.pricingAuthority?.isAdmin)
        ? [...baseFromStatuses, 'DRAFT']
        : baseFromStatuses;
      const result = await wfTransaction(async tx => {
        const tq = async (text, inputs = {}) => {
          const request = tx.request();
          for (const [key, { type, value }] of Object.entries(inputs)) request.input(key, type, value);
          return request.query(text);
        };
        const book = (await tq(`SELECT Id, Status, EffectiveMonth FROM wf.CostBook WITH (UPDLOCK, HOLDLOCK) WHERE Id = @id`,
          { id: { type: sql.Int, value: id } })).recordset[0];
        if (!book) return { statusCode: 404, message: 'ไม่พบ Costlist' };
        if (!allowedFrom.includes(book.Status)) {
          return { statusCode: 409, message: `ต้องเป็น ${allowedFrom.join(' หรือ ')} (ปัจจุบัน: ${book.Status})` };
        }
        if (toStatus === 'ACTIVE') {
          const lineCnt = (await tq(`SELECT COUNT(*) AS cnt FROM wf.CostBookLine WITH (UPDLOCK, HOLDLOCK) WHERE CostBookId = @id AND CostPrice IS NOT NULL AND CostPrice > 0`,
            { id: { type: sql.Int, value: id } })).recordset[0]?.cnt || 0;
          if (lineCnt === 0) return { statusCode: 400, message: 'ต้องกรอกราคาทุนอย่างน้อย 1 รายการก่อนเปิดใช้งาน' };
          const oldBooks = (await tq(`SELECT Id FROM wf.CostBook WITH (UPDLOCK, HOLDLOCK)
            WHERE Status = 'ACTIVE' AND Id <> @id
              AND (EffectiveMonth = @em
                OR EXISTS (
                  SELECT 1 FROM wf.CostBook cur WITH (NOLOCK)
                  WHERE cur.Id = @id AND cur.EffectiveFrom IS NOT NULL AND wf.CostBook.EffectiveFrom IS NOT NULL
                    AND wf.CostBook.EffectiveFrom <= COALESCE(cur.EffectiveTo, cur.EffectiveFrom)
                    AND COALESCE(wf.CostBook.EffectiveTo, wf.CostBook.EffectiveFrom) >= cur.EffectiveFrom
                ))`,
            {
              em: { type: sql.Char(7), value: book.EffectiveMonth },
              id: { type: sql.Int, value: id },
            })).recordset;
          for (const oldBook of oldBooks) {
            await tq(`UPDATE wf.CostBook SET Status = 'ARCHIVED', UpdatedAt = GETUTCDATE() WHERE Id = @oldId`,
              { oldId: { type: sql.Int, value: oldBook.Id } });
            await logAudit(tq, oldBook.Id, 'ARCHIVE', 'ACTIVE', 'ARCHIVED', req.user, 'Replaced by another active Costlist');
          }
        }
        const approveBackfill = toStatus === 'ACTIVE'
          ? ', ApprovedBy = COALESCE(ApprovedBy, @uid), ApprovedAt = COALESCE(ApprovedAt, GETUTCDATE())'
          : '';
        const setCol = col ? `, ${col} = @uid, ${col.replace('By', 'At')} = GETUTCDATE()${approveBackfill}` : '';
        await tq(`UPDATE wf.CostBook SET Status = @s, UpdatedAt = GETUTCDATE() ${setCol} WHERE Id = @id`, {
          s: { type: sql.VarChar(20), value: toStatus },
          uid: { type: sql.Int, value: businessIds(req.user).effective },
          id: { type: sql.Int, value: id },
        });
        await logAudit(tq, id, action.toUpperCase(), book.Status, toStatus, req.user, req.body?.note || null);
        return {};
      });
      if (result.statusCode) return res.status(result.statusCode).json({ message: result.message });
      res.json({ ok: true, status: toStatus });
    } catch (e) {
      console.error(`[costbook/${action}]`, e);
      res.status(500).json({ message: e.message });
    }
  });
}

module.exports = router;

