'use strict';

/**
 * product-profit-report.js — รายงานวิเคราะห์กำไรของสินค้า
 * ผสานข้อมูลการขายและต้นทุนจริงจาก WinSpeed (SOInvHD/DT + ICStockDetail/ICCostDetail)
 * เข้ากับข้อมูลจาก App-So (ส่วนต่างราคา Rebate + ค่าใช้จ่ายรายเดือนที่กรอกและหารด้วยตันผลิต 705)
 */

const { sql, wfQuery, wfTransaction } = require('../db');
const { getBangkokDateString } = require('./so-pickup-policy');
const { logChangeEvent } = require('./policy-contract');
const { businessIds } = require('./business-identity');
const { hasColumn, currentActorId } = require('./request-context');

const fail = (message, status = 400, code = 'REPORT_FILTER_INVALID') =>
  Object.assign(new Error(message), { status, code });

const REPORT_OPTIONS = Object.freeze([
  { key: 'good_code',  label: 'เรียงตามรหัสสินค้า' },
  { key: 'cust_code',  label: 'เรียงตามรหัสลูกค้า' },
  { key: 'cust_group', label: 'เรียงตามรหัสลูกค้าและกลุ่มสินค้า' },
  { key: 'emp_code',   label: 'เรียงตามพนักงานขาย' },
  { key: 'emp_cust',   label: 'เรียงตามพนักงานขายและลูกค้า' },
  { key: 'good_group', label: 'เรียงตามกลุ่มสินค้า' },
  { key: 'good_cate',  label: 'เรียงตามหมวดสินค้า' },
]);

const REPORT_OPTION_LABELS = Object.freeze(
  Object.fromEntries(REPORT_OPTIONS.map(o => [o.key, o.label]))
);

const DATE_OPTIONS = Object.freeze([
  { key: 'docu_date', label: 'วันที่เอกสาร (DocuDate)' },
  { key: 'inv_date',  label: 'วันที่ใบกำกับ (InvDate)' },
  { key: 'ship_date', label: 'วันที่ส่งสินค้า (ShipDate)' },
]);

const DATE_OPTION_LABELS = Object.freeze(
  Object.fromEntries(DATE_OPTIONS.map(o => [o.key, o.label]))
);

const EXPENSE_SOURCES = Object.freeze(['AUTO_705_BAGGED', 'AUTO_705_ALL', 'MANUAL']);
const EXPENSE_MODES = Object.freeze(['MANUAL']);

const columns = Object.freeze([
  { key: 'ItemCode',          label: 'รหัสสินค้า',           type: 'identifier' },
  { key: 'GoodName',          label: 'ชื่อสินค้า',            type: 'text' },
  { key: 'UnitName',          label: 'หน่วยนับ',             type: 'text' },
  { key: 'SaleQty',           label: 'ขาย',                 type: 'quantity', precision: 2, aggregation: 'sum', groupHeader: 'จำนวน' },
  { key: 'AddQty',            label: 'เพิ่มสินค้า',          type: 'quantity', precision: 2, aggregation: 'sum', groupHeader: 'จำนวน' },
  { key: 'ReturnQty',         label: 'รับคืนสินค้า',         type: 'quantity', precision: 2, aggregation: 'sum', groupHeader: 'จำนวน' },
  { key: 'NetQty',            label: 'ขายสุทธิ',             type: 'quantity', precision: 2, aggregation: 'sum', groupHeader: 'จำนวน' },
  { key: 'SaleAmt',           label: 'ขาย',                 type: 'money',    precision: 2, aggregation: 'sum', groupHeader: 'มูลค่า' },
  { key: 'AddAmt',            label: 'เพิ่มสินค้า',          type: 'money',    precision: 2, aggregation: 'sum', groupHeader: 'มูลค่า' },
  { key: 'ReturnAmt',         label: 'รับคืนสินค้า',         type: 'money',    precision: 2, aggregation: 'sum', groupHeader: 'มูลค่า' },
  { key: 'NetAmt',            label: 'ขายสุทธิ',             type: 'money',    precision: 2, aggregation: 'sum', groupHeader: 'มูลค่า' },
  { key: 'TotalCost',         label: 'ต้นทุนรวม',            type: 'money',    precision: 2, aggregation: 'sum' },
  { key: 'GrossProfit',       label: 'กำไร',                type: 'money',    precision: 2, aggregation: 'sum' },
  { key: 'GrossProfitPct',    label: 'กำไร(%)',             type: 'percent',  precision: 2 },
  { key: 'PriceDiffAmt',      label: 'ส่วนต่างราคา',         type: 'money',    precision: 2, aggregation: 'sum', groupHeader: 'ดึงมาจาก App-So', accent: 'app-so' },
  { key: 'SellingExpenseAmt', label: 'ค่าใช้จ่ายในการขาย',   type: 'money',    precision: 2, aggregation: 'sum', groupHeader: 'ใส่ข้อมูลใน App-So โดยหารจากจำนวนตันที่ผลิตทั้งหมด', accent: 'expense' },
  { key: 'AdminExpenseAmt',   label: 'ค่าใช้จ่ายในการบริหาร', type: 'money',    precision: 2, aggregation: 'sum', groupHeader: 'ใส่ข้อมูลใน App-So โดยหารจากจำนวนตันที่ผลิตทั้งหมด', accent: 'expense' },
  { key: 'OtherExpenseAmt',   label: 'ค่าใช้จ่ายอื่น',        type: 'money',    precision: 2, aggregation: 'sum', groupHeader: 'ใส่ข้อมูลใน App-So โดยหารจากจำนวนตันที่ผลิตทั้งหมด', accent: 'expense' },
  { key: 'NetProfit',         label: 'กำไรสุทธิ',            type: 'money',    precision: 2, aggregation: 'sum', groupHeader: 'ระบบคำนวณ', accent: 'net' },
  { key: 'NetProfitPct',      label: '%',                   type: 'percent',  precision: 2, groupHeader: 'ระบบคำนวณ', accent: 'net' },
]);

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const round4 = (n) => Math.round((Number(n) || 0) * 10000) / 10000;
const toCents = (v) => Math.round((Number(v) || 0) * 100);

function validDay(v, fallback) {
  const s = String(v || fallback);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || !Number.isFinite(Date.parse(s)) || new Date(s).toISOString().slice(0, 10) !== s) {
    throw fail('วันที่ไม่ถูกต้อง');
  }
  return s;
}

function cleanRangeText(v) {
  const s = String(v || '').trim();
  if (s.length > 100) throw fail('ตัวกรองยาวเกินกำหนด (สูงสุด 100 ตัวอักษร)');
  return s;
}

function normalizePair(fromVal, toVal) {
  const a = cleanRangeText(fromVal);
  const b = cleanRangeText(toVal);
  if (a && !b) return [a, a];
  if (!a && b) return [b, b];
  if (a && b && a.localeCompare(b) > 0) return [b, a];
  return [a, b];
}

function parseFilters(p = {}, now = new Date()) {
  const today = getBangkokDateString(now);
  const from = validDay(p.from, `${today.slice(0, 8)}01`);
  const to = validDay(p.to, today);
  if (from > to) throw fail('วันเริ่มต้องไม่เกินวันสิ้นสุด');

  const reportOption = String(p.reportOption || 'good_group').trim();
  if (!REPORT_OPTION_LABELS[reportOption]) {
    throw fail('รูปแบบการจัดเรียง (Report Option) ไม่ถูกต้อง');
  }

  const dateOption = String(p.dateOption || 'docu_date').trim();
  if (!DATE_OPTION_LABELS[dateOption]) {
    throw fail('ตัวเลือกวันที่ (Date Option) ไม่ถูกต้อง');
  }

  const tradeDiscount = String(p.tradeDiscount || 'exclude').trim();
  if (!['exclude', 'include'].includes(tradeDiscount)) {
    throw fail('เงื่อนไขหักส่วนลดการค้าไม่ถูกต้อง');
  }

  const stockEffect = String(p.stockEffect || 'all').trim();
  if (!['all', 'yes', 'no'].includes(stockEffect)) {
    throw fail('เงื่อนไขผลต่อสต็อคไม่ถูกต้อง');
  }

  const refOriginalInv = String(p.refOriginalInv || 'all').trim();
  if (!['all', 'yes', 'no'].includes(refOriginalInv)) {
    throw fail('เงื่อนไขการอ้างอิงใบกำกับเดิมไม่ถูกต้อง');
  }

  const [custFrom, custTo] = normalizePair(p.custFrom, p.custTo);
  const [goodFrom, goodTo] = normalizePair(p.goodFrom, p.goodTo);
  const [inveFrom, inveTo] = normalizePair(p.inveFrom, p.inveTo);
  const [goodTypeFrom, goodTypeTo] = normalizePair(p.goodTypeFrom, p.goodTypeTo);
  const [goodCateFrom, goodCateTo] = normalizePair(p.goodCateFrom, p.goodCateTo);
  const [goodGroupFrom, goodGroupTo] = normalizePair(p.goodGroupFrom, p.goodGroupTo);
  const [goodBrandFrom, goodBrandTo] = normalizePair(p.goodBrandFrom, p.goodBrandTo);
  const [empFrom, empTo] = normalizePair(p.empFrom, p.empTo);

  return {
    reportOption,
    dateOption,
    from,
    to,
    custFrom,
    custTo,
    goodFrom,
    goodTo,
    inveFrom,
    inveTo,
    goodTypeFrom,
    goodTypeTo,
    goodCateFrom,
    goodCateTo,
    goodGroupFrom,
    goodGroupTo,
    goodBrandFrom,
    goodBrandTo,
    empFrom,
    empTo,
    tradeDiscount,
    stockEffect,
    refOriginalInv,
  };
}

