/**
 * giveaway.js — ของแถม (qty model จาก xls)
 * งบ = จำนวนชิ้น ต่อ ภาค(พนักงาน) × ตรา × รายการ · คงเหลือ = งบ − เบิก
 * ⚠ เขียนเฉพาะ schema wf · อ่าน dbo.EMEmp (read-only)
 */
const router = require('express').Router();
const { sql, query, wfQuery, wfTransaction } = require('../db');
const { requireAuth, requireRole, requireCapability } = require('../middleware/auth');
const { logChangeEvent } = require('../services/policy-contract');
const { businessIds, actorPerspective } = require('../services/business-identity');
const { hasColumn, currentActorId } = require('../services/request-context');
const { matchGiveawayItem } = require('../services/giveaway-matcher');
const { activeAppUserSql, activeGoodSql } = require('../services/active-master-filters');
const { createHash } = require('crypto');

// Optimistic concurrency complements SQL locks: the lock alone cannot tell
// whether an administrator is submitting a form opened before another edit.
function budgetEditToken(row) {
  if (!/^[0-9A-F]{16}$/i.test(String(row.EditVersion || ''))) throw new Error('GIVEAWAY_BUDGET_REVISION_UNAVAILABLE');
  const fields = ['Id', 'EditVersion', 'Region', 'RegionCode', 'PeriodYear', 'SalesUserId', 'EmpId', 'EmpCode', 'Brand', 'ItemName', 'GoodId', 'GoodCode', 'GoodName', 'BudgetQty', 'WithdrawnQty'];
  return createHash('sha256').update(JSON.stringify(fields.map(k => row[k] == null ? null : String(row[k])))).digest('hex');
}
function requireBudgetEditToken(row, token) {
  if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token))
    throw Object.assign(new Error('กรุณาโหลดรายการงบล่าสุดก่อนบันทึก'), { status: 428, code: 'GIVEAWAY_BUDGET_REVISION_REQUIRED' });
  if (budgetEditToken(row) !== token)
    throw Object.assign(new Error('รายการงบหรือยอดเบิกเปลี่ยนแล้ว กรุณาโหลดข้อมูลล่าสุดและตรวจสอบก่อนบันทึก'), { status: 409, code: 'GIVEAWAY_BUDGET_STALE' });
}

const budgetKey = (region, year, brand, item, goodId = null, salesUserId = null) =>
  `${region}|${year}|${brand}|${item}${goodId ? `|G:${goodId}` : ''}${salesUserId ? `|U:${salesUserId}` : ''}`;

async function requireBudgetAuditIdentity(user) {
  const ids = businessIds(user);
  if (!ids.actor || !ids.effective) throw new Error('BUDGET_AUDIT_IDENTITY_REQUIRED');
  if (ids.actor !== ids.effective && (currentActorId() !== ids.actor || !await hasColumn(wfQuery, 'wf.ChangeEvent', 'ActorUserId')))
    throw Object.assign(new Error('BUDGET_ACTOR_AUDIT_UNAVAILABLE'), { status: 503 });
}

async function budgetTxQuery(tx, text, inputs = {}) {
  const request = tx.request();
  for (const [key, input] of Object.entries(require('../services/rebate-sql').normalizeInputs(sql,inputs))) request.input(key, input.type, input.value);
  return request.query(text);
}

const budgetConflict = () => Object.assign(new Error('รายการงบเปลี่ยนหรือถูกลบ กรุณาโหลดใหม่'), { status: 409 });

// R12 O-4: SALES/MANAGER see their own + team records and regions
const { getVisibleScope, scopeFilter, inScope, canViewSalesUser } = require('../services/visible-scope');

const POSITION_REGION_MAP = {
  'SALE-NORTH':   { code: '04', name: 'ภาคเหนือ' },
  'SALE-CENTRAL': { code: '02', name: 'ภาคกลาง-ตะวันตก' },
  'SALE-EAST':    { code: '06', name: 'ภาคตะวันออก' },
  'SALE-SOUTH':   { code: '05', name: 'ภาคใต้' },
  'SALE-ISAN-U':  { code: '10', name: 'ภาคอีสานบน' },
  'SALE-ISAN-M':  { code: '11', name: 'ภาคอีสานกลาง' },
  'SALE-ISAN-L':  { code: '12', name: 'ภาคอีสานล่าง' },
  'SALE-PTHEP':   { code: '13', name: 'ภาคปุ๋ยเทพ 1' },
  'PTHEP-HEAD':   { code: '13', name: 'ภาคปุ๋ยเทพ 1' },
  'SALE-GOV':     { code: '15', name: 'โรงงานและหน่วยงานราชการ' },
  'DIR-SALE-GOV': { code: '15', name: 'โรงงานและหน่วยงานราชการ' },
  'COUNTER-SALE': { code: '16', name: 'เคาน์เตอร์เซลล์' },
  'COUNTER-HEAD': { code: '16', name: 'เคาน์เตอร์เซลล์' },
  'PROMO-STAFF':  { code: '13', name: 'ภาคปุ๋ยเทพ 1' },
  'PROMO-ISAN-1': { code: '13', name: 'ภาคปุ๋ยเทพ 1' },
};

const REGION_NAME_ALIAS_TO_CODE = {
  'กรุงเทพและปริมณฑล': '01',
  'ภาคกลาง': '02',
  'ภาคกลาง-ตะวันตก': '02',
  'ภาคตะวันออกเฉียงเหนือ': '03',
  'ภาคเหนือ': '04',
  'ภาคใต้': '05',
  'ภาคตะวันออก': '06',
  'ภาคอีสานบน': '10',
  'ภาคอีสานกลาง': '11',
  'ภาคอีสานล่าง': '12',
  'ภาคปุ๋ยเทพ 1': '13',
  'ภาคปุ๋ยเทพ 2': '14',
  'โรงงานและหน่วยงานราชการ': '15',
  'เคาน์เตอร์เซลล์': '16',
  'ไม่ระบุ': '99',
};

function inferRegionCode(regionName) {
  const key = String(regionName || '').trim();
  return REGION_NAME_ALIAS_TO_CODE[key] || null;
}

function getRegionAliases(regionName) {
  const key = String(regionName || '').trim();
  if (!key) return [];
  const code = inferRegionCode(key);
  if (!code) return [key];
  const matches = Object.entries(REGION_NAME_ALIAS_TO_CODE)
    .filter(([, c]) => c === code)
    .map(([name]) => name);
  return matches.includes(key) ? matches : [key, ...matches];
}

async function hasExtendedBudgetSchema() {
  try {
    const r = await wfQuery(`SELECT COL_LENGTH('wf.GiveawayBudget', 'GoodId') AS Len`);
    return Boolean(r?.recordset?.[0]?.Len);
  } catch {
    return false;
  }
}

async function resolveMasterGood(goodId) {
  if (!goodId) return null;
  try {
    const r = await query(`
      SELECT TOP 1 g.GoodID, g.GoodCode, g.GoodName1 AS GoodName,
             CASE
               WHEN g.GoodName1 LIKE N'%ตรารถเกษตร%' OR g.GoodName1 LIKE N'%รถเกษตร%' THEN N'รถเกษตร'
               WHEN g.GoodName1 LIKE N'%ตราปุ๋ยเทพ%' OR g.GoodName1 LIKE N'%ปุ๋ยเทพ%' THEN N'ปุ๋ยเทพ'
               ELSE N'ทั่วไป'
             END AS NormalizedBrand
      FROM dbo.EMGood g WITH (NOLOCK)
      WHERE g.GoodID = @gid
    `, { gid: { type: sql.VarChar(50), value: String(goodId) } });
    const row = Array.isArray(r) ? r[0] : r?.recordset?.[0];
    if (!row) return null;
    const matched = matchGiveawayItem({ goodId: row.GoodID, goodName: row.GoodName, brand: row.NormalizedBrand });
    return {
      GoodID: String(row.GoodID),
      GoodCode: row.GoodCode || null,
      GoodName: row.GoodName || null,
      Brand: matched.brand || row.NormalizedBrand || 'ทั่วไป',
      ItemName: matched.itemName || row.GoodName,
    };
  } catch {
    return null;
  }
}

async function loadOrgRoster(scope) {
  let saleRegions = [];
  let orgStaff = [];
  try {
    const srRes = await wfQuery(`
      SELECT RegionCode, RegionName, Description, IsActive
      FROM wf.SaleRegion WITH (NOLOCK)
      WHERE ISNULL(IsActive, 1) = 1
      ORDER BY RegionCode ASC
    `);
    saleRegions = srRes?.recordset || [];
  } catch {
    saleRegions = [];
  }

  try {
    const sf = scopeFilter(scope, { userCol: 'u.Id', prefix: 'orgu' });
    const staffRes = await wfQuery(`
      SELECT u.Id AS UserId, u.Username, u.DisplayName, u.Role, u.EmpId,
             e.EmpCode, e.EmpName,
             u.PositionCode, p.PositionName, p.OrgUnit, p.Tier,
             ua.RegionCode AS AssignedRegionCode,
             sr.RegionName AS AssignedRegionName
      FROM wf.AppUser u
      LEFT JOIN dbo.EMEmp e WITH (NOLOCK) ON e.EmpID = u.EmpId
      LEFT JOIN wf.OrgPosition p ON p.PositionCode = u.PositionCode
      OUTER APPLY (
        SELECT TOP 1 x.RegionCode
        FROM wf.UserSaleArea x
        WHERE x.UserId = u.Id
        ORDER BY x.IsPrimary DESC, x.Id ASC
      ) ua
      LEFT JOIN wf.SaleRegion sr ON sr.RegionCode = ua.RegionCode
      WHERE ${activeAppUserSql('u')}
        AND (
          u.Role IN ('SALES', 'COUNTER_SALES')
          OR u.PositionCode LIKE 'SALE-%'
          OR u.PositionCode IN ('COUNTER-HEAD', 'COUNTER-SALE', 'PROMO-STAFF', 'PTHEP-HEAD', 'DIR-SALE-GOV', 'SMGR-NCES', 'SMGR-ISAN')
          OR ua.RegionCode IS NOT NULL
        )
        AND ${sf.sql}
      ORDER BY u.DisplayName ASC
    `, sf.inputs);
    const regionNameByCode = new Map(saleRegions.map(r => [String(r.RegionCode), r.RegionName]));
    orgStaff = (staffRes?.recordset || []).map(row => {
      const posInfo = row.PositionCode ? POSITION_REGION_MAP[String(row.PositionCode).toUpperCase()] : null;
      const code = row.AssignedRegionCode || posInfo?.code || null;
      const regionName = row.AssignedRegionName || (code ? regionNameByCode.get(String(code)) : null) || posInfo?.name || 'ส่วนกลาง / ไม่ระบุเขต';
      return {
        UserId: Number(row.UserId),
        Username: row.Username,
        DisplayName: row.DisplayName,
        Role: row.Role,
        EmpId: row.EmpId ? String(row.EmpId) : null,
        EmpCode: row.EmpCode || null,
        EmpName: row.EmpName || row.DisplayName || null,
        PositionCode: row.PositionCode || null,
        PositionName: row.PositionName || null,
        OrgUnit: row.OrgUnit || null,
        RegionCode: code ? String(code) : null,
        RegionName: regionName,
      };
    });
  } catch {
    orgStaff = [];
  }
  return { saleRegions, orgStaff };
}

router.use(requireAuth);
router.use('/quota-loans', require('./giveaway-quota-loans'));
router.use('/ic-quarantine', (req, res, next) => {
  try {
    return require('../services/giveaway-ic-quarantine').router(req, res, next);
  } catch (err) {
    return res.status(503).json({ code: 'IC_QUARANTINE_UNAVAILABLE', message: 'ระบบพักยอดใบเบิก WinSpeed ยังไม่พร้อมใช้งาน' });
  }
});

// ── Phase 2: Native WinSpeed IC 703/6 Writer (Group 1005 ONLY) ─────────────────────────────
router.get('/handout-queue', async (req, res) => {
  try {
    const svc = require('../services/native-giveaway-ic-703');
    const result = await svc.listHandoutQueue(req.user, {
      tab: req.query.tab,
      soId: req.query.soId,
      year: req.query.year ? YEAR(req.query.year) : undefined,
    });
    res.json(result);
  } catch (e) {
    if (e.status) return res.status(e.status).json({ message: e.message, code: e.code });
    console.error('[giveaway/handout-queue]', e);
    res.status(500).json({ message: e.message });
  }
});

router.post('/native-703/issue', requireCapability('giveaway.issue-native-703'), async (req, res) => {
  try {
    const svc = require('../services/native-giveaway-ic-703');
    const result = await svc.issueNativeGiveaway703(req.user, req.body || {});
    res.json(result);
  } catch (e) {
    if (e.status) {
      return res.status(e.status).json({
        message: e.message,
        ...(e.code ? { code: e.code } : {}),
        ...(e.canBorrow !== undefined ? { canBorrow: e.canBorrow } : {}),
        ...(e.available !== undefined ? { available: e.available } : {}),
        ...(e.centralNetAvailable !== undefined ? { centralNetAvailable: e.centralNetAvailable } : {}),
      });
    }
    console.error('[giveaway/native-703/issue]', e);
    res.status(500).json({ message: e.message });
  }
});

router.post('/native-703/:docuId/void', requireCapability('giveaway.issue-native-703'), async (req, res) => {
  try {
    const svc = require('../services/native-giveaway-ic-703');
    const result = await svc.voidNativeGiveaway703(req.user, req.params.docuId, req.body?.reason);
    res.json(result);
  } catch (e) {
    if (e.status) return res.status(e.status).json({ message: e.message, ...(e.code ? { code: e.code } : {}) });
    console.error('[giveaway/native-703/void]', e);
    res.status(500).json({ message: e.message });
  }
});

