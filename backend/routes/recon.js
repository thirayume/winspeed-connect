/**
 * recon.js — Reconciliation Workbench (FR-027)
 * กระทบยอด shipped SO ↔ WINSpeed invoice (dbo.SOInvHD) ↔ WINSpeed weigh (dbo.WGHD)
 *   - case คำนวณสด · degrade ได้ถ้า TruckScale ล่ม
 *   - คนตัดสิน exception ผ่าน wf.ReconResolution (resolve/ignore + owner)
 * เขียนเฉพาะ wf (ReconResolution) · อ่าน dbo
 */
const router = require('express').Router();
const { sql, wfQuery, wfTransaction } = require('../db');
// เดิมเทียบยอดกับตาราง tblscale ใน MySQL ของ TruckScale
// MySQL ถูกลบออกถาวรเมื่อ 04/09/2569 — ย้ายมาอ่าน dbo.WGHD ซึ่งเป็นแหล่งเดียวแล้ว
// dbo.WGHD มีครบทั้ง MoveBill · CarNo · WeightNet · DateOut จึงเทียบได้เหมือนเดิม
// และดีกว่าเดิมตรงที่อยู่ฐานเดียวกัน ไม่ต้องข้ามเครื่อง
const { requireAuth, requireRole } = require('../middleware/auth');
const { nativeDedupSql } = require('../services/native-status');

router.use(requireAuth);

const WEIGH_TOL_KG = 50; // ผลต่างน้ำหนักที่ยอมรับ

const isNum = (s) => /^\d+$/.test(String(s));
const quote = (s) => `'${String(s).replace(/'/g, "''")}'`;
function inBusinessWindow(value, startDate) {
  if (!value) return false;
  const date = value instanceof Date
    ? (Number.isFinite(value.getTime()) ? value.toISOString().slice(0, 10) : '')
    : String(value).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && date >= startDate;
}

/**
 * หาใบกำกับของ SO แบบ batched
 * เดิมใช้ OUTER APPLY ต่อแถว (correlated) -> 34 วินาที / timeout
 * ตอนนี้ยิง set-based 2 ครั้ง -> ~40ms โดยยังจับคู่ได้ครบ 3 ทางเหมือนเดิม
 */
async function lookupInvoices(rows) {
  const map = {};
  const ids = [...new Set(rows.flatMap(r => [r.SoId, r.Delivery104Id]).map(v => String(v ?? '')).filter(isNum))];
  if (!ids.length) return map;

  // 2a) ทางหลัก: SOInvDT.RefID -> SOHD.SOID (ครอบคลุมเกือบทั้งหมด)
  const primary = (await wfQuery(`
    ;WITH m AS (
      SELECT d.RefID AS SoId, h.SOInvID, h.DocuNo, h.DocuDate, h.DocuType, h.PostID,
             ROW_NUMBER() OVER (PARTITION BY d.RefID ORDER BY h.DocuDate DESC, h.SOInvID DESC) rn
      FROM dbo.SOInvDT d WITH (NOLOCK)
      JOIN dbo.SOInvHD h WITH (NOLOCK) ON h.SOInvID = d.SOInvID AND h.DocuType IN (107, 202)
      WHERE d.RefID IN (${ids.map(quote).join(',')}))
    SELECT SoId, SOInvID, DocuNo, DocuDate, DocuType, PostID FROM m WHERE rn = 1`)).recordset || [];
  for (const x of primary) map[String(x.SoId)] = x;

  // 2b) fallback เฉพาะที่ยังไม่เจอ: RefSOID / SONo (สแกน SOInvHD ครั้งเดียว)
  const left = rows.filter(r => !map[String(r.Delivery104Id || '')] && !map[String(r.SoId)]);
  if (left.length) {
    const lIds = [...new Set(left.flatMap(r => [r.SoId, r.Delivery104Id]).map(v => String(v ?? '')).filter(isNum))];
    const lNos = [...new Set(left.map(r => r.WsDocuNo).filter(Boolean))];
    const idL = lIds.length ? lIds.join(',') : 'NULL';
    const noL = lNos.length ? lNos.map(quote).join(',') : `''`;
    // Two lookups joined by UNION: the single "RefSOID IN (...) OR SONo IN (...)" form took 8.4 s on the
    // UAT copy of PROD (18 Nov 2026), the UNION 0.4 s for the same 64 rows.
    const alt = (await wfQuery(`
      SELECT CAST(h.RefSOID AS VARCHAR(50)) AS BySoId, h.SONo, h.SOInvID, h.DocuNo, h.DocuDate, h.DocuType, h.PostID
      FROM dbo.SOInvHD h WITH (NOLOCK)
      WHERE h.DocuType IN (107, 202) AND h.RefSOID IN (${idL})
      UNION
      SELECT CAST(h.RefSOID AS VARCHAR(50)) AS BySoId, h.SONo, h.SOInvID, h.DocuNo, h.DocuDate, h.DocuType, h.PostID
      FROM dbo.SOInvHD h WITH (NOLOCK)
      WHERE h.DocuType IN (107, 202) AND h.SONo IN (${noL})`)).recordset || [];
    for (const r of left) {
      const hit = alt.find(x =>
        String(x.BySoId) === String(r.SoId)
        || (r.Delivery104Id && String(x.BySoId) === String(r.Delivery104Id))
        || (r.WsDocuNo && x.SONo === r.WsDocuNo)
      );
      if (hit) map[String(r.SoId)] = hit;
    }
  }
  return map;
}