/** Enumerates Gregorian { year, month } pairs covered by [from, to]. */
function enumerateMonths(from, to) {
  const [fy, fm] = from.split('-').map(Number);
  const [ty, tm] = to.split('-').map(Number);
  const out = [];
  let y = fy;
  let m = fm;
  let guard = 0;
  while ((y < ty || (y === ty && m <= tm)) && guard < 120) {
    out.push({ year: y, month: m });
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
    guard += 1;
  }
  return out;
}

/** Allocates header BillDiscAmnt proportionally by line gross without losing cents. */
function allocateBillDiscounts(headerLines) {
  const byDoc = new Map();
  for (const row of headerLines) {
    const id = String(row.SOInvID);
    if (!byDoc.has(id)) byDoc.set(id, []);
    byDoc.get(id).push(row);
  }
  const map = new Map();
  for (const lines of byDoc.values()) {
    const billDiscCents = toCents(lines[0].BillDiscAmnt || 0);
    if (!billDiscCents) {
      for (const l of lines) map.set(`${l.SOInvID}:${l.ListNo}`, 0);
      continue;
    }
    const weights = lines.map(l => Math.abs(Number(l.LineGross || 0)));
    const totalWeight = weights.reduce((s, w) => s + w, 0);
    let used = 0;
    lines.forEach((l, idx) => {
      const share = idx === lines.length - 1
        ? billDiscCents - used
        : (totalWeight > 0 ? Math.round((billDiscCents * weights[idx]) / totalWeight) : 0);
      used += share;
      map.set(`${l.SOInvID}:${l.ListNo}`, share / 100);
    });
  }
  return map;
}

function groupMetaForLine(line, reportOption) {
  const goodCode = String(line.ItemCode || '').trim();
  const goodGroupCode = String(line.GoodGroupCode || '').trim();
  const goodGroupName = String(line.GoodGroupName || '').trim() || 'ไม่ระบุกลุ่มสินค้า';
  const goodCateCode = String(line.GoodCateCode || '').trim();
  const goodCateName = String(line.GoodCateName || '').trim() || 'ไม่ระบุหมวดสินค้า';
  const custCode = String(line.CustCode || '').trim();
  const custName = String(line.CustName || '').trim() || 'ไม่ระบุลูกค้า';
  const empCode = String(line.EmpCode || '').trim();
  const empName = String(line.SalesName || '').trim() || 'ไม่ระบุพนักงานขาย';

  switch (reportOption) {
    case 'good_code':
      return {
        groupKey: 'ALL',
        groupCode: '',
        groupName: 'ทุกรายการสินค้า',
        groupTitle: 'รวมทุกรายการสินค้า',
        sortKey: `ALL\u0000${goodCode}`,
      };
    case 'cust_code':
      return {
        groupKey: `CUST:${custCode || custName}`,
        groupCode: custCode,
        groupName: custName,
        groupTitle: custCode ? `${custCode} · ${custName}` : custName,
        sortKey: `${custCode || custName}\u0000${goodCode}`,
      };
    case 'cust_group':
      return {
        groupKey: `CG:${custCode || custName}::${goodGroupCode || goodGroupName}`,
        groupCode: custCode ? `${custCode} / ${goodGroupCode || '-'}` : (goodGroupCode || '-'),
        groupName: `${custName} — ${goodGroupName}`,
        groupTitle: `${custCode ? `${custCode} ` : ''}${custName} | กลุ่ม ${goodGroupCode ? `${goodGroupCode} ` : ''}${goodGroupName}`,
        sortKey: `${custCode || custName}\u0000${goodGroupCode || goodGroupName}\u0000${goodCode}`,
      };
    case 'emp_code':
      return {
        groupKey: `EMP:${empCode || empName}`,
        groupCode: empCode,
        groupName: empName,
        groupTitle: empCode ? `${empCode} · ${empName}` : empName,
        sortKey: `${empCode || empName}\u0000${goodCode}`,
      };
    case 'emp_cust':
      return {
        groupKey: `EC:${empCode || empName}::${custCode || custName}`,
        groupCode: empCode ? `${empCode} / ${custCode || '-'}` : (custCode || '-'),
        groupName: `${empName} — ${custName}`,
        groupTitle: `${empName} | ${custCode ? `${custCode} ` : ''}${custName}`,
        sortKey: `${empCode || empName}\u0000${custCode || custName}\u0000${goodCode}`,
      };
    case 'good_cate':
      return {
        groupKey: `CATE:${goodCateCode || goodCateName}`,
        groupCode: goodCateCode,
        groupName: goodCateName,
        groupTitle: goodCateCode ? `${goodCateCode} · ${goodCateName}` : goodCateName,
        sortKey: `${goodCateCode || goodCateName}\u0000${goodCode}`,
      };
    case 'good_group':
    default:
      return {
        groupKey: `GRP:${goodGroupCode || goodGroupName}`,
        groupCode: goodGroupCode,
        groupName: goodGroupName,
        groupTitle: goodGroupCode ? `${goodGroupCode} · ${goodGroupName}` : goodGroupName,
        sortKey: `${goodGroupCode || goodGroupName}\u0000${goodCode}`,
      };
  }
}

function emptyBucket() {
  return {
    SaleQty: 0,
    AddQty: 0,
    ReturnQty: 0,
    NetQty: 0,
    SaleAmt: 0,
    AddAmt: 0,
    ReturnAmt: 0,
    NetAmt: 0,
    TotalCost: 0,
    GrossProfit: 0,
    PriceDiffAmt: 0,
    SellingExpenseAmt: 0,
    AdminExpenseAmt: 0,
    OtherExpenseAmt: 0,
    NetProfit: 0,
  };
}

function finalizeMetrics(obj) {
  obj.SaleQty = round2(obj.SaleQty);
  obj.AddQty = round2(obj.AddQty);
  obj.ReturnQty = round2(obj.ReturnQty);
  obj.NetQty = round2(obj.SaleQty + obj.AddQty - obj.ReturnQty);
  obj.SaleAmt = round2(obj.SaleAmt);
  obj.AddAmt = round2(obj.AddAmt);
  obj.ReturnAmt = round2(obj.ReturnAmt);
  obj.NetAmt = round2(obj.SaleAmt + obj.AddAmt - obj.ReturnAmt);
  obj.TotalCost = round2(obj.TotalCost);
  obj.GrossProfit = round2(obj.NetAmt - obj.TotalCost);
  obj.GrossProfitPct = obj.NetAmt !== 0 ? round2((obj.GrossProfit / obj.NetAmt) * 100) : 0;
  obj.PriceDiffAmt = round2(obj.PriceDiffAmt);
  obj.SellingExpenseAmt = round2(obj.SellingExpenseAmt);
  obj.AdminExpenseAmt = round2(obj.AdminExpenseAmt);
  obj.OtherExpenseAmt = round2(obj.OtherExpenseAmt);
  obj.NetProfit = round2(
    obj.GrossProfit - obj.PriceDiffAmt - obj.SellingExpenseAmt - obj.AdminExpenseAmt - obj.OtherExpenseAmt
  );
  obj.NetProfitPct = obj.NetAmt !== 0 ? round2((obj.NetProfit / obj.NetAmt) * 100) : 0;
  return obj;
}