router.get('/native-703/:docuId/print', async (req, res) => {
  try {
    const svc = require('../services/native-giveaway-ic-703');
    const result = await svc.getNativeGiveaway703PrintData(req.params.docuId);
    res.json(result);
  } catch (e) {
    if (e.status) return res.status(e.status).json({ message: e.message, ...(e.code ? { code: e.code } : {}) });
    console.error('[giveaway/native-703/print]', e);
    res.status(500).json({ message: e.message });
  }
});

// R12 item 8: ยืมได้สูงสุดกี่ % ของโควต้าคงเหลือของผู้ให้ยืม (wf.SystemSetting, ค่าเริ่มต้น 100)
async function borrowMaxPct(queryFn = wfQuery) {
  try {
    const r = await queryFn(`SELECT SettingValue FROM wf.SystemSetting WITH (NOLOCK) WHERE SettingKey = 'GIVEAWAY_BORROW_MAX_PCT'`);
    const n = parseInt(r?.recordset?.[0]?.SettingValue, 10);
    if (Number.isInteger(n) && n >= 0 && n <= 100) return n;
  } catch { /* setting table unavailable */ }
  return 100;
}

function borrowLimit(remaining, pct) {
  return Math.floor(Math.max(0, Number(remaining) || 0) * pct) / 100;
}

const APPROVER_ROLES = ['ADMIN', 'MANAGER', 'C_LEVEL'];
const { approvalIdentity } = require('../services/approval-identity');

function canResolveBorrow(user, request, approve) {
  const identity = approvalIdentity(user);
  const qualifies = (id, roles) =>
    Number(id) === Number(request.LenderId) ||
    (!approve && Number(id) === Number(request.RequesterId)) ||
    roles.some(role => APPROVER_ROLES.includes(role));
  return qualifies(identity.actorId, identity.actorRoles) && qualifies(identity.effectiveId, identity.effectiveRoles);
}

const YEAR = (q) => {
  let y = Number(q) || new Date().getFullYear();
  if (y < 2500) y += 543;
  return y;
};

// GET /api/giveaway/org-roster — เขตการขายและรายชื่อพนักงานจากผังองค์กร (synced from SaleRegion + OrgPosition + UserSaleArea)
router.get('/org-roster', async (req, res) => {
  try {
    const scope = await getVisibleScope(req.user);
    const { saleRegions, orgStaff } = await loadOrgRoster(scope);
    res.json({ regions: saleRegions, staff: orgStaff });
  } catch (e) { console.error(e); res.status(500).json({ message: e.message }); }
});

// GET /api/giveaway/regions?year= — สรุปต่อภาค (พนักงาน) ซิงก์กับผังองค์กรและเขตการขายหลัก
router.get('/regions', async (req, res) => {
  try {
    const year = YEAR(req.query.year);
    const scope = await getVisibleScope(req.user);
    const sf = scopeFilter(scope, { userCol: 'v.SalesUserId', prefix: 'gr' });
    const r = await wfQuery(`
      SELECT v.Region,
             v.SalesUserId,
             v.EmpCode,
             v.EmpId,
             e.EmpName,
             u.DisplayName,
             u.PositionCode,
             p.PositionName,
             p.OrgUnit,
             SUM(v.BudgetQty)    AS TotalBudget,
             SUM(v.WithdrawnQty) AS TotalWithdrawn,
             SUM(v.RemainingQty) AS TotalRemaining,
             COUNT(*)            AS ItemCount,
             SUM(CASE WHEN v.RemainingQty < 0 THEN 1 ELSE 0 END) AS OverCount,
             SUM(CASE WHEN v.RemainingQty < 0 THEN ABS(v.RemainingQty) ELSE 0 END) AS OverQty
      FROM wf.v_GiveawayBudgetStatus v
      LEFT JOIN dbo.EMEmp e WITH (NOLOCK) ON e.EmpCode = v.EmpCode
      LEFT JOIN wf.AppUser u ON u.Id = v.SalesUserId
      LEFT JOIN wf.OrgPosition p ON p.PositionCode = u.PositionCode
      WHERE v.PeriodYear = @y AND (${sf.sql}${scope.all ? ' OR v.SalesUserId IS NULL' : ''})
      GROUP BY v.Region, v.SalesUserId, v.EmpCode, v.EmpId, e.EmpName, u.DisplayName, u.PositionCode, p.PositionName, p.OrgUnit
      ORDER BY v.Region
    `, { y: { type: sql.Int, value: year }, ...sf.inputs });

    const budgetRows = r.recordset || [];
    const { saleRegions, orgStaff } = await loadOrgRoster(scope);
    const regionNameByCode = new Map(saleRegions.map(sr => [String(sr.RegionCode), sr.RegionName]));
    const staffById = new Map(orgStaff.map(st => [Number(st.UserId), st]));

    const combined = [];
    const seenUserRegionKeys = new Set();
    const seenRegionCodes = new Set();

    // 1. Existing budget rows enriched with OrgPosition & RegionCode
    for (const row of budgetRows) {
      const uid = row.SalesUserId != null ? Number(row.SalesUserId) : null;
      const st = uid ? staffById.get(uid) : null;
      const code = inferRegionCode(row.Region) || st?.RegionCode || null;
      const displayRegion = row.Region || (code ? regionNameByCode.get(code) : null) || 'ไม่ระบุ';
      if (code) seenRegionCodes.add(code);
      if (uid) seenUserRegionKeys.add(`${uid}|${code || displayRegion}`);

      combined.push({
        Region: displayRegion,
        RegionCode: code,
        RegionLabel: st?.RegionName || (code ? regionNameByCode.get(code) : null) || displayRegion,
        SalesUserId: uid,
        EmpCode: row.EmpCode || st?.EmpCode || null,
        EmpId: row.EmpId || st?.EmpId || null,
        EmpName: row.DisplayName || row.EmpName || st?.EmpName || (uid ? null : 'งบส่วนกลางประจำภาค'),
        PositionCode: row.PositionCode || st?.PositionCode || null,
        PositionName: row.PositionName || st?.PositionName || null,
        OrgUnit: row.OrgUnit || st?.OrgUnit || null,
        TotalBudget: Number(row.TotalBudget || 0),
        TotalWithdrawn: Number(row.TotalWithdrawn || 0),
        TotalRemaining: Number(row.TotalRemaining || 0),
        ItemCount: Number(row.ItemCount || 0),
        OverCount: Number(row.OverCount || 0),
        OverQty: Number(row.OverQty || 0),
        HasQuota: true,
      });
    }

    // 2. Active Org staff who have not yet been allocated any giveaway budget row this year
    for (const st of orgStaff) {
      const keyByCode = `${st.UserId}|${st.RegionCode || st.RegionName}`;
      const alreadyHasAnyRowForUser = combined.some(x => x.SalesUserId === st.UserId);
      if (seenUserRegionKeys.has(keyByCode) || alreadyHasAnyRowForUser) continue;
      seenUserRegionKeys.add(keyByCode);
      if (st.RegionCode) seenRegionCodes.add(st.RegionCode);

      combined.push({
        Region: st.RegionName,
        RegionCode: st.RegionCode,
        RegionLabel: st.RegionName,
        SalesUserId: st.UserId,
        EmpCode: st.EmpCode,
        EmpId: st.EmpId,
        EmpName: st.DisplayName || st.EmpName || st.Username,
        PositionCode: st.PositionCode,
        PositionName: st.PositionName,
        OrgUnit: st.OrgUnit,
        TotalBudget: 0,
        TotalWithdrawn: 0,
        TotalRemaining: 0,
        ItemCount: 0,
        OverCount: 0,
        OverQty: 0,
        HasQuota: false,
      });
    }

    // 3. Official regions from wf.SaleRegion that have no assigned salesperson/quota yet (visible to Elevated roles)
    if (scope.all) {
      for (const sr of saleRegions) {
        const code = String(sr.RegionCode);
        if (code === '99') continue;
        const alreadyCovered = seenRegionCodes.has(code) || combined.some(x => x.Region === sr.RegionName);
        if (!alreadyCovered) {
          combined.push({
            Region: sr.RegionName,
            RegionCode: code,
            RegionLabel: sr.RegionName,
            SalesUserId: null,
            EmpCode: null,
            EmpId: null,
            EmpName: 'งบส่วนกลางประจำภาค (ยังไม่ระบุพนักงาน)',
            PositionCode: null,
            PositionName: null,
            OrgUnit: 'ขาย-การตลาด',
            TotalBudget: 0,
            TotalWithdrawn: 0,
            TotalRemaining: 0,
            ItemCount: 0,
            OverCount: 0,
            OverQty: 0,
            HasQuota: false,
          });
        }
      }
    }

    combined.sort((a, b) =>
      String(a.RegionCode || '99').localeCompare(String(b.RegionCode || '99'))
      || String(a.Region).localeCompare(String(b.Region), 'th')
      || String(a.EmpName || '').localeCompare(String(b.EmpName || ''), 'th')
    );

    res.json(combined);
  } catch (e) { console.error(e); res.status(500).json({ message: e.message }); }
});

// GET /api/giveaway/budget-lines?region=&regionCode=&salesUserId=&year= — งบรายรายการของภาค/พนักงาน
router.get('/budget-lines', async (req, res) => {
  try {
    const { region, regionCode, salesUserId, includeShared } = req.query;
    if (!region && !regionCode && !salesUserId) return res.status(400).json({ message: 'region จำเป็น' });
    const year = YEAR(req.query.year);
    const scope = await getVisibleScope(req.user);
    const sf = scopeFilter(scope, { userCol: 'b.SalesUserId', prefix: 'gb' });
    const hasExt = await hasExtendedBudgetSchema();
    const resolvedCode = regionCode || (region ? inferRegionCode(region) : null);

    const conds = ['v.PeriodYear = @y'];
    const inputs = { y: { type: sql.Int, value: year }, ...sf.inputs };

    if (region && resolvedCode && hasExt) {
      conds.push('(v.Region = @rg OR v.RegionCode = @rc)');
      inputs.rg = { type: sql.NVarChar(60), value: region };
      inputs.rc = { type: sql.VarChar(10), value: resolvedCode };
    } else if (region) {
      conds.push('v.Region = @rg');
      inputs.rg = { type: sql.NVarChar(60), value: region };
    } else if (resolvedCode && hasExt) {
      conds.push('v.RegionCode = @rc');
      inputs.rc = { type: sql.VarChar(10), value: resolvedCode };
    }

    if (salesUserId !== undefined && salesUserId !== '') {
      if (salesUserId === 'REGION' || salesUserId === 'NULL' || salesUserId === '0') {
        conds.push('v.SalesUserId IS NULL');
      } else if (Number.isInteger(Number(salesUserId)) && Number(salesUserId) > 0) {
        inputs.suFilter = { type: sql.Int, value: Number(salesUserId) };
        if (includeShared === 'false') {
          conds.push('v.SalesUserId = @suFilter');
        } else {
          conds.push('(v.SalesUserId = @suFilter OR v.SalesUserId IS NULL)');
        }
      }
    }

    if (!scope.all) {
      conds.push(`EXISTS (SELECT 1 FROM wf.GiveawayBudget b WHERE b.Id = v.Id AND (${sf.sql}))`);
    }

    const r = await wfQuery(`
      SELECT v.*, CONVERT(varchar(16), CONVERT(varbinary(8), btoken.EditVersion), 2) AS EditVersion,
             u.DisplayName AS SalesUserName,
             u.PositionCode AS SalesPositionCode,
             p.PositionName AS SalesPositionName,
             CASE WHEN v.GoodId IS NOT NULL THEN COALESCE(st.RealStockQty, g.StockQty, 0) ELSE NULL END AS WarehouseStockQty
      FROM wf.v_GiveawayBudgetStatus v
      JOIN wf.GiveawayBudget btoken ON btoken.Id = v.Id
      LEFT JOIN wf.AppUser u ON u.Id = v.SalesUserId
      LEFT JOIN wf.OrgPosition p ON p.PositionCode = u.PositionCode
      LEFT JOIN dbo.EMGood g WITH (NOLOCK) ON CONVERT(VARCHAR(50), g.GoodID) = v.GoodId
      LEFT JOIN (
        SELECT d.GoodID,
               CAST(SUM(CAST(d.StockFlag AS INT) * ISNULL(d.GoodStockQty, 0)) AS DECIMAL(18,2)) AS RealStockQty
        FROM dbo.ICStockDetail d WITH (NOLOCK)
        WHERE d.GoodID IN (SELECT GoodID FROM dbo.EMGood WITH (NOLOCK) WHERE GoodGroupID = 1005)
        GROUP BY d.GoodID
      ) st ON st.GoodID = g.GoodID
      WHERE ${conds.join(' AND ')}
      ORDER BY CASE WHEN v.SalesUserId IS NULL THEN 1 ELSE 0 END ASC, v.Brand, v.ItemName
    `, inputs);
    const {
      getCentralAvailableStock,
      committedOnOpenDraftsByUserGood,
    } = require('../services/giveaway-quota');
    const enriched = [];
    const centralCache = new Map();
    for (const row of r.recordset || []) {
      const gid = row.GoodId != null ? String(row.GoodId) : null;
      let central = null;
      let ownOpenDraftQty = 0;
      if (gid) {
        if (!centralCache.has(gid)) {
          centralCache.set(gid, await getCentralAvailableStock(wfQuery, gid, { periodYear: year }));
        }
        central = centralCache.get(gid);
        if (row.SalesUserId != null) {
          ownOpenDraftQty = await committedOnOpenDraftsByUserGood(wfQuery, Number(row.SalesUserId), gid);
        }
      }
      const remainingQty = Number(row.RemainingQty || 0);
      const centralNetStock = central?.stockVerified
        ? Number(central.centralNetAvailable)
        : (row.WarehouseStockQty != null ? Math.max(0, Number(row.WarehouseStockQty) - (central?.unmatchedApp || 0) - (central?.openDraftsAllUsers || 0)) : null);
      const netAvailable = centralNetStock != null
        ? Math.max(0, Math.min(remainingQty - ownOpenDraftQty, centralNetStock))
        : Math.max(0, remainingQty - ownOpenDraftQty);
      enriched.push({
        ...row,
        QuarantinedQty: Number(row.QuarantinedQty || 0),
        CentralNetStock: centralNetStock,
        UnmatchedAppQty: central?.unmatchedApp ?? 0,
        OpenDraftQty: central?.openDraftsAllUsers ?? 0,
        OwnOpenDraftQty: ownOpenDraftQty,
        NetAvailable: netAvailable,
        EditToken: budgetEditToken(row),
      });
    }
    res.json(enriched);
  } catch (e) { console.error(e); res.status(500).json({ message: e.message }); }
});