// 20 Nov 2026 load test (30 users on UAT): every open of the Reconciliation screen rebuilt the case list, and the
// invoice fallback scans dbo.SOInvHD (no index on SONo / RefSOID, about 3 s), so concurrent opens queued up to 26 s.
// The WinSpeed side of the cases is now shared for 60 s (answered from the last value for up to 5 min while one
// background read refreshes). Resolutions made in Sale-App are still read fresh on every request.
const { createReadCache } = require('../services/read-cache');
const reconCache = createReadCache(16);
const RECON_CACHE_TTL_MS = 60 * 1000;
const RECON_CACHE_STALE_MS = 5 * 60 * 1000;

async function buildCases(days, { fresh = false } = {}) {
  const dataWindow = await require('../services/global-data-window-store').readGlobalDataWindow();
  const db = require('../db');
  const cacheKey = JSON.stringify([db.getTarget(), db.getDbName(), Number(days) || 7, dataWindow.businessDate]);
  const { rows, tsMap, tsAvailable } = await reconCache.get(cacheKey, () => loadWinSpeedSide(days, dataWindow),
    { ttl: RECON_CACHE_TTL_MS, staleMs: RECON_CACHE_STALE_MS, force: fresh });
  return casesFrom(rows, tsMap, tsAvailable);
}