/** Reads App-So price difference (rebate) amounts per (SOInvID, ListNo) within the window. */
async function readPriceDiffByInvoiceLine(q, invoiceIds) {
  const map = new Map();
  if (!invoiceIds.length) return map;

  for (let i = 0; i < invoiceIds.length; i += 200) {
    const batch = invoiceIds.slice(i, i + 200);
    const params = Object.fromEntries(batch.map((id, idx) => [`id${idx}`, { type: sql.Int, value: id }]));
    const inList = batch.map((_, idx) => `@id${idx}`).join(',');

    let handledByAccrual = false;
    try {
      const accrualRows = (await q(`
        ;WITH LineCoupons AS (
          SELECT rd.SOInvID, rd.SOListNo, rd.CouponID,
            ROW_NUMBER() OVER (PARTITION BY rd.CouponID ORDER BY rd.SOInvID, rd.SOListNo) AS rn
          FROM dbo.WFRedemtionDT rd WITH (NOLOCK)
          WHERE rd.SOInvID IN (${inList})
        ),
        MatchedAccrual AS (
          SELECT DISTINCT
            a.Id,
            ISNULL(lc.SOInvID, a.SourceSOID) AS SOInvID,
            ISNULL(lc.SOListNo, a.SourceListNo) AS ListNo,
            ISNULL(a.AmountBaht, 0) AS AmountBaht
          FROM wf.RebateShipmentAccrual a WITH (NOLOCK)
          LEFT JOIN LineCoupons lc ON lc.CouponID = a.CouponId AND lc.rn = 1
          WHERE a.SourceSOID IN (${inList}) OR lc.SOInvID IN (${inList})
        )
        SELECT SOInvID, ListNo, SUM(AmountBaht) AS PriceDiffAmt
        FROM MatchedAccrual
        WHERE SOInvID IS NOT NULL AND ListNo IS NOT NULL
        GROUP BY SOInvID, ListNo
      `, params)).recordset || [];

      for (const r of accrualRows) {
        const key = `${r.SOInvID}:${r.ListNo}`;
        map.set(key, (map.get(key) || 0) + Number(r.PriceDiffAmt || 0));
      }
      handledByAccrual = accrualRows.length > 0;
    } catch {
      // Table may not exist in older fixtures or synthetic unit mocks
    }

    if (!handledByAccrual) {
      try {
        const lineRows = (await q(`
          SELECT
            rd.SOInvID,
            rd.SOListNo AS ListNo,
            SUM(CASE
              WHEN ISNULL(sol.QtyTon, 0) > 0 AND ISNULL(dt.GoodQty2, 0) > 0
                THEN ISNULL(sol.RebateAmount, 0) * (dt.GoodQty2 / sol.QtyTon)
              ELSE ISNULL(sol.RebateAmount, 0)
            END) AS PriceDiffAmt
          FROM dbo.WFRedemtionDT rd WITH (NOLOCK)
          JOIN dbo.WFCoupon cp WITH (NOLOCK) ON cp.CouponID = rd.CouponID
          JOIN dbo.SOInvDT dt WITH (NOLOCK) ON dt.SOInvID = rd.SOInvID AND dt.ListNo = rd.SOListNo
          JOIN wf.SalesOrderLine sol WITH (NOLOCK) ON sol.SoId = (
            SELECT TOP 1 so.Id FROM wf.SalesOrder so WITH (NOLOCK) WHERE so.ReservedSOID = cp.DocuID
          ) AND sol.GoodId = dt.GoodID
          WHERE rd.SOInvID IN (${inList})
            AND ISNULL(sol.RebateAmount, 0) <> 0
          GROUP BY rd.SOInvID, rd.SOListNo
        `, params)).recordset || [];
        for (const r of lineRows) {
          const key = `${r.SOInvID}:${r.ListNo}`;
          map.set(key, (map.get(key) || 0) + Number(r.PriceDiffAmt || 0));
        }
      } catch {
        // Optional fallback when SalesOrderLine has no matches
      }
    }
  }
  return map;
}

/**
 * Reads monthly expense balances directly from WinSpeed GL (read-only: dbo.GLDT/GLHD/EMAcc).
 * Used only as reference / on-demand Manual Get WinSpeed GL starting values — never writes to WinSpeed.
 */
async function readGlExpensesForRange(q, fromMonthStart, toMonthExclusive) {
  let glRows = [];
  try {
    glRows = (await q(`
      SELECT
        YEAR(h.DocuDate) AS PeriodYear,
        MONTH(h.DocuDate) AS PeriodMonth,
        SUM(CASE WHEN LEFT(RTRIM(a.AccCode), 2) = N'53' THEN ISNULL(d.DrAmnt, 0) - ISNULL(d.CrAmnt, 0) ELSE 0 END) AS GlSellingAll,
        SUM(CASE WHEN LEFT(RTRIM(a.AccCode), 2) = N'53' AND RTRIM(a.AccCode) <> N'536201' THEN ISNULL(d.DrAmnt, 0) - ISNULL(d.CrAmnt, 0) ELSE 0 END) AS GlSellingExclRebate,
        SUM(CASE WHEN RTRIM(a.AccCode) = N'536201' THEN ISNULL(d.DrAmnt, 0) - ISNULL(d.CrAmnt, 0) ELSE 0 END) AS GlRebate536201,
        SUM(CASE WHEN LEFT(RTRIM(a.AccCode), 2) = N'54' THEN ISNULL(d.DrAmnt, 0) - ISNULL(d.CrAmnt, 0) ELSE 0 END) AS GlAdmin,
        SUM(CASE WHEN LEFT(RTRIM(a.AccCode), 2) = N'55' THEN ISNULL(d.DrAmnt, 0) - ISNULL(d.CrAmnt, 0) ELSE 0 END) AS GlOther55,
        SUM(CASE WHEN LEFT(RTRIM(a.AccCode), 2) = N'56' THEN ISNULL(d.DrAmnt, 0) - ISNULL(d.CrAmnt, 0) ELSE 0 END) AS GlFinance56
      FROM dbo.GLDT d WITH (NOLOCK)
      JOIN dbo.GLHD h WITH (NOLOCK) ON h.GLID = d.GLID
      JOIN dbo.EMAcc a WITH (NOLOCK) ON a.AccID = d.AccID
      WHERE ISNULL(h.DocuStatus, N'') <> N'C'
        AND h.DocuDate >= @fromMonthStart AND h.DocuDate < @toMonthExclusive
        AND LEFT(RTRIM(a.AccCode), 2) IN (N'53', N'54', N'55', N'56')
      GROUP BY YEAR(h.DocuDate), MONTH(h.DocuDate)
    `, {
      fromMonthStart: { type: sql.Date, value: fromMonthStart },
      toMonthExclusive: { type: sql.Date, value: toMonthExclusive },
    })).recordset || [];
  } catch {
    glRows = [];
  }
  return new Map(glRows.map(r => [`${r.PeriodYear}-${r.PeriodMonth}`, r]));
}