// Legacy withdrawal records have only a year/month, not a business day. When
// the cutoff is mid-month the boundary month is held separately for review;
// the budget balance view still uses every withdrawal as before.
async function listWithdrawals(req, pendingDateReview) {
    const { region, salesUserId } = req.query;
    const hasIssueDate = await hasColumn(wfQuery, 'wf.GiveawayWithdrawal', 'IssueDate');
    const conds = ['PeriodYear = @y'];
    const inputs = { y: { type: sql.Int, value: YEAR(req.query.year) } };
    const start = (await require('../services/global-data-window-store').readGlobalDataWindow()).businessDate;
    const startYear = Number(start.slice(0, 4)), startMonth = Number(start.slice(5, 7)), startDay = Number(start.slice(8, 10));
    const normalizedYear = '(CASE WHEN PeriodYear BETWEEN 2400 AND 3000 THEN PeriodYear-543 ELSE PeriodYear END)';
    const monthIndex = `(${normalizedYear} * 12 + IssueMonth)`;
    inputs.startYear = { type: sql.Int, value: startYear };
    inputs.startPeriod = { type: sql.Int, value: startYear * 12 + startMonth };
    inputs.startDate = { type: sql.VarChar(10), value: start };
    if (pendingDateReview) {
      if (hasIssueDate) {
        conds.push(`IssueDate IS NULL AND ${normalizedYear} >= @startYear AND (IssueMonth IS NULL OR IssueMonth NOT BETWEEN 1 AND 12${startDay > 1 ? ` OR ${monthIndex} = @startPeriod` : ''})`);
      } else {
        conds.push(`${normalizedYear} >= @startYear AND (IssueMonth IS NULL OR IssueMonth NOT BETWEEN 1 AND 12${startDay > 1 ? ` OR ${monthIndex} = @startPeriod` : ''})`);
      }
    } else if (hasIssueDate) {
      conds.push(`((IssueDate IS NOT NULL AND IssueDate >= CONVERT(DATE, @startDate)) OR (IssueDate IS NULL AND IssueMonth BETWEEN 1 AND 12 AND ${monthIndex} ${startDay > 1 ? '>' : '>='} @startPeriod))`);
    } else {
      conds.push(`IssueMonth BETWEEN 1 AND 12 AND ${monthIndex} ${startDay > 1 ? '>' : '>='} @startPeriod`);
    }
    if (salesUserId && Number.isInteger(Number(salesUserId)) && Number(salesUserId) > 0) {
      conds.push('(SalesUserId = @suFilter OR SalesUserId IS NULL)');
      inputs.suFilter = { type: sql.Int, value: Number(salesUserId) };
      if (region) {
        const aliases = getRegionAliases(region);
        const orConds = aliases.map((alias, idx) => {
          const key = `rg${idx}`;
          inputs[key] = { type: sql.NVarChar(60), value: alias };
          return `Region = @${key}`;
        });
        conds.push(`(SalesUserId = @suFilter OR (${orConds.join(' OR ')}))`);
      }
    } else if (region) {
      const aliases = getRegionAliases(region);
      const orConds = aliases.map((alias, idx) => {
        const key = `rg${idx}`;
        inputs[key] = { type: sql.NVarChar(60), value: alias };
        return `Region = @${key}`;
      });
      conds.push(`(${orConds.join(' OR ')})`);
    }
    const sf = scopeFilter(await getVisibleScope(req.user), { userCol: 'SalesUserId', prefix: 'gw' });
    conds.push(sf.sql); Object.assign(inputs, sf.inputs);
    const orderBy = hasIssueDate
      ? `COALESCE(IssueDate, CONVERT(DATE, DATEADD(hour, 7, CreatedAt))) DESC, Id DESC`
      : `IssueMonth DESC, Id DESC`;
    const r = await wfQuery(`
      SELECT TOP 300 * FROM wf.GiveawayWithdrawal
      WHERE ${conds.join(' AND ')}
      ORDER BY ${orderBy}
    `, inputs);
    return r.recordset || [];
}

// POST /api/giveaway/sync-winspeed-ic — กดซิงค์ใบเบิก/รับคืนของแถม WinSpeed (703/704) ทันที
router.post('/sync-winspeed-ic', requireRole('ADMIN', 'ACCOUNTING', 'MANAGER', 'C_LEVEL'), async (req, res) => {
  try {
    const { syncWinSpeedGiveawayIssues } = require('../services/giveaway-ic-sync');
    const actorId = businessIds(req.user).actor;
    const summary = await syncWinSpeedGiveawayIssues({ actorUserId: actorId, force: true });
    res.json({ ok: true, ...summary });
  } catch (e) {
    console.error('[giveaway/sync-winspeed-ic]', e);
    res.status(e.status || 500).json({ message: e.message, code: e.code });
  }
});

// GET /api/giveaway/stock-reconcile?year= — เทียบสต็อกคลังจริง WinSpeed กับโควตาคงเหลือรวมรายสินค้า
router.get('/stock-reconcile', async (req, res) => {
  try {
    const year = YEAR(req.query.year);
    const scope = await getVisibleScope(req.user);
    const { readGiveawayIcSyncConfig } = require('../services/giveaway-ic-sync');
    const cfg = await readGiveawayIcSyncConfig(wfQuery);
    const hasSyncCols = await hasColumn(wfQuery, 'wf.GiveawayWithdrawal', 'WinSpeedDocuType');

    const sf = scopeFilter(scope, { userCol: 'v.SalesUserId', prefix: 'sr' });
    const quotaRows = (await wfQuery(`
      SELECT v.GoodId,
             SUM(v.BudgetQty)    AS TotalBudgetQty,
             SUM(v.WithdrawnQty) AS TotalWithdrawnQty,
             SUM(v.RemainingQty) AS TotalRemainingQuota
      FROM wf.v_GiveawayBudgetStatus v
      WHERE v.PeriodYear = @y
        AND v.GoodId IS NOT NULL
        AND (${sf.sql}${scope.all ? ' OR v.SalesUserId IS NULL' : ''})
      GROUP BY v.GoodId
    `, { y: { type: sql.Int, value: year }, ...sf.inputs }))?.recordset || [];
    const quotaByGood = new Map(quotaRows.map(r => [String(r.GoodId), r]));

    let ws703ByGood = new Map();
    let lastSyncedAt = null;
    if (hasSyncCols) {
      const wsSf = scopeFilter(scope, { userCol: 'SalesUserId', prefix: 'wsr' });
      const wsRows = (await wfQuery(`
        SELECT GoodId,
               SUM(Qty) AS NetWsQty,
               MAX(COALESCE(UpdatedAt, CreatedAt)) AS LastSyncAt
        FROM wf.GiveawayWithdrawal WITH (NOLOCK)
        WHERE Source = 'WINSPEED_IC'
          AND PeriodYear = @y
          AND ISNULL(ReconciledStatus, '') <> 'CANCELLED_IN_WS'
          AND GoodId IS NOT NULL
          AND (${wsSf.sql}${scope.all ? ' OR SalesUserId IS NULL' : ''})
        GROUP BY GoodId
      `, { y: { type: sql.Int, value: year }, ...wsSf.inputs }))?.recordset || [];
      ws703ByGood = new Map(wsRows.map(r => [String(r.GoodId), Number(r.NetWsQty || 0)]));
      const maxSync = (await wfQuery(`
        SELECT MAX(COALESCE(UpdatedAt, CreatedAt)) AS LastSyncAt
        FROM wf.GiveawayWithdrawal WITH (NOLOCK)
        WHERE Source = 'WINSPEED_IC'
      `))?.recordset?.[0]?.LastSyncAt;
      if (maxSync) lastSyncedAt = new Date(maxSync).toISOString();
    }

    const stockRows = await query(`
      SELECT CONVERT(VARCHAR(50), g.GoodID) AS GoodId,
             RTRIM(g.GoodCode) AS GoodCode,
             RTRIM(g.GoodName1) AS GoodName,
             ISNULL(u.GoodUnitName, N'ชิ้น') AS Unit,
             COALESCE(st.RealStockQty, g.StockQty, 0) AS WarehouseStockQty
      FROM dbo.EMGood g WITH (NOLOCK)
      LEFT JOIN dbo.EMGoodUnit u WITH (NOLOCK) ON u.GoodUnitID = COALESCE(g.SaleGoodUnitID, g.MainGoodUnitID)
      LEFT JOIN (
        SELECT d.GoodID,
               CAST(SUM(CAST(d.StockFlag AS INT) * ISNULL(d.GoodStockQty, 0)) AS DECIMAL(18,2)) AS RealStockQty
        FROM dbo.ICStockDetail d WITH (NOLOCK)
        WHERE d.GoodID IN (SELECT GoodID FROM dbo.EMGood WITH (NOLOCK) WHERE GoodGroupID = 1005)
        GROUP BY d.GoodID
      ) st ON st.GoodID = g.GoodID
      WHERE g.GoodGroupID = 1005
        AND ${activeGoodSql('g')}
        AND g.GoodName1 NOT LIKE N'%ไม่ใช้%' AND g.GoodName1 NOT LIKE N'%ยกเลิก%'
      ORDER BY g.GoodCode ASC
    `);

    const { getCentralAvailableStock } = require('../services/giveaway-quota');
    let orphanIcWithdrawals = [];
    let quarantineSummary = { pendingCount: 0, pendingQty: 0, sourceCancelledCount: 0, clearedCount: 0 };
    try {
      const iq = require('../services/giveaway-ic-quarantine');
      if (typeof iq.getOrphanIcWithdrawals === 'function') {
        orphanIcWithdrawals = await iq.getOrphanIcWithdrawals(wfQuery, year);
      }
      if (typeof iq.getPendingQuarantineSummary === 'function') {
        quarantineSummary = await iq.getPendingQuarantineSummary(wfQuery, year);
      }
    } catch {
      // Optional module may still be loading in partial test runs
    }
    const orphanByGood = new Map();
    for (const o of orphanIcWithdrawals || []) {
      const ogid = o.GoodId != null ? String(o.GoodId) : null;
      if (!ogid) continue;
      orphanByGood.set(ogid, (orphanByGood.get(ogid) || 0) + Number(o.Qty || 0));
    }

    const rows = [];
    for (const s of stockRows || []) {
      const gid = String(s.GoodId);
      const q = quotaByGood.get(gid);
      const warehouseStockQty = Number(s.WarehouseStockQty || 0);
      const totalBudgetQty = Number(q?.TotalBudgetQty || 0);
      const totalWithdrawnQty = Number(q?.TotalWithdrawnQty || 0);
      const totalRemainingQuota = Number(q?.TotalRemainingQuota || 0);
      const winSpeed703WithdrawnQty = Number(ws703ByGood.get(gid) || 0);
      const orphanIcQty = Number(orphanByGood.get(gid) || 0);
      if (
        warehouseStockQty === 0
        && totalBudgetQty === 0
        && totalWithdrawnQty === 0
        && winSpeed703WithdrawnQty === 0
        && orphanIcQty === 0
      ) continue;
      const central = await getCentralAvailableStock(wfQuery, gid, { periodYear: year });
      const unmatchedAppQty = Number(central?.unmatchedApp || 0);
      const openDraftQty = Number(central?.openDraftsAllUsers || 0);
      const centralNetStock = central?.stockVerified
        ? Number(central.centralNetAvailable)
        : Math.max(0, warehouseStockQty - unmatchedAppQty - openDraftQty);
      rows.push({
        GoodId: gid,
        GoodCode: s.GoodCode,
        GoodName: s.GoodName,
        Unit: s.Unit || 'ชิ้น',
        WarehouseStockQty: warehouseStockQty,
        TotalBudgetQty: totalBudgetQty,
        TotalWithdrawnQty: totalWithdrawnQty,
        TotalRemainingQuota: totalRemainingQuota,
        WinSpeed703WithdrawnQty: winSpeed703WithdrawnQty,
        UnmatchedAppQty: unmatchedAppQty,
        OpenDraftQty: openDraftQty,
        CentralNetStock: centralNetStock,
        OrphanIcQty: orphanIcQty,
        StockVsQuotaDiff: warehouseStockQty - totalRemainingQuota,
      });
    }

    res.json({
      periodYear: year,
      cutoffDate: cfg.cutoffDate,
      calendarCutoffDate: cfg.calendarCutoffDate,
      syncEnabled: cfg.enabled,
      lastSyncedAt,
      orphanIcWithdrawals,
      quarantineSummary,
      rows,
    });
  } catch (e) {
    console.error('[giveaway/stock-reconcile]', e);
    res.status(500).json({ message: e.message });
  }
});