async function loadWinSpeedSide(days, dataWindow) {
  // 1) shipped SO — อ่าน dbo.SOHD ตรง ไม่ผ่าน wf.v_AllSalesOrders
  //    (view filter บน Status/CreatedAt ที่เป็น computed column -> full scan -> timeout)
  const rows = (await wfQuery(`
    SELECT TOP 500 CAST(hd.SOID AS VARCHAR(50)) AS SoId, ISNULL(ext.WfRef, hd.DocuNo) AS WfRef,
           d104.SOID AS Delivery104Id,
           hd.CustName, hd.TransRegistration AS TruckPlate,
           CONVERT(VARCHAR(10), hd.DocuDate, 120) AS ShipDate, hd.DocuNo AS WsDocuNo,
           wt.NetKg, wt.Movebill, wt.ScaleNo
    FROM dbo.SOHD hd WITH (NOLOCK)
    LEFT JOIN wf.SalesOrderExt ext WITH (NOLOCK) ON ext.SOID = CONVERT(VARCHAR(50), hd.SOID)
    LEFT JOIN wf.SalesTrip tr WITH (NOLOCK) ON tr.TripId = ext.TripId
    LEFT JOIN wf.WeighTicket wt WITH (NOLOCK) ON wt.SoId = CAST(hd.SOID AS NVARCHAR(50))
    OUTER APPLY (
      SELECT TOP 1 d.SOID
      FROM dbo.SOHD d WITH (NOLOCK)
      WHERE hd.DocuType = 103
        AND d.DocuType = 104
        AND ISNULL(d.DocuStatus, '') <> 'C'
        AND d.RefNo = COALESCE(NULLIF(RTRIM(hd.AppvDocuNo), ''), hd.DocuNo)
        AND d.CustID = hd.CustID
        AND d.BrchID = hd.BrchID
      ORDER BY d.SOID DESC
    ) d104
    WHERE hd.DocuType IN (103, 104)
      AND hd.DocuStatus = 'Y'
      AND hd.DocuDate >= DATEADD(day, -@d, GETDATE())
      AND hd.DocuDate >= @globalStartDate
      AND ${nativeDedupSql('hd', { boundedByStartDate: true })}
      AND LTRIM(RTRIM(ISNULL(hd.TransRegistration, N''))) NOT LIKE N'ตั๋วคุม%'
      AND LTRIM(RTRIM(ISNULL(tr.TransRegistration, N''))) NOT LIKE N'ตั๋วคุม%'
    ORDER BY hd.DocuDate DESC
  `, { d: { type: sql.Int, value: Number(days) || 7 }, globalStartDate: { type: sql.Date, value: dataWindow.businessDate } })).recordset || [];

  // 2) แนบข้อมูลใบกำกับ (batched)
  const invMap = await lookupInvoices(rows);
  for (const r of rows) {
    const i = invMap[String(r.Delivery104Id || '')] || invMap[String(r.SoId)];
    const visible = i && inBusinessWindow(i.DocuDate, dataWindow.businessDate);
    // An older invoice still changes the state of the newer SO. Keep that
    // evidence for calculation, but do not expose its historical identifiers.
    r.HasInvoice    = Boolean(i?.DocuNo);
    r.HasPost       = Boolean(i?.PostID);
    r.InvoiceBeforeWindow = Boolean(i && !visible);
    r.WsInvoiceId   = visible ? (i.SOInvID ?? null) : null;
    r.WsInvoiceNo   = visible ? (i.DocuNo ?? null) : null;
    r.WsInvoiceDate = visible ? (i.DocuDate ?? null) : null;
    r.WsInvoiceType = visible ? (i.DocuType ?? null) : null;
    r.WsPostId      = visible ? (i.PostID ?? null) : null;
  }

  // T6-03: จับคู่ด้วย MoveBill เป็นหลัก ถ้าไม่เจอค่อยถอยไปใช้ ทะเบียน + วันชั่งออก
  //
  // แหล่งข้อมูลคือ dbo.WGHD (อ่านอย่างเดียวในเส้นทางนี้)
  // ไม่ใช้ OLE date serial อีกแล้ว เพราะ WGHD.DateOut เป็น datetime ปกติ
  // จึงเทียบวันตรง ๆ ได้ ลดโอกาสพลาดจากการแปลงเลขวันที่
  let tsMap = {}, tsAvailable = true;
  const movebills = [...new Set(rows.map(r => r.Movebill).filter(Boolean))].map(String);

  try {
    if (movebills.length) {
      // สร้างตัวแปรทีละตัว ไม่ต่อสตริงค่าเข้า SQL
      const inputs = {};
      const names = movebills.map((mb, i) => {
        inputs[`mb${i}`] = { type: sql.VarChar(50), value: mb };
        return `@mb${i}`;
      });
      const ts = (await wfQuery(`
        SELECT RTRIM(w.MoveBill) AS MoveBill, w.WeightNet
        FROM dbo.WGHD w
        WHERE RTRIM(w.MoveBill) IN (${names.join(',')})`, inputs)).recordset || [];
      for (const t of ts) {
        tsMap[String(t.MoveBill)] = { net: Number(t.WeightNet), matchBy: 'movebill' };
      }
    }

    // ใบที่ยังจับคู่ไม่ได้ — ลองด้วยทะเบียนรถกับวันชั่งออก ยอมคลาดได้ 1 วัน
    const unmatched = rows.filter(r => !r.Movebill || tsMap[String(r.Movebill)] == null);
    const dates = unmatched.map(r => (r.ShipDate ? new Date(r.ShipDate) : null)).filter(Boolean);
    if (unmatched.length && dates.length) {
      const min = new Date(Math.min(...dates.map(d => d.getTime())) - 86400000);
      const max = new Date(Math.max(...dates.map(d => d.getTime())) + 86400000);
      const fallbackRows = (await wfQuery(`
        SELECT RTRIM(w.CarNo) AS CarNo, w.DateOut, w.WeightNet, RTRIM(w.MoveBill) AS MoveBill
        FROM dbo.WGHD w
        WHERE w.DateOut BETWEEN @min AND @max
        ORDER BY w.Id DESC`, {
          min: { type: sql.DateTime, value: min },
          max: { type: sql.DateTime, value: max },
        })).recordset || [];

      for (const r of unmatched) {
        if (!r.TruckPlate || !r.ShipDate) continue;
        const target = new Date(r.ShipDate).getTime();
        const hit = fallbackRows.find(t =>
          String(t.CarNo || '').trim() === String(r.TruckPlate || '').trim() &&
          t.DateOut && Math.abs(new Date(t.DateOut).getTime() - target) <= 86400000
        );
        if (hit) {
          tsMap[`plate:${r.SoId}`] = {
            net: Number(hit.WeightNet),
            matchBy: 'plate_date',
            fallbackMovebill: hit.MoveBill || null,
          };
        }
      }
    }
  } catch (e) {
    console.error('[recon] อ่าน dbo.WGHD ไม่สำเร็จ:', e.message);
    tsAvailable = false;
  }

  return { rows, tsMap, tsAvailable };
}