/** Reads App-So manual monthly expenses + WinSpeed DocuType 705 produced tonnage for the covered months. */
async function readExpenseSummaryForRange(q, from, to) {
  const months = enumerateMonths(from, to);
  if (!months.length) {
    return {
      totalSellingExpense: 0,
      totalAdminExpense: 0,
      totalOtherExpense: 0,
      totalProducedTons: 0,
      sellingPerTon: 0,
      adminPerTon: 0,
      otherPerTon: 0,
      expenseSyncMode: 'MANUAL',
      months: [],
    };
  }

  const fromMonthStart = `${from.slice(0, 7)}-01`;
  const [ty, tm] = to.split('-').map(Number);
  const nextYear = tm === 12 ? ty + 1 : ty;
  const nextMonth = tm === 12 ? 1 : tm + 1;
  const toMonthExclusive = `${nextYear}-${String(nextMonth).padStart(2, '0')}-01`;

  const rangeInputs = {
    startYm: { type: sql.Int, value: months[0].year * 100 + months[0].month },
    endYm:   { type: sql.Int, value: months[months.length - 1].year * 100 + months[months.length - 1].month },
  };

  let expenseRows = [];
  try {
    expenseRows = (await q(`
      SELECT PeriodYear, PeriodMonth, SellingExpenseAmt, AdminExpenseAmt, OtherExpenseAmt,
             ProducedTonsSource, ProducedTonsManual, Note,
             ExpenseSource, ExcludeRebateGl, IncludeFinanceCostGl
      FROM wf.ProfitReportExpense WITH (NOLOCK)
      WHERE (PeriodYear * 100 + PeriodMonth) >= @startYm
        AND (PeriodYear * 100 + PeriodMonth) <= @endYm
    `, rangeInputs)).recordset || [];
  } catch {
    try {
      expenseRows = (await q(`
        SELECT PeriodYear, PeriodMonth, SellingExpenseAmt, AdminExpenseAmt, OtherExpenseAmt,
               ProducedTonsSource, ProducedTonsManual, Note
        FROM wf.ProfitReportExpense WITH (NOLOCK)
        WHERE (PeriodYear * 100 + PeriodMonth) >= @startYm
          AND (PeriodYear * 100 + PeriodMonth) <= @endYm
      `, rangeInputs)).recordset || [];
    } catch {
      expenseRows = [];
    }
  }

  let prodRows = [];
  try {
    prodRows = (await q(`
      SELECT
        YEAR(s.DocuDate) AS PeriodYear,
        MONTH(s.DocuDate) AS PeriodMonth,
        SUM(CASE WHEN RTRIM(ISNULL(gg.GoodGroupCode, N'')) IN (N'7', N'9') THEN ISNULL(s.GoodQty2, 0) ELSE 0 END) AS BaggedTons,
        SUM(ISNULL(s.GoodQty2, 0)) AS AllTons
      FROM dbo.ICStockDetail s WITH (NOLOCK)
      LEFT JOIN dbo.EMGood g WITH (NOLOCK) ON g.GoodID = s.GoodID
      LEFT JOIN dbo.EMGoodGroup gg WITH (NOLOCK) ON gg.GoodGroupID = g.GoodGroupID
      WHERE s.DocuType = 705 AND s.StockFlag = 1
        AND s.DocuDate >= @fromMonthStart AND s.DocuDate < @toMonthExclusive
      GROUP BY YEAR(s.DocuDate), MONTH(s.DocuDate)
    `, {
      fromMonthStart: { type: sql.Date, value: fromMonthStart },
      toMonthExclusive: { type: sql.Date, value: toMonthExclusive },
    })).recordset || [];
  } catch {
    prodRows = [];
  }

  const glMap = await readGlExpensesForRange(q, fromMonthStart, toMonthExclusive);

  const expMap = new Map(expenseRows.map(r => [`${r.PeriodYear}-${r.PeriodMonth}`, r]));
  const prodMap = new Map(prodRows.map(r => [`${r.PeriodYear}-${r.PeriodMonth}`, r]));

  let totalSellingExpense = 0;
  let totalAdminExpense = 0;
  let totalOtherExpense = 0;
  let totalProducedTons = 0;
  const monthBreakdown = [];

  for (const { year, month } of months) {
    const key = `${year}-${month}`;
    const exp = expMap.get(key);
    const prod = prodMap.get(key);
    const gl = glMap.get(key);

    const baggedTons = round4(prod?.BaggedTons || 0);
    const allTons = round4(prod?.AllTons || 0);
    const source = exp?.ProducedTonsSource || 'AUTO_705_BAGGED';
    const manualTons = exp?.ProducedTonsManual != null ? round4(exp.ProducedTonsManual) : null;
    const effectiveTons =
      source === 'MANUAL' && manualTons != null && manualTons > 0
        ? manualTons
        : source === 'AUTO_705_ALL'
          ? allTons
          : baggedTons;

    const savedSellingExpenseAmt = round2(exp?.SellingExpenseAmt || 0);
    const savedAdminExpenseAmt = round2(exp?.AdminExpenseAmt || 0);
    const savedOtherExpenseAmt = round2(exp?.OtherExpenseAmt || 0);

    // App-So manual-only policy: report calculations always use saved App-So amounts (never auto-synced GL).
    const expenseSource = 'MANUAL';
    const isSaved = Boolean(
      exp && (
        String(exp.ExpenseSource || '').trim() === 'MANUAL' ||
        savedSellingExpenseAmt !== 0 ||
        savedAdminExpenseAmt !== 0 ||
        savedOtherExpenseAmt !== 0
      )
    );

    const excludeRebateGl = exp?.ExcludeRebateGl == null ? true : Boolean(exp.ExcludeRebateGl);
    const includeFinanceCostGl = exp?.IncludeFinanceCostGl == null ? true : Boolean(exp.IncludeFinanceCostGl);

    const glSellingAll = round2(gl?.GlSellingAll || 0);
    const glSellingExclRebate = round2(gl?.GlSellingExclRebate || 0);
    const glRebate536201 = round2(gl?.GlRebate536201 || 0);
    const glAdmin = round2(gl?.GlAdmin || 0);
    const glOther55 = round2(gl?.GlOther55 || 0);
    const glFinance56 = round2(gl?.GlFinance56 || 0);

    const glSellingEffective = round2(excludeRebateGl ? glSellingExclRebate : glSellingAll);
    const glAdminEffective = round2(glAdmin);
    const glOtherEffective = round2(glOther55 + (includeFinanceCostGl ? glFinance56 : 0));

    const selling = savedSellingExpenseAmt;
    const admin = savedAdminExpenseAmt;
    const other = savedOtherExpenseAmt;

    totalSellingExpense = round2(totalSellingExpense + selling);
    totalAdminExpense = round2(totalAdminExpense + admin);
    totalOtherExpense = round2(totalOtherExpense + other);
    totalProducedTons = round4(totalProducedTons + effectiveTons);

    monthBreakdown.push({
      year,
      month,
      sellingExpenseAmt: selling,
      adminExpenseAmt: admin,
      otherExpenseAmt: other,
      savedSellingExpenseAmt,
      savedAdminExpenseAmt,
      savedOtherExpenseAmt,
      isSaved,
      expenseSource,
      excludeRebateGl,
      includeFinanceCostGl,
      glSellingAll,
      glSellingExclRebate,
      glRebate536201,
      glAdmin,
      glOther55,
      glFinance56,
      glSellingEffective,
      glAdminEffective,
      glOtherEffective,
      producedTonsSource: source,
      baggedTons,
      allTons,
      effectiveProducedTons: effectiveTons,
    });
  }

  const sellingPerTon = totalProducedTons > 0 ? totalSellingExpense / totalProducedTons : 0;
  const adminPerTon = totalProducedTons > 0 ? totalAdminExpense / totalProducedTons : 0;
  const otherPerTon = totalProducedTons > 0 ? totalOtherExpense / totalProducedTons : 0;
  const expenseSyncMode = 'MANUAL';

  return {
    totalSellingExpense,
    totalAdminExpense,
    totalOtherExpense,
    totalProducedTons,
    sellingPerTon: round4(sellingPerTon),
    adminPerTon: round4(adminPerTon),
    otherPerTon: round4(otherPerTon),
    expenseSyncMode,
    rawRates: { sellingPerTon, adminPerTon, otherPerTon },
    months: monthBreakdown,
  };
}