// GET /api/giveaway/withdrawals?region=&salesUserId=&year= — ประวัติที่วันที่ไม่ก่อน cutoff
router.get('/withdrawals', async (req, res) => {
  try {
    res.json(await listWithdrawals(req, false));
  } catch (e) { console.error(e); res.status(500).json({ message: e.message }); }
});

// รายการที่มีปี/เดือนแต่พิสูจน์วันจริงไม่ได้ จึงยังไม่แสดงในประวัติปกติ
router.get('/withdrawals/date-review', async (req, res) => {
  try {
    res.json(await listWithdrawals(req, true));
  } catch (e) { console.error(e); res.status(500).json({ message: e.message }); }
});

// GET /api/giveaway/items?brand= — แคตตาล็อกของแถม (ดึงโดยตรงจาก WINSpeed GoodGroupID = 1005 ส่งเสริมการขาย)
router.get('/items', async (req, res) => {
  try {
    const { brand, includeInactive } = req.query;
    const inactiveFilter = includeInactive === 'true'
      ? ''
      : `AND ${activeGoodSql('g')}`;
    const items = await query(`
      SELECT g.GoodID AS Id,
             g.GoodID,
             CASE 
               WHEN g.GoodName1 LIKE N'%ตรารถเกษตร%' OR g.GoodName1 LIKE N'%รถเกษตร%' THEN N'ตรารถเกษตร'
               WHEN g.GoodName1 LIKE N'%ตราปุ๋ยเทพ%' OR g.GoodName1 LIKE N'%ปุ๋ยเทพ%' THEN N'ตราปุ๋ยเทพ'
               ELSE N'ส่วนกลาง'
             END AS Brand,
             g.GoodName1 AS ItemName,
             g.GoodName1 AS GoodName,
             CASE
               WHEN g.GoodName1 LIKE N'%กระเป๋า%' THEN 'BAG'
               WHEN g.GoodName1 LIKE N'%เสื้อ%' THEN 'SHIRT'
               WHEN g.GoodName1 LIKE N'%แบนเนอร์%' OR g.GoodName1 LIKE N'%Board%' OR g.GoodName1 LIKE N'%ผ้าใบ%' OR g.GoodName1 LIKE N'%ป้าย%' THEN 'BANNER'
               ELSE 'OTHER'
             END AS ItemType,
             g.GoodCode,
             COALESCE(st.RealStockQty, g.StockQty, 0) AS StockQty,
             g.RemaQty,
             ISNULL(gx.BagPerTon, 20) AS BagPerTon,
             ISNULL(gx.WeightKgPerBag, 50.0) AS WeightKgPerBag,
             gx.ImageUrl,
             ISNULL(u.GoodUnitName, N'ชิ้น') AS Unit,
             ISNULL(g.Inactive, 'A') AS Inactive
      FROM dbo.EMGood g WITH (NOLOCK)
      LEFT JOIN wf.GoodExtra gx WITH (NOLOCK) ON gx.GoodId = g.GoodID
      LEFT JOIN (
        SELECT d.GoodID,
               CAST(SUM(CAST(d.StockFlag AS INT) * ISNULL(d.GoodStockQty, 0)) AS DECIMAL(18,2)) AS RealStockQty
        FROM dbo.ICStockDetail d WITH (NOLOCK)
        WHERE d.GoodID IN (SELECT GoodID FROM dbo.EMGood WITH (NOLOCK) WHERE GoodGroupID = 1005)
        GROUP BY d.GoodID
      ) st ON st.GoodID = g.GoodID
      LEFT JOIN dbo.EMGoodUnit u WITH (NOLOCK) ON u.GoodUnitID = COALESCE(g.SaleGoodUnitID, g.MainGoodUnitID)
      WHERE g.GoodGroupID = 1005
        ${inactiveFilter}
        AND g.GoodName1 NOT LIKE N'%ไม่ใช้%' AND g.GoodName1 NOT LIKE N'%ยกเลิก%'
      ORDER BY g.GoodCode ASC
    `);
    let result = items || [];
    if (brand) {
      result = result.filter(x => x.Brand.toLowerCase().includes(brand.toLowerCase()));
    }
    res.json(result);
  } catch (e) { console.error(e); res.status(500).json({ message: e.message }); }
});

// POST /api/giveaway/withdrawals — บันทึกการเบิกใหม่ (Source='APP')
router.post('/withdrawals', requireRole('SALES', 'COUNTER_SALES', 'ADMIN', 'MANAGER', 'APPROVER', 'C_LEVEL'), async (req, res) => {
  try {
    const { region, brand, itemName, goodId, goodCode, goodName, salesUserId, qty, issueMonth, custId, note } = req.body;
    if (!region || (!itemName && !goodId) || !Number.isFinite(Number(qty)) || Number(qty) <= 0)
      return res.status(400).json({ message: 'region, itemName/goodId, qty จำเป็น' });
    const year = YEAR(req.body.periodYear);
    const masterGood = goodId ? await resolveMasterGood(goodId) : null;
    const effBrand = brand || masterGood?.Brand || 'ทั่วไป';
    const effItem = itemName || masterGood?.ItemName || masterGood?.GoodName || String(goodId);
    const effGoodId = goodId ? String(goodId) : null;
    const effGoodCode = goodCode || masterGood?.GoodCode || null;
    const effGoodName = goodName || masterGood?.GoodName || null;

    let su = salesUserId ? Number(salesUserId) : null;
    let ei = null;
    let ec = null;
    if (su) {
      const uRow = (await wfQuery(`SELECT u.Id, u.EmpId, e.EmpCode FROM wf.AppUser u LEFT JOIN dbo.EMEmp e WITH (NOLOCK) ON e.EmpID = u.EmpId WHERE u.Id = @id`, { id: { type: sql.Int, value: su } })).recordset?.[0];
      if (uRow) { ei = uRow.EmpId ? String(uRow.EmpId) : null; ec = uRow.EmpCode || null; }
    } else {
      const b = (await wfQuery(
        `SELECT TOP 1 SalesUserId, EmpId, EmpCode FROM wf.GiveawayBudget WHERE Region=@rg AND PeriodYear=@y ORDER BY CASE WHEN SalesUserId IS NOT NULL THEN 0 ELSE 1 END`,
        { rg: { type: sql.NVarChar(60), value: region }, y: { type: sql.Int, value: year } }
      )).recordset?.[0] || {};
      su = b.SalesUserId ?? null; ei = b.EmpId ?? null; ec = b.EmpCode ?? null;
    }

    const hasExt = await hasExtendedBudgetSchema();
    const hasIssueDate = await hasColumn(wfQuery, 'wf.GiveawayWithdrawal', 'IssueDate');
    const { acquireGiveawayLocksTx, checkGiveawayQuota, quotaErrorMessage } = require('../services/giveaway-quota');
    const st = await wfTransaction(async tx => {
      await requireBudgetAuditIdentity(req.user);
      const txQuery = (text, inputs = {}) => budgetTxQuery(tx, text, inputs);
      // Acquire deterministic per-GoodId lock + budget rows before enforcing Tier 1 & Tier 2 zero-negative checks.
      const candidateBudgets = (await txQuery(
        `SELECT Id FROM wf.GiveawayBudget WITH (UPDLOCK,HOLDLOCK)
         WHERE PeriodYear=@y AND (Region=@rg OR (@su IS NOT NULL AND SalesUserId=@su))
         ORDER BY Id`,
        { rg: { type: sql.NVarChar(60), value: region }, y: { type: sql.Int, value: year }, su: { type: sql.Int, value: su } }
      )).recordset || [];
      await acquireGiveawayLocksTx(txQuery, {
        goodIds: effGoodId ? [effGoodId] : [],
        budgetIds: candidateBudgets.map(b => b.Id),
      });

      const requestedQty = Number(qty);
      const quota = await checkGiveawayQuota({
        queryFn: txQuery,
        salesUserId: su,
        periodYear: year,
        lines: [{
          isGiveaway: true,
          goodId: effGoodId,
          goodName: effGoodName || effItem,
          pieceQty: requestedQty,
        }],
      });
      if (!quota.ok) {
        const p = quota.problems[0] || {};
        if (p.reason === 'CENTRAL_STOCK_INSUFFICIENT') {
          throw Object.assign(new Error(quotaErrorMessage(quota.problems)), {
            status: 409,
            code: 'GIVEAWAY_CENTRAL_STOCK_INSUFFICIENT',
            canBorrow: false,
            problems: quota.problems,
          });
        }
        if (p.reason === 'NO_BUDGET_LINE') {
          throw Object.assign(new Error(quotaErrorMessage(quota.problems)), {
            status: 409,
            code: 'GIVEAWAY_NO_BUDGET_LINE',
            canBorrow: Boolean(p.canBorrow),
            problems: quota.problems,
          });
        }
        throw Object.assign(new Error(quotaErrorMessage(quota.problems)), {
          status: 409,
          code: 'GIVEAWAY_QUOTA_INSUFFICIENT',
          canBorrow: Boolean(p.canBorrow),
          problems: quota.problems,
        });
      }

      let inserted;
    if (hasExt && hasIssueDate) {
      inserted = await txQuery(`
        INSERT INTO wf.GiveawayWithdrawal (SalesUserId, EmpId, EmpCode, Region, PeriodYear, IssueMonth, IssueDate, Brand, ItemName, GoodId, GoodCode, GoodName, Qty, CustId, Note, Source, ReconciledStatus)
        VALUES (@su, @ei, @ec, @rg, @y, @mo, CONVERT(DATE, DATEADD(hour, 7, GETUTCDATE())), @br, @it, @gid, @gc, @gn, @qy, @cu, @nt, 'APP', N'UNMATCHED'); SELECT CONVERT(int, SCOPE_IDENTITY()) AS Id`, {
          su: { type: sql.Int, value: su },
          ei: { type: sql.NVarChar(20), value: ei },
          ec: { type: sql.NVarChar(20), value: ec },
          rg: { type: sql.NVarChar(60), value: region },
          y:  { type: sql.Int, value: year },
          mo: { type: sql.Int, value: issueMonth || (new Date().getMonth() + 1) },
          br: { type: sql.NVarChar(50), value: effBrand },
          it: { type: sql.NVarChar(100), value: effItem },
          gid: { type: sql.VarChar(50), value: effGoodId },
          gc:  { type: sql.NVarChar(50), value: effGoodCode },
          gn:  { type: sql.NVarChar(200), value: effGoodName },
          qy: { type: sql.Decimal(12,2), value: Number(qty) },
          cu: { type: sql.NVarChar(20), value: custId || null },
          nt: { type: sql.NVarChar(300), value: note || null },
        });
    } else if (hasExt) {
      inserted = await txQuery(`
        INSERT INTO wf.GiveawayWithdrawal (SalesUserId, EmpId, EmpCode, Region, PeriodYear, IssueMonth, Brand, ItemName, GoodId, GoodCode, GoodName, Qty, CustId, Note, Source)
        VALUES (@su, @ei, @ec, @rg, @y, @mo, @br, @it, @gid, @gc, @gn, @qy, @cu, @nt, 'APP'); SELECT CONVERT(int, SCOPE_IDENTITY()) AS Id`, {
          su: { type: sql.Int, value: su },
          ei: { type: sql.NVarChar(20), value: ei },
          ec: { type: sql.NVarChar(20), value: ec },
          rg: { type: sql.NVarChar(60), value: region },
          y:  { type: sql.Int, value: year },
          mo: { type: sql.Int, value: issueMonth || (new Date().getMonth() + 1) },
          br: { type: sql.NVarChar(50), value: effBrand },
          it: { type: sql.NVarChar(100), value: effItem },
          gid: { type: sql.VarChar(50), value: effGoodId },
          gc:  { type: sql.NVarChar(50), value: effGoodCode },
          gn:  { type: sql.NVarChar(200), value: effGoodName },
          qy: { type: sql.Decimal(12,2), value: Number(qty) },
          cu: { type: sql.NVarChar(20), value: custId || null },
          nt: { type: sql.NVarChar(300), value: note || null },
        });
    } else {
      inserted = await txQuery(`
        INSERT INTO wf.GiveawayWithdrawal (SalesUserId, EmpId, EmpCode, Region, PeriodYear, IssueMonth, Brand, ItemName, Qty, CustId, Note, Source)
        VALUES (@su, @ei, @ec, @rg, @y, @mo, @br, @it, @qy, @cu, @nt, 'APP'); SELECT CONVERT(int, SCOPE_IDENTITY()) AS Id`, {
          su: { type: sql.Int, value: su },
          ei: { type: sql.NVarChar(20), value: ei },
          ec: { type: sql.NVarChar(20), value: ec },
          rg: { type: sql.NVarChar(60), value: region },
          y:  { type: sql.Int, value: year },
          mo: { type: sql.Int, value: issueMonth || (new Date().getMonth() + 1) },
          br: { type: sql.NVarChar(50), value: effBrand },
          it: { type: sql.NVarChar(100), value: effItem },
          qy: { type: sql.Decimal(12,2), value: Number(qty) },
          cu: { type: sql.NVarChar(20), value: custId || null },
          nt: { type: sql.NVarChar(300), value: note || null },
        });
    }

      const withdrawalId = inserted.recordset?.[0]?.Id;
      if (!withdrawalId) throw new Error('WITHDRAWAL_INSERT_ID_MISSING');
      await logChangeEvent(tx, { entityType: 'GIVEAWAY_WITHDRAWAL', entityId: String(withdrawalId), action: 'CREATE', afterJson: { region, periodYear: year, brand: effBrand, itemName: effItem, goodId: effGoodId, salesUserId: su, qty: Number(qty) }, reasonCode: 'GIVEAWAY_WITHDRAWAL', userId: String(businessIds(req.user).effective), ipAddress: req.ip });
    return (await txQuery(
      `SELECT BudgetQty, WithdrawnQty, RemainingQty FROM wf.v_GiveawayBudgetStatus
       WHERE Region=@rg AND PeriodYear=@y AND ${hasExt ? '((@gid IS NOT NULL AND GoodId=@gid) OR (Brand=@br AND ItemName=@it))' : '(Brand=@br AND ItemName=@it)'}
         AND (@su IS NULL OR SalesUserId=@su OR SalesUserId IS NULL)`,
      { rg: { type: sql.NVarChar(60), value: region }, y: { type: sql.Int, value: year },
        gid: { type: sql.VarChar(50), value: effGoodId }, br: { type: sql.NVarChar(50), value: effBrand },
        it: { type: sql.NVarChar(100), value: effItem }, su: { type: sql.Int, value: su } }
    )).recordset?.[0];
    }, { isolationLevel: sql.ISOLATION_LEVEL.SERIALIZABLE });
    res.json({ ok: true, status: st, isOverBudget: false });
  } catch (e) {
    if (e.status) {
      return res.status(e.status).json({
        message: e.message,
        ...(e.code ? { code: e.code } : {}),
        ...(e.canBorrow !== undefined ? { canBorrow: e.canBorrow } : {}),
        ...(e.problems ? { problems: e.problems } : {}),
      });
    }
    console.error(e);
    res.status(500).json({ message: e.message });
  }
});