async function casesFrom(rows, tsMap, tsAvailable) {
  // resolutions (always fresh)
  const resRows = (await wfQuery(`SELECT SoId, CheckType, Status, Note FROM wf.ReconResolution`)).recordset || [];
  const resMap = {};
  for (const r of resRows) resMap[`${r.SoId}|${r.CheckType}`] = { status: r.Status, note: r.Note };

  return rows.map(r => {
    const netApp = r.NetKg != null ? Number(r.NetKg) : null;
    const tsHit = r.Movebill && tsMap[String(r.Movebill)] != null
      ? tsMap[String(r.Movebill)]
      : tsMap[`plate:${r.SoId}`];

    // WEIGH check
    let weigh;
    if (netApp == null) weigh = 'NO_WEIGH';
    else if (!tsAvailable) weigh = 'TS_UNAVAILABLE';
    else if (!tsHit) weigh = r.Movebill ? 'TS_NOT_FOUND' : 'UNLINKED';
    else weigh = Math.abs(netApp - tsHit.net) <= WEIGH_TOL_KG ? 'MATCHED' : 'VARIANCE';

    // INVOICE check
    const invoice = r.HasInvoice ? 'MATCHED' : 'PENDING';
    const postInvoiceStatus = r.HasInvoice ? 'POSTED' : 'READY';

    const wRes = resMap[`${r.SoId}|WEIGH`];
    const iRes = resMap[`${r.SoId}|INVOICE`];
    const isExc = (s) => ['VARIANCE', 'TS_NOT_FOUND', 'NO_WEIGH', 'PENDING'].includes(s);
    const weighOpen = isExc(weigh) && !wRes;
    const invoiceOpen = isExc(invoice) && !iRes;

    return {
      soId: r.SoId, wfRef: r.WfRef, custName: r.CustName, truckPlate: r.TruckPlate,
      shipDate: r.ShipDate, wsDocuNo: r.WsDocuNo, wsInvoiceNo: r.WsInvoiceNo,
      wsInvoiceId: r.WsInvoiceId || null,
      wsInvoiceDate: r.WsInvoiceDate || null,
      wsInvoiceType: r.WsInvoiceType || null,
      wsPostId: r.WsPostId || null,
      invoiceBeforeWindow: r.InvoiceBeforeWindow,
      hasPostId: r.HasPost,
      postInvoiceStatus,
      readyForPostInvoice: postInvoiceStatus === 'READY',
      netApp,
      netTs: tsHit ? tsHit.net : null,
      tsMatchBy: tsHit ? tsHit.matchBy : null,
      tsFallbackMovebill: (tsHit && tsHit.fallbackMovebill) || null,
      variance: (netApp != null && tsHit) ? Math.round(netApp - tsHit.net) : null,
      movebill: r.Movebill, scaleNo: r.ScaleNo,
      weigh, invoice,
      weighResolution: wRes || null, invoiceResolution: iRes || null,
      overall: (weighOpen || invoiceOpen) ? 'EXCEPTION' : ((wRes || iRes) ? 'RESOLVED' : 'OK'),
      tsAvailable,
    };
  });
}