/** Main report execution function. */
async function run(params = {}, options = {}) {
  const organization = require('./report-organization-scope').predicate(
    options.scopes,
    { empCol: 'h.EmpID' },
    'profitOrg'
  );
  const q = options.queryFn || wfQuery;
  const { businessDate } = await (
    options.readGlobalDataWindow ||
    require('./global-data-window-store').readGlobalDataWindow
  )();

  const f = parseFilters(params, options.now);
  const dateCol =
    f.dateOption === 'inv_date'
      ? 'COALESCE(h.InvDate, h.DocuDate)'
      : f.dateOption === 'ship_date'
        ? 'COALESCE(h.ShipDate, h.DocuDate)'
        : 'h.DocuDate';

  const inputs = {
    ...organization.inputs,
    from:            { type: sql.Date,          value: f.from },
    to:              { type: sql.Date,          value: f.to },
    globalStartDate: { type: sql.Date,          value: businessDate },
    custFrom:        { type: sql.NVarChar(100), value: f.custFrom },
    custTo:          { type: sql.NVarChar(100), value: f.custTo },
    goodFrom:        { type: sql.NVarChar(100), value: f.goodFrom },
    goodTo:          { type: sql.NVarChar(100), value: f.goodTo },
    inveFrom:        { type: sql.NVarChar(100), value: f.inveFrom },
    inveTo:          { type: sql.NVarChar(100), value: f.inveTo },
    goodTypeFrom:    { type: sql.NVarChar(100), value: f.goodTypeFrom },
    goodTypeTo:      { type: sql.NVarChar(100), value: f.goodTypeTo },
    goodCateFrom:    { type: sql.NVarChar(100), value: f.goodCateFrom },
    goodCateTo:      { type: sql.NVarChar(100), value: f.goodCateTo },
    goodGroupFrom:   { type: sql.NVarChar(100), value: f.goodGroupFrom },
    goodGroupTo:     { type: sql.NVarChar(100), value: f.goodGroupTo },
    goodBrandFrom:   { type: sql.NVarChar(100), value: f.goodBrandFrom },
    goodBrandTo:     { type: sql.NVarChar(100), value: f.goodBrandTo },
    empFrom:         { type: sql.NVarChar(100), value: f.empFrom },
    empTo:           { type: sql.NVarChar(100), value: f.empTo },
  };

  let stockEffectPredicate = '';
  if (f.stockEffect === 'yes') {
    stockEffectPredicate = `AND ISNULL(h.StockEffc, N'N') = N'Y'`;
  } else if (f.stockEffect === 'no') {
    stockEffectPredicate = `AND ISNULL(h.StockEffc, N'N') <> N'Y'`;
  }

  let refOriginalPredicate = '';
  if (f.refOriginalInv === 'yes') {
    refOriginalPredicate = `AND (h.Docutype IN (107, 108) OR h.refeflag = N'Y' OR LTRIM(RTRIM(ISNULL(h.LastInvNo, N''))) <> N'' OR LTRIM(RTRIM(ISNULL(h.RefNo, N''))) <> N'')`;
  } else if (f.refOriginalInv === 'no') {
    refOriginalPredicate = `AND (h.Docutype IN (107, 108) OR (ISNULL(h.refeflag, N'N') <> N'Y' AND LTRIM(RTRIM(ISNULL(h.LastInvNo, N''))) = N'' AND LTRIM(RTRIM(ISNULL(h.RefNo, N''))) = N''))`;
  }

  const sqlText = `
    SELECT
      h.SOInvID,
      h.Docutype,
      h.ReturnType,
      h.StockEffc,
      h.BillDiscAmnt,
      h.SumGoodAmnt,
      d.ListNo,
      RTRIM(ISNULL(g.GoodCode, N'')) AS ItemCode,
      RTRIM(COALESCE(NULLIF(LTRIM(RTRIM(ISNULL(d.GoodName, N''))), N''), g.GoodName1, N'-')) AS GoodName,
      RTRIM(ISNULL(gu.GoodUnitName, N'')) AS UnitName,
      RTRIM(ISNULL(gg.GoodGroupCode, N'')) AS GoodGroupCode,
      RTRIM(ISNULL(gg.GoodGroupName, N'')) AS GoodGroupName,
      RTRIM(ISNULL(gc.GoodCateCode, N'')) AS GoodCateCode,
      RTRIM(ISNULL(gc.GoodCateName, N'')) AS GoodCateName,
      RTRIM(ISNULL(c.CustCode, N'')) AS CustCode,
      RTRIM(COALESCE(c.CustName, h.CustName, N'')) AS CustName,
      RTRIM(ISNULL(e.EmpCode, N'')) AS EmpCode,
      RTRIM(ISNULL(e.EmpName, N'')) AS SalesName,
      CAST(ISNULL(d.GoodQty2, 0) AS FLOAT) AS GoodQty2,
      CAST(ISNULL(d.GoodAmnt, 0) AS FLOAT) AS LineGross,
      CAST(ISNULL(d.GoodDiscAmnt, 0) AS FLOAT) AS GoodDiscAmnt,
      CASE WHEN h.Docutype = 107 AND ISNULL(d.GoodPrice2, 0) = 0 AND ISNULL(d.GoodAmnt, 0) = 0 AND g.GoodGroupID IN (1003, 1004)
        AND EXISTS (
          SELECT 1 FROM dbo.SODT d104 WITH (NOLOCK)
          JOIN wf.SalesOrderLineExt le WITH (NOLOCK) ON le.SOID = CONVERT(VARCHAR(50), d104.RefSOID) AND le.ListNo = d104.RefListNo
          LEFT JOIN wf.SalesOrderExt soe WITH (NOLOCK) ON soe.SOID = CONVERT(VARCHAR(50), d104.RefSOID)
          WHERE d104.SOID = d.RefID AND d104.ListNo = d.RefListNo AND d104.DocuType = 104
            AND ISNULL(le.IsGiveaway, 0) = 1 AND ISNULL(soe.IsPromoZeroControlTicket, 0) = 0
        ) THEN 1 ELSE 0 END AS IsFreeGiveaway
    FROM dbo.SOInvHD h WITH (NOLOCK)
    JOIN dbo.SOInvDT d WITH (NOLOCK) ON d.SOInvID = h.SOInvID
    LEFT JOIN dbo.EMGood g WITH (NOLOCK) ON g.GoodID = d.GoodID
    LEFT JOIN dbo.EMGoodGroup gg WITH (NOLOCK) ON gg.GoodGroupID = g.GoodGroupID
    LEFT JOIN dbo.EMGoodCate gc WITH (NOLOCK) ON gc.GoodCateID = g.GoodCateID
    LEFT JOIN dbo.EMGoodType gt WITH (NOLOCK) ON gt.GoodTypeID = g.GoodTypeID
    LEFT JOIN dbo.EMGoodBrand gb WITH (NOLOCK) ON gb.GoodBrandID = g.GoodBrandID
    LEFT JOIN dbo.EMGoodUnit gu WITH (NOLOCK) ON gu.GoodUnitID = COALESCE(d.GoodUnitID2, g.SaleGoodUnitID, g.MainGoodUnitID)
    LEFT JOIN dbo.EMInve iv WITH (NOLOCK) ON iv.InveID = d.InveID
    LEFT JOIN dbo.EMCust c WITH (NOLOCK) ON c.CustID = h.CustID
    LEFT JOIN dbo.EMEmp e WITH (NOLOCK) ON e.EmpID = h.EmpID
    WHERE (${organization.sql})
      AND h.Docutype IN (107, 108, 109, 110)
      AND ISNULL(h.DocuStatus, 'N') <> 'C'
      AND ISNULL(h.Revflag, 'N') <> 'Y'
      AND ${dateCol} >= @from AND ${dateCol} < DATEADD(day, 1, @to)
      AND ${dateCol} >= @globalStartDate
      ${stockEffectPredicate}
      ${refOriginalPredicate}
      AND (@custFrom = N'' OR RTRIM(ISNULL(c.CustCode, N'')) >= @custFrom)
      AND (@custTo   = N'' OR RTRIM(ISNULL(c.CustCode, N'')) <= @custTo)
      AND (@goodFrom = N'' OR RTRIM(ISNULL(g.GoodCode, N'')) >= @goodFrom)
      AND (@goodTo   = N'' OR RTRIM(ISNULL(g.GoodCode, N'')) <= @goodTo)
      AND (@inveFrom = N'' OR RTRIM(ISNULL(iv.InveCode, N'')) >= @inveFrom)
      AND (@inveTo   = N'' OR RTRIM(ISNULL(iv.InveCode, N'')) <= @inveTo)
      AND (@goodTypeFrom  = N'' OR RTRIM(ISNULL(gt.GoodTypeCode, N'')) >= @goodTypeFrom)
      AND (@goodTypeTo    = N'' OR RTRIM(ISNULL(gt.GoodTypeCode, N'')) <= @goodTypeTo)
      AND (@goodCateFrom  = N'' OR RTRIM(ISNULL(gc.GoodCateCode, N'')) >= @goodCateFrom)
      AND (@goodCateTo    = N'' OR RTRIM(ISNULL(gc.GoodCateCode, N'')) <= @goodCateTo)
      AND (@goodGroupFrom = N'' OR RTRIM(ISNULL(gg.GoodGroupCode, N'')) >= @goodGroupFrom)
      AND (@goodGroupTo   = N'' OR RTRIM(ISNULL(gg.GoodGroupCode, N'')) <= @goodGroupTo)
      AND (@goodBrandFrom = N'' OR RTRIM(ISNULL(gb.GoodBrandCode, N'')) >= @goodBrandFrom)
      AND (@goodBrandTo   = N'' OR RTRIM(ISNULL(gb.GoodBrandCode, N'')) <= @goodBrandTo)
      AND (@empFrom  = N'' OR RTRIM(ISNULL(e.EmpCode, N'')) >= @empFrom)
      AND (@empTo    = N'' OR RTRIM(ISNULL(e.EmpCode, N'')) <= @empTo)
    ORDER BY h.SOInvID, d.ListNo
  `;

  const lines = (await q(sqlText, inputs)).recordset || [];
  const invoiceIds = [...new Set(lines.map(r => Number(r.SOInvID)).filter(Number.isFinite))];

  // Load stock cost per (DocuID, DocuType, ListNo) in chunks of 200 documents
  const costMap = new Map();
  for (let i = 0; i < invoiceIds.length; i += 200) {
    const batch = invoiceIds.slice(i, i + 200);
    const cParams = Object.fromEntries(batch.map((id, idx) => [`id${idx}`, { type: sql.Int, value: id }]));
    const costRows = (await q(`
      SELECT s.DocuID AS SOInvID, s.DocuType, s.ListNo,
        SUM(CASE WHEN s.StockFlag = -1 THEN ISNULL(c.PayAmnt, 0) ELSE 0 END) AS PayCost,
        SUM(CASE WHEN s.StockFlag = 1 THEN ISNULL(c.ReceAmnt, 0) ELSE 0 END) AS ReceCost
      FROM dbo.ICStockDetail s WITH (NOLOCK)
      JOIN dbo.ICCostDetail c WITH (NOLOCK) ON c.StockDetailID = s.StockDetailID
      WHERE s.DocuID IN (${batch.map((_, idx) => `@id${idx}`).join(',')})
        AND s.DocuType IN (107, 108, 109, 110)
        AND s.PackGoodID IS NULL
      GROUP BY s.DocuID, s.DocuType, s.ListNo
    `, cParams)).recordset || [];
    for (const c of costRows) {
      costMap.set(`${c.SOInvID}:${c.DocuType}:${c.ListNo}`, c);
    }
  }

  const billDiscByLine = f.tradeDiscount === 'include'
    ? allocateBillDiscounts(lines)
    : new Map();
  const priceDiffByLine = await readPriceDiffByInvoiceLine(q, invoiceIds);
  const expenseSummary = await readExpenseSummaryForRange(q, f.from, f.to);

  // Aggregate by (GroupKey, ItemCode, GoodName, UnitName, isFreeGiveaway)
  const itemBuckets = new Map();
  for (const line of lines) {
    const gMeta = groupMetaForLine(line, f.reportOption);
    const unitName = String(line.UnitName || '').trim() || 'ตัน';
    const isFreeGiveaway = Number(line.Docutype) === 107 && Number(line.IsFreeGiveaway || 0) === 1 && Number(line.LineGross || 0) === 0;
    const rawGoodName = String(line.GoodName || '').trim();
    const goodName = isFreeGiveaway && !rawGoodName.includes('(แถม ฿0)') ? `${rawGoodName} (แถม ฿0)`.trim() : rawGoodName;
    const itemKey = `${gMeta.groupKey}\u0001${line.ItemCode}\u0001${unitName}\u0001${isFreeGiveaway ? 'FREE' : 'PAID'}`;

    if (!itemBuckets.has(itemKey)) {
      itemBuckets.set(itemKey, {
        ...emptyBucket(),
        ItemCode: line.ItemCode,
        GoodName: goodName,
        UnitName: unitName,
        ...(isFreeGiveaway ? { isFreeGiveaway: true } : {}),
        _groupKey: gMeta.groupKey,
        _groupCode: gMeta.groupCode,
        _groupName: gMeta.groupName,
        _groupTitle: gMeta.groupTitle,
        _sortKey: gMeta.sortKey,
      });
    }
    const bucket = itemBuckets.get(itemKey);
    const docType = Number(line.Docutype);
    const qty = Number(line.GoodQty2 || 0);
    const grossAmt = Number(line.LineGross || 0);
    const lineDisc = f.tradeDiscount === 'include'
      ? Number(line.GoodDiscAmnt || 0) + Number(billDiscByLine.get(`${line.SOInvID}:${line.ListNo}`) || 0)
      : 0;
    const effectiveAmt = grossAmt - lineDisc;
    const cInfo = costMap.get(`${line.SOInvID}:${docType}:${line.ListNo}`);
    const priceDiff = Number(priceDiffByLine.get(`${line.SOInvID}:${line.ListNo}`) || 0);

    if (docType === 107 || docType === 108) {
      bucket.SaleQty += qty;
      bucket.SaleAmt += effectiveAmt;
      bucket.TotalCost += Number(cInfo?.PayCost || 0);
      bucket.PriceDiffAmt += priceDiff;
    } else if (docType === 110) {
      if (String(line.StockEffc || 'N') === 'Y') bucket.AddQty += qty;
      bucket.AddAmt += effectiveAmt;
      bucket.TotalCost += Number(cInfo?.PayCost || 0);
    } else if (docType === 109) {
      if (String(line.ReturnType || '') === 'G' && String(line.StockEffc || 'N').toUpperCase() === 'Y') bucket.ReturnQty += qty;
      bucket.ReturnAmt += effectiveAmt;
      bucket.TotalCost -= Number(cInfo?.ReceCost || 0);
      bucket.PriceDiffAmt -= priceDiff;
    }
  }

  const sortedItems = [...itemBuckets.values()].sort((a, b) => a._sortKey.localeCompare(b._sortKey));

  const { sellingPerTon, adminPerTon, otherPerTon } = expenseSummary.rawRates;
  const groupMap = new Map();
  const grandTotal = emptyBucket();

  const rows = sortedItems.map(item => {
    const netQty = round2(item.SaleQty + item.AddQty - item.ReturnQty);
    item.SellingExpenseAmt = round2(netQty * sellingPerTon);
    item.AdminExpenseAmt = round2(netQty * adminPerTon);
    item.OtherExpenseAmt = round2(netQty * otherPerTon);
    finalizeMetrics(item);

    if (!groupMap.has(item._groupKey)) {
      groupMap.set(item._groupKey, {
        id: item._groupKey,
        key: item._groupKey,
        code: item._groupCode,
        name: item._groupName,
        title: item._groupTitle,
        itemCount: 0,
        totals: emptyBucket(),
      });
    }
    const grp = groupMap.get(item._groupKey);
    grp.itemCount += 1;
    for (const k of Object.keys(grp.totals)) {
      grp.totals[k] += Number(item[k] || 0);
      grandTotal[k] += Number(item[k] || 0);
    }
    return item;
  });

  const groups = [...groupMap.values()].map(g => ({
    ...g,
    totals: finalizeMetrics(g.totals),
  }));
  finalizeMetrics(grandTotal);

  const summaryHeaderCount = f.reportOption === 'good_code' ? rows.length : groups.length;

  return {
    rows,
    meta: {
      filters: f,
      reportOptionLabel: REPORT_OPTION_LABELS[f.reportOption],
      dateOptionLabel: DATE_OPTION_LABELS[f.dateOption],
      groups,
      grandTotal: {
        groupCount: groups.length,
        itemCount: rows.length,
        summaryCount: summaryHeaderCount,
        totals: grandTotal,
      },
      profitExpenseSummary: {
        totalSellingExpense: expenseSummary.totalSellingExpense,
        totalAdminExpense: expenseSummary.totalAdminExpense,
        totalOtherExpense: expenseSummary.totalOtherExpense,
        totalProducedTons: expenseSummary.totalProducedTons,
        sellingPerTon: expenseSummary.sellingPerTon,
        adminPerTon: expenseSummary.adminPerTon,
        otherPerTon: expenseSummary.otherPerTon,
        expenseSyncMode: expenseSummary.expenseSyncMode,
        months: expenseSummary.months,
      },
      groupBy: f.reportOption === 'good_code' ? [] : ['_groupKey'],
      dateBasis: f.dateOption.toUpperCase(),
      amountBasis: f.tradeDiscount === 'include' ? 'NET_AFTER_TRADE_DISCOUNT' : 'BEFORE_TRADE_DISCOUNT',
      costBasis: 'ICCostDetail_PayAmnt_Minus_ReceAmnt',
    },
  };
}