// POST /api/giveaway/budgets — สร้างหรือปรับปรุงงบ (เชื่อมสินค้า 98 รายการ & ระบุรายภาคหรือรายพนักงาน)
router.post('/budgets', requireCapability('giveaway.budget'), async (req, res) => {
  try {
    const { region, regionCode, salesUserId, empId, empCode, goodId, goodCode, goodName, brand, itemName, budgetQty, reason } = req.body;
    if (!region) return res.status(400).json({ message: 'region จำเป็น' });
    if (!goodId && (!brand || !itemName)) return res.status(400).json({ message: 'กรุณาเลือกรายการของแถม (goodId หรือ brand/itemName)' });
    const qtyNum = Number(budgetQty);
    if (!Number.isFinite(qtyNum) || qtyNum < 0) return res.status(400).json({ message: 'จำนวนงบต้องเป็นตัวเลขไม่ติดลบ' });
    const year = YEAR(req.body.periodYear);

    const masterGood = goodId ? await resolveMasterGood(goodId) : null;
    const effBrand = brand || masterGood?.Brand || 'ทั่วไป';
    const effItem = itemName || masterGood?.ItemName || masterGood?.GoodName || String(goodId);
    const effGoodId = goodId ? String(goodId) : null;
    const effGoodCode = goodCode || masterGood?.GoodCode || null;
    const effGoodName = goodName || masterGood?.GoodName || null;
    const effRegionCode = regionCode || inferRegionCode(region) || null;
    const su = salesUserId ? Number(salesUserId) : null;

    let resolvedEmpId = empId || null;
    let resolvedEmpCode = empCode || null;
    if (su && (!resolvedEmpId || !resolvedEmpCode)) {
      const uRow = (await wfQuery(
        `SELECT u.EmpId, e.EmpCode FROM wf.AppUser u LEFT JOIN dbo.EMEmp e WITH (NOLOCK) ON e.EmpID = u.EmpId WHERE u.Id = @id`,
        { id: { type: sql.Int, value: su } }
      )).recordset?.[0];
      if (uRow) {
        if (!resolvedEmpId && uRow.EmpId) resolvedEmpId = String(uRow.EmpId);
        if (!resolvedEmpCode && uRow.EmpCode) resolvedEmpCode = uRow.EmpCode;
      }
    }

    const hasExt = await hasExtendedBudgetSchema();
    const matchWhere = hasExt && effGoodId
      ? `Region=@rg AND PeriodYear=@y AND ISNULL(SalesUserId, 0)=ISNULL(@su, 0) AND (GoodId=@gid OR (GoodId IS NULL AND Brand=@br AND ItemName=@it))`
      : `Region=@rg AND PeriodYear=@y AND ${hasExt ? 'ISNULL(SalesUserId, 0)=ISNULL(@su, 0) AND ' : ''}Brand=@br AND ItemName=@it`;

    const matchInputs = {
        rg: { type: sql.NVarChar(60), value: region }, y: { type: sql.Int, value: year },
        su: { type: sql.Int, value: su }, gid: { type: sql.VarChar(50), value: effGoodId },
        br: { type: sql.NVarChar(50), value: effBrand }, it: { type: sql.NVarChar(100), value: effItem },
    };

    const result = await wfTransaction(async tx => {
    await requireBudgetAuditIdentity(req.user);
    const txQuery = (text, inputs = {}) => budgetTxQuery(tx, text, inputs);
    // Lock the matching key range, including the absence of a row, before
    // deciding whether to update or insert. Ambiguous legacy matches fail closed.
    const matches = (await txQuery(`SELECT TOP 2 Id FROM wf.GiveawayBudget WITH (UPDLOCK,HOLDLOCK) WHERE ${matchWhere}`, matchInputs)).recordset || [];
    if (matches.length > 1) throw budgetConflict();
    if (matches.length) throw Object.assign(new Error('รายการงบนี้มีอยู่แล้ว กรุณาโหลดใหม่แล้วใช้ปุ่มแก้ไข'), { status: 409, code: 'GIVEAWAY_BUDGET_EXISTS' });
    const existing = matches.length ? (await txQuery(
      'SELECT Id, BudgetQty, WithdrawnQty, RemainingQty FROM wf.v_GiveawayBudgetStatus WHERE Id=@id',
      {id:{type:sql.Int,value:matches[0].Id}}
    )).recordset?.[0] : null;
    if (matches.length && !existing) throw budgetConflict();
    let budgetId = existing?.Id || null;
    if (existing) {
      if (hasExt) {
        const updated = await txQuery(`
          UPDATE wf.GiveawayBudget
          SET BudgetQty=@bq, GoodId=COALESCE(@gid, GoodId), GoodCode=COALESCE(@gc, GoodCode), GoodName=COALESCE(@gn, GoodName),
              RegionCode=COALESCE(@rc, RegionCode), SalesUserId=COALESCE(@su, SalesUserId), EmpId=COALESCE(@ei, EmpId), EmpCode=COALESCE(@ec, EmpCode),
              UpdatedAt=GETUTCDATE()
          WHERE Id=@id`, {
            id: { type: sql.Int, value: existing.Id }, bq: { type: sql.Decimal(12,2), value: qtyNum },
            gid: { type: sql.VarChar(50), value: effGoodId }, gc: { type: sql.NVarChar(50), value: effGoodCode },
            gn: { type: sql.NVarChar(200), value: effGoodName }, rc: { type: sql.VarChar(10), value: effRegionCode },
            su: { type: sql.Int, value: su }, ei: { type: sql.NVarChar(20), value: resolvedEmpId }, ec: { type: sql.NVarChar(20), value: resolvedEmpCode },
          });
        if (Number(updated.rowsAffected?.[0]) !== 1) throw Object.assign(new Error('รายการงบเปลี่ยนหรือถูกลบ กรุณาโหลดใหม่'), { status: 409 });
      } else {
        const updated = await txQuery(`UPDATE wf.GiveawayBudget SET BudgetQty=@bq, UpdatedAt=GETUTCDATE() WHERE Id=@id`,
          { id: { type: sql.Int, value: existing.Id }, bq: { type: sql.Decimal(12,2), value: qtyNum } });
        if (Number(updated.rowsAffected?.[0]) !== 1) throw Object.assign(new Error('รายการงบเปลี่ยนหรือถูกลบ กรุณาโหลดใหม่'), { status: 409 });
      }
    } else {
      if (hasExt) {
        const ins = await txQuery(`
          INSERT INTO wf.GiveawayBudget (SalesUserId, EmpId, EmpCode, Region, RegionCode, PeriodYear, Brand, ItemName, GoodId, GoodCode, GoodName, BudgetQty)
          OUTPUT INSERTED.Id
          VALUES (@su, @ei, @ec, @rg, @rc, @y, @br, @it, @gid, @gc, @gn, @bq)`, {
            su: { type: sql.Int, value: su }, ei: { type: sql.NVarChar(20), value: resolvedEmpId }, ec: { type: sql.NVarChar(20), value: resolvedEmpCode },
            rg: { type: sql.NVarChar(60), value: region }, rc: { type: sql.VarChar(10), value: effRegionCode }, y: { type: sql.Int, value: year },
            br: { type: sql.NVarChar(50), value: effBrand }, it: { type: sql.NVarChar(100), value: effItem },
            gid: { type: sql.VarChar(50), value: effGoodId }, gc: { type: sql.NVarChar(50), value: effGoodCode },
            gn: { type: sql.NVarChar(200), value: effGoodName }, bq: { type: sql.Decimal(12,2), value: qtyNum },
          });
        budgetId = ins?.recordset?.[0]?.Id || null;
      } else {
        const ins = await txQuery(`
          INSERT INTO wf.GiveawayBudget (SalesUserId, EmpId, EmpCode, Region, PeriodYear, Brand, ItemName, BudgetQty)
          OUTPUT INSERTED.Id
          VALUES (@su, @ei, @ec, @rg, @y, @br, @it, @bq)`, {
            su: { type: sql.Int, value: su }, ei: { type: sql.NVarChar(20), value: resolvedEmpId }, ec: { type: sql.NVarChar(20), value: resolvedEmpCode },
            rg: { type: sql.NVarChar(60), value: region }, y: { type: sql.Int, value: year },
            br: { type: sql.NVarChar(50), value: effBrand }, it: { type: sql.NVarChar(100), value: effItem },
            bq: { type: sql.Decimal(12,2), value: qtyNum },
          });
        budgetId = ins?.recordset?.[0]?.Id || null;
      }
    }

    await logChangeEvent(tx, {
      entityType: 'GIVEAWAY_BUDGET',
      entityId: budgetKey(region, year, effBrand, effItem, effGoodId, su),
      action: existing ? 'UPDATE' : 'CREATE',
      beforeJson: existing ? { budgetQty: Number(existing.BudgetQty), withdrawnQty: Number(existing.WithdrawnQty) } : null,
      afterJson: { budgetQty: qtyNum, goodId: effGoodId, goodCode: effGoodCode, goodName: effGoodName, salesUserId: su },
      reasonCode: 'GIVEAWAY_QUOTA_SETTING',
      reasonText: reason ? String(reason).slice(0, 500) : null,
      userId: String(businessIds(req.user).effective),
      ipAddress: req.ip,
    });
    const warning = existing && qtyNum < Number(existing.WithdrawnQty || 0)
      ? `งบใหม่ (${qtyNum}) น้อยกว่ายอดเบิกแล้ว (${Number(existing.WithdrawnQty)}) — โควต้าคงเหลือจะติดลบ` : null;
    return { ok:true, id:budgetId, warning };
    }, { isolationLevel: sql.ISOLATION_LEVEL.SERIALIZABLE });
    res.json(result);
  } catch (e) { console.error(e); res.status(e.status || 500).json({ message: e.message }); }
});