// GET /api/recon/summary?days=
// ── R12 K-F4: account books (I/C/J = บัญชี 1, K/D/N = บัญชี 2) ─────────────────────
const { invoiceMismatch, bookOf, BOOKS } = require('../services/account-books');
const RECON_BOOK_ROLES = ['ACCOUNTING', 'ADMIN', 'MANAGER', 'C_LEVEL'];

// GET /api/recon/account-mismatches?days=60 — cuts posted to the other account's invoice book
// (e.g. a K/D cut with a J invoice because creditsale_docuno was not switched to N before
// Post Invoice). Pairs cut ↔ invoice only through WFRedemtionDT.SOInvID. Read-only.
router.get('/account-mismatches', requireRole(...RECON_BOOK_ROLES), async (req, res) => {
  try {
    const days = Math.min(Math.max(Number(req.query.days) || 60, 1), 400);
    const dataWindow = await require('../services/global-data-window-store').readGlobalDataWindow();
    const rows = (await wfQuery(`
      SELECT h.RedemtionID, h.DocuNo AS CutNo, CONVERT(VARCHAR(10), h.DocuDate, 120) AS CutDate,
             c.CouponNo, c.SONo AS CouponSoNo,
             i.SOInvID, i.DocuNo AS InvoiceNo, CONVERT(VARCHAR(10), i.DocuDate, 120) AS InvoiceDate, i.NetAmnt
      FROM dbo.WFRedemtionDT d WITH (NOLOCK)
      JOIN dbo.WFRedemtionHD h WITH (NOLOCK) ON h.RedemtionID = d.RedemtionID
      JOIN dbo.WFCoupon c WITH (NOLOCK) ON c.CouponID = d.CouponID
      JOIN dbo.SOInvHD i WITH (NOLOCK) ON i.SOInvID = d.SOInvID
      WHERE h.DocuDate >= DATEADD(DAY, -@days, GETDATE())
        AND h.DocuDate >= @globalStartDate
        AND ((LEFT(c.CouponNo, 1) = 'D' AND LEFT(i.DocuNo, 1) <> 'N')
          OR (LEFT(c.CouponNo, 1) = 'C' AND LEFT(i.DocuNo, 1) <> 'J'))
      ORDER BY h.DocuDate DESC, h.RedemtionID DESC
    `, { days: { type: sql.Int, value: days }, globalStartDate: { type: sql.Date, value: dataWindow.businessDate } })).recordset || [];
    const data = rows.map(r => {
      const mm = invoiceMismatch({ billNo: r.CouponSoNo, couponNo: r.CouponNo, invoiceNo: r.InvoiceNo });
      return mm ? {
        ...r,
        book: mm.book,
        account: BOOKS[mm.book].account,
        expectedInvoiceSeries: mm.expected,
        actualInvoiceSeries: mm.actual,
        message: `ใบตัดตั๋ว ${r.CutNo} (${r.CouponNo}, บัญชี ${BOOKS[mm.book].account}) ได้ใบกำกับ ${r.InvoiceNo} ซึ่งเป็นเล่ม ${mm.actual} — ต้องเป็นเล่ม ${mm.expected}`,
      } : null;
    }).filter(Boolean);
    res.json({ days, count: data.length, data });
  } catch (e) { console.error('[recon/account-mismatches]', e); res.status(500).json({ message: e.message }); }
});