/** Reads dropdown options for warehouses, types, categories, groups, brands from WinSpeed. */
async function getFilterOptions(queryFn = wfQuery) {
  const safe = async (sqlText) => {
    try {
      return (await queryFn(sqlText)).recordset || [];
    } catch {
      return [];
    }
  };
  const [warehouses, goodTypes, goodCategories, goodGroups, goodBrands] = await Promise.all([
    safe(`SELECT RTRIM(InveCode) AS code, RTRIM(InveName) AS name FROM dbo.EMInve WITH (NOLOCK) ORDER BY InveCode`),
    safe(`SELECT RTRIM(GoodTypeCode) AS code, RTRIM(GoodTypeName) AS name FROM dbo.EMGoodType WITH (NOLOCK) ORDER BY GoodTypeCode`),
    safe(`SELECT RTRIM(GoodCateCode) AS code, RTRIM(GoodCateName) AS name FROM dbo.EMGoodCate WITH (NOLOCK) ORDER BY GoodCateCode`),
    safe(`SELECT RTRIM(GoodGroupCode) AS code, RTRIM(GoodGroupName) AS name FROM dbo.EMGoodGroup WITH (NOLOCK) ORDER BY GoodGroupCode`),
    safe(`SELECT RTRIM(GoodBrandCode) AS code, RTRIM(GoodBrandName) AS name FROM dbo.EMGoodBrand WITH (NOLOCK) ORDER BY GoodBrandCode`),
  ]);
  return {
    reportOptions: REPORT_OPTIONS,
    dateOptions: DATE_OPTIONS,
    warehouses,
    goodTypes,
    goodCategories,
    goodGroups,
    goodBrands,
  };
}