// PUT /api/giveaway/budgets/:id — แก้ไขรายการโควต้า (จำนวน, สินค้าจาก 98 รายการ, หรือพนักงาน)
router.put('/budgets/:id', requireCapability('giveaway.budget'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ message: 'รหัสรายการไม่ถูกต้อง' });
    const result = await wfTransaction(async tx => {
    await requireBudgetAuditIdentity(req.user);
    const txQuery = (text, inputs = {}) => budgetTxQuery(tx, text, inputs);
    const idInput = { id: { type: sql.Int, value: id } };
    const locked = (await txQuery('SELECT Id FROM wf.GiveawayBudget WITH (UPDLOCK,HOLDLOCK) WHERE Id=@id', idInput)).recordset?.[0];
    if (!locked) throw Object.assign(new Error('ไม่พบรายการโควต้า'), { status: 404 });
    const current = (await txQuery('SELECT v.*, CONVERT(varchar(16), CONVERT(varbinary(8), b.EditVersion), 2) AS EditVersion FROM wf.v_GiveawayBudgetStatus v JOIN wf.GiveawayBudget b ON b.Id=v.Id WHERE v.Id = @id', idInput)).recordset?.[0];
    if (!current) throw budgetConflict();
    requireBudgetEditToken(current, req.body?.expectedToken);

    const { region, regionCode, salesUserId, empId, empCode, goodId, goodCode, goodName, brand, itemName, budgetQty, reason } = req.body;
    const qtyNum = budgetQty !== undefined ? Number(budgetQty) : Number(current.BudgetQty);
    if (!Number.isFinite(qtyNum) || qtyNum < 0) throw Object.assign(new Error('จำนวนงบต้องเป็นตัวเลขไม่ติดลบ'), { status: 400 });

    const masterGood = goodId ? await resolveMasterGood(goodId) : null;
    const effRegion = region || current.Region;
    const effRegionCode = regionCode || inferRegionCode(effRegion) || current.RegionCode || null;
    const effGoodId = goodId !== undefined ? (goodId ? String(goodId) : null) : (current.GoodId || null);
    const effGoodCode = goodCode !== undefined ? goodCode : (masterGood?.GoodCode ?? current.GoodCode ?? null);
    const effGoodName = goodName !== undefined ? goodName : (masterGood?.GoodName ?? current.GoodName ?? null);
    const effBrand = brand || masterGood?.Brand || current.Brand;
    const effItem = itemName || masterGood?.ItemName || current.ItemName;

    let effSalesUserId = current.SalesUserId ?? null;
    let effEmpId = current.EmpId ?? null;
    let effEmpCode = current.EmpCode ?? null;
    if (salesUserId !== undefined) {
      effSalesUserId = salesUserId ? Number(salesUserId) : null;
      if (effSalesUserId) {
        const uRow = (await wfQuery(`SELECT u.EmpId, e.EmpCode FROM wf.AppUser u LEFT JOIN dbo.EMEmp e WITH (NOLOCK) ON e.EmpID = u.EmpId WHERE u.Id = @uid`, { uid: { type: sql.Int, value: effSalesUserId } })).recordset?.[0];
        effEmpId = empId !== undefined ? empId : (uRow?.EmpId ? String(uRow.EmpId) : null);
        effEmpCode = empCode !== undefined ? empCode : (uRow?.EmpCode || null);
      } else {
        effEmpId = empId !== undefined ? empId : null;
        effEmpCode = empCode !== undefined ? empCode : null;
      }
    }

    const hasExt = await hasExtendedBudgetSchema();
    const { acquireGiveawayLocksTx, committedOnOpenDraftsByUserGood } = require('../services/giveaway-quota');
    await acquireGiveawayLocksTx(txQuery, {
      goodIds: [current.GoodId, effGoodId].filter(Boolean),
      budgetIds: [id],
    });
    const openDrafts = current.GoodId && current.SalesUserId != null
      ? await committedOnOpenDraftsByUserGood(txQuery, Number(current.SalesUserId), String(current.GoodId))
      : 0;
    const minRequired = Number(current.WithdrawnQty || 0) + openDrafts;
    if (qtyNum < minRequired) {
      throw Object.assign(
        new Error(`ไม่สามารถลดงบต่ำกว่ายอดใช้ไปแล้วรวมร่างเปิดอยู่ (${minRequired} ชิ้น: เบิกแล้ว ${Number(current.WithdrawnQty || 0)} + ร่าง ${openDrafts})`),
        { status: 409, code: 'GIVEAWAY_BUDGET_BELOW_USED', minRequired, withdrawnQty: Number(current.WithdrawnQty || 0), openDraftQty: openDrafts }
      );
    }
    await require('../services/giveaway-quota-loans').protectLoanBudget(
      (text,inputs)=>budgetTxQuery(tx,text,require('../services/rebate-sql').normalizeInputs(sql,inputs)),
      id,current,{SalesUserId:effSalesUserId,GoodId:effGoodId});
    const targetWhere = hasExt && effGoodId
      ? `Region=@rg AND PeriodYear=@y AND ISNULL(SalesUserId,0)=ISNULL(@su,0) AND (GoodId=@gid OR (GoodId IS NULL AND Brand=@br AND ItemName=@it))`
      : `Region=@rg AND PeriodYear=@y AND ${hasExt ? 'ISNULL(SalesUserId,0)=ISNULL(@su,0) AND ' : ''}Brand=@br AND ItemName=@it`;
    const conflicting = (await txQuery(`SELECT TOP 1 Id FROM wf.GiveawayBudget WITH (UPDLOCK,HOLDLOCK) WHERE ${targetWhere} AND Id<>@id`, {
      id:{type:sql.Int,value:id}, rg:{type:sql.NVarChar(60),value:effRegion}, y:{type:sql.Int,value:current.PeriodYear},
      su:{type:sql.Int,value:effSalesUserId}, gid:{type:sql.VarChar(50),value:effGoodId},
      br:{type:sql.NVarChar(50),value:effBrand}, it:{type:sql.NVarChar(100),value:effItem},
    })).recordset || [];
    if (conflicting.length) throw Object.assign(new Error('มีรายการงบสำหรับภาค พนักงาน และสินค้านี้อยู่แล้ว'), {status:409});
    if (hasExt) {
      const updated = await txQuery(`
        UPDATE wf.GiveawayBudget
        SET Region=@rg, RegionCode=@rc, SalesUserId=@su, EmpId=@ei, EmpCode=@ec,
            Brand=@br, ItemName=@it, GoodId=@gid, GoodCode=@gc, GoodName=@gn, BudgetQty=@bq, UpdatedAt=GETUTCDATE()
        WHERE Id=@id`, {
          id: { type: sql.Int, value: id },
          rg: { type: sql.NVarChar(60), value: effRegion }, rc: { type: sql.VarChar(10), value: effRegionCode },
          su: { type: sql.Int, value: effSalesUserId }, ei: { type: sql.NVarChar(20), value: effEmpId }, ec: { type: sql.NVarChar(20), value: effEmpCode },
          br: { type: sql.NVarChar(50), value: effBrand }, it: { type: sql.NVarChar(100), value: effItem },
          gid: { type: sql.VarChar(50), value: effGoodId }, gc: { type: sql.NVarChar(50), value: effGoodCode }, gn: { type: sql.NVarChar(200), value: effGoodName },
          bq: { type: sql.Decimal(12,2), value: qtyNum },
        });
      if (Number(updated.rowsAffected?.[0]) !== 1) throw Object.assign(new Error('รายการงบเปลี่ยนหรือถูกลบ กรุณาโหลดใหม่'), { status: 409 });
    } else {
      const updated = await txQuery(`
        UPDATE wf.GiveawayBudget
        SET Region=@rg, SalesUserId=@su, EmpId=@ei, EmpCode=@ec, Brand=@br, ItemName=@it, BudgetQty=@bq, UpdatedAt=GETUTCDATE()
        WHERE Id=@id`, {
          id: { type: sql.Int, value: id },
          rg: { type: sql.NVarChar(60), value: effRegion }, su: { type: sql.Int, value: effSalesUserId },
          ei: { type: sql.NVarChar(20), value: effEmpId }, ec: { type: sql.NVarChar(20), value: effEmpCode },
          br: { type: sql.NVarChar(50), value: effBrand }, it: { type: sql.NVarChar(100), value: effItem },
          bq: { type: sql.Decimal(12,2), value: qtyNum },
        });
      if (Number(updated.rowsAffected?.[0]) !== 1) throw Object.assign(new Error('รายการงบเปลี่ยนหรือถูกลบ กรุณาโหลดใหม่'), { status: 409 });
    }

    await logChangeEvent(tx, {
      entityType: 'GIVEAWAY_BUDGET',
      entityId: budgetKey(effRegion, current.PeriodYear, effBrand, effItem, effGoodId, effSalesUserId),
      action: 'UPDATE',
      beforeJson: {
        budgetQty: Number(current.BudgetQty), withdrawnQty: Number(current.WithdrawnQty),
        brand: current.Brand, itemName: current.ItemName, goodId: current.GoodId || null, salesUserId: current.SalesUserId || null,
      },
      afterJson: {
        budgetQty: qtyNum, brand: effBrand, itemName: effItem, goodId: effGoodId, goodCode: effGoodCode, goodName: effGoodName, salesUserId: effSalesUserId,
      },
      reasonCode: 'GIVEAWAY_QUOTA_EDIT',
      reasonText: reason ? String(reason).slice(0, 500) : null,
      userId: String(businessIds(req.user).effective),
      ipAddress: req.ip,
    });

    const warning = null;
    return { ok:true, id, warning };
    }, { isolationLevel: sql.ISOLATION_LEVEL.SERIALIZABLE });
    res.json(result);
  } catch (e) {
    console.error(e);
    res.status(e.status || 500).json({
      message: e.message,
      code: e.code,
      ...(e.minRequired !== undefined ? { minRequired: e.minRequired } : {}),
      ...(e.withdrawnQty !== undefined ? { withdrawnQty: e.withdrawnQty } : {}),
      ...(e.openDraftQty !== undefined ? { openDraftQty: e.openDraftQty } : {}),
    });
  }
});

// DELETE /api/giveaway/budgets/:id — ลบรายการโควต้า (บันทึก Audit Log เสมอ)
router.delete('/budgets/:id', requireCapability('giveaway.budget'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ message: 'รหัสรายการไม่ถูกต้อง' });
    const force = req.query.force === 'true';
    const result = await wfTransaction(async tx => {
    await requireBudgetAuditIdentity(req.user);
    const idInput = { id: { type: sql.Int, value: id } };
    const locked = (await budgetTxQuery(tx, 'SELECT Id FROM wf.GiveawayBudget WITH (UPDLOCK,HOLDLOCK) WHERE Id=@id', idInput)).recordset?.[0];
    if (!locked) throw Object.assign(new Error('ไม่พบรายการโควต้า'), { status: 404 });
    const current = (await budgetTxQuery(tx, 'SELECT v.*, CONVERT(varchar(16), CONVERT(varbinary(8), b.EditVersion), 2) AS EditVersion FROM wf.v_GiveawayBudgetStatus v JOIN wf.GiveawayBudget b ON b.Id=v.Id WHERE v.Id = @id', idInput)).recordset?.[0];
    if (!current) throw budgetConflict();
    requireBudgetEditToken(current, req.body?.expectedToken);

    const { acquireGiveawayLocksTx, committedOnOpenDraftsByUserGood } = require('../services/giveaway-quota');
    const delTxQuery = (text, inputs = {}) => budgetTxQuery(tx, text, inputs);
    await acquireGiveawayLocksTx(delTxQuery, {
      goodIds: current.GoodId ? [String(current.GoodId)] : [],
      budgetIds: [id],
    });
    const openDrafts = current.GoodId && current.SalesUserId != null
      ? await committedOnOpenDraftsByUserGood(delTxQuery, Number(current.SalesUserId), String(current.GoodId))
      : 0;
    const usedTotal = Number(current.WithdrawnQty || 0) + openDrafts;
    await require('../services/giveaway-quota-loans').protectLoanBudget(
      (text,inputs)=>budgetTxQuery(tx,text,require('../services/rebate-sql').normalizeInputs(sql,inputs)),id,current,null);
    if (usedTotal > 0) {
      throw Object.assign(
        new Error(`ไม่สามารถลบรายการโควต้าได้ เนื่องจากมียอดเบิกแล้วหรือค้างในบิลร่าง (${usedTotal} ชิ้น: เบิกแล้ว ${Number(current.WithdrawnQty || 0)} + ร่าง ${openDrafts})`),
        { status: 409, code: 'GIVEAWAY_BUDGET_BELOW_USED', withdrawnQty: Number(current.WithdrawnQty || 0), openDraftQty: openDrafts }
      );
    }

    const deleted = await tx.request().input('id', sql.Int, id).query(`DELETE FROM wf.GiveawayBudget WHERE Id = @id`);
    if (Number(deleted.rowsAffected?.[0]) !== 1) throw Object.assign(new Error('รายการงบเปลี่ยนหรือถูกลบ กรุณาโหลดใหม่'), { status: 409 });
    await logChangeEvent(tx, {
      entityType: 'GIVEAWAY_BUDGET',
      entityId: budgetKey(current.Region, current.PeriodYear, current.Brand, current.ItemName, current.GoodId || null, current.SalesUserId || null),
      action: 'DELETE',
      beforeJson: {
        budgetQty: Number(current.BudgetQty), withdrawnQty: Number(current.WithdrawnQty || 0),
        brand: current.Brand, itemName: current.ItemName, goodId: current.GoodId || null, goodName: current.GoodName || null,
        salesUserId: current.SalesUserId || null,
      },
      afterJson: null,
      reasonCode: 'GIVEAWAY_QUOTA_DELETE',
      reasonText: req.body?.reason ? String(req.body.reason).slice(0, 500) : (req.query.reason ? String(req.query.reason).slice(0, 500) : null),
      userId: String(businessIds(req.user).effective),
      ipAddress: req.ip,
    });
    return { ok:true, id };
    }, { isolationLevel: sql.ISOLATION_LEVEL.SERIALIZABLE });
    if (result.conflict) return res.status(409).json(result.conflict);
    res.json(result);
  } catch (e) {
    console.error(e);
    res.status(e.status || 500).json({
      message: e.message,
      code: e.code,
      ...(e.minRequired !== undefined ? { minRequired: e.minRequired } : {}),
      ...(e.withdrawnQty !== undefined ? { withdrawnQty: e.withdrawnQty } : {}),
      ...(e.openDraftQty !== undefined ? { openDraftQty: e.openDraftQty } : {}),
    });
  }
});