// GET /api/recon/active-books — which book WINSpeed is on right now (read-only) and how many
// cuts still wait for an invoice per account. The app never switches the active book.
router.get('/active-books', requireRole(...RECON_BOOK_ROLES), async (req, res) => {
  try {
    const counters = (await wfQuery(`
      SELECT RTRIM(RunCode) AS RunCode, RTRIM(RunFormat) AS RunFormat, RTRIM(LastNo) AS LastNo
      FROM dbo.EMRunBrch WITH (NOLOCK)
      WHERE BrchID = 1 AND RunCode IN ('103', '104', 'couponno', 'creditsale_docuno')
    `)).recordset || [];
    const pending = (await wfQuery(`
      SELECT LEFT(c.CouponNo, 1) AS Series, COUNT(DISTINCT h.RedemtionID) AS Cuts
      FROM dbo.WFRedemtionDT d WITH (NOLOCK)
      JOIN dbo.WFRedemtionHD h WITH (NOLOCK) ON h.RedemtionID = d.RedemtionID
      JOIN dbo.WFCoupon c WITH (NOLOCK) ON c.CouponID = d.CouponID
      WHERE ISNULL(d.SOInvID, 0) = 0 AND h.DocuDate >= DATEADD(DAY, -60, GETDATE())
      GROUP BY LEFT(c.CouponNo, 1)
    `)).recordset || [];
    const label = { '103': 'ใบจอง', '104': 'ใบสั่งขาย', couponno: 'ตั๋วปุ๋ย', creditsale_docuno: 'ใบกำกับ (Post Invoice)' };
    res.json({
      books: counters.map(c => ({
        runCode: c.RunCode, label: label[c.RunCode] || c.RunCode, runFormat: c.RunFormat, lastNo: c.LastNo,
        activeBook: bookOf(c.RunFormat), activeAccount: bookOf(c.RunFormat) ? BOOKS[bookOf(c.RunFormat)].account : null,
      })),
      cutsAwaitingInvoice: {
        account1: Number(pending.find(p => p.Series === 'C')?.Cuts || 0),
        account2: Number(pending.find(p => p.Series === 'D')?.Cuts || 0),
      },
      note: 'สลับชุดเลขในหน้า "กำหนดเลขที่เอกสาร" ของ WINSpeed เท่านั้น — ก่อน Post Invoice ของบิล K ให้สลับ creditsale_docuno เป็นชุด N แล้วสลับกลับเป็น J',
    });
  } catch (e) { console.error('[recon/active-books]', e); res.status(500).json({ message: e.message }); }
});

// The case list carries customer names and truck plates company-wide, so it stays with the roles
// that have the Reconciliation menu (owner rule O-4: everyone else sees their own records only).
// Owner, 21 Nov 2026: Sale-App giveaway and Rebate counts must agree with WinSpeed. Read-only, every company database.
router.get('/winspeed-sync', requireRole(...RECON_BOOK_ROLES), async (req, res) => {
  try { res.json(await require('../services/winspeed-sync-check').checkWinspeedSync()); }
  catch (e) { console.error('[recon/winspeed-sync]', e.code || '', e.message); res.status(e.status || 500).json({ code: e.code, message: e.status ? e.message : 'ตรวจยอดกับ WinSpeed ไม่สำเร็จ' }); }
});

router.get('/summary', requireRole(...RECON_BOOK_ROLES), async (req, res) => {
  try {
    const cases = await buildCases(req.query.days, { fresh: req.query.fresh === '1' });
    const summary = {
      total: cases.length,
      ok: cases.filter(c => c.overall === 'OK').length,
      exception: cases.filter(c => c.overall === 'EXCEPTION').length,
      resolved: cases.filter(c => c.overall === 'RESOLVED').length,
      readyForPostInvoice: cases.filter(c => c.postInvoiceStatus === 'READY').length,
      postedInvoice: cases.filter(c => c.postInvoiceStatus === 'POSTED').length,
      invoiceFound: cases.filter(c => c.postInvoiceStatus === 'POSTED' || Boolean(c.wsInvoiceNo)).length,
      partialInvoiced: 0,
      operationallyQualified: cases.filter(c => c.weigh === 'MATCHED' || c.weighResolution?.status === 'RESOLVED').length,
      glVerified: cases.filter(c => c.hasPostId || c.invoiceResolution?.status === 'RESOLVED').length,
      tsAvailable: cases[0]?.tsAvailable ?? true,
    };
    res.json(summary);
  } catch (e) { console.error(e); res.status(500).json({ message: e.message }); }
});