/** Lists all 12 months of a Gregorian year merged with DocuType 705 produced tons. */
async function listMonthlyExpenses(yearParam, queryFn = wfQuery) {
  const yr = parseInt(String(yearParam || new Date().getFullYear()), 10);
  if (!Number.isInteger(yr) || yr < 2000 || yr > 2200) {
    throw fail('ปีที่ระบุไม่ถูกต้อง (ต้องอยู่ระหว่าง ค.ศ. 2000–2200)');
  }
  const summary = await readExpenseSummaryForRange(queryFn, `${yr}-01-01`, `${yr}-12-31`);

  let notesMap = new Map();
  try {
    const noteRows = (await queryFn(`
      SELECT e.PeriodMonth, e.ProducedTonsManual, e.Note, CONVERT(VARCHAR(19), DATEADD(hour, 7, e.UpdatedAt), 120) AS UpdatedAt, u.DisplayName AS UpdatedByName
      FROM wf.ProfitReportExpense e WITH (NOLOCK)
      LEFT JOIN wf.AppUser u WITH (NOLOCK) ON u.Id = e.UpdatedBy
      WHERE e.PeriodYear = @yr
    `, { yr: { type: sql.Int, value: yr } })).recordset || [];
    notesMap = new Map(noteRows.map(r => [Number(r.PeriodMonth), r]));
  } catch {
    notesMap = new Map();
  }

  return {
    year: yr,
    months: summary.months.map(m => {
      const extra = notesMap.get(m.month);
      return {
        ...m,
        producedTonsManual: extra?.ProducedTonsManual != null ? round4(extra.ProducedTonsManual) : null,
        note: extra?.Note || '',
        updatedAt: extra?.UpdatedAt || null,
        updatedByName: extra?.UpdatedByName || null,
      };
    }),
  };
}

/**
 * Reads live read-only WinSpeed GL balances (accounts 53xx, 54xx, 55xx, 56xx)
 * for one month or all 12 months of a Gregorian year. Never writes back to WinSpeed GL.
 */
async function getWinSpeedGlExpenses(yearParam, monthParam = null, queryFn = wfQuery) {
  const yr = parseInt(String(yearParam ?? new Date().getFullYear()), 10);
  if (!Number.isInteger(yr) || yr < 2000 || yr > 2200) {
    throw fail('ปีที่ระบุไม่ถูกต้อง (ต้องอยู่ระหว่าง ค.ศ. 2000–2200)');
  }

  let targetMonth = null;
  if (monthParam !== undefined && monthParam !== null && String(monthParam).trim() !== '') {
    const mo = parseInt(String(monthParam), 10);
    if (!Number.isInteger(mo) || mo < 1 || mo > 12) {
      throw fail('เดือนต้องอยู่ระหว่าง 1–12');
    }
    targetMonth = mo;
  }

  const fromMonthStart = targetMonth
    ? `${yr}-${String(targetMonth).padStart(2, '0')}-01`
    : `${yr}-01-01`;
  const nextYear = targetMonth ? (targetMonth === 12 ? yr + 1 : yr) : yr + 1;
  const nextMonth = targetMonth ? (targetMonth === 12 ? 1 : targetMonth + 1) : 1;
  const toMonthExclusive = `${nextYear}-${String(nextMonth).padStart(2, '0')}-01`;

  const glMap = await readGlExpensesForRange(queryFn, fromMonthStart, toMonthExclusive);
  const monthList = targetMonth ? [targetMonth] : Array.from({ length: 12 }, (_, idx) => idx + 1);

  return {
    year: yr,
    month: targetMonth,
    months: monthList.map(mo => {
      const gl = glMap.get(`${yr}-${mo}`);
      return {
        year: yr,
        month: mo,
        glSellingAll: round2(gl?.GlSellingAll || 0),
        glSellingExclRebate: round2(gl?.GlSellingExclRebate || 0),
        glRebate536201: round2(gl?.GlRebate536201 || 0),
        glAdmin: round2(gl?.GlAdmin || 0),
        glOther55: round2(gl?.GlOther55 || 0),
        glFinance56: round2(gl?.GlFinance56 || 0),
      };
    }),
  };
}

/** Validates one monthly expense row payload; always coerces ExpenseSource to App-So MANUAL. */
function validateExpenseRow(payload = {}, fallbackYear = null, includeMonthPrefix = false) {
  const rawYr = payload.periodYear ?? fallbackYear ?? '';
  const yr = parseInt(String(rawYr), 10);
  const mo = parseInt(String(payload.periodMonth ?? ''), 10);
  if (!Number.isInteger(yr) || yr < 2000 || yr > 2200) throw fail('ปีไม่ถูกต้อง');
  if (!Number.isInteger(mo) || mo < 1 || mo > 12) throw fail('เดือนต้องอยู่ระหว่าง 1–12');

  const prefix = includeMonthPrefix ? `เดือน ${mo}: ` : '';
  const nonNegMoney = (v, label) => {
    const n = Number(v ?? 0);
    if (!Number.isFinite(n) || n < 0 || n > 999999999999) {
      throw fail(`${prefix}${label} ต้องเป็นตัวเลขที่ไม่ติดลบ`);
    }
    return round2(n);
  };

  const sellingExpenseAmt = nonNegMoney(payload.sellingExpenseAmt, 'ค่าใช้จ่ายในการขาย');
  const adminExpenseAmt = nonNegMoney(payload.adminExpenseAmt, 'ค่าใช้จ่ายในการบริหาร');
  const otherExpenseAmt = nonNegMoney(payload.otherExpenseAmt, 'ค่าใช้จ่ายอื่น');

  const rawExpMode =
    payload.expenseSource !== undefined && payload.expenseSource !== null
      ? String(payload.expenseSource).trim()
      : '';
  if (rawExpMode && rawExpMode !== 'MANUAL' && rawExpMode !== 'AUTO_GL') {
    throw fail(`${prefix}โหมดแหล่งข้อมูลค่าใช้จ่ายไม่ถูกต้อง`);
  }
  // App-So manual-only policy: always store ExpenseSource = 'MANUAL', never AUTO_GL.
  const expenseSource = EXPENSE_MODES[0];
  const excludeRebateGl = payload.excludeRebateGl == null ? true : Boolean(payload.excludeRebateGl);
  const includeFinanceCostGl = payload.includeFinanceCostGl == null ? true : Boolean(payload.includeFinanceCostGl);

  const producedTonsSource = String(payload.producedTonsSource || 'AUTO_705_BAGGED').trim();
  if (!EXPENSE_SOURCES.includes(producedTonsSource)) {
    throw fail(`${prefix}แหล่งข้อมูลจำนวนตันที่ผลิตไม่ถูกต้อง`);
  }

  let producedTonsManual = null;
  if (payload.producedTonsManual !== undefined && payload.producedTonsManual !== null && payload.producedTonsManual !== '') {
    const mTons = Number(payload.producedTonsManual);
    if (!Number.isFinite(mTons) || mTons <= 0) {
      throw fail(`${prefix}จำนวนตันที่ผลิต (กำหนดเอง) ต้องมากกว่า 0`);
    }
    producedTonsManual = round4(mTons);
  }
  if (producedTonsSource === 'MANUAL' && !(producedTonsManual > 0)) {
    throw fail(`${prefix}กรุณาระบุจำนวนตันที่ผลิตเมื่อเลือกกรอกเอง`);
  }

  const note = payload.note != null ? String(payload.note).trim().slice(0, 500) : null;
  return {
    yr,
    mo,
    sellingExpenseAmt,
    adminExpenseAmt,
    otherExpenseAmt,
    expenseSource,
    excludeRebateGl,
    includeFinanceCostGl,
    producedTonsSource,
    producedTonsManual,
    note,
  };
}