// GET /api/giveaway/budget-history?region=&year= — audit trail of quota settings and borrow moves (R12 item 8)
router.get('/budget-history', requireCapability('giveaway.budget'), async (req, res) => {
  try {
    const { region } = req.query;
    if (!region) return res.status(400).json({ message: 'region จำเป็น' });
    const year = YEAR(req.query.year);
    const aliases = getRegionAliases(region);
    const dataWindow = await require('../services/global-data-window-store').readGlobalDataWindow();
    const changeInputs = { globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant } };
    const prefixConds = aliases.map((alias, idx) => {
      const key = `prefix${idx}`;
      changeInputs[key] = { type: sql.NVarChar(120), value: `${alias}|${year}|%` };
      return `e.EntityId LIKE @${key}`;
    });
    const changes = (await wfQuery(`
      SELECT TOP 300 e.EventId AS Id, e.EntityId, e.Action, e.BeforeJson, e.AfterJson, e.ReasonText, e.UserId, e.CreatedAt, u.DisplayName AS UserName
      FROM wf.ChangeEvent e
      LEFT JOIN wf.AppUser u ON CAST(u.Id AS VARCHAR(50)) = e.UserId
      WHERE e.EntityType = 'GIVEAWAY_BUDGET' AND e.CreatedAt >= @globalStartUtc AND (${prefixConds.join(' OR ')})
      ORDER BY e.EventId DESC
    `, changeInputs)).recordset || [];

    const borrowInputs = { y: { type: sql.Int, value: year }, globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant } };
    const regionConds = aliases.map((alias, idx) => {
      borrowInputs[`rg${idx}`] = { type: sql.NVarChar(60), value: alias };
      borrowInputs[`tag1_${idx}`] = { type: sql.NVarChar(80), value: `%[REQ_RG:${alias}]%` };
      borrowInputs[`tag2_${idx}`] = { type: sql.NVarChar(80), value: `%[LEN_RG:${alias}]%` };
      return `b.Region = @rg${idx} OR b.Reason LIKE @tag1_${idx} OR b.Reason LIKE @tag2_${idx} OR EXISTS (SELECT 1 FROM wf.GiveawayBudget g WHERE g.Region = @rg${idx} AND g.PeriodYear = @y AND g.SalesUserId IN (b.RequesterId, b.LenderId))`;
    });
    const borrows = (await wfQuery(`
      SELECT TOP 300 b.*, rq.DisplayName AS RequesterName, ln.DisplayName AS LenderName
      FROM wf.GiveawayBorrowRequest b
      JOIN wf.AppUser rq ON rq.Id = b.RequesterId
      JOIN wf.AppUser ln ON ln.Id = b.LenderId
      WHERE b.PeriodYear = @y AND b.RequestedAt >= @globalStartUtc AND (${regionConds.join(' OR ')})
      ORDER BY b.RequestedAt DESC
    `, borrowInputs)).recordset || [];
    res.json({ changes, borrows });
  } catch (e) { console.error(e); res.status(500).json({ message: e.message }); }
});

// GET /api/giveaway/my-quota — Get user's quota (current user or target sales user)
router.get('/my-quota', async (req, res) => {
  try {
    const year = YEAR(req.query.year);
    let targetUserId = req.query.salesUserId ? Number(req.query.salesUserId) : businessIds(req.user).effective;
    if (req.user.identityMapping) {
      if (req.query.salesUserId && Number(req.query.salesUserId) !== Number(req.user.sub))
        return res.status(409).json({ code: 'IDENTITY_MAPPING_REQUIRED' });
      targetUserId = businessIds(req.user).effective;
      const window = await require('../services/global-data-window-store').readGlobalDataWindow();
      if (Number(year) - 543 < Number(String(window.businessDate).slice(0, 4)))
        return res.status(400).json({ message: 'ปีโควต้าต้องไม่ก่อนวันเริ่มข้อมูล' });
    }
    if (!(await canViewSalesUser(req.user, targetUserId))) {
      return res.status(403).json({ message: 'ดูโควต้าของพนักงานขายคนอื่นได้เฉพาะคนในทีม' });
    }
    const actor = actorPerspective(req.user);
    if (actor !== req.user && !await canViewSalesUser(actor, targetUserId))
      return res.status(403).json({ message: 'ไม่มีสิทธิ์ดูโควต้าของพนักงานขาย' });
    const r = await wfQuery(`
      SELECT * FROM wf.v_GiveawayBudgetStatus
      WHERE SalesUserId = @u AND PeriodYear = @y
    `, { u: { type: sql.Int, value: targetUserId }, y: { type: sql.Int, value: year } });
    res.json(r.recordset || []);
  } catch (e) { console.error(e); res.status(500).json({ message: e.message }); }
});

// GET /api/giveaway/available-lenders — Get users who have quota for an item
router.get('/available-lenders', async (req, res) => {
  try {
    const { brand, itemName } = req.query;
    const year = YEAR(req.query.year);
    if (!brand || !itemName) return res.status(400).json({ message: 'brand and itemName are required' });
    const loanScopes=await require('../services/giveaway-loan-organization').counterpartyScopes(wfQuery,req.user),loanInputs={};
    const loanFilters=loanScopes.map((s,i)=>{const f=scopeFilter(s,{userCol:'v.SalesUserId',prefix:'legacyLender'+i});Object.assign(loanInputs,f.inputs);return '('+f.sql+')';});
    const r = await wfQuery(`
      SELECT v.SalesUserId, v.EmpId, v.EmpCode, v.Region, v.RemainingQty, u.DisplayName
      FROM wf.v_GiveawayBudgetStatus v
      JOIN wf.AppUser u ON u.Id = v.SalesUserId
      WHERE v.Brand = @b AND v.ItemName = @i AND v.PeriodYear = @y AND v.RemainingQty > 0 AND v.SalesUserId != @u
       AND ${activeAppUserSql('u')} AND ${loanFilters.join(' AND ')}
      ORDER BY v.RemainingQty DESC
    `, {
      b: { type: sql.NVarChar(50), value: brand },
      i: { type: sql.NVarChar(100), value: itemName },
      y: { type: sql.Int, value: year },
      u: { type: sql.Int, value: businessIds(req.user).effective },...loanInputs
    });
    res.json(r.recordset || []);
  } catch (e) { console.error(e); res.status(500).json({ message: e.message }); }
});

// POST /api/giveaway/borrow-requests — Disabled legacy region-based borrow (use /api/giveaway/quota-loans/requests)
router.post('/borrow-requests', requireCapability('giveaway.borrow'), async (_req, res) => {
  return res.status(410).json({
    code: 'LEGACY_BORROW_DISABLED',
    message: 'ระบบยืมโควต้าแบบเดิมปิดใช้งานแล้ว กรุณาใช้ระบบยืม/คืนโควต้ารายบุคคล (/api/giveaway/quota-loans/requests)',
  });
});

// GET /api/giveaway/borrow-requests — Get pending borrow requests for the current user (either requester, lender, or approver)
router.get('/borrow-requests', async (req, res) => {
  try {
    const dataWindow = await require('../services/global-data-window-store').readGlobalDataWindow();
    // R12 O-4: requests where the requester or the lender is in the user's own + team scope
    const scope = await getVisibleScope(req.user);
    const byReq = scopeFilter(scope, { userCol: 'b.RequesterId', prefix: 'bq' });
    const byLen = scopeFilter(scope, { userCol: 'b.LenderId', prefix: 'bl' });
    const actor = actorPerspective(req.user);
    const actorScope = actor === req.user ? scope : await getVisibleScope(actor);
    const actorReq = scopeFilter(actorScope, { userCol: 'b.RequesterId', prefix: 'abq' });
    const actorLen = scopeFilter(actorScope, { userCol: 'b.LenderId', prefix: 'abl' });
    const r = await wfQuery(`
      SELECT b.*, req.DisplayName as RequesterName, len.DisplayName as LenderName
      FROM wf.GiveawayBorrowRequest b
      JOIN wf.AppUser req ON req.Id = b.RequesterId
      JOIN wf.AppUser len ON len.Id = b.LenderId
      WHERE b.RequestedAt >= @globalStartUtc AND ${scope.all ? '1=1' : `(${byReq.sql} OR ${byLen.sql})`}
        AND ${actorScope.all ? '1=1' : `(${actorReq.sql} OR ${actorLen.sql})`}
      ORDER BY b.RequestedAt DESC
    `, { ...byReq.inputs, ...byLen.inputs, ...actorReq.inputs, ...actorLen.inputs,
      globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant } });
    res.json(r.recordset || []);
  } catch (e) { console.error(e); res.status(500).json({ message: e.message }); }
});

// PATCH /api/giveaway/borrow-requests/:id/resolve — Approve or Reject in one atomic transaction (U-6)
// R12 O-4: a team-scoped manager resolves only requests whose requester or lender is in the team
async function requireBorrowRequestInScope(req, res, next) {
  try {
    const scope = await getVisibleScope(req.user);
    const actor = actorPerspective(req.user);
    const actorScope = actor === req.user ? scope : await getVisibleScope(actor);
    if (scope.all && actorScope.all) return next();
    const cur = (await wfQuery(`SELECT RequesterId, LenderId FROM wf.GiveawayBorrowRequest WHERE Id=@id`,
      { id: { type: sql.Int, value: Number(req.params.id) || 0 } })).recordset?.[0];
    if (cur && (!inScope(scope, { userId: cur.RequesterId, extraUserIds: [cur.LenderId] }) ||
        !inScope(actorScope, { userId: cur.RequesterId, extraUserIds: [cur.LenderId] }))) {
      return res.status(404).json({ message: 'ไม่พบข้อมูลคำขอยืมโควตา' });
    }
    next();
  } catch (e) { res.status(500).json({ message: e.message }); }
}