// GET /api/recon/cases?days=&status=
router.get('/cases', requireRole(...RECON_BOOK_ROLES), async (req, res) => {
  try {
    let cases = await buildCases(req.query.days, { fresh: req.query.fresh === '1' });
    if (req.query.status) cases = cases.filter(c => c.overall === req.query.status);
    res.json(cases);
  } catch (e) { console.error(e); res.status(500).json({ message: e.message }); }
});

// POST /api/recon/:soId/resolve  { checkType, action, note }
router.post('/:soId/resolve', requireRole('ACCOUNTING', 'ADMIN', 'MANAGER', 'C_LEVEL'), async (req, res) => {
  try {
    const { checkType, action, note, wfRef } = req.body || {};
    if (!['WEIGH', 'INVOICE'].includes(checkType)) return res.status(400).json({ message: 'checkType ไม่ถูกต้อง' });
    const soId = Number(req.params.soId);
    if (!/^\d+$/.test(String(req.params.soId)) || !Number.isSafeInteger(soId) || soId < 1 || soId > 2147483647) {
      return res.status(400).json({ message: 'รหัสใบสั่งขายไม่ถูกต้อง' });
    }
    const dataWindow = await require('../services/global-data-window-store').readGlobalDataWindow();
    const target = await wfQuery('SELECT SOID FROM dbo.SOHD WHERE SOID = @soId AND DocuDate >= @globalStartDate', {
      soId: { type: sql.Int, value: soId }, globalStartDate: { type: sql.Date, value: dataWindow.businessDate },
    });
    if (!target.recordset?.[0]) return res.status(404).json({ message: 'ไม่พบใบสั่งขายนี้' });
    const status = action === 'IGNORE' ? 'IGNORED' : 'RESOLVED';
    const { effective, actor } = require('../services/business-identity').businessIds(req.user);
    if (!effective || !actor) return res.status(403).json({ message: 'ไม่สามารถยืนยันตัวตนผู้บันทึกได้' });
    if (req.user.isImpersonating && !await require('../services/request-context').hasColumn(wfQuery, 'wf.ChangeEvent', 'ActorUserId'))
      return res.status(503).json({ message: 'ไม่สามารถบันทึกตัวตนผู้ทำรายการแทนได้' });
    await wfTransaction(async tx => {
      await tx.request().input('so', sql.NVarChar(50), String(soId)).input('ref', sql.NVarChar(30), wfRef || null)
        .input('ct', sql.NVarChar(20), checkType).input('st', sql.NVarChar(20), status)
        .input('note', sql.NVarChar(500), note || null).input('uid', sql.Int, effective).query(`
      MERGE wf.ReconResolution WITH (HOLDLOCK) AS t
      USING (SELECT @so AS SoId, @ct AS CheckType) AS s ON t.SoId=s.SoId AND t.CheckType=s.CheckType
      WHEN MATCHED THEN UPDATE SET Status=@st, Note=@note, ResolvedBy=@uid, ResolvedAt=GETUTCDATE()
      WHEN NOT MATCHED THEN INSERT (SoId, WfRef, CheckType, Status, Note, ResolvedBy)
        VALUES (@so, @ref, @ct, @st, @note, @uid);`);
      await require('../services/policy-contract').logChangeEvent(tx, {
        entityType: 'RECON_RESOLUTION', entityId: `${soId}:${checkType}`, action: status,
        afterJson: { soId, checkType, status }, reasonCode: 'RECON_RESOLVE', reasonText: note || null,
        userId: String(effective), ipAddress: req.ip,
      });
    });
    res.json({ soId: req.params.soId, checkType, status });
  } catch (e) { console.error(e); res.status(e.status || 500).json({ message: e.message }); }
});

module.exports = router;