/** Upserts one validated monthly expense record inside an open wfTransaction with ChangeEvent audit. */
async function upsertExpenseRowInTx(tx, queryFn, auditFn, item, ids, reqInfo = {}) {
  const beforeRes = await queryFn(
    `SELECT * FROM wf.ProfitReportExpense WITH (UPDLOCK, HOLDLOCK) WHERE PeriodYear = @yr AND PeriodMonth = @mo`,
    { yr: { type: sql.Int, value: item.yr }, mo: { type: sql.TinyInt, value: item.mo } }
  );
  const before = beforeRes.recordset?.[0] || null;

  const params = {
    yr: { type: sql.Int, value: item.yr },
    mo: { type: sql.TinyInt, value: item.mo },
    selling: { type: sql.Decimal(18, 2), value: item.sellingExpenseAmt },
    admin: { type: sql.Decimal(18, 2), value: item.adminExpenseAmt },
    other: { type: sql.Decimal(18, 2), value: item.otherExpenseAmt },
    expSrc: { type: sql.VarChar(20), value: item.expenseSource },
    exclReb: { type: sql.Bit, value: item.excludeRebateGl ? 1 : 0 },
    inclFin: { type: sql.Bit, value: item.includeFinanceCostGl ? 1 : 0 },
    src: { type: sql.VarChar(30), value: item.producedTonsSource },
    manualTons: { type: sql.Decimal(18, 4), value: item.producedTonsManual },
    note: { type: sql.NVarChar(500), value: item.note },
    uid: { type: sql.Int, value: ids.effective },
  };

  if (before) {
    await queryFn(`
      UPDATE wf.ProfitReportExpense
      SET SellingExpenseAmt = @selling,
          AdminExpenseAmt = @admin,
          OtherExpenseAmt = @other,
          ExpenseSource = @expSrc,
          ExcludeRebateGl = @exclReb,
          IncludeFinanceCostGl = @inclFin,
          ProducedTonsSource = @src,
          ProducedTonsManual = @manualTons,
          Note = @note,
          UpdatedBy = @uid,
          UpdatedAt = GETUTCDATE()
      WHERE PeriodYear = @yr AND PeriodMonth = @mo
    `, params);
  } else {
    await queryFn(`
      INSERT INTO wf.ProfitReportExpense (
        PeriodYear, PeriodMonth, SellingExpenseAmt, AdminExpenseAmt, OtherExpenseAmt,
        ExpenseSource, ExcludeRebateGl, IncludeFinanceCostGl,
        ProducedTonsSource, ProducedTonsManual, Note, UpdatedBy, UpdatedAt
      )
      VALUES (@yr, @mo, @selling, @admin, @other, @expSrc, @exclReb, @inclFin, @src, @manualTons, @note, @uid, GETUTCDATE())
    `, params);
  }

  const after = (await queryFn(
    `SELECT * FROM wf.ProfitReportExpense WHERE PeriodYear = @yr AND PeriodMonth = @mo`,
    { yr: { type: sql.Int, value: item.yr }, mo: { type: sql.TinyInt, value: item.mo } }
  )).recordset?.[0];

  await auditFn(tx, {
    entityType: 'PROFIT_REPORT_EXPENSE',
    entityId: `${item.yr}-${String(item.mo).padStart(2, '0')}`,
    action: before ? 'UPDATE' : 'CREATE',
    beforeJson: before,
    afterJson: after,
    reasonCode: 'PROFIT_REPORT_EXPENSE_UPDATE',
    userId: String(ids.effective),
    ipAddress: reqInfo.ip || '',
  });

  return after;
}

/** Validates delegation/impersonation Audit ActorUserId requirement inside a transaction. */
async function assertDelegatedAuditReady(queryFn, ids, deps = {}) {
  if (ids.actor === ids.effective) return;
  const checkCol = deps.hasColumn || hasColumn;
  const actorCtx = deps.currentActorId ? deps.currentActorId() : currentActorId();
  if (actorCtx !== ids.actor || !await checkCol(queryFn, 'wf.ChangeEvent', 'ActorUserId')) {
    throw fail('ไม่สามารถบันทึกตัวตนผู้ดำเนินการแทนใน ChangeEvent ได้', 503, 'AUDIT_ACTOR_UNAVAILABLE');
  }
}

/** Validates and upserts one monthly expense record atomically with ChangeEvent audit. */
async function saveMonthlyExpense(payload = {}, user, reqInfo = {}, deps = {}) {
  const item = validateExpenseRow(payload, null, false);
  const runTx = deps.wfTransaction || wfTransaction;
  const auditFn = deps.logChangeEvent || logChangeEvent;

  const ids = businessIds(user);
  if (!ids.actor || !ids.effective) throw fail('ไม่สามารถระบุตัวตนผู้บันทึกได้', 401, 'AUTH_IDENTITY_REQUIRED');

  return runTx(async tx => {
    const queryFn = deps.wfQuery || ((text, inputs = {}) => {
      const r = tx.request();
      for (const [k, inp] of Object.entries(inputs)) r.input(k, inp.type, inp.value);
      return r.query(text);
    });

    await assertDelegatedAuditReady(queryFn, ids, deps);
    return upsertExpenseRowInTx(tx, queryFn, auditFn, item, ids, reqInfo);
  });
}

/** Validates and upserts up to 12 monthly expense records in one atomic transaction. */
async function saveMonthlyExpensesBatch(payload = {}, user, reqInfo = {}, deps = {}) {
  const fallbackYear =
    payload.periodYear !== undefined && payload.periodYear !== null && String(payload.periodYear).trim() !== ''
      ? parseInt(String(payload.periodYear), 10)
      : null;
  if (fallbackYear !== null && (!Number.isInteger(fallbackYear) || fallbackYear < 2000 || fallbackYear > 2200)) {
    throw fail('ปีไม่ถูกต้อง');
  }

  const rawMonths = payload.months;
  if (!Array.isArray(rawMonths) || rawMonths.length === 0 || rawMonths.length > 12) {
    throw fail('กรุณาระบุรายการเดือนสำหรับบันทึกทั้งตาราง (1–12 เดือน)');
  }

  const validated = [];
  const seenKeys = new Set();
  for (const rawRow of rawMonths) {
    const item = validateExpenseRow(rawRow || {}, fallbackYear, true);
    const key = `${item.yr}-${item.mo}`;
    if (seenKeys.has(key)) {
      throw fail(`พบข้อมูลเดือนซ้ำซ้อน (${item.mo}/${item.yr})`);
    }
    seenKeys.add(key);
    validated.push(item);
  }

  const ids = businessIds(user);
  if (!ids.actor || !ids.effective) throw fail('ไม่สามารถระบุตัวตนผู้บันทึกได้', 401, 'AUTH_IDENTITY_REQUIRED');

  const runTx = deps.wfTransaction || wfTransaction;
  const auditFn = deps.logChangeEvent || logChangeEvent;

  return runTx(async tx => {
    const queryFn = deps.wfQuery || ((text, inputs = {}) => {
      const r = tx.request();
      for (const [k, inp] of Object.entries(inputs)) r.input(k, inp.type, inp.value);
      return r.query(text);
    });

    await assertDelegatedAuditReady(queryFn, ids, deps);

    const rows = [];
    for (const item of validated) {
      rows.push(await upsertExpenseRowInTx(tx, queryFn, auditFn, item, ids, reqInfo));
    }
    return {
      periodYear: fallbackYear || validated[0].yr,
      savedCount: rows.length,
      rows,
    };
  });
}

module.exports = {
  REPORT_OPTIONS,
  DATE_OPTIONS,
  columns,
  parseFilters,
  run,
  getFilterOptions,
  listMonthlyExpenses,
  getWinSpeedGlExpenses,
  saveMonthlyExpense,
  saveMonthlyExpensesBatch,
};