router.patch('/borrow-requests/:id/resolve', requireBorrowRequestInScope, async (req, res) => {
  try {
    const { approve, note } = req.body;
    const reqId = Number(req.params.id);
    if (!reqId) return res.status(400).json({ message: 'รหัสคำขอไม่ถูกต้อง' });
    const dataWindow = await require('../services/global-data-window-store').readGlobalDataWindow();

    // Resolve and audit the rejection under the same lock/transaction.
    if (!approve) {
      await wfTransaction(async tx => {
        await requireBudgetAuditIdentity(req.user);
        const txQuery = (text, inputs = {}) => budgetTxQuery(tx, text, inputs);
        const inputs = { id: { type: sql.Int, value: reqId }, globalStartUtc: { type: sql.DateTime2, value: dataWindow.utcInstant } };
        const cur = (await txQuery('SELECT RequesterId, LenderId, Status FROM wf.GiveawayBorrowRequest WITH (UPDLOCK,HOLDLOCK) WHERE Id=@id AND RequestedAt >= @globalStartUtc', inputs)).recordset?.[0];
        if (!cur) throw Object.assign(new Error('ไม่พบข้อมูลคำขอยืมโควตา'), { status: 404 });
        const loans=require('../services/giveaway-quota-loans');await loans.lockPrincipals(txQuery,req.user,loans.identity(req.user));
        for(const p of [req.user,actorPerspective(req.user)])if(!inScope(await getVisibleScope(p,txQuery),{userId:cur.RequesterId,extraUserIds:[cur.LenderId]}))
          throw Object.assign(Error('ไม่พบข้อมูลคำขอยืมโควตา'),{status:404});
        if (!canResolveBorrow(req.user, cur, false)) throw Object.assign(new Error('คุณไม่มีสิทธิ์ปฏิเสธคำขอนี้'), { status: 403 });
        if (cur.Status !== 'PENDING') throw Object.assign(new Error('คำขอนี้ถูกดำเนินการไปแล้ว'), { status: 409 });
        const update = await txQuery(`UPDATE wf.GiveawayBorrowRequest SET Status='REJECTED', ApproverId=@u, Note=@n, ResolvedAt=GETUTCDATE() WHERE Id=@id AND Status='PENDING' AND RequestedAt >= @globalStartUtc`, { ...inputs, u: { type: sql.Int, value: businessIds(req.user).effective }, n: { type: sql.NVarChar(500), value: note || null } });
        if (!update.rowsAffected?.[0]) throw Object.assign(new Error('คำขอนี้ถูกดำเนินการไปแล้ว'), { status: 409 });
        await logChangeEvent(tx, { entityType: 'GIVEAWAY_BORROW_REQUEST', entityId: String(reqId), action: 'REJECT', beforeJson: { status: cur.Status }, afterJson: { status: 'REJECTED' }, reasonCode: 'GIVEAWAY_BORROW', reasonText: note ? String(note).slice(0, 500) : null, userId: String(businessIds(req.user).effective), ipAddress: req.ip });
      }, { isolationLevel: sql.ISOLATION_LEVEL.SERIALIZABLE });
      return res.json({ ok: true, status: 'REJECTED' });
    }

    // Approve flow: Atomic transaction with UPDLOCK/ROWLOCK
    await wfTransaction(async (tx) => {
      await requireBudgetAuditIdentity(req.user);
      // 1. Lock and fetch the borrow request
      const bReq = (await tx.request()
        .input('id', sql.Int, reqId)
        .input('globalStartUtc', sql.DateTime2, dataWindow.utcInstant)
        .query(`SELECT * FROM wf.GiveawayBorrowRequest WITH (UPDLOCK, ROWLOCK) WHERE Id = @id AND RequestedAt >= @globalStartUtc`)).recordset?.[0];

      if (!bReq) {
        throw Object.assign(new Error('ไม่พบข้อมูลคำขอยืมโควตา'), { status: 404 });
      }
      if (bReq.Status !== 'PENDING') {
        throw Object.assign(new Error('คำขอนี้ได้รับการดำเนินการไปแล้ว'), { status: 409 });
      }

      // Check permission: only Lender or ADMIN/MANAGER/C_LEVEL can resolve
      if (!canResolveBorrow(req.user, bReq, true)) {
        throw Object.assign(new Error('คุณไม่มีสิทธิ์อนุมัติคำขอนี้'), { status: 403 });
      }
      const txQuery=(text,inputs={})=>budgetTxQuery(tx,text,inputs),loans=require('../services/giveaway-quota-loans');
      await loans.lockPrincipals(txQuery,req.user,loans.identity(req.user));
      const org=require('../services/giveaway-loan-organization');
      await org.requireSuperiorOverride(txQuery,req.user,bReq.LenderId,bReq.RequesterId);
      await org.requireCounterparty(txQuery,req.user,bReq.RequesterId);

      // 2. Resolve lender region and requester region
      let lenderRegion = bReq.LenderRegion || null;
      let requesterRegion = bReq.RequesterRegion || null;

      // Extract from reason tag if not in columns
      if (!lenderRegion || !requesterRegion) {
        const reasonStr = String(bReq.Reason || '');
        const reqMatch = reasonStr.match(/\[REQ_RG:([^\]]+)\]/);
        const lenMatch = reasonStr.match(/\[LEN_RG:([^\]]+)\]/);
        if (reqMatch) requesterRegion = reqMatch[1];
        if (lenMatch) lenderRegion = lenMatch[1];
      }

      // Fallback: look up regions from GiveawayBudget
      if (!lenderRegion) {
        const lBudgetRow = (await tx.request()
          .input('len', sql.Int, bReq.LenderId)
          .input('y', sql.Int, bReq.PeriodYear)
          .input('br', sql.NVarChar(50), bReq.Brand)
          .input('it', sql.NVarChar(100), bReq.ItemName)
          .query(`
            SELECT TOP 1 Region FROM wf.GiveawayBudget
            WHERE SalesUserId = @len AND PeriodYear = @y AND Brand = @br AND ItemName = @it
          `)).recordset?.[0];
        lenderRegion = lBudgetRow?.Region || bReq.Region;
      }

      if (!requesterRegion) {
        const rBudgetRow = (await tx.request()
          .input('req', sql.Int, bReq.RequesterId)
          .input('y', sql.Int, bReq.PeriodYear)
          .query(`
            SELECT TOP 1 Region FROM wf.GiveawayBudget
            WHERE SalesUserId = @req AND PeriodYear = @y
          `)).recordset?.[0];
        requesterRegion = rBudgetRow?.Region || bReq.Region;
      }

      if (!lenderRegion || !requesterRegion || lenderRegion === requesterRegion)
        throw Object.assign(new Error('ไม่สามารถระบุภาคผู้ให้ยืมและผู้ขอให้แตกต่างกันได้'), { status: 409 });
      // The same region/year lock is taken by withdrawals. Acquire regions in
      // a deterministic order, including empty key ranges, before transferring.
      for (const rg of [lenderRegion, requesterRegion].sort()) {
        await budgetTxQuery(tx, 'SELECT Id FROM wf.GiveawayBudget WITH (UPDLOCK,HOLDLOCK) WHERE Region=@rg AND PeriodYear=@y ORDER BY Id', {
          rg: { type: sql.NVarChar(60), value: rg }, y: { type: sql.Int, value: bReq.PeriodYear },
        });
      }

      // 3. Lock lender budget row and verify quota
      const lenderBudgets = (await tx.request()
        .input('rg', sql.NVarChar(60), lenderRegion)
        .input('y', sql.Int, bReq.PeriodYear)
        .input('br', sql.NVarChar(50), bReq.Brand)
        .input('it', sql.NVarChar(100), bReq.ItemName)
        .query(`
          SELECT TOP 2 Id, BudgetQty, SalesUserId, EmpCode, EmpId
          FROM wf.GiveawayBudget WITH (UPDLOCK, ROWLOCK)
          WHERE Region = @rg AND PeriodYear = @y AND Brand = @br AND ItemName = @it
        `)).recordset || [];
      if (lenderBudgets.length > 1) throw Object.assign(new Error('พบงบผู้ให้ยืมหลายรายการ กรุณาตรวจสอบก่อนอนุมัติ'), { status: 409 });
      const lenderBudget = lenderBudgets[0];

      if (!lenderBudget) {
        throw Object.assign(new Error(`ไม่พบงบโควตาของผู้ให้ยืมในภาค "${lenderRegion}" สำหรับ ${bReq.Brand} ${bReq.ItemName}`), { status: 400 });
      }

      // Calculate lender's withdrawn quantity
      const lenderWithdrawal = (await tx.request()
        .input('rg', sql.NVarChar(60), lenderRegion)
        .input('y', sql.Int, bReq.PeriodYear)
        .input('br', sql.NVarChar(50), bReq.Brand)
        .input('it', sql.NVarChar(100), bReq.ItemName)
        .query(`
          SELECT ISNULL(SUM(Qty), 0) AS Withdrawn
          FROM wf.GiveawayWithdrawal WITH (UPDLOCK,HOLDLOCK)
          WHERE Region = @rg AND PeriodYear = @y AND Brand = @br AND ItemName = @it
        `)).recordset?.[0];

      const currentLenderRemaining = Number(lenderBudget.BudgetQty) - Number(lenderWithdrawal?.Withdrawn || 0);
      const borrowQty = Number(bReq.Qty);

      if (currentLenderRemaining < borrowQty) {
        throw Object.assign(new Error(`โควตาคงเหลือของผู้ให้ยืมไม่เพียงพอ (คงเหลือ ${currentLenderRemaining} ชิ้น, ขอยืม ${borrowQty} ชิ้น)`), { status: 400 });
      }
      // R12 item 8: ตรวจเพดานการยืมซ้ำตอนอนุมัติ (โควต้าอาจลดลงหลังยื่นคำขอ)
      const pct = await borrowMaxPct((text) => tx.request().query(text));
      const limit = borrowLimit(currentLenderRemaining, pct);
      if (borrowQty > limit) {
        throw Object.assign(new Error(`ยืมได้ไม่เกิน ${limit} ชิ้น (${pct}% ของโควต้าคงเหลือ ${currentLenderRemaining} ชิ้น)`), { status: 400 });
      }

      // 4. Deduct from lender region row
      await tx.request()
        .input('id', sql.Int, lenderBudget.Id)
        .input('qty', sql.Decimal(12, 2), borrowQty)
        .query(`
          UPDATE wf.GiveawayBudget
          SET BudgetQty = BudgetQty - @qty, UpdatedAt = GETUTCDATE()
          WHERE Id = @id
        `);

      // 5. Add to requester region row (or create if missing)
      const requesterBudgets = (await tx.request()
        .input('rg', sql.NVarChar(60), requesterRegion)
        .input('y', sql.Int, bReq.PeriodYear)
        .input('br', sql.NVarChar(50), bReq.Brand)
        .input('it', sql.NVarChar(100), bReq.ItemName)
        .query(`
          SELECT TOP 2 Id, BudgetQty
          FROM wf.GiveawayBudget WITH (UPDLOCK, ROWLOCK)
          WHERE Region = @rg AND PeriodYear = @y AND Brand = @br AND ItemName = @it
        `)).recordset || [];
      if (requesterBudgets.length > 1) throw Object.assign(new Error('พบงบผู้ขอยืมหลายรายการ กรุณาตรวจสอบก่อนอนุมัติ'), { status: 409 });
      const requesterBudget = requesterBudgets[0];

      if (requesterBudget) {
        await tx.request()
          .input('id', sql.Int, requesterBudget.Id)
          .input('qty', sql.Decimal(12, 2), borrowQty)
          .query(`
            UPDATE wf.GiveawayBudget
            SET BudgetQty = BudgetQty + @qty, UpdatedAt = GETUTCDATE()
            WHERE Id = @id
          `);
      } else {
        // Fetch requester info from AppUser
        const reqUser = (await tx.request()
          .input('uid', sql.Int, bReq.RequesterId)
          .query(`SELECT Id, EmpId FROM wf.AppUser WHERE Id = @uid`)).recordset?.[0];

        await tx.request()
          .input('su', sql.Int, bReq.RequesterId)
          .input('ei', sql.NVarChar(20), reqUser?.EmpId || null)
          .input('ec', sql.NVarChar(20), reqUser?.EmpId || null)
          .input('rg', sql.NVarChar(60), requesterRegion)
          .input('y', sql.Int, bReq.PeriodYear)
          .input('br', sql.NVarChar(50), bReq.Brand)
          .input('it', sql.NVarChar(100), bReq.ItemName)
          .input('qty', sql.Decimal(12, 2), borrowQty)
          .query(`
            INSERT INTO wf.GiveawayBudget (SalesUserId, EmpId, EmpCode, Region, PeriodYear, Brand, ItemName, BudgetQty)
            VALUES (@su, @ei, @ec, @rg, @y, @br, @it, @qty)
          `);
      }

      // 6. Mark borrow request as APPROVED
      const finalUpdate = await tx.request()
        .input('id', sql.Int, reqId)
        .input('u', sql.Int, businessIds(req.user).effective)
        .input('n', sql.NVarChar(500), note || null)
        .query(`
          UPDATE wf.GiveawayBorrowRequest
          SET Status = 'APPROVED', ApproverId = @u, Note = @n, ResolvedAt = GETUTCDATE()
          WHERE Id = @id AND Status = 'PENDING'
        `);

      if (!finalUpdate.rowsAffected?.[0]) {
        throw Object.assign(new Error('คำขอนี้ได้รับการดำเนินการไปแล้ว'), { status: 409 });
      }

      await logChangeEvent(tx, {
        entityType: 'GIVEAWAY_BORROW_REQUEST', entityId: String(reqId), action: 'APPROVE',
        beforeJson: { status: 'PENDING' }, afterJson: { status: 'APPROVED', qty: borrowQty },
        reasonCode: 'GIVEAWAY_BORROW', reasonText: note ? String(note).slice(0, 500) : null,
        userId: String(businessIds(req.user).effective), ipAddress: req.ip,
      });
      // R12 item 8: the quota move is part of the budget audit trail
      await logChangeEvent(tx, {
        entityType: 'GIVEAWAY_BUDGET',
        entityId: budgetKey(lenderRegion, bReq.PeriodYear, bReq.Brand, bReq.ItemName),
        action: 'BORROW_OUT',
        afterJson: { borrowRequestId: reqId, qty: borrowQty, toRegion: requesterRegion },
        reasonCode: 'GIVEAWAY_BORROW',
        reasonText: note || null,
        userId: String(businessIds(req.user).effective),
        ipAddress: req.ip,
      });
      await logChangeEvent(tx, {
        entityType: 'GIVEAWAY_BUDGET',
        entityId: budgetKey(requesterRegion, bReq.PeriodYear, bReq.Brand, bReq.ItemName),
        action: 'BORROW_IN',
        afterJson: { borrowRequestId: reqId, qty: borrowQty, fromRegion: lenderRegion },
        reasonCode: 'GIVEAWAY_BORROW',
        reasonText: note || null,
        userId: String(businessIds(req.user).effective),
        ipAddress: req.ip,
      });
    }, { isolationLevel: sql.ISOLATION_LEVEL.SERIALIZABLE });

    res.json({ ok: true, status: 'APPROVED' });
  } catch (e) {
    if (e.status) return res.status(e.status).json({ message: e.message });
    console.error('[giveaway-borrow-resolve] error:', e);
    res.status(500).json({ message: 'เกิดข้อผิดพลาดในการอนุมัติคำขอยืมโควตา: ' + e.message });
  }
});

router.__testing = { canResolveBorrow, budgetEditToken };
// ── Set Zero (owner, 20 Nov 2026; migration 253) ─────────────────────────────────────────────────────────────
// Budgets stay; used quantities count again from this moment; withdrawal history stays. Sale-App only, repeatable.
router.get('/zero-log', requireRole('ADMIN', 'C_LEVEL', 'ACCOUNTING', 'MANAGER'), async (req, res) => {
  try {
    const r = await wfQuery(`SELECT TOP 20 z.Id, z.ZeroAt, z.Note, z.ActorId, u.DisplayName AS ActorName
      FROM wf.GiveawayZeroLog z LEFT JOIN wf.AppUser u ON u.Id = z.ActorId ORDER BY z.ZeroAt DESC, z.Id DESC`);
    res.json(r.recordset || []);
  } catch (e) { console.error(e); res.status(500).json({ message: 'อ่านประวัติ Set Zero ไม่สำเร็จ' }); }
});

// Owner, 21 Nov 2026: one Set Zero covers every company database of this environment (see
// services/giveaway-set-zero.js). Read-only preview first; the write runs from the primary database only.
router.get('/set-zero/targets', requireRole('ADMIN'), async (req, res) => {
  try { res.json(await require('../services/giveaway-set-zero').previewSetZero()); }
  catch (e) { console.error('[giveaway-set-zero-preview]', e.code || e.message); res.status(e.status || 500).json({ code: e.code, message: e.status ? e.message : 'อ่านรายชื่อฐานข้อมูลไม่สำเร็จ' }); }
});

router.post('/set-zero', requireRole('ADMIN'), async (req, res) => {
  try {
    if (req.user.isImpersonating) return res.status(403).json({ message: 'ทำ Set Zero ระหว่าง Access As ไม่ได้' });
    if (req.body?.confirm !== 'SET ZERO') return res.status(400).json({ message: 'พิมพ์ SET ZERO เพื่อยืนยัน' });
    if (req.user.identityMapping) return res.status(409).json({ code: 'GIVEAWAY_ZERO_PRIMARY_ONLY', message: 'ทำ Set Zero จากฐานหลัก ระบบจะทำครบทุกฐานให้เอง' });
    const result = await require('../services/giveaway-set-zero').setZeroAllCompanies({ user: req.user, requestId: req.body?.requestId, note: req.body?.note });
    const primary = result.databases[0] || {};
    res.json({ ...result, before: primary.before || { lines: 0, withdrawn: 0 },
      message: `Set Zero ของแถมแล้ว ${result.databases.length} ฐาน ยอดเบิกเริ่มนับใหม่ตั้งแต่ตอนนี้` });
  } catch (e) {
    console.error('[giveaway-set-zero]', e.code || '', e.message);
    res.status(e.status || 500).json({ code: e.code, message: e.status ? e.message : 'Set Zero ไม่สำเร็จ',
      ...(e.requestId ? { requestId: e.requestId, completed: e.completed || [] } : {}) });
  }
});

module.exports = router;
