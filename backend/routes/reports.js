/**
 * reports.js — รายงาน + export Excel (FR-017 / SO-10)
 *  - GET /api/reports/types           → รายการรายงานตามสิทธิ์
 *  - GET /api/reports/:type           → { type, title, columns, rows }
 *  - GET /api/reports/:type/export    → ไฟล์ .xlsx พร้อม typed cells และ total row
 * อ่านอย่างเดียว (wf views/tables + dbo ผ่าน wfQuery → ตามปุ่มสลับ DB)
 */
const router = require('express').Router();
const XLSX = require('xlsx');
const { wfQuery, sql } = require('../db');
const { requireAuth, canViewAllRebateAmounts } = require('../middleware/auth');
const { getVisibleScope } = require('../services/visible-scope');
const { hasPermission, ROLES } = require('../services/role-capabilities');
const { businessIds } = require('../services/business-identity');
const nativeFinanceReports = require('../services/native-finance-reports');
const unifiedSalesReport = require('../services/unified-sales-report');
const incidentExecutiveReport = require('../services/incident-executive-report');
const reportAccess = require('../services/report-access');
const costAccess = require('../services/costlist-access');
const { buildUnifiedSalesExcelWorkbook } = require('../services/report-excel-formulas');
const { resolveSalespersonName } = require('../services/invoice-register-report');
const productProfitReport = require('../services/product-profit-report');
const { buildProfitAnalysisWorkbook } = require('../services/product-profit-workbook');
const {
  listSelectablePeriods,
  buildSheetReport,
  buildSheetWorkbook,
  formatThaiBeDate,
} = require('../services/pricelist-report');
const { formatThaiBeYearMonth, bangkokDateIso } = require('../services/thai-format');

router.use(requireAuth);

/**
 * นิยามรายงาน 23 ฉบับตามแคตตาล็อกระบบ
 * คอลัมน์ระบุ Type ชัดเจน: identifier | text | date | datetime | money | quantity | integer | percent
 * ป้องกันการแปลงสตริงรหัสเป็นตัวเลข (คง leading zeros เช่น CustCode "0462002")
 */
const REPORTS = {
  'rule-incidents': {
    title: incidentExecutiveReport.REPORT_NAME,
    category: 'audit',
    organizationScope: true,
    defaultDays: incidentExecutiveReport.DEFAULT_DAYS,
    defaultOrientation: 'landscape',
    columns: incidentExecutiveReport.EXECUTIVE_COLUMNS,
    run: (params, options) => incidentExecutiveReport.run(params, options),
  },
  'so-status': {
    title: 'สรุปใบสั่งขายตามสถานะ',
    category: 'sales',
    columns: [
      { key: 'Status', label: 'สถานะ', type: 'text' },
      { key: 'Cnt', label: 'จำนวน (ใบ)', type: 'integer', unit: 'ใบ', aggregation: 'sum' },
    ],
    sql: `
      WITH WfDraft AS (
        SELECT Status, COUNT_BIG(*) AS Cnt
        FROM wf.SalesOrder WITH (NOLOCK)
        WHERE Status <> 'DELETED' AND CreatedAt >= @globalStartUtc AND /*ORG_SCOPE:SalesUserId:-*/
        GROUP BY Status
      ),
      WinspeedBase AS (
        SELECT
          CASE
            WHEN hd.DocuStatus = 'C' THEN 'CANCELLED'
            WHEN ext.WeighOutWeight IS NOT NULL THEN 'SHIPPED'
            WHEN hd.DocuType = 104 THEN 'IMPORTED'
            WHEN ext.IsLoaded = 1 THEN 'LOADED'
            WHEN hd.PkgStatus = 'Y' THEN 'PICKING'
            WHEN ext.IsUnlocked = 1 THEN 'DRAFT'
            ELSE 'CONFIRMED'
          END AS Status,
          COUNT_BIG(*) AS Cnt
        FROM dbo.SOHD hd WITH (NOLOCK)
        LEFT JOIN wf.SalesOrderExt ext WITH (NOLOCK)
          ON CONVERT(VARCHAR(50), ext.SOID) = CONVERT(VARCHAR(50), hd.SOID)
        WHERE hd.DocuType IN (103, 104) AND hd.DocuDate >= @globalStartDate AND /*ORG_SCOPE:ext.SalesUserId:hd.EmpID*/
          AND NOT EXISTS (SELECT 1 FROM wf.SalesOrder dr WITH (NOLOCK) WHERE dr.ReservedSOID = hd.SOID)
          AND ISNULL(ext.IsDeleted, 0) = 0
        GROUP BY
          CASE
            WHEN hd.DocuStatus = 'C' THEN 'CANCELLED'
            WHEN ext.WeighOutWeight IS NOT NULL THEN 'SHIPPED'
            WHEN hd.DocuType = 104 THEN 'IMPORTED'
            WHEN ext.IsLoaded = 1 THEN 'LOADED'
            WHEN hd.PkgStatus = 'Y' THEN 'PICKING'
            WHEN ext.IsUnlocked = 1 THEN 'DRAFT'
            ELSE 'CONFIRMED'
          END
      )
      SELECT Status, CAST(SUM(Cnt) AS INT) AS Cnt
      FROM (
        SELECT Status, Cnt FROM WfDraft
        UNION ALL
        SELECT Status, Cnt FROM WinspeedBase
      ) x
      GROUP BY Status
      ORDER BY Cnt DESC`,
  },
  'rebate-pools': {
    title: 'Rebate Pool ต่อพนักงานขาย',
    category: 'rebate',
    columns: [
      { key: 'SalesName', label: 'พนักงานขาย', type: 'text' },
      { key: 'Period', label: 'งวด (เดือน/ปี)', type: 'text' },
      { key: 'AllocatedAmt', label: 'จัดสรร (บาท)', type: 'money', precision: 2, unit: 'บาท', aggregation: 'sum' },
      { key: 'AccruedAmt', label: 'สะสม (บาท)', type: 'money', precision: 2, unit: 'บาท', aggregation: 'sum' },
      { key: 'ClaimedAmt', label: 'เคลมแล้ว (บาท)', type: 'money', precision: 2, unit: 'บาท', aggregation: 'sum' },
      { key: 'Available', label: 'คงเหลือ (บาท)', type: 'money', precision: 2, unit: 'บาท', aggregation: 'sum' },
    ],
    sql: `SELECT u.DisplayName AS SalesName,
                 RIGHT('0'+CAST(p.PeriodMonth AS VARCHAR),2)+'/'+CAST(CASE WHEN p.PeriodYear < 2400 THEN p.PeriodYear + 543 ELSE p.PeriodYear END AS VARCHAR) AS Period,
                 p.AllocatedAmt, p.AccruedAmt, p.ClaimedAmt,
                 (p.AccruedAmt - p.ClaimedAmt) AS Available
          FROM wf.RebatePool p JOIN wf.AppUser u ON u.Id = p.SalesUserId
          WHERE (p.AccruedAmt > 0 OR p.ClaimedAmt > 0) AND /*ORG_SCOPE:p.SalesUserId:-*/
          ORDER BY p.PeriodYear DESC, p.PeriodMonth DESC, Available DESC`,
  },
  'giveaway': {
    title: 'ของแถม — งบ/เบิก/คงเหลือ รายภาค',
    category: 'sales',
    columns: [
      { key: 'Region', label: 'ภาค', type: 'text' },
      { key: 'Brand', label: 'ตรา', type: 'text' },
      { key: 'ItemName', label: 'รายการของแถม', type: 'text' },
      { key: 'BudgetQty', label: 'งบจัดสรร', type: 'integer', unit: 'ชิ้น', aggregation: 'sum' },
      { key: 'WithdrawnQty', label: 'เบิกแล้ว', type: 'integer', unit: 'ชิ้น', aggregation: 'sum' },
      { key: 'RemainingQty', label: 'คงเหลือ', type: 'integer', unit: 'ชิ้น', aggregation: 'sum' },
    ],
    sql: `SELECT Region, Brand, ItemName, BudgetQty, WithdrawnQty, RemainingQty
          FROM wf.v_GiveawayBudgetStatus WHERE /*ORG_SCOPE:SalesUserId:-*/ ORDER BY Region, Brand, ItemName`,
  },
  'paper-status': {
    title: 'สถานะเอกสาร (Paper Trail)',
    category: 'logistics',
    columns: [
      { key: 'Status', label: 'สถานะเอกสาร', type: 'text' },
      { key: 'Cnt', label: 'จำนวนสำเนา (ใบ)', type: 'integer', unit: 'ใบ', aggregation: 'sum' },
    ],
    sql: `SELECT Status, COUNT(*) AS Cnt FROM wf.PaperCopy
          WHERE PrintedAt >= @globalStartUtc
          GROUP BY Status ORDER BY Cnt DESC`,
  },
  'cn-rebate': {
    title: 'WF Rebate Trail (WINSpeed coupon redemption)',
    category: 'rebate',
    columns: [
      { key: 'SalesName', label: 'พนักงานขาย', type: 'text' },
      { key: 'OrderCount', label: 'จำนวน SO (ใบ)', type: 'integer', unit: 'ใบ', aggregation: 'sum' },
      { key: 'CouponCount', label: 'จำนวน Coupon (ใบ)', type: 'integer', unit: 'ใบ', aggregation: 'sum' },
      { key: 'RedeemedTon', label: 'ตัดแล้ว (ตัน)', type: 'quantity', precision: 3, unit: 'ตัน', aggregation: 'sum' },
      { key: 'RemainingTon', label: 'คงเหลือ (ตัน)', type: 'quantity', precision: 3, unit: 'ตัน', aggregation: 'sum' },
      { key: 'InvoiceCount', label: 'Invoice (ใบ)', type: 'integer', unit: 'ใบ', aggregation: 'sum' },
    ],
    sql: `SELECT ISNULL(emp.EmpName, CAST(hd.EmpID AS NVARCHAR(20))) AS SalesName,
                 COUNT(DISTINCT hd.SOID) AS OrderCount,
                 COUNT(c.CouponID) AS CouponCount,
                 SUM(c.GoodQty - c.RemaQty) AS RedeemedTon,
                 SUM(c.RemaQty) AS RemainingTon,
                 COUNT(DISTINCT inv.SOInvID) AS InvoiceCount
          FROM dbo.WFCoupon c
          JOIN dbo.SOHD hd ON hd.SOID = c.DocuID
          LEFT JOIN dbo.EMEmp emp ON emp.EmpID = hd.EmpID
          LEFT JOIN dbo.WFRedemtionDT rd ON rd.CouponID = c.CouponID
          LEFT JOIN dbo.SOInvHD inv ON inv.SOInvID = rd.SOInvID
          WHERE hd.DocuType = 104
          GROUP BY hd.EmpID, emp.EmpName
          ORDER BY RedeemedTon DESC, CouponCount DESC`,
  },
  'weighbridge-log': {
    title: 'รายงานใบชั่งเข้า–ชั่งออก (จาก WINSpeed)',
    category: 'weighing',
    columns: [
      { key: 'Movebill', label: 'เลขที่ใบชั่ง', type: 'identifier' },
      { key: 'Plate', label: 'ทะเบียนรถ', type: 'identifier' },
      { key: 'CustName', label: 'ลูกค้า', type: 'text' },
      { key: 'WeightIn', label: 'ชั่งเข้า (กก.)', type: 'integer', unit: 'กก.' },
      { key: 'WeightOut', label: 'ชั่งออก (กก.)', type: 'integer', unit: 'กก.' },
      { key: 'WeightNet', label: 'สุทธิ (กก.)', type: 'integer', unit: 'กก.', aggregation: 'sum' },
      { key: 'DateOut', label: 'วันที่ชั่งออก', type: 'datetime' },
      { key: 'ScaleNo', label: 'ประเภท (SO/PO/MO)', type: 'text' },
      { key: 'Status', label: 'สถานะ', type: 'text' },
    ],
    sql: `SELECT TOP 10000
            w.MoveBill                       AS Movebill,
            w.CarNo                          AS Plate,
            w.CVName                         AS CustName,
            w.WeightIn,
            w.WeightOut,
            w.WeightNet,
            CONVERT(varchar(16), COALESCE(w.DateOut, w.DateIn, w.DateReg), 120) AS DateOut,
            w.WGType                         AS ScaleNo,
            CASE w.Status WHEN 1 THEN N'1 · ลงทะเบียนรอชั่ง'
                          WHEN 2 THEN N'2 · ชั่งเข้าแล้ว'
                          WHEN 3 THEN N'3 · ชั่งออกแล้ว'
                          ELSE N'? · ' + CAST(w.Status AS NVARCHAR(50)) END AS Status
          FROM dbo.WGHD w WITH (NOLOCK)
          WHERE COALESCE(w.DateOut, w.DateIn, w.DateReg) >= @globalStartDate
          ORDER BY w.DateReg DESC, w.Id DESC`,
  },
  'wh-dispatch-daily': {
    title: 'รายงานการเบิกจ่ายและคิวจัดโหลดสินค้าประจำวัน (Daily Dispatch & Loading)',
    category: 'logistics',
    columns: [
      { key: 'DocuNo', label: 'เลขที่ SO', type: 'identifier' },
      { key: 'DocuDate', label: 'วันที่เอกสาร', type: 'date' },
      { key: 'CustName', label: 'ลูกค้า', type: 'text' },
      { key: 'TruckPlate', label: 'ทะเบียนรถ', type: 'identifier' },
      { key: 'GoodName', label: 'สินค้า/สูตรปุ๋ย', type: 'text' },
      { key: 'QtyTon', label: 'จำนวน (ตัน)', type: 'quantity', precision: 3, unit: 'ตัน', aggregation: 'sum' },
      { key: 'QtyBag', label: 'กระสอบ', type: 'integer', unit: 'กระสอบ', aggregation: 'sum' },
      { key: 'LoadSequence', label: 'คิวโหลด', type: 'integer' },
      { key: 'Status', label: 'สถานะ', type: 'text' },
    ],
    sql: `SELECT TOP 10000 
            hd.DocuNo,
            CONVERT(VARCHAR(10), hd.DocuDate, 120) AS DocuDate,
            hd.CustName,
            hd.TransRegistration AS TruckPlate,
            dt.GoodName,
            CAST(dt.GoodQty2 AS DECIMAL(10,2)) AS QtyTon,
            CAST(dt.GoodQty2 * 20 AS INT) AS QtyBag,
            le.LoadSequence,
            CASE 
              WHEN ext.WeighOutWeight IS NOT NULL THEN 'SHIPPED'
              WHEN ext.IsLoaded = 1 THEN 'LOADED'
              WHEN hd.PkgStatus = 'Y' THEN 'PICKING'
              ELSE 'CONFIRMED'
            END AS Status
          FROM dbo.SOHD hd WITH (NOLOCK)
          JOIN dbo.SODT dt WITH (NOLOCK) ON dt.SOID = hd.SOID
          LEFT JOIN wf.SalesOrderExt ext WITH (NOLOCK) ON ext.SOID = hd.SOID
          LEFT JOIN wf.SalesOrderLineExt le WITH (NOLOCK) ON le.SOID = dt.SOID AND le.ListNo = dt.ListNo
          WHERE hd.DocuType = 103 AND ISNULL(hd.DocuStatus, 'N') <> 'C' AND /*ORG_SCOPE:-:hd.EmpID*/
            AND hd.DocuDate >= @globalStartDate
          ORDER BY hd.DocuDate DESC, hd.SOID DESC`,
  },
  'sales-order-detail': {
    title: 'รายงานสรุปรายละเอียดใบสั่งซื้อสินค้า (Sales Order Line Detail)',
    category: 'sales',
    columns: [
      { key: 'DocuNo', label: 'เลขที่ SO', type: 'identifier' },
      { key: 'DocuDate', label: 'วันที่', type: 'date' },
      { key: 'CustName', label: 'ลูกค้า', type: 'text' },
      { key: 'SalesName', label: 'พนักงานขาย', type: 'text' },
      { key: 'GoodName', label: 'สินค้า', type: 'text' },
      { key: 'QtyTon', label: 'ตัน', type: 'quantity', precision: 3, unit: 'ตัน', aggregation: 'sum' },
      { key: 'PricePerTon', label: 'ราคา/ตัน', type: 'money', precision: 2, unit: 'บาท' },
      { key: 'TotalAmt', label: 'จำนวนเงิน (บาท)', type: 'money', precision: 2, unit: 'บาท', aggregation: 'sum' },
    ],
    sql: `SELECT TOP 10000 
            hd.DocuNo,
            CONVERT(VARCHAR(10), hd.DocuDate, 120) AS DocuDate,
            hd.CustName,
            ISNULL(emp.EmpName, N'ไม่ระบุ') AS SalesName,
            dt.GoodName,
            CAST(dt.GoodQty2 AS DECIMAL(10,2)) AS QtyTon,
            CAST(dt.GoodPrice2 AS DECIMAL(10,2)) AS PricePerTon,
            CAST(dt.GoodAmnt AS DECIMAL(12,2)) AS TotalAmt
          FROM dbo.SOHD hd WITH (NOLOCK)
          JOIN dbo.SODT dt WITH (NOLOCK) ON dt.SOID = hd.SOID
          LEFT JOIN dbo.EMEmp emp WITH (NOLOCK) ON emp.EmpID = hd.EmpID
          WHERE hd.DocuType = 103 AND ISNULL(hd.DocuStatus, 'N') <> 'C' AND /*ORG_SCOPE:-:hd.EmpID*/
            AND hd.DocuDate >= @globalStartDate
          ORDER BY hd.DocuDate DESC, hd.SOID DESC`,
  },
  'ar-aging-summary': {
    title: 'รายงานสรุปวิเคราะห์อายุลูกหนี้และการควบคุมเครดิต (AR Credit & Aging)',
    category: 'finance',
    columns: [
      { key: 'CustName', label: 'ชื่อลูกค้า', type: 'text' },
      { key: 'SalesName', label: 'พนักงานขาย', type: 'text' },
      { key: 'CreditLimit', label: 'วงเงินเครดิต', type: 'money', precision: 2, unit: 'บาท', aggregation: 'sum' },
      { key: 'CreditHold', label: 'สถานะ Hold', type: 'text' },
      { key: 'OutstandingBal', label: 'ยอดลูกหนี้คงค้าง', type: 'money', precision: 2, unit: 'บาท', aggregation: 'sum' },
      { key: 'NotDue', label: 'ยังไม่ครบกำหนด', type: 'money', precision: 2, unit: 'บาท', aggregation: 'sum' },
      { key: 'OverdueTotal', label: 'ยอดหนี้เกินกำหนด', type: 'money', precision: 2, unit: 'บาท', aggregation: 'sum' },
      { key: 'Overdue1_30', label: 'เกินกำหนด 1-30 วัน', type: 'money', precision: 2, unit: 'บาท', aggregation: 'sum' },
      { key: 'Overdue31_60', label: 'เกินกำหนด 31-60 วัน', type: 'money', precision: 2, unit: 'บาท', aggregation: 'sum' },
      { key: 'Overdue61_90', label: 'เกินกำหนด 61-90 วัน', type: 'money', precision: 2, unit: 'บาท', aggregation: 'sum' },
      { key: 'Overdue91_120', label: 'เกินกำหนด 91-120 วัน', type: 'money', precision: 2, unit: 'บาท', aggregation: 'sum' },
      { key: 'OverdueOver120', label: 'เกินกำหนดมากกว่า 120 วัน', type: 'money', precision: 2, unit: 'บาท', aggregation: 'sum' },
    ],
    // The overdue periods are the ones on WinSpeed's own report (รายงานวิเคราะห์อายุลูกหนี้: 1-30, 31-60, 61-90, 91-120
    // and more than 120 days past the due date), as accounting confirmed on 12 November 2026.
    // The receivable is what is still unpaid on the invoices, as in WinSpeed's own aging report. It listed every booking
    // and sales order ever made, with no receipts taken off, and only for customers in the empty wf.CreditMaster.
    // A ticket's 107 stays out: the 202 raised the receivable, receipts settle only the 202, and the 107's
    // RemaAmnt never falls. Checked on 2 Nov 2026 against GL account 112100 for a real customer: equal to the baht.
    sql: `SELECT
            ISNULL(cm.CustName, c.CustName) AS CustName,
            COALESCE(salesUser.DisplayName, cx.SalespersonName, salesEmp.EmpName, invEmp.EmpName, N'ไม่ระบุ') AS SalesName,
            CAST(ISNULL(cm.CreditLimit, 0) AS DECIMAL(12,2)) AS CreditLimit,
            CASE WHEN cm.CreditHold = 1 THEN N'HOLD' ELSE N'NORMAL' END AS CreditHold,
            CAST(ar.Bal AS DECIMAL(14,2)) AS OutstandingBal,
            CAST(ar.NotDue AS DECIMAL(14,2)) AS NotDue,
            CAST(ar.Bal - ar.NotDue AS DECIMAL(14,2)) AS OverdueTotal,
            CAST(ar.Overdue30 AS DECIMAL(14,2)) AS Overdue1_30,
            CAST(ar.Overdue60 AS DECIMAL(14,2)) AS Overdue31_60,
            CAST(ar.Overdue90 AS DECIMAL(14,2)) AS Overdue61_90,
            CAST(ar.Overdue120 AS DECIMAL(14,2)) AS Overdue91_120,
            CAST(ar.OverdueMore AS DECIMAL(14,2)) AS OverdueOver120
          FROM (
            SELECT
              x.ARID,
              MAX(x.EmpID) AS LatestEmpID,
              SUM(x.Rema) AS Bal,
              SUM(CASE WHEN x.DaysLate <= 0 THEN x.Rema ELSE 0 END) AS NotDue,
              SUM(CASE WHEN x.DaysLate BETWEEN 1 AND 30 THEN x.Rema ELSE 0 END) AS Overdue30,
              SUM(CASE WHEN x.DaysLate BETWEEN 31 AND 60 THEN x.Rema ELSE 0 END) AS Overdue60,
              SUM(CASE WHEN x.DaysLate BETWEEN 61 AND 90 THEN x.Rema ELSE 0 END) AS Overdue90,
              SUM(CASE WHEN x.DaysLate BETWEEN 91 AND 120 THEN x.Rema ELSE 0 END) AS Overdue120,
              SUM(CASE WHEN x.DaysLate > 120 THEN x.Rema ELSE 0 END) AS OverdueMore
            FROM (
              SELECT
                h.ARID,
                h.EmpID,
                CASE h.Docutype WHEN 109 THEN -1 ELSE 1 END * h.RemaAmnt AS Rema,
                DATEDIFF(day, ISNULL(h.CreditEndDate, h.DocuDate), GETDATE()) AS DaysLate
              FROM dbo.SOInvHD h WITH (NOLOCK)
              WHERE h.Docutype IN (107, 109, 110, 115, 201, 202)
                AND NOT (h.Docutype = 107 AND ISNULL(h.CouponFlag, 'N') = 'Y')
                AND ISNULL(h.MultiCurrency, 'N') = 'N'
                AND ISNULL(h.DocuStatus, 'N') <> 'C'
                AND ISNULL(h.ReplaceFlag, 'N') <> 'Y'
                AND ISNULL(h.RemaAmnt, 0) <> 0
            ) x
            GROUP BY x.ARID
          ) ar
          JOIN dbo.EMCust c WITH (NOLOCK) ON c.CustID = ar.ARID
          LEFT JOIN wf.CreditMaster cm WITH (NOLOCK) ON CONVERT(VARCHAR(50), c.CustID) = CONVERT(VARCHAR(50), cm.CustId)
          LEFT JOIN wf.CustomerExt cx WITH (NOLOCK) ON cx.CustId = c.CustID
          LEFT JOIN wf.AppUser salesUser WITH (NOLOCK) ON salesUser.Id = cx.SalespersonUserId
          LEFT JOIN dbo.EMEmp salesEmp WITH (NOLOCK) ON salesEmp.EmpID = c.BillEmp
          LEFT JOIN dbo.EMEmp invEmp WITH (NOLOCK) ON invEmp.EmpID = ar.LatestEmpID
          WHERE ar.Bal <> 0
            AND (
              @salesFilter = N''
              OR RTRIM(ISNULL(salesEmp.EmpCode, N'')) = @salesFilter
              OR RTRIM(ISNULL(invEmp.EmpCode, N'')) = @salesFilter
              OR CONVERT(NVARCHAR(50), salesEmp.EmpID) = @salesFilter
              OR CONVERT(NVARCHAR(50), invEmp.EmpID) = @salesFilter
              OR CONVERT(NVARCHAR(50), cx.SalespersonUserId) = @salesFilter
              OR COALESCE(salesUser.DisplayName, cx.SalespersonName, salesEmp.EmpName, invEmp.EmpName, N'') LIKE N'%' + @salesFilter + N'%'
            )
          ORDER BY CASE WHEN cm.CreditHold = 1 THEN 0 ELSE 1 END, ar.Bal DESC`,
    run: (params, options) => runArAgingReport(params, options),
  },
  'so-backlog': {
    title: 'รายงานสินค้าค้างส่งแยกตามลูกค้า (Unfilled Sales Orders / Backlog)',
    category: 'sales',
    columns: [
      { key: 'DocuNo', label: 'เลขที่ SO', type: 'identifier' },
      { key: 'DocuDate', label: 'วันที่เอกสาร', type: 'date' },
      { key: 'CustName', label: 'ลูกค้า', type: 'text' },
      { key: 'TruckPlate', label: 'ทะเบียนรถ', type: 'identifier' },
      { key: 'GoodName', label: 'สินค้า', type: 'text' },
      { key: 'OrderedTon', label: 'สั่งซื้อ (ตัน)', type: 'quantity', precision: 3, unit: 'ตัน', aggregation: 'sum' },
      { key: 'ShippedTon', label: 'ส่งแล้ว (ตัน)', type: 'quantity', precision: 3, unit: 'ตัน', aggregation: 'sum' },
      { key: 'BacklogTon', label: 'ค้างส่ง (ตัน)', type: 'quantity', precision: 3, unit: 'ตัน', aggregation: 'sum' },
    ],
    // UAT RPT-06: the backlog is what WinSpeed still holds open on a booking line (SODT.RemaQty, cut down as
    // invoices are issued). It listed delivered invoices (104) as backlog, the internal SOID as the SO number,
    // the whole bill's weigh-out on every line, and only the oldest 200 rows (all from 2019).
    sql: `SELECT
            hd.DocuNo,
            CONVERT(VARCHAR(10), hd.DocuDate, 120) AS DocuDate,
            hd.CustName,
            hd.TransRegistration AS TruckPlate,
            dt.GoodName,
            CAST(dt.GoodQty2 AS DECIMAL(12,3)) AS OrderedTon,
            CAST(dt.GoodQty2 - dt.RemaQty AS DECIMAL(12,3)) AS ShippedTon,
            CAST(dt.RemaQty AS DECIMAL(12,3)) AS BacklogTon
          FROM dbo.SOHD hd WITH (NOLOCK)
          JOIN dbo.SODT dt WITH (NOLOCK) ON dt.SOID = hd.SOID
          WHERE hd.DocuType = 103 AND ISNULL(hd.DocuStatus, 'N') <> 'C' AND dt.RemaQty > 0 AND /*ORG_SCOPE:-:hd.EmpID*/
            AND hd.DocuDate >= @globalStartDate
            AND (hd.DocuDate >= @legacyCut OR LTRIM(RTRIM(ISNULL(hd.TransRegistration, N''))) LIKE N'ตั๋วคุม%')
          UNION ALL
          SELECT CASE WHEN hd.DocuDate IS NULL THEN N'ยอดค้างส่งไม่ทราบวันที่'
                      WHEN hd.DocuDate < @globalStartDate THEN N'ยอดค้างส่งยกมา'
                      ELSE N'ยอดค้างส่งซ่อนตามเกณฑ์เดิม' END AS DocuNo,
            CAST(NULL AS VARCHAR(10)) AS DocuDate,
            hd.CustName, CAST(NULL AS VARCHAR(100)) AS TruckPlate, dt.GoodName,
            CAST(NULL AS DECIMAL(12,3)) AS OrderedTon,
            CAST(NULL AS DECIMAL(12,3)) AS ShippedTon,
            CAST(SUM(CAST(dt.RemaQty AS DECIMAL(19,3))) AS DECIMAL(19,3)) AS BacklogTon
          FROM dbo.SOHD hd WITH (NOLOCK)
          JOIN dbo.SODT dt WITH (NOLOCK) ON dt.SOID = hd.SOID
          WHERE hd.DocuType = 103 AND ISNULL(hd.DocuStatus, 'N') <> 'C'
            AND /*ORG_SCOPE:-:hd.EmpID*/ AND dt.RemaQty > 0 AND (hd.DocuDate IS NULL OR hd.DocuDate < @globalStartDate
              OR (hd.DocuDate >= @globalStartDate AND hd.DocuDate < @legacyCut
                AND LTRIM(RTRIM(ISNULL(hd.TransRegistration, N''))) NOT LIKE N'ตั๋วคุม%'))
          GROUP BY hd.CustID, hd.CustName, dt.GoodID, dt.GoodName,
            CASE WHEN hd.DocuDate IS NULL THEN N'ยอดค้างส่งไม่ทราบวันที่'
                 WHEN hd.DocuDate < @globalStartDate THEN N'ยอดค้างส่งยกมา'
                 ELSE N'ยอดค้างส่งซ่อนตามเกณฑ์เดิม' END
          ORDER BY DocuDate DESC, CustName, GoodName`,
  },
  'wh-stock-balance': {
    title: 'รายงานสรุปสต็อกสินค้าปุ๋ยคงเหลือรายโกดัง (Daily Warehouse Stock Balance)',
    category: 'logistics',
    columns: [
      { key: 'GoodName', label: 'ชื่อสูตรปุ๋ย', type: 'text' },
      { key: 'WarehouseId', label: 'โกดัง/คลัง', type: 'text' },
      { key: 'QtyOnHand', label: 'คงเหลือ (ตัน)', type: 'quantity', precision: 3, unit: 'ตัน', aggregation: 'sum' },
      { key: 'QtyBag', label: 'กระสอบ', type: 'integer', unit: 'กระสอบ', aggregation: 'sum' },
      { key: 'Unit', label: 'หน่วย', type: 'text' },
    ],
    sql: `SELECT 
            s.GoodId,
            ISNULL(s.GoodName, s.GoodId) AS GoodName,
            ISNULL(s.WarehouseId, N'คลังหลัก (Godown 1)') AS WarehouseId,
            CAST(s.QtyOnHand AS DECIMAL(10,2)) AS QtyOnHand,
            CAST(s.QtyOnHand * 20 AS INT) AS QtyBag,
            ISNULL(s.Unit, N'ตัน') AS Unit
          FROM wf.OperationalStock s WITH (NOLOCK)
          ORDER BY s.GoodId ASC`,
  },
  'sales-performance': {
    title: unifiedSalesReport.REPORT_NAME,
    category: 'sales',
    organizationScope: true,
    defaultDays: 30,
    defaultOrientation: 'landscape',
    columns: unifiedSalesReport.columns,
    run: (params, options) => unifiedSalesReport.run(params, options),
  },
  'weighbridge-variance': {
    title: 'รายงานวิเคราะห์ส่วนต่างน้ำหนักชั่ง (Weighbridge Variance & Discretion Log)',
    category: 'weighing',
    columns: [
      { key: 'Movebill', label: 'ใบชั่ง', type: 'identifier' },
      { key: 'Plate', label: 'ทะเบียนรถ', type: 'identifier' },
      { key: 'CustName', label: 'ลูกค้า', type: 'text' },
      { key: 'TargetWeight', label: 'น้ำหนักตามสั่ง (กก.)', type: 'money', precision: 2, unit: 'กก.', aggregation: 'sum' },
      { key: 'ActualNet', label: 'ชั่งสุทธิ (กก.)', type: 'money', precision: 2, unit: 'กก.', aggregation: 'sum' },
      { key: 'DiffKg', label: 'ส่วนต่าง (กก.)', type: 'money', precision: 2, unit: 'กก.', aggregation: 'sum' },
      { key: 'VariancePct', label: 'ส่วนต่าง %', type: 'percent', precision: 2, unit: '%' },
      { key: 'OverrideReason', label: 'เหตุผลขอผ่าน', type: 'text' },
    ],
    sql: `SELECT TOP 10000 
            ISNULL(t.Movebill, so.DocuNo) AS Movebill,
            so.TransRegistration AS Plate,
            so.CustName,
            CAST(ISNULL(so_qty.OrderedKg, 0) AS DECIMAL(10,2)) AS TargetWeight,
            CAST(ISNULL(t.NetKg, ext.WeighOutWeight) AS DECIMAL(10,2)) AS ActualNet,
            CAST(ISNULL(t.NetKg, ext.WeighOutWeight) - ISNULL(so_qty.OrderedKg, 0) AS DECIMAL(10,2)) AS DiffKg,
            CAST(CASE WHEN ISNULL(so_qty.OrderedKg, 0) > 0 THEN ((ISNULL(t.NetKg, ext.WeighOutWeight) - so_qty.OrderedKg) / so_qty.OrderedKg) * 100.0 ELSE 0 END AS DECIMAL(10,2)) AS VariancePct,
            -- "normal" only when it is: a variance over 5% with no recorded reason was labelled normal too
            CASE WHEN t.Note IS NOT NULL THEN t.Note
                 WHEN ISNULL(so_qty.OrderedKg, 0) > 0 AND ABS(ISNULL(t.NetKg, ext.WeighOutWeight) - so_qty.OrderedKg) <= so_qty.OrderedKg * 0.05 THEN N'ปกติ (อยู่ในเกณฑ์ ±5%)'
                 ELSE N'เกินเกณฑ์ ±5% — ไม่มีบันทึกเหตุผล' END AS OverrideReason
          FROM wf.SalesOrderExt ext WITH (NOLOCK)
          JOIN dbo.SOHD so WITH (NOLOCK) ON CONVERT(VARCHAR(50), so.SOID) = CONVERT(VARCHAR(50), ext.SOID)
          LEFT JOIN (
            SELECT SOID, SUM(GoodQty2 * 1000.0) AS OrderedKg
            FROM dbo.SODT WITH (NOLOCK)
            GROUP BY SOID
          ) so_qty ON so_qty.SOID = so.SOID
          LEFT JOIN wf.WeighTicket t WITH (NOLOCK) ON CONVERT(VARCHAR(50), t.SoId) = CONVERT(VARCHAR(50), ext.SOID)
          WHERE ext.WeighOutWeight IS NOT NULL
            -- An extension-only weight has no proven event date. Do not use
            -- UpdatedAt: later edits could expose a pre-window record.
            AND COALESCE(t.WeighOutAt, t.WeighInAt, t.CreatedAt) >= @globalStartUtc
          ORDER BY ext.UpdatedAt DESC`,
  },
  'ar-receipt-history': {
    title: 'รายงานรายละเอียดการรับชำระเงินลูกหนี้ (AR Receipt & Payment History)',
    category: 'finance',
    columns: nativeFinanceReports.receiptColumns,
    run: params => nativeFinanceReports.receipts(params),
  },
  'ap-liabilities': {
    title: 'รายงานสรุปเจ้าหนี้การค้าและค้างชำระค่าวัตถุดิบ (AP Aging & Material Liabilities)',
    category: 'finance',
    columns: [
      { key: 'VendorName', label: 'ชื่อเจ้าหนี้/ผู้จัดส่ง', type: 'text' },
      { key: 'TotalCredit', label: 'วงเงินเครดิต', type: 'money', precision: 2, unit: 'บาท', aggregation: 'sum' },
      { key: 'OutstandingBal', label: 'ยอดค้างชำระรวม', type: 'money', precision: 2, unit: 'บาท', aggregation: 'sum' },
      { key: 'CurrentBal', label: 'ยังไม่ถึงกำหนด', type: 'money', precision: 2, unit: 'บาท', aggregation: 'sum' },
      { key: 'OverdueBal', label: 'เกินกำหนดชำระ', type: 'money', precision: 2, unit: 'บาท', aggregation: 'sum' },
    ],
    sql: `SELECT 
            v.VendorID AS VendorId,
            v.VendorName,
            CAST(0 AS DECIMAL(12,2)) AS TotalCredit,
            CAST(ISNULL(ap.Bal, 0) AS DECIMAL(12,2)) AS OutstandingBal,
            CAST(ISNULL(ap.CurrentBal, 0) AS DECIMAL(12,2)) AS CurrentBal,
            CAST(ISNULL(ap.OverdueBal, 0) AS DECIMAL(12,2)) AS OverdueBal
          FROM dbo.EMVendor v WITH (NOLOCK)
          LEFT JOIN (
            SELECT 
              VendorID,
              SUM(NetAmnt) AS Bal,
              SUM(CASE WHEN DATEDIFF(day, DocuDate, GETDATE()) <= 30 THEN NetAmnt ELSE 0 END) AS CurrentBal,
              SUM(CASE WHEN DATEDIFF(day, DocuDate, GETDATE()) > 30 THEN NetAmnt ELSE 0 END) AS OverdueBal
            FROM dbo.POHD WITH (NOLOCK)
            WHERE DocuStatus <> 'C'
            GROUP BY VendorID
          ) ap ON ap.VendorID = v.VendorID
          ORDER BY OutstandingBal DESC`,
  },
  'native-documents': {
    title: 'บันทึกเอกสาร WinSpeed ที่ Sale-App ออก (ผู้ขอ · ผู้อนุมัติ · ผู้ทำจริง)',
    category: 'audit',
    columns: [
      { key: 'BookingNo', label: 'ใบสั่งจอง (103)', type: 'identifier' },
      { key: 'BookingAt', label: 'ยืนยันทริปเมื่อ', type: 'datetime' },
      { key: 'Line', label: 'สาย', type: 'identifier' },
      { key: 'CustName', label: 'ลูกค้า', type: 'text' },
      { key: 'Stage', label: 'ขั้นล่าสุด', type: 'text' },
      { key: 'ConfirmedBy', label: 'ผู้ยืนยันทริป', type: 'text' },
      { key: 'AiNo', label: 'ใบอนุมัติ AI', type: 'identifier' },
      { key: 'AiBy', label: 'ผู้อนุมัติ AI', type: 'text' },
      { key: 'AiAt', label: 'อนุมัติ AI เมื่อ', type: 'datetime' },
      { key: 'CreditStatus', label: 'อนุมัติเกินวงเงิน ใบสั่งขาย (104)', type: 'text' },
      { key: 'CreditBy', label: 'ผู้อนุมัติวงเงิน', type: 'text' },
      { key: 'DeliveryNo', label: 'ใบสั่งขาย (104)', type: 'identifier' },
      { key: 'CouponNo', label: 'ตั๋ว', type: 'identifier' },
      { key: 'DeliveryBy', label: 'ผู้ออกใบสั่งขาย (104)', type: 'text' },
      { key: 'DeliveryAt', label: 'ออกใบสั่งขาย (104) เมื่อ', type: 'datetime' },
      { key: 'SlipNo', label: 'ใบตัดตั๋วปุ๋ย (116) / เลขใบขน', type: 'identifier' },
      { key: 'SlipSource', label: 'ที่มาเลขใบขน', type: 'text' },
      { key: 'SlipException', label: 'ข้อยกเว้น', type: 'text' },
      { key: 'RedemptionStatus', label: 'สถานะคำขอตัดตั๋วปุ๋ย (116)', type: 'text' },
      { key: 'RedemptionBy', label: 'ผู้ขอตัดตั๋วปุ๋ย (116)', type: 'text' },
      { key: 'RedemptionApprovedBy', label: 'ผู้อนุมัติตัดตั๋วปุ๋ย (116)', type: 'text' },
      { key: 'RecorderEmp', label: 'พนักงานผู้บันทึก', type: 'text' },
      { key: 'ApproverEmp', label: 'พนักงานผู้อนุมัติ', type: 'text' },
      { key: 'RedemptionAt', label: 'ตัดตั๋วเมื่อ', type: 'datetime' },
      { key: 'InvoiceNo', label: 'ใบส่งของ (107)', type: 'identifier' },
      { key: 'InvoiceDate', label: 'วันที่ใบส่งของ (107)', type: 'date' },
      { key: 'InvoiceBy', label: 'ผู้ออกใบส่งของ (107)', type: 'text' },
    ],
    run: (params) => runNativeDocumentsReport(params),
  },
  // W1-b / W1-c: wf tables that only services write — read-only audit views (no screen before)
  'policy-history': {
    title: 'ประวัติการเปลี่ยนค่านโยบายระบบ (PolicyVersion)',
    category: 'audit',
    columns: [
      { key: 'CreatedAt', label: 'บันทึกเมื่อ', type: 'datetime' },
      { key: 'PolicyName', label: 'นโยบาย', type: 'identifier' },
      { key: 'VersionNumber', label: 'เวอร์ชัน', type: 'integer' },
      { key: 'SettingKey', label: 'ค่าที่เปลี่ยน', type: 'identifier' },
      { key: 'OldValue', label: 'ค่าเดิม', type: 'text' },
      { key: 'NewValue', label: 'ค่าใหม่', type: 'text' },
      { key: 'EffectiveFrom', label: 'มีผลตั้งแต่', type: 'datetime' },
      { key: 'ChangedBy', label: 'ผู้เปลี่ยน', type: 'text' },
      { key: 'ReasonText', label: 'เหตุผล', type: 'text' },
    ],
    run: (params) => runPolicyHistoryReport(params),
  },
  'truck-hold-log': {
    title: 'ประวัติพัก / ปลดพักใบสั่งจองใน WinSpeed (TruckHoldLog)',
    category: 'audit',
    columns: [
      { key: 'ActedAt', label: 'เมื่อ', type: 'datetime' },
      { key: 'DocuNo', label: 'ใบสั่งจอง (103)', type: 'identifier' },
      { key: 'EditRequestId', label: 'คำขอแก้ไข', type: 'identifier' },
      { key: 'Action', label: 'การกระทำ', type: 'text' },
      { key: 'OnHold', label: 'พักใบ (เดิม → ใหม่)', type: 'text' },
      { key: 'PrevRemark', label: 'หมายเหตุเดิม', type: 'text' },
      { key: 'NewRemark', label: 'หมายเหตุใหม่', type: 'text' },
      { key: 'Applied', label: 'ผลใน WinSpeed', type: 'text' },
      { key: 'SkipReason', label: 'เหตุที่ไม่บันทึก', type: 'text' },
      { key: 'ActedBy', label: 'ผู้ทำรายการ', type: 'text' },
    ],
    run: (params) => runTruckHoldLogReport(params),
  },
  'control-ticket-alert-history': {
    title: 'ประวัติแจ้งเตือนตั๋วคุมใกล้หมดอายุ / หมดอายุ (ControlTicketAlert)',
    category: 'audit',
    columns: [
      { key: 'AlertDate', label: 'วันที่แจ้ง', type: 'date' },
      { key: 'DocuNo', label: 'ตั๋วคุม', type: 'identifier' },
      { key: 'CouponNo', label: 'เลขตั๋ว', type: 'identifier' },
      { key: 'AlertType', label: 'ประเภท', type: 'text' },
      { key: 'LeadDays', label: 'แจ้งล่วงหน้า (วัน)', type: 'integer' },
      { key: 'ExpiryDate', label: 'วันหมดอายุ', type: 'date' },
      { key: 'Status', label: 'สถานะ', type: 'text' },
      { key: 'CreatedAt', label: 'สร้างเมื่อ', type: 'datetime' },
      { key: 'ResolvedAt', label: 'ปิดเมื่อ', type: 'datetime' },
    ],
    run: (params) => runTicketAlertHistoryReport(params),
  },
  'native-print-log': {
    title: 'ประวัติการพิมพ์ใบสั่งขาย (104) / ใบตัดตั๋วปุ๋ย (116) / ใบส่งของ (107) จาก Sale-App',
    category: 'audit',
    columns: [
      { key: 'PrintedAt', label: 'พิมพ์เมื่อ', type: 'datetime' },
      { key: 'DocType', label: 'เอกสาร', type: 'text' },
      { key: 'DocuNo', label: 'เลขที่', type: 'identifier' },
      { key: 'PrintNo', label: 'พิมพ์ครั้งที่', type: 'integer' },
      { key: 'PrintedBy', label: 'ผู้พิมพ์', type: 'text' },
    ],
    run: (params) => runNativePrintLogReport(params),
  },
  'gl-sales-journal': {
    title: 'รายงานสรุปสมุดรายวันขายและการลงบัญชี (Sales Journal & Ledger Posting Log)',
    category: 'finance',
    columns: [
      { key: 'ListNo', label: 'ลำดับ', type: 'integer' },
      { key: 'JournalNo', label: 'เลขที่สมุดรายวัน', type: 'identifier' },
      { key: 'DocuDate', label: 'วันที่ลงบัญชี', type: 'date' },
      { key: 'AccountName', label: 'ชื่อบัญชี', type: 'text' },
      { key: 'Debit', label: 'เดบิต (บาท)', type: 'money', precision: 2, unit: 'บาท', aggregation: 'sum' },
      { key: 'Credit', label: 'เครดิต (บาท)', type: 'money', precision: 2, unit: 'บาท', aggregation: 'sum' },
      { key: 'RefInvoice', label: 'อ้างอิงใบส่งของ (107)', type: 'identifier' },
      { key: 'InvoiceAmbiguity', label: 'สถานะใบกำกับ', type: 'text' },
      { key: 'CustName', label: 'ชื่อลูกค้า', type: 'text' },
      { key: 'GLDesc', label: 'คำอธิบายรายการ', type: 'text' },
    ],
    run: (params) => runSalesJournalReport(params),
  },
  'cq-cheque-register': {
    title: 'รายงานสถานะเช็ครับค้างนำฝาก (Cheque Register & Clearance Status)',
    category: 'finance',
    columns: nativeFinanceReports.chequeColumns,
    run: params => nativeFinanceReports.cheques(params),
  },
  'rebate-claim-detail': {
    title: 'รายงานรายละเอียดใบขอเคลียร์รีเบทและการอนุมัติ (Rebate Claim Detail)',
    category: 'rebate',
    columns: [
      { key: 'ClaimId', label: 'เลขที่เคลม', type: 'identifier' },
      { key: 'CustName', label: 'ลูกค้า', type: 'text' },
      { key: 'RegionCode', label: 'ภาค', type: 'identifier' },
      { key: 'SalesName', label: 'ผู้ยื่นเคลม', type: 'text' },
      { key: 'Status', label: 'สถานะ', type: 'text' },
      { key: 'ClaimAmt', label: 'ยอดขอเคลม (บาท)', type: 'money', precision: 2, unit: 'บาท', aggregation: 'sum' },
      { key: 'LineType', label: 'ประเภทรายการ', type: 'text' },
      { key: 'InvoiceNo', label: 'เลขที่ใบกำกับ', type: 'identifier' },
      { key: 'GoodName', label: 'ชื่อสินค้า', type: 'text' },
      { key: 'QtyTon', label: 'จำนวน (ตัน)', type: 'quantity', precision: 3, unit: 'ตัน', aggregation: 'sum' },
      { key: 'PricePerTon', label: 'ราคาขาย', type: 'money', precision: 2, unit: 'บาท' },
      { key: 'NetPricePerTon', label: 'ราคาสุทธิ', type: 'money', precision: 2, unit: 'บาท' },
      { key: 'RebatePerTon', label: 'ส่วนลด/ตัน', type: 'money', precision: 2, unit: 'บาท' },
      { key: 'LineRebateAmt', label: 'ยอดรวมส่วนลด (บาท)', type: 'money', precision: 2, unit: 'บาท', aggregation: 'sum' },
    ],
    sql: `SELECT c.Id AS ClaimId, COALESCE(cu.CustName, N'ไม่ระบุ') AS CustName, ISNULL(c.RegionCode, N'99') AS RegionCode,
                 u.DisplayName AS SalesName,
                 c.Status, c.ClaimAmt,
                 ISNULL(l.LineType, N'REBATE') AS LineType, l.InvoiceNo, l.GoodName,
                 l.QtyTon, l.PricePerTon, l.NetPricePerTon, l.RebatePerTon,
                 CAST(ISNULL(l.QtyTon * l.RebatePerTon, 0) AS DECIMAL(12,2)) AS LineRebateAmt
          FROM wf.RebateClaim c WITH (NOLOCK)
          LEFT JOIN wf.RebateClaimLine l WITH (NOLOCK) ON l.ClaimId = c.Id
          LEFT JOIN wf.AppUser u WITH (NOLOCK) ON u.Id = c.SalesUserId
          LEFT JOIN dbo.EMCust cu WITH (NOLOCK) ON CONVERT(VARCHAR(50), cu.CustID) = CONVERT(VARCHAR(50), c.CustId) OR RTRIM(cu.CustCode) = CONVERT(VARCHAR(50), c.CustId)
          WHERE c.CreatedAt >= @globalStartUtc
          -- LineNo เป็นคำสงวนของ SQL Server ต้องครอบด้วยวงเล็บเหลี่ยมเสมอ
          ORDER BY c.Id DESC, l.[LineNo] ASC`,
  },
  'special-price-detail': {
    title: 'รายงานรายละเอียดคำขอราคาพิเศษรายร้านค้า (Special Price Audit)',
    category: 'sales',
    columns: [
      { key: 'PriceBookName', label: 'PriceBook', type: 'text' },
      { key: 'EffectiveMonth', label: 'เดือน', type: 'text' },
      { key: 'CustName', label: 'ชื่อร้านค้า', type: 'text' },
      { key: 'GoodName', label: 'สูตรปุ๋ย', type: 'text' },
      { key: 'RequestedPrice', label: 'ราคาที่ขอ (บาท)', type: 'money', precision: 2, unit: 'บาท' },
      { key: 'ApprovedPrice', label: 'ราคาอนุมัติ (บาท)', type: 'money', precision: 2, unit: 'บาท' },
      { key: 'RequestedByName', label: 'ผู้ยื่นคำขอ', type: 'text' },
      { key: 'ApprovedByName', label: 'ผู้อนุมัติ', type: 'text' },
      { key: 'Note', label: 'หมายเหตุ', type: 'text' },
    ],
    sql: `SELECT sp.Id, pb.Name AS PriceBookName, pb.EffectiveMonth,
                 sp.CustId, sp.CustName, ISNULL(sp.GoodName, sp.GoodId) AS GoodName,
                 sp.RequestedPrice, sp.ApprovedPrice,
                 reqU.DisplayName AS RequestedByName,
                 appvU.DisplayName AS ApprovedByName,
                 sp.Note
          FROM wf.PriceBookSpecialPrice sp WITH (NOLOCK)
          JOIN wf.PriceBook pb WITH (NOLOCK) ON pb.Id = sp.PriceBookId
          LEFT JOIN wf.AppUser reqU WITH (NOLOCK) ON reqU.Id = sp.RequestedBy
          LEFT JOIN wf.AppUser appvU WITH (NOLOCK) ON appvU.Id = sp.ApprovedBy
          WHERE sp.CreatedAt >= @globalStartUtc
          ORDER BY sp.Id DESC`,
  },
  'weighbridge-detail': {
    title: 'รายงานรายละเอียดการชั่งน้ำหนักโรงงานเข้า-ออก (Factory Weigh Detail)',
    category: 'weighing',
    columns: [
      { key: 'WfRef', label: 'เลขที่ SO/อ้างอิง', type: 'identifier' },
      { key: 'TruckPlate', label: 'ทะเบียนรถ', type: 'identifier' },
      { key: 'Movebill', label: 'ใบชั่ง', type: 'identifier' },
      { key: 'ScaleNo', label: 'เครื่องชั่ง', type: 'identifier' },
      { key: 'GrossKg', label: 'น้ำหนักรวม (กก.)', type: 'integer', unit: 'กก.' },
      { key: 'TareKg', label: 'น้ำหนักรถเปล่า (กก.)', type: 'integer', unit: 'กก.' },
      { key: 'NetKg', label: 'สุทธิ (กก.)', type: 'integer', unit: 'กก.', aggregation: 'sum' },
      { key: 'VarianceKg', label: 'ส่วนต่างจากที่สั่ง (กก.)', type: 'integer', unit: 'กก.' },
      { key: 'WeightStatus', label: 'สถานะน้ำหนัก', type: 'text' },
      { key: 'WeighOutAt', label: 'เวลาชั่งออก', type: 'datetime' },
      { key: 'Note', label: 'หมายเหตุ', type: 'text' },
    ],
    sql: `SELECT wt.Id, wt.WfRef, wt.TruckPlate, wt.Movebill, wt.ScaleNo,
                 wt.GrossKg, wt.TareKg, wt.NetKg, wt.VarianceKg, wt.WeightStatus,
                 CONVERT(VARCHAR(16), DATEADD(hour, 7, wt.WeighOutAt), 120) AS WeighOutAt,
                 wt.OverrideReason AS Note
          FROM wf.WeighTicket wt WITH (NOLOCK)
          WHERE COALESCE(wt.WeighOutAt, wt.WeighInAt, wt.CreatedAt) >= @globalStartUtc
          ORDER BY wt.Id DESC`,
  },
  'customer-dispatch': {
    title: 'รายงานการขนสินค้าตามรายชื่อลูกค้า',
    category: 'sales',
    columns: [
      { key: 'CustName', label: 'ชื่อลูกค้า', type: 'text' },
      { key: 'DocuDate', label: 'วันที่ขน', type: 'date' },
      { key: 'DocuNo', label: 'เลขที่ใบส่งของ', type: 'identifier' },
      { key: 'BookingDocuNo', label: 'เลขที่ใบจอง', type: 'identifier' },
      { key: 'TaxInvoiceNo', label: 'เลขที่ใบกำกับภาษี', type: 'identifier' },
      { key: 'TruckPlate', label: 'ทะเบียนรถ', type: 'identifier' },
      { key: 'CouponNo', label: 'เลขตั๋วปุ๋ย', type: 'identifier' },
      { key: 'ControlTicketNo', label: 'ตั๋วคุมอ้างอิง', type: 'identifier' },
      { key: 'GoodName', label: 'สูตรปุ๋ย', type: 'text' },
      { key: 'QtyTon', label: 'จำนวน (ตัน)', type: 'quantity', precision: 3, unit: 'ตัน', aggregation: 'sum' },
      { key: 'PricePerTon', label: 'ราคา/ตัน', type: 'money', precision: 2, unit: 'บาท' },
      { key: 'Amount', label: 'เป็นเงิน (บาท)', type: 'money', precision: 2, unit: 'บาท', aggregation: 'sum' },
      { key: 'SalesEmpName', label: 'ผู้แทนขาย', type: 'text' },
    ],
    organizationScope:true,run: (params,options) => runCustomerDispatchReport(params,options),
  },
  'pricelist_sheet': {
    title: 'ตารางราคาขาย (Pricelist)',
    category: 'sales',
    defaultIsoStamp: { code: 'SD-SA-001', revision: '00', effectiveDate: '2026-10-08' },
    defaultShowSignatures: true,
    columns: [
      { key: 'SectionLabel', label: 'หมวดสินค้า', type: 'text' },
      { key: 'ItemNo', label: 'ลำดับ', type: 'integer' },
      { key: 'GoodName', label: 'รายการ / สูตรปุ๋ย', type: 'text' },
      { key: 'UnitPrice', label: 'ราคาขาย NET/ตัน (บาท)', type: 'money', precision: 2 },
      { key: 'StatusMarker', label: 'สถานะ', type: 'text' },
      { key: 'Remark', label: 'หมายเหตุ', type: 'text' },
    ],
    run: (params) => buildSheetReport({
      kind: 'pricelist',
      mode: params?.mode,
      granularity: params?.granularity,
      periodIds: params?.periodIds,
      offsets: params?.offsets,
      hideSuspended: params?.hideSuspended,
      sortBy: params?.sortBy, sortDirection: params?.sortDirection,
      groupId: params?.groupId, search: params?.search,
    }),
  },
  'costlist_sheet': {
    title: 'ตารางราคาทุน (Costlist)',
    category: 'accounting',
    defaultShowSignatures: true,
    columns: [
      { key: 'SectionLabel', label: 'หมวดสินค้า', type: 'text' },
      { key: 'ItemNo', label: 'ลำดับ', type: 'integer' },
      { key: 'GoodName', label: 'รายการ / สูตรปุ๋ย', type: 'text' },
      { key: 'UnitPrice', label: 'ราคาทุน/ตัน (บาท)', type: 'money', precision: 2 },
      { key: 'StatusMarker', label: 'สถานะ', type: 'text' },
      { key: 'Remark', label: 'หมายเหตุ', type: 'text' },
    ],
    run: (params) => buildSheetReport({
      kind: 'costlist',
      mode: params?.mode,
      granularity: params?.granularity,
      periodIds: params?.periodIds,
      offsets: params?.offsets,
      hideSuspended: params?.hideSuspended,
      sortBy: params?.sortBy, sortDirection: params?.sortDirection,
      groupId: params?.groupId, search: params?.search,
    }),
  },
  'rebate-promotion-plans': {
    title: 'ทะเบียนโปรโมชั่น Rebate เดิม (ประวัติ)',
    category: 'rebate',
    columns: [
      { key: 'PlanNo', label: 'เลขที่แผน', type: 'identifier' },
      { key: 'Title', label: 'ชื่อโครงการ/แผนงาน', type: 'text' },
      { key: 'PlanCategory', label: 'ประเภทงบประมาณ', type: 'text' },
      { key: 'Region', label: 'ภาค/เขตการขาย', type: 'text' },
      { key: 'Objective', label: 'วัตถุประสงค์', type: 'text' },
      { key: 'AllocatedAmount', label: 'งบประมาณจัดสรร (บาท)', type: 'money', precision: 2, unit: 'บาท', aggregation: 'sum' },
      { key: 'ValidFrom', label: 'เริ่ม', type: 'date' },
      { key: 'ValidTo', label: 'ถึง', type: 'date' },
      { key: 'Status', label: 'สถานะ', type: 'text' },
      { key: 'CreatedByName', label: 'ผู้จัดทำ', type: 'text' },
      { key: 'CreatedAt', label: 'วันที่สร้าง', type: 'datetime' },
    ],
    sql: `SELECT p.PlanNo, p.Title,
                 ISNULL(p.PlanCategory, N'ทั่วไป') AS PlanCategory,
                 p.Region, p.Objective, p.AllocatedAmount,
                 CONVERT(VARCHAR(10), p.ValidFrom, 120) AS ValidFrom,
                 CONVERT(VARCHAR(10), p.ValidTo, 120) AS ValidTo,
                 CASE p.Status
                   WHEN 'DRAFT' THEN N'ร่าง'
                   WHEN 'ACTIVE' THEN N'ใช้งาน/อนุมัติ'
                   WHEN 'CLOSED' THEN N'ปิดโครงการ'
                   ELSE p.Status END AS Status,
                 u.DisplayName AS CreatedByName,
                 CONVERT(VARCHAR(19), DATEADD(hour, 7, p.CreatedAt), 120) AS CreatedAt
          FROM wf.RebatePlan p WITH (NOLOCK)
          LEFT JOIN wf.AppUser u WITH (NOLOCK) ON u.Id = p.CreatedBy
          ORDER BY p.PlanId DESC`,
  },
};

/**
 * กำหนดสิทธิ์เข้าถึงรายงานแต่ละฉบับตาม Role Security Matrix
 * null = ผู้ใช้ที่ล็อกอินแล้วทุกคนเข้าถึงได้
 * array = เฉพาะบทบาทที่ระบุ
 * function = ตรวจสอบเชิงลึก
 */
const invoiceReports = require('../services/invoice-register-report');
REPORTS['daily-invoice'] = {title:'Daily Invoice — ใบส่งของแยกชุด J/N พร้อมเอกสารขนส่ง',category:'finance',columns:invoiceReports.dailyColumns,organizationScope:true,run:(p,o)=>invoiceReports.run('daily-invoice',p,o)};
REPORTS['net-sales-detail'] = {title:'ยอดขายสุทธิรายลูกค้าและสินค้า หลังลดหนี้ เพิ่มหนี้ และรับคืน',category:'finance',columns:invoiceReports.netColumns,organizationScope:true,run:(p,o)=>invoiceReports.run('net-sales-detail',p,o)};
REPORTS['cn-returns']={title:'ทะเบียนใบลดหนี้และรับคืนสินค้าจาก WinSpeed',category:'finance',columns:invoiceReports.netColumns,organizationScope:true,run:(p,o)=>invoiceReports.run('credit-returns',p,o)};
const budgetReports=require('../services/promotion-budget-report');
REPORTS['budget-project-register']={title:'ทะเบียนโครงการส่งเสริมการขายตามแผนรายปี',category:'finance',columns:budgetReports.projectColumns,organizationScope:true,run:(p,o)=>budgetReports.run(p,{...o,register:true})};
REPORTS['budget-annual-estimate']={title:'ประมาณการค่าใช้จ่ายส่งเสริมการขายรายปี (1 ม.ค. – 31 ธ.ค.)',category:'finance',columns:budgetReports.columns,organizationScope:true,run:(p,o)=>budgetReports.run(p,o)};
REPORTS['budget-plan-approval']={title:'คำขออนุมัติงบส่งเสริมการขาย',category:'finance',hideFromReportCenter:true,isPrintForm:true,defaultShowSignatures:true,sourceGroup:'budget',sourcePageLabel:'งบประมาณ (Budget Plan)',columns:budgetReports.columns,organizationScope:true,run:(p,o)=>{
  if(!p.planId)throw Object.assign(Error('กรุณาเลือกเลขแผนที่ต้องการพิมพ์คำขออนุมัติ'),{status:400});
  return budgetReports.run(p,o);
}};
REPORTS['weigh-slip-fm-wh-018'] = {
  title: 'ใบชั่งน้ำหนัก / ใบส่งมอบสินค้า (Truckscale FM-WH-018)',
  category: 'logistics',
  hideFromReportCenter: true,
  isPrintForm: true,
  sourceGroup: 'warehouse-scale',
  sourcePageLabel: 'คลังสินค้า & ตราชั่ง',
  defaultIsoStamp: { code: 'FM-WH-018', revision: '00', effectiveDate: '2026-10-08' },
  run: async () => ({ rows: [], summary: {} }),
};
const PRINT_FORM_DEFINITIONS = [
  ['so-booking-a4', 'ใบสั่งจองสินค้า (SO) และใบสรุปเที่ยวรถ (A4)', 'sales', 'sales-trip', 'หน้าขาย & Sale Trip'],
  ['paper-trail-4color', 'เอกสารจ่ายของ 4 สี (Paper Trail + QR)', 'logistics', 'sales-trip', 'หน้าขาย & Sale Trip'],
  ['quotation-a4', 'ใบเสนอราคา (Quotation A4)', 'sales', 'quotation', 'หน้าใบเสนอราคา'],
  ['scale-delivery-note', 'ใบจ่ายสินค้าตราชั่ง (สายพาน / BULK / คลังสินค้า)', 'weighing', 'warehouse-scale', 'คลังสินค้า & ตราชั่ง'],
  ['budget-promo-breakdown', 'ประมาณการงบส่งเสริมการขายและโฆษณา (ส่วนที่ 2)', 'finance', 'budget', 'งบประมาณ (Budget Plan)'],
  ['budget-disbursement', 'รายงานตัดคุมงบประมาณ / ตัดใช้ PV (ส่วนที่ 3)', 'finance', 'budget', 'งบประมาณ (Budget Plan)'],
  ['accounting-summary-print', 'รายงานสรุปบัญชีและการจ่ายสินค้า', 'accounting', 'accounting-rebate', 'บัญชี & รีเบท'],
  ['accounting-bill-detail', 'รายละเอียดบิลสินค้า (หน้าบัญชี)', 'accounting', 'accounting-rebate', 'บัญชี & รีเบท'],
  ['rebate-claim-form', 'แบบฟอร์มใบขอใช้สิทธิ์รีเบท (Rebate Claim Form)', 'rebate', 'accounting-rebate', 'บัญชี & รีเบท'],
  ['native-doc-104', 'ใบสั่งจ่ายสินค้า WinSpeed (104)', 'logistics', 'native-winspeed', 'เอกสาร WinSpeed Native'],
  ['native-doc-116', 'ใบตัดตั๋ว / ใบขนส่ง WinSpeed (116)', 'logistics', 'native-winspeed', 'เอกสาร WinSpeed Native'],
  ['native-doc-107', 'ใบส่งของ / ใบกำกับภาษี WinSpeed (107)', 'finance', 'native-winspeed', 'เอกสาร WinSpeed Native'],
  ['giveaway-issue-703', 'ใบเบิกของแถมส่งเสริมการขาย (IC 703)', 'logistics', 'warehouse-scale', 'ของแถม / คลัง'],
  ['org-hierarchy-chart', 'ผังโครงสร้างองค์กร (Organization Chart)', 'ops', 'admin', 'ผู้ดูแลระบบ'],
];
for (const [key, title, category, sourceGroup, sourcePageLabel] of PRINT_FORM_DEFINITIONS) {
  REPORTS[key] = {
    title,
    category,
    hideFromReportCenter: true,
    isPrintForm: true,
    sourceGroup,
    sourcePageLabel,
    run: async () => ({ rows: [], summary: {} }),
  };
}
REPORTS['unbilled-103-by-trip'] = {
  title: 'รายงานใบสั่งจองคงค้างที่ยังไม่ออกใบสั่งขาย แยกตาม Sale Trip',
  category: 'sales',
  organizationScope: true,
  columns: [
    { key: 'TripGroup', label: 'Sale Trip / กลุ่ม', type: 'identifier' },
    { key: 'DocuNo', label: 'เลขที่ใบสั่งจอง', type: 'identifier' },
    { key: 'AppvDocuNo', label: 'เลขที่อนุมัติ AI', type: 'identifier' },
    { key: 'DocuDate', label: 'วันที่', type: 'date' },
    { key: 'CustName', label: 'ลูกค้า', type: 'text' },
    { key: 'SalesName', label: 'พนักงานขาย', type: 'text' },
    { key: 'TruckPlate', label: 'ทะเบียนรถ', type: 'identifier' },
    { key: 'GoodName', label: 'สินค้า', type: 'text' },
    { key: 'QtyTon', label: 'จำนวน (ตัน)', type: 'quantity', precision: 3, unit: 'ตัน', aggregation: 'sum' },
    { key: 'PricePerTon', label: 'ราคา/ตัน', type: 'money', precision: 2, unit: 'บาท' },
    { key: 'Amount', label: 'มูลค่า (บาท)', type: 'money', precision: 2, unit: 'บาท', aggregation: 'sum' },
    { key: 'Status', label: 'สถานะ', type: 'text' },
  ],
  run: (params, options) => runUnbilled103ByTripReport(params, options),
};
REPORTS['product-profit-analysis'] = {
  title: 'รายงานวิเคราะห์กำไรของสินค้า',
  category: 'finance',
  organizationScope: true,
  columns: productProfitReport.columns,
  run: (params, options) => productProfitReport.run(params, options),
};
REPORTS['remain-delivery-as-of'] = {
  title: 'รายงานค้างขนตามใบส่งสินค้า (ลูกหนี้ค้างส่งคงเหลือ ณ วันที่)',
  category: 'sales',
  organizationScope: true,
  columns: [
    { key: 'DocuNo', label: 'เลขที่ D/O', type: 'identifier' },
    { key: 'DocuDate', label: 'วันที่', type: 'date' },
    { key: 'CustName', label: 'ชื่อลูกค้า', type: 'text' },
    { key: 'GoodName', label: 'ชื่อสินค้า', type: 'text' },
    { key: 'SalesName', label: 'พนักงานขาย', type: 'text' },
    { key: 'OrderQty', label: 'จำนวน (ตัน)', type: 'quantity', precision: 3, unit: 'ตัน', aggregation: 'sum' },
    { key: 'PricePerTon', label: 'ราคา/ตัน', type: 'money', precision: 2, unit: 'บาท' },
    { key: 'OrderAmount', label: 'จำนวนเงิน (บาท)', type: 'money', precision: 2, unit: 'บาท', aggregation: 'sum' },
    { key: 'ShippedQty', label: 'ขนแล้ว (ตัน)', type: 'quantity', precision: 3, unit: 'ตัน', aggregation: 'sum' },
    { key: 'ReturnedQty', label: 'ลดหนี้/เคลียร์ (ตัน)', type: 'quantity', precision: 3, unit: 'ตัน', aggregation: 'sum' },
    { key: 'RemainQty', label: 'ค้างขน (ตัน)', type: 'quantity', precision: 3, unit: 'ตัน', aggregation: 'sum' },
    { key: 'RemainAmount', label: 'ยอดค้างขน (บาท)', type: 'money', precision: 2, unit: 'บาท', aggregation: 'sum' },
  ],
  run: (params, options) => runRemainDeliveryAsOfReport(params, options),
};

const REPORT_ROLES = {
  'unbilled-103-by-trip': null,
  'product-profit-analysis': ['ACCOUNTING', 'MANAGER', 'C_LEVEL', 'ADMIN'],
  'remain-delivery-as-of': null,
  'daily-invoice': ['ACCOUNTING','MANAGER','C_LEVEL','ADMIN'],
  'net-sales-detail': ['ACCOUNTING','MANAGER','C_LEVEL','ADMIN'],
  'budget-annual-estimate': ['ACCOUNTING','MANAGER','C_LEVEL','ADMIN'],
  'budget-project-register': ['ACCOUNTING','MANAGER','C_LEVEL','ADMIN'],
  'budget-plan-approval': ['ACCOUNTING','MANAGER','C_LEVEL','ADMIN'],
  'rule-incidents': ['WAREHOUSE', 'ACCOUNTING', 'MANAGER', 'C_LEVEL', 'ADMIN'],
  'so-status': null,
  'rebate-pools': (user) => canViewAllRebateAmounts(user),
  'giveaway': null,
  'paper-status': null,
  'cn-rebate': ['ACCOUNTING', 'ADMIN', 'MANAGER', 'C_LEVEL'],
  'weighbridge-log': ['WEIGHBRIDGE', 'WAREHOUSE', 'ACCOUNTING', 'ADMIN', 'MANAGER', 'C_LEVEL'],
  'wh-dispatch-daily': null,
  'sales-order-detail': null,
  'ar-aging-summary': ['ACCOUNTING', 'MANAGER', 'ADMIN', 'C_LEVEL'],
  'so-backlog': null,
  'cn-returns': ['ACCOUNTING', 'MANAGER', 'ADMIN', 'C_LEVEL'],
  'wh-stock-balance': ['WAREHOUSE', 'ACCOUNTING', 'ADMIN', 'C_LEVEL'],
  'sales-performance': null,
  'weighbridge-variance': ['WEIGHBRIDGE', 'WAREHOUSE', 'ACCOUNTING', 'ADMIN', 'MANAGER', 'C_LEVEL'],
  'ar-receipt-history': ['ACCOUNTING', 'ADMIN', 'MANAGER', 'C_LEVEL'],
  'ap-liabilities': ['ACCOUNTING', 'ADMIN', 'MANAGER', 'C_LEVEL'],
  'gl-sales-journal': ['ACCOUNTING', 'ADMIN', 'MANAGER', 'C_LEVEL'],
  'cq-cheque-register': ['ACCOUNTING', 'ADMIN', 'MANAGER', 'C_LEVEL'],
  'rebate-claim-detail': (user) => canViewAllRebateAmounts(user) || ['ACCOUNTING', 'ADMIN', 'MANAGER', 'C_LEVEL'].includes(user?.role),
  'special-price-detail': ['MANAGER', 'APPROVER', 'ADMIN', 'C_LEVEL'],
  'weighbridge-detail': ['WEIGHBRIDGE', 'WAREHOUSE', 'ACCOUNTING', 'ADMIN', 'MANAGER', 'C_LEVEL'],
  'customer-dispatch': null,
  'native-documents': ['ACCOUNTING', 'MANAGER', 'C_LEVEL', 'ADMIN'],
  'policy-history': ['ACCOUNTING', 'MANAGER', 'C_LEVEL', 'ADMIN'],
  'truck-hold-log': ['ACCOUNTING', 'MANAGER', 'C_LEVEL', 'ADMIN'],
  'control-ticket-alert-history': ['ACCOUNTING', 'MANAGER', 'C_LEVEL', 'ADMIN'],
  'native-print-log': ['ACCOUNTING', 'MANAGER', 'C_LEVEL', 'ADMIN'],
  'pricelist_sheet': (user) => hasPermission(user, 'pricing.view') || hasPermission(user, 'pricing.manage'),
  'costlist_sheet': (user) => hasPermission(user, 'cost.view') || hasPermission(user, 'cost.manage'),
  // Budget amounts: owner D6 (9 Oct 2026) keeps rebate money away from salespeople, as for the claim detail.
  'rebate-promotion-plans': (user) => canViewAllRebateAmounts(user) || ['ACCOUNTING', 'ADMIN', 'MANAGER', 'C_LEVEL'].includes(user?.role),
};

function parseDateParam(value, fallback) {
  if (!value) return fallback;
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? fallback : parsed;
}

// R12 O-4: reports and exports show company-wide rows. Until team-filtered versions exist,
// only users whose scope is all records may run them (a MANAGER placed on the Organization
// Chart is team-scoped → no reports; one not yet placed still sees all).
router.use(async (req, _res, next) => {
  try {
    req.reportScopes=await require('../services/secondary-budget-report-access').businessScopes(req.user);
    req.scopeSeesAll=req.reportScopes.length>0&&req.reportScopes.every(s=>s.all===true);
  } catch (e) {
    console.error('[reports] scope lookup failed:', e.message);
    req.reportScopes = [{ all: false, basis: 'ERROR', userIds: [], empIds: [] }];
    req.scopeSeesAll = false;
  }
  next();
});

function isUserAdmin(user) {
  if (!user) return false;
  return require('../services/secondary-budget-report-access').perspectives(user,true).every(p=>require('../services/role-capabilities').hasRole(p.user,'ADMIN'));
}

function canRunReport(req, type, ctx = {}) {
  if (!Object.hasOwn(REPORTS, type)) return false;
  return reportAccess.canAccessReportAcrossPerspectives(req.user, type, ctx);
}

async function loadReportAccessContext(ctx = null) {
  if (ctx && ctx.rulesMap && ctx.costlistPositions) return ctx;
  const rulesMap = await reportAccess.getReportAccessRules();
  const costlistPositions = await costAccess.getCostlistAllowedPositions();
  return { rulesMap, costlistPositions };
}

async function canRunReportAsync(req, type, ctx = null) {
  if (!Object.hasOwn(REPORTS, type)) return false;
  const resolved = await loadReportAccessContext(ctx);
  return reportAccess.canAccessReportAcrossPerspectives(req.user, type, resolved);
}

const DEFAULT_REPORT_ORDER = [
  // Top 2 featured reports (owner 2026-12-17)
  'remain-delivery-as-of',
  'sales-performance',
  // Priority reports
  'pricelist_sheet',
  'costlist_sheet',
  'ar-receipt-history',
  'ar-aging-summary',
  'net-sales-detail',
  'unbilled-103-by-trip',
  'product-profit-analysis',
  // Sales, orders, rebates & promotions
  'so-backlog',
  'sales-order-detail',
  'customer-dispatch',
  'so-status',
  'special-price-detail',
  'giveaway',
  'rebate-pools',
  'rebate-claim-detail',
  'cn-rebate',
  'rebate-promotion-plans',
  // Finance / Accounting / Budget
  'daily-invoice',
  'cn-returns',
  'cq-cheque-register',
  'gl-sales-journal',
  'ap-liabilities',
  'budget-annual-estimate',
  'budget-project-register',
  'budget-plan-approval',
  // Logistics / Warehouse / Weighing
  'wh-dispatch-daily',
  'wh-stock-balance',
  'paper-status',
  'weighbridge-log',
  'weighbridge-detail',
  'weighbridge-variance',
  'weigh-slip-fm-wh-018',
  // Ops / Audit
  'rule-incidents',
  'native-documents',
  'truck-hold-log',
  'control-ticket-alert-history',
  'native-print-log',
  'policy-history',
  // Standalone Print Forms (ISO Stamp Registry; hidden from Report Center)
  'so-booking-a4',
  'paper-trail-4color',
  'quotation-a4',
  'scale-delivery-note',
  'budget-promo-breakdown',
  'budget-disbursement',
  'accounting-summary-print',
  'accounting-bill-detail',
  'rebate-claim-form',
  'native-doc-104',
  'native-doc-116',
  'native-doc-107',
  'giveaway-issue-703',
  'org-hierarchy-chart',
];
const ORDERED_REPORT_KEYS = [
  ...DEFAULT_REPORT_ORDER.filter(k => Object.hasOwn(REPORTS, k)),
  ...Object.keys(REPORTS).filter(k => !DEFAULT_REPORT_ORDER.includes(k)),
];

const catalog = require('../services/report-catalog').createReportCatalog(require('../db'), ORDERED_REPORT_KEYS);
const getReportCatalogConfig = catalog.get;
const saveReportCatalogConfig = catalog.save;

function resolveIsoStamp(key, config) {
  if (config && config.isoStamps && Object.hasOwn(config.isoStamps, key)) {
    return config.isoStamps[key] || null;
  }
  return REPORTS[key]?.defaultIsoStamp || null;
}

function canManageReports(user) {
  if (!user) return false;
  return require('../services/secondary-budget-report-access').perspectives(user,true).every(p=>require('../services/role-capabilities').hasRole(p.user,'ACCOUNTING','MANAGER','C_LEVEL','ADMIN'));
}

router.get('/iso-stamps', async (_req, res) => {
  try {
    const config = await getReportCatalogConfig();
    const isoStamps = {};
    for (const key of ORDERED_REPORT_KEYS) {
      isoStamps[key] = resolveIsoStamp(key, config);
    }
    res.json({ isoStamps });
  } catch (err) {
    console.error('Error fetching ISO stamps:', err);
    res.status(500).json({ message: 'ไม่สามารถดึงข้อมูลรหัสแบบฟอร์ม ISO ได้' });
  }
});

router.get('/catalog-config', async (req, res) => {
  try {
    if (!canManageReports(req.user)) {
      return res.status(403).json({ message: 'เฉพาะผู้มีสิทธิ์จัดการรายงาน (reports.manage) เท่านั้นที่สามารถดูการตั้งค่านี้' });
    }
    const config = await getReportCatalogConfig();
    const reports = ORDERED_REPORT_KEYS.map((key) => {
      const r = REPORTS[key];
      const orderIdx = config.order.indexOf(key);
      return {
        key,
        title: r.title,
        category: r.category || 'general',
        available: r.available !== false,
        enabled: config.visibility[key] !== false,
        orderIndex: orderIdx >= 0 ? orderIdx : 9999,
        isoStamp: resolveIsoStamp(key, config),
        hideFromReportCenter: Boolean(r.hideFromReportCenter),
        isPrintForm: Boolean(r.isPrintForm),
        sourceGroup: r.sourceGroup || 'report-center',
        sourcePageLabel: r.sourcePageLabel || 'คลังรายงาน',
        defaultIsoStamp: r.defaultIsoStamp || null,
      };
    });
    reports.sort((a, b) => a.orderIndex - b.orderIndex);
    res.json({ config, reports, defaultOrder: ORDERED_REPORT_KEYS });
  } catch (err) {
    console.error('Error fetching catalog config:', err);
    res.status(500).json({ message: err.message });
  }
});

router.put('/catalog-config', async (req, res) => {
  try {
    if (!isUserAdmin(req.user) || req.user.isImpersonating) {
      return res.status(403).json({ message: 'เฉพาะผู้มีสิทธิ์จัดการรายงาน (reports.manage) เท่านั้นที่สามารถแก้ไขลำดับและเปิด/ปิดรายงาน' });
    }
    const { order, visibility, isoStamps } = req.body || {};
    const updated = await catalog.save({ order, visibility, isoStamps }, Number(req.user.actorSub || req.user.id || req.user.sub));
    res.json({ ok: true, message: 'บันทึกการจัดเรียงและเปิด/ปิดรายงานเรียบร้อยแล้ว', config: updated });
  } catch (err) {
    console.error('Error updating catalog config:', err);
    res.status(err.status || 500).json({ message: err.status ? err.message : 'บันทึกการตั้งค่ารายงานไม่สำเร็จ' });
  }
});

router.get('/types', async (req, res) => {
  try {
    const config = await getReportCatalogConfig();
    const accessCtx = await loadReportAccessContext();
    const isAdmin = isUserAdmin(req.user);

    let list = Object.entries(REPORTS)
      .filter(([key, r]) => !r.hideFromReportCenter && reportAccess.canAccessReportAcrossPerspectives(req.user, key, accessCtx))
      .map(([key, r]) => {
        const isEnabled = config.visibility[key] !== false;
        const orderIdx = config.order.indexOf(key);
        return {
          key,
          title: r.available === false ? `${r.title} (ยังไม่เปิดใช้งาน)` : r.title,
          category: r.category || 'general',
          available: r.available !== false,
          unavailableReason: r.available === false ? r.unavailableReason : null,
          enabled: isEnabled,
          orderIndex: orderIdx >= 0 ? orderIdx : 9999,
          ...(r.defaultDays ? { defaultDays: r.defaultDays } : {}),
          ...(r.defaultOrientation ? { defaultOrientation: r.defaultOrientation } : {}),
        };
      });

    if (!isAdmin) {
      list = list.filter(r => r.enabled);
    }

    list.sort((a, b) => {
      if (a.orderIndex !== b.orderIndex) return a.orderIndex - b.orderIndex;
      return a.title.localeCompare(b.title, 'th');
    });

    res.json(list);
  } catch (err) {
    console.error('Failed to get report types:', err);
    res.status(500).json({ message: 'ไม่สามารถดึงรายการรายงานได้' });
  }
});

router.get('/admin/access-rules', async (req, res) => {
  try {
    if (!isUserAdmin(req.user)) {
      return res.status(403).json({ message: 'เฉพาะผู้ดูแลระบบ (ADMIN) เท่านั้นที่สามารถดูการตั้งค่าสิทธิ์รายงาน' });
    }
    const config = await getReportCatalogConfig();
    const rulesMap = await reportAccess.getReportAccessRules();
    const costDir = await costAccess.getCostlistAccessDirectory();

    let availableRoles = [];
    try {
      const rpRes = await wfQuery(
        `SELECT Code, Name FROM wf.RoleProfile WITH (NOLOCK) WHERE Code <> 'SEPARATION' ORDER BY Code ASC`
      );
      availableRoles = (rpRes?.recordset || []).map(row => ({
        roleCode: String(row.Code || '').trim(),
        roleName: String(row.Name || row.Code || '').trim(),
      })).filter(r => r.roleCode);
    } catch {
      availableRoles = [];
    }
    if (availableRoles.length === 0) {
      availableRoles = ROLES.map(code => ({ roleCode: code, roleName: code }));
    }

    const reports = ORDERED_REPORT_KEYS
      .filter(key => !REPORTS[key]?.hideFromReportCenter)
      .map(key => {
        const r = REPORTS[key];
        const orderIdx = config.order.indexOf(key);
        const rule = rulesMap[key];
        const accessMode = key === 'costlist_sheet'
          ? 'COSTLIST_POLICY'
          : (rule?.accessMode || 'DEFAULT');
        const allowedRoles = accessMode === 'RESTRICTED' ? (rule?.allowedRoles || []) : [];
        const allowedPositions = accessMode === 'RESTRICTED' ? (rule?.allowedPositions || []) : [];
        const defaultSummary = key === 'costlist_sheet'
          ? 'จำกัดตามตำแหน่ง Costlist (+ ADMIN)'
          : key === 'pricelist_sheet'
            ? 'ทุกบทบาท (รวม SALES)'
            : 'ทุกบทบาท ยกเว้น SALES (ค่าเริ่มต้น)';
        return {
          key,
          name: r.title,
          title: r.title,
          category: r.category || 'general',
          order: orderIdx >= 0 ? orderIdx : 9999,
          enabled: config.visibility[key] !== false,
          accessMode,
          allowedRoles,
          allowedPositions,
          defaultSummary,
        };
      })
      .sort((a, b) => a.order - b.order);

    res.json({
      reports,
      availableRoles,
      availablePositions: costDir.allPositions,
      costlistAllowedPositions: costDir.allowedPositions,
    });
  } catch (err) {
    console.error('[reports/admin/access-rules:get]', err);
    res.status(err.status || 500).json({ message: err.message });
  }
});

router.put('/admin/access-rules', async (req, res) => {
  try {
    if (!isUserAdmin(req.user) || req.user.isImpersonating) {
      return res.status(403).json({ message: 'เฉพาะผู้ดูแลระบบ (ADMIN) เท่านั้นที่สามารถแก้ไขสิทธิ์รายงาน' });
    }
    const payload = Array.isArray(req.body?.rules)
      ? req.body.rules
      : (Array.isArray(req.body) ? req.body : req.body);
    const ids = businessIds(req.user);
    const rules = await reportAccess.saveReportAccessRules(payload, {
      knownReportKeys: ORDERED_REPORT_KEYS,
      actorUserId: ids.actor,
      effectiveUserId: ids.effective,
      ipAddress: req.ip || null,
    });
    res.json({ ok: true, rules });
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error('[reports/admin/access-rules:put]', err);
    res.status(status).json({ message: err.message, code: err.code, missing: err.missing });
  }
});

async function runReport(type, params = {},options={}) {
  const def = REPORTS[type];
  if (!def) return null;
  if (def.available === false) {
    const err = new Error(def.unavailableReason || 'รายงานนี้ยังไม่พร้อมใช้งานในระบบจริง (ยังไม่มี native implementation)');
    err.status = 503;
    err.code = 'REPORT_UNAVAILABLE';
    throw err;
  }
  // a report on WinSpeed bookings honours the legacy cut-off (owner 2026-10-09)
  const sqlInputs = def.sql && def.sql.includes('@legacyCut') ? await require('../services/legacy-cutoff').legacyCutoffInput() : {};
  if (def.sql && (def.sql.includes('@globalStartDate') || def.sql.includes('@globalStartUtc'))) {
    const { businessDate, utcInstant } = await require('../services/global-data-window-store').readGlobalDataWindow();
    if (def.sql.includes('@globalStartDate')) sqlInputs.globalStartDate = { type: sql.Date, value: businessDate };
    if (def.sql.includes('@globalStartUtc')) sqlInputs.globalStartUtc = { type: sql.DateTime2, value: utcInstant };
  }
  const scopedQuery=def.sql?require('../services/report-organization-scope').compile(def.sql,options.scopes):null;
  const result = def.run ? await def.run(params,options) : ((await wfQuery(scopedQuery.sql, {...sqlInputs,...scopedQuery.inputs})).recordset || []);
  // node-mssql recordset arrays carry a .columns metadata map. It is not the
  // ReportColumn[] contract consumed by the screen, PDF and XLSX formatters.
  // Only a structured report result may override the configured columns.
  const structured = Array.isArray(result) ? null : result;
  const rows = structured ? (structured.rows || []) : (result || []);
  const meta = structured?.meta || null;
  return {
    type,
    title: def.title,
    category: def.category || 'general',
    columns: Array.isArray(structured?.columns) ? structured.columns : def.columns,
    rows,
    ...(structured?.total !== undefined ? { total: structured.total } : {}),
    ...(meta ? { meta } : {}),
  };
}

router.get('/pricelist-periods', async (req, res) => {
  try {
    if (!(await canRunReportAsync(req, 'pricelist_sheet'))) {
      return res.status(403).json({ message: 'ไม่มีสิทธิ์เข้าถึงช่วงตารางราคาขาย' });
    }
    const data = await listSelectablePeriods({ kind: 'pricelist', granularity: req.query.granularity });
    res.json(data);
  } catch (e) {
    console.error('[reports/pricelist-periods]', e);
    res.status(e.status || 500).json({ message: e.message });
  }
});

router.get('/costlist-periods', async (req, res) => {
  try {
    if (!(await canRunReportAsync(req, 'costlist_sheet'))) {
      return res.status(403).json({ message: 'ไม่มีสิทธิ์เข้าถึงช่วงตารางราคาทุน' });
    }
    const data = await listSelectablePeriods({ kind: 'costlist', granularity: req.query.granularity });
    res.json(data);
  } catch (e) {
    console.error('[reports/costlist-periods]', e);
    res.status(e.status || 500).json({ message: e.message });
  }
});

router.get('/product-profit-analysis/options', async (req, res) => {
  try {
    if (!(await canRunReportAsync(req, 'product-profit-analysis'))) {
      return res.status(403).json({ message: 'ไม่มีสิทธิ์เข้าถึงตัวกรองรายงานวิเคราะห์กำไรของสินค้า' });
    }
    const opts = await productProfitReport.getFilterOptions();
    res.json(opts);
  } catch (e) {
    console.error('[reports/product-profit-analysis/options]', e);
    res.status(e.status || 500).json({ message: e.message });
  }
});

router.get('/product-profit-analysis/expenses', async (req, res) => {
  try {
    if (!(await canRunReportAsync(req, 'product-profit-analysis'))) {
      return res.status(403).json({ message: 'ไม่มีสิทธิ์เข้าถึงข้อมูลค่าใช้จ่ายของรายงานวิเคราะห์กำไร' });
    }
    const data = await productProfitReport.listMonthlyExpenses(req.query.year);
    res.json(data);
  } catch (e) {
    console.error('[reports/product-profit-analysis/expenses]', e);
    res.status(e.status || 500).json({ message: e.message });
  }
});

router.get('/product-profit-analysis/expenses/gl', async (req, res) => {
  try {
    if (!(await canRunReportAsync(req, 'product-profit-analysis'))) {
      return res.status(403).json({ message: 'ไม่มีสิทธิ์ดึงข้อมูลอ้างอิงจาก WinSpeed GL' });
    }
    const data = await productProfitReport.getWinSpeedGlExpenses(req.query.year, req.query.month);
    res.json(data);
  } catch (e) {
    if ((e.status || 500) >= 500) console.error('[reports/product-profit-analysis/expenses/gl]', e);
    res.status(e.status || 500).json({ message: e.message });
  }
});

router.put('/product-profit-analysis/expenses/batch', async (req, res) => {
  try {
    if (!(await canRunReportAsync(req, 'product-profit-analysis')) || !canManageReports(req.user)) {
      return res.status(403).json({ message: 'ไม่มีสิทธิ์บันทึกข้อมูลค่าใช้จ่ายรายงานวิเคราะห์กำไรของสินค้า' });
    }
    const saved = await productProfitReport.saveMonthlyExpensesBatch(req.body || {}, req.user, { ip: req.ip });
    res.json({ ok: true, ...saved });
  } catch (e) {
    if ((e.status || 500) >= 500) console.error('[reports/product-profit-analysis/expenses/batch PUT]', e);
    res.status(e.status || 500).json({ message: e.message, code: e.code || 'PROFIT_EXPENSE_ERROR' });
  }
});

router.put('/product-profit-analysis/expenses', async (req, res) => {
  try {
    if (!(await canRunReportAsync(req, 'product-profit-analysis')) || !canManageReports(req.user)) {
      return res.status(403).json({ message: 'ไม่มีสิทธิ์บันทึกข้อมูลค่าใช้จ่ายรายงานวิเคราะห์กำไรของสินค้า' });
    }
    const saved = await productProfitReport.saveMonthlyExpense(req.body || {}, req.user, { ip: req.ip });
    res.json({ ok: true, row: saved });
  } catch (e) {
    if ((e.status || 500) >= 500) console.error('[reports/product-profit-analysis/expenses PUT]', e);
    res.status(e.status || 500).json({ message: e.message, code: e.code || 'PROFIT_EXPENSE_ERROR' });
  }
});

router.get('/:type', async (req, res) => {
  try {
    if (!(await canRunReportAsync(req, req.params.type))) {
      return res.status(403).json({ message: 'ไม่มีสิทธิ์เข้าถึงรายงานนี้' });
    }
    const config = await getReportCatalogConfig();
    if (config.visibility[req.params.type] === false && !isUserAdmin(req.user)) {
      return res.status(403).json({ message: 'รายงานนี้ถูกปิดการแสดงผลโดยผู้ดูแลระบบ' });
    }
    const data = await runReport(req.params.type, req.query, { scopes: req.reportScopes, user: req.user });
    if (!data) return res.status(404).json({ message: 'ไม่พบรายงาน' });
    data.isoStamp = resolveIsoStamp(req.params.type, config);
    res.json(data);
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500 && status !== 503) console.error(e);
    res.status(status).json({ message: e.message, code: e.code || 'REPORT_ERROR' });
  }
});

async function resolveReportTemplate(reportKey) {
  const normKey = String(reportKey || '').trim().toLowerCase();
  const q = `
    SELECT TOP 1
      a.ReportKey,
      a.UpdatedBy AS AssignmentUpdatedBy,
      t.TemplateId, t.TemplateCode, t.TemplateName, t.ReportCategory,
      t.Orientation, t.PaperSize, t.ShowPageNumber, t.ShowSignatures,
      t.SignatureSalesLabel, t.SignatureApprovedLabel, t.SignatureWarehouseLabel,
      t.CustomCss, t.Version AS TemplateVersion,
      h.HeaderId, h.HeaderCode, h.HeaderName, h.CompanyNameTh, h.CompanyNameEn,
      h.BranchNameTh, h.BranchCode, h.AddressTh, h.Tel, h.Fax, h.TaxId,
      h.LogoUrl, h.FooterNote, h.TermsAndConditions, h.Version AS HeaderVersion
    FROM wf.ReportTemplateAssignment a WITH (NOLOCK)
    JOIN wf.ReportTemplate t WITH (NOLOCK) ON t.TemplateId = a.TemplateId AND t.IsActive = 1
    JOIN wf.ReportHeaderMaster h WITH (NOLOCK) ON h.HeaderId = t.HeaderId AND h.IsActive = 1
    WHERE a.ReportKey = @key AND a.IsActive = 1
  `;
  let res = await wfQuery(q, { key: { type: sql.VarChar(50), value: normKey } });
  let assignmentType = 'DIRECT';
  if (!res.recordset || res.recordset.length === 0) {
    // Fallback to 'default'
    assignmentType = 'SYSTEM_DEFAULT';
    res = await wfQuery(q, { key: { type: sql.VarChar(50), value: 'default' } });
  }

  let r = res.recordset?.[0];
  if (!r) {
    // Resolve standard active template directly from DB master data
    assignmentType = 'FALLBACK_ACTIVE_MASTER';
    const fallbackQ = `
      SELECT TOP 1
        CAST(NULL AS INT) AS AssignmentId,
        CAST(NULL AS VARCHAR(50)) AS AssignedReportKey,
        CAST(NULL AS INT) AS AssignmentVersion,
        t.TemplateId, t.TemplateCode, t.TemplateName, t.ReportCategory,
        t.Orientation, t.PaperSize, t.ShowPageNumber, t.ShowSignatures,
        t.SignatureSalesLabel, t.SignatureApprovedLabel, t.SignatureWarehouseLabel,
        t.CustomCss, t.Version AS TemplateVersion,
        h.HeaderId, h.HeaderCode, h.HeaderName, h.CompanyNameTh, h.CompanyNameEn,
        h.BranchNameTh, h.BranchCode, h.AddressTh, h.Tel, h.Fax, h.TaxId,
        h.LogoUrl, h.FooterNote, h.TermsAndConditions, h.Version AS HeaderVersion
      FROM wf.ReportTemplate t WITH (NOLOCK)
      JOIN wf.ReportHeaderMaster h WITH (NOLOCK) ON h.HeaderId = t.HeaderId AND h.IsActive = 1
      WHERE t.IsActive = 1
      ORDER BY (CASE WHEN t.TemplateCode = 'TPL_STANDARD_TABLE' THEN 0 ELSE 1 END), t.TemplateId ASC
    `;
    const fallbackRes = await wfQuery(fallbackQ);
    r = fallbackRes.recordset?.[0];
  }

  if (!r) {
    const err = new Error('ระบบไม่พบแม่แบบรายงานหรือหัวกระดาษที่เปิดใช้งานในฐานข้อมูล กรุณาติดต่อผู้ดูแลระบบ');
    err.status = 503;
    throw err;
  }

  const isSystemManaged = assignmentType !== 'DIRECT' || String(r.AssignmentUpdatedBy || '').trim().toUpperCase() === 'SYSTEM';
  let pricelistSignatories;
  if (normKey === 'pricelist_sheet') {
    try {
      pricelistSignatories = await require('../services/pricelist-signatories').resolvePricelistSignatories();
    } catch {
      pricelistSignatories = {
        showPositionTitle: false,
        left: { side: 'left', positionCode: 'AMD-MKT', positionName: 'ผู้ช่วยกรรมการผู้จัดการ ฝ่ายการตลาด', overrideName: '', resolvedName: '', source: 'EMPTY', holders: [] },
        right: { side: 'right', positionCode: 'EXEC-SALE', positionName: 'กรรมการบริหาร ฝ่ายขายและการตลาด', overrideName: '', resolvedName: '', source: 'EMPTY', holders: [] },
      };
    }
  }

  return {
    assignmentType,
    assignmentId: r.AssignmentId ?? null,
    assignmentVersion: r.AssignmentVersion ?? null,
    templateId: r.TemplateId,
    templateCode: r.TemplateCode,
    templateName: r.TemplateName,
    reportCategory: r.ReportCategory,
    orientation: r.Orientation,
    paperSize: r.PaperSize,
    showPageNumber: Boolean(r.ShowPageNumber),
    showSignatures: isSystemManaged ? Boolean(REPORTS[normKey]?.defaultShowSignatures) : Boolean(r.ShowSignatures),
    ...(pricelistSignatories ? { pricelistSignatories } : {}),
    signatureSalesLabel: r.SignatureSalesLabel ?? '',
    signatureApprovedLabel: r.SignatureApprovedLabel ?? '',
    signatureWarehouseLabel: r.SignatureWarehouseLabel ?? '',
    customCss: r.CustomCss || null,
    version: r.TemplateVersion,
    header: {
      headerId: r.HeaderId,
      headerCode: r.HeaderCode,
      headerName: r.HeaderName,
      companyNameTh: r.CompanyNameTh,
      companyNameEn: r.CompanyNameEn,
      branchNameTh: r.BranchNameTh || '',
      branchCode: r.BranchCode || '',
      addressTh: r.AddressTh,
      tel: r.Tel || '',
      fax: r.Fax || '',
      taxId: r.TaxId,
      logoUrl: r.LogoUrl || null,
      footerNote: r.FooterNote || '',
      termsAndConditions: r.TermsAndConditions || '',
      version: r.HeaderVersion,
    }
  };
}

router.get('/:type/template', async (req, res) => {
  try {
    if (!(await canRunReportAsync(req, req.params.type))) {
      return res.status(403).json({ message: 'ไม่มีสิทธิ์เข้าถึงเทมเพลตของรายงานนี้' });
    }
    const def = REPORTS[req.params.type];
    if (!def) return res.status(404).json({ message: 'ไม่พบรายงาน' });

    const template = await resolveReportTemplate(req.params.type);
    res.json({
      reportKey: req.params.type,
      reportTitle: def.title,
      category: def.category || 'general',
      template,
    });
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) console.error(e);
    res.status(status).json({ message: e.message });
  }
});

router.get('/:type/export', async (req, res) => {
  try {
    if (!(await canRunReportAsync(req, req.params.type))) {
      return res.status(403).json({ message: 'ไม่มีสิทธิ์ export รายงานนี้' });
    }
    const config = await getReportCatalogConfig();
    if (config.visibility[req.params.type] === false && !isUserAdmin(req.user)) {
      return res.status(403).json({ message: 'รายงานนี้ถูกปิดการแสดงผลโดยผู้ดูแลระบบ' });
    }
    const data = await runReport(req.params.type, ['daily-invoice','net-sales-detail','cn-returns','ar-receipt-history','cq-cheque-register','sales-performance','unbilled-103-by-trip','product-profit-analysis','remain-delivery-as-of','rule-incidents'].includes(req.params.type)?{...req.query,exportAll:'true'}:req.query,{scopes:req.reportScopes,user:req.user});
    if (!data) return res.status(404).json({ message: 'ไม่พบรายงาน' });
    data.isoStamp = resolveIsoStamp(req.params.type, config);

    const template = await resolveReportTemplate(req.params.type);
    const header = template.header || {};

    // 1. หัวกระดาษบริษัทตาม Header Master มาตรฐาน (เคารพค่าจริง ไม่ fallback ทับค่าว่าง)
    const companyTitle = header.companyNameTh != null ? header.companyNameTh : 'บริษัท เวิลด์ เฟอท จำกัด';
    const subLineParts = [];
    if (header.companyNameEn) subLineParts.push(header.companyNameEn);
    if (header.branchNameTh) subLineParts.push(`สาขา: ${header.branchNameTh}${header.branchCode ? ` (${header.branchCode})` : ''}`);
    if (header.taxId) subLineParts.push(`เลขประจำตัวผู้เสียภาษี: ${header.taxId}`);
    
    const contactParts = [];
    if (header.addressTh) contactParts.push(`ที่อยู่: ${header.addressTh}`);
    if (header.tel) contactParts.push(`โทร: ${header.tel}`);
    if (header.fax) contactParts.push(`แฟกซ์: ${header.fax}`);

    const isPartial = Boolean(data.meta?.isPartialScope || data.meta?.isTruncated);
    const titleSuffix = isPartial ? ' [ข้อมูลบางส่วน - Partial Export]' : '';

    const headerRows = [
      [companyTitle],
      [subLineParts.join('  |  ')],
      [contactParts.join('  |  ')],
      [`รายงาน: ${data.title}${titleSuffix}  |  พิมพ์เมื่อ: ${formatThaiBeDate(new Date(), true)}  |  ระบบอ้างอิง: WINSpeed ERP · แม่แบบ: ${template.templateCode} (v${template.version})`],
    ];
    for (const note of data.meta?.notes || []) headerRows.push([note]);

    if (data.meta?.missingPlanDetailsCount) {
      headerRows.push([`⚠️ ข้อมูลไม่ครบ: แผนเดิม ${data.meta.missingPlanDetailsCount} แผนยังไม่มีรายละเอียดประมาณการ ไม่ได้ถือเป็นศูนย์ กรุณาตรวจรายละเอียดก่อนใช้ยอดรวม`]);
    } else if (isPartial) {
      const vCount = data.meta?.voucherCount ?? data.rows.length;
      const vTotal = data.meta?.totalMatchingVouchers ?? 'หลาย';
      const pageInfo = (data.meta?.totalPages && data.meta.totalPages > 1)
        ? ` เฉพาะหน้า ${data.meta.page}/${data.meta.totalPages} (ใช้ scope=all หรือ exportAll=true เพื่อส่งออกข้อมูลทั้งหมด)`
        : '';
      headerRows.push([
        `⚠️ คำเตือน (Warning): การส่งออกนี้เป็นข้อมูลบางส่วน (Partial Export)${pageInfo} ถูกจำกัดที่ ${vCount} ใบสำคัญ จากทั้งหมด ${vTotal} ใบสำคัญ`
      ]);
    }

    if (data.meta?.missingDetailCount > 0) {
      headerRows.push([
        `⚠️ ข้อสังเกต (Notice): ตรวจพบเอกสาร ${data.meta.missingDetailCount} ใบที่ไม่มีบรรทัด${['daily-invoice','net-sales-detail','cn-returns'].includes(req.params.type)?'สินค้า (SOInvDT)':'บัญชี (GLDT)'} กรุณาตรวจต้นทางก่อนใช้รายงาน`
      ]);
    }
    if(data.meta?.costBasis)headerRows.push(['กำไร = ยอดสุทธิหลังส่วนลด − ต้นทุนตัดสต็อก ICCostDetail.PayAmnt']);
    if(data.meta?.costPendingCount)headerRows.push([`⚠️ ต้นทุนยังไม่ครบ ${data.meta.costPendingCount} บรรทัด เว้นต้นทุนและกำไรเป็นค่าว่างและไม่รวมยอดสองช่องนี้`]);
    let budgetSummaryStartIdx = null;
    const fmtMetaVal = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '').trim()) ? (formatThaiBeDate(v, false) || String(v)) : v);
    if(data.meta?.filters)headerRows.push([Object.entries(data.meta.filters).filter(([,v])=>v).map(([k,v])=>`${k}: ${fmtMetaVal(v)}`).join(' | ')]);
    if (Array.isArray(data.meta?.selectedGoodGroupNames) && data.meta.selectedGoodGroupNames.length > 0) {
      headerRows.push([`กลุ่มสินค้า: ${data.meta.selectedGoodGroupNames.join(', ')}`]);
    }
    if (data.meta?.salespersonName) headerRows.push([`พนักงานขาย: ${data.meta.salespersonName}`]);
    if(data.meta?.periodFrom)headerRows.push([`${fmtMetaVal(data.meta.periodFrom)} - ${fmtMetaVal(data.meta.periodTo)} | ประมาณการตามแผน ไม่ใช่ค่าใช้จ่ายจริง`]);
    let budgetSummaryTotIdx = null;
    if(data.meta?.budgetSummary?.length){
      headerRows.push(['ภาค / หน่วยงาน','วงเงินจัดสรร (บาท)','ประมาณการ (บาท)','วงเงินเหลือ (บาท)']);
      budgetSummaryStartIdx = headerRows.length;
      for(const b of data.meta.budgetSummary)headerRows.push([b.region,Number(b.allocatedAmount),Number(b.estimatedAmount),Math.round((b.allocatedAmount-b.estimatedAmount)*100)/100]);
      const sumAlloc = Math.round(data.meta.budgetSummary.reduce((s, b) => s + Number(b.allocatedAmount || 0), 0) * 100) / 100;
      const sumEst = Math.round(data.meta.budgetSummary.reduce((s, b) => s + Number(b.estimatedAmount || 0), 0) * 100) / 100;
      const sumRem = Math.round((sumAlloc - sumEst) * 100) / 100;
      budgetSummaryTotIdx = headerRows.length;
      headerRows.push(['รวมงบประมาณ', sumAlloc, sumEst, sumRem]);
    }
    if(data.meta?.signatures){const s=data.meta.signatures;headerRows.push([`ผู้จัดทำ: ${s.prepared||'-'}`,`ผู้ตรวจสอบ: ${s.reviewed||'-'}`,`ผู้อนุมัติ: ${s.approved||'-'}`]);}
    if (data.isoStamp) headerRows.push([`${data.isoStamp.code} Rev.${data.isoStamp.revision} ${formatThaiBeDate(data.isoStamp.effectiveDate, false) || ''}`.trim()]);
    headerRows.push([]); // บรรทัดว่างคั่นหัวกระดาษกับตาราง

    const hideSalesColInExport = Boolean(data.meta?.salespersonName)
      && data.type !== 'sales-performance'
      && data.columns.length > 1
      && data.columns[0]?.key !== 'SalesName';
    const exportCols = hideSalesColInExport
      ? data.columns.filter(c => c.key !== 'SalesName')
      : data.columns;

    // 2. หัวตารางภาษาไทย
    const aoa = [...headerRows, exportCols.map(c => c.label)];
    const dataStartRowIdx = aoa.length;

    // 3. ข้อมูลแถว แปลงให้ตรงกับ Column Contract
    for (const row of data.rows) {
      const rowArr = exportCols.map(c => {
        const val = row[c.key];
        if (val === null || val === undefined) return '';
        if (c.type === 'date') return formatThaiBeDate(val, false) || String(val);
        if (c.type === 'datetime') return formatThaiBeDate(val, true) || String(val);
        if (c.key === 'EffectiveMonth') return formatThaiBeYearMonth(val) || String(val);
        if (c.type === 'identifier' || c.type === 'text') return String(val);
        if (c.type === 'integer' || c.type === 'money' || c.type === 'quantity' || c.type === 'percent') {
          const n = Number(val);
          return Number.isNaN(n) ? String(val) : n;
        }
        return String(val);
      });
      aoa.push(rowArr);
    }

    // 4. แถวสรุปผลรวม (Total Row) เฉพาะคอลัมน์ที่มี aggregation: 'sum' (ไม่รวม ID หรือรหัส)
    const hasSumAgg = exportCols.some(c => c.aggregation === 'sum');
    let totalRowIdx = null;
    if (hasSumAgg && data.rows.length > 0) {
      totalRowIdx = aoa.length;
      const totalRow = exportCols.map((c, colIdx) => {
        if (colIdx === 0) return 'รวมทั้งสิ้น (Total)';
        if (c.aggregation === 'sum') {
          const sum = data.rows.reduce((acc, r) => {
            const n = Number(r[c.key]);
            return acc + (Number.isNaN(n) ? 0 : n);
          }, 0);
          return c.precision != null ? Number(sum.toFixed(c.precision)) : sum;
        }
        return '';
      });
      aoa.push(totalRow);
    }

    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws['!cols'] = exportCols.map(c => ({
      wch: c.type === 'text' ? 28 : c.type === 'datetime' ? 18 : c.type === 'date' ? 14 : c.type === 'identifier' ? 18 : 16,
    }));

    // บังคับ cell type 's' สำหรับ identifier เพื่อรักษา leading zeros เสมอในทุกโปรแกรม spreadsheet
    exportCols.forEach((c, colIdx) => {
      if (c.type === 'identifier') {
        for (let rowIdx = dataStartRowIdx; rowIdx < dataStartRowIdx + data.rows.length; rowIdx++) {
          const cellRef = XLSX.utils.encode_cell({ r: rowIdx, c: colIdx });
          if (ws[cellRef] && ws[cellRef].v !== undefined) {
            ws[cellRef].t = 's';
            ws[cellRef].v = String(ws[cellRef].v);
          }
        }
      }
    });

    if (budgetSummaryStartIdx != null && data.meta?.budgetSummary?.length) {
      const { setFormula, setNumberFormat } = require('../services/excel-formula-utils');
      data.meta.budgetSummary.forEach((b, idx) => {
        const r = budgetSummaryStartIdx + idx;
        const rem = Math.round((Number(b.allocatedAmount) - Number(b.estimatedAmount)) * 100) / 100;
        setNumberFormat(ws, r, 1, '#,##0.00');
        setNumberFormat(ws, r, 2, '#,##0.00');
        setFormula(ws, r, 3, `B${r + 1}-C${r + 1}`, rem, '#,##0.00');
      });
      if (budgetSummaryTotIdx != null) {
        const first1 = budgetSummaryStartIdx + 1;
        const last1 = budgetSummaryTotIdx;
        const sumAlloc = Math.round(data.meta.budgetSummary.reduce((s, b) => s + Number(b.allocatedAmount || 0), 0) * 100) / 100;
        const sumEst = Math.round(data.meta.budgetSummary.reduce((s, b) => s + Number(b.estimatedAmount || 0), 0) * 100) / 100;
        setFormula(ws, budgetSummaryTotIdx, 1, `SUM(B${first1}:B${last1})`, sumAlloc, '#,##0.00');
        setFormula(ws, budgetSummaryTotIdx, 2, `SUM(C${first1}:C${last1})`, sumEst, '#,##0.00');
        setFormula(ws, budgetSummaryTotIdx, 3, `B${budgetSummaryTotIdx + 1}-C${budgetSummaryTotIdx + 1}`, Math.round((sumAlloc - sumEst) * 100) / 100, '#,##0.00');
      }
    }
    require('../services/report-excel-formulas').applyReportFormulas(ws, { ...data, columns: exportCols }, dataStartRowIdx, totalRowIdx);

    const format = String(req.query.format || 'xlsx').toLowerCase();
    const dateStr = formatThaiBeDate(bangkokDateIso(0), false).replace(/\//g, '-') || bangkokDateIso(0);

    if (format === 'csv') {
      const csvContent = XLSX.utils.sheet_to_csv(ws);
      const bomCsv = '\uFEFF' + csvContent;
      const fname = `${data.type}_${dateStr}.csv`;
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
      return res.send(Buffer.from(bomCsv, 'utf8'));
    }

    const wb = (req.params.type === 'pricelist_sheet' || req.params.type === 'costlist_sheet')
      ? buildSheetWorkbook({ reportData: data })
      : req.params.type === 'sales-performance'
        ? buildUnifiedSalesExcelWorkbook(data, header)
        : req.params.type === 'rule-incidents'
          ? incidentExecutiveReport.buildIncidentExecutiveWorkbook(data, header, data.isoStamp)
          : req.params.type === 'product-profit-analysis'
          ? buildProfitAnalysisWorkbook(data, header)
          : data.type.startsWith('budget-') ? require('../services/promotion-budget-workbook').workbook(data)
          : (() => {
              const book = XLSX.utils.book_new();
              XLSX.utils.book_append_sheet(book, ws, 'Report');
              return book;
            })();
    if (data.isoStamp && (data.type === 'pricelist_sheet' || data.type === 'costlist_sheet')) {
      const { formatIsoFormCode } = require('../services/iso-stamp-format');
      const isoLine = formatIsoFormCode(data.isoStamp);
      if (isoLine) {
        for (const name of wb.SheetNames) XLSX.utils.sheet_add_aoa(wb.Sheets[name], [[isoLine]], { origin: -1 });
      }
    }
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    const fname = `${data.type}_${dateStr}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
    res.send(buf);
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500 && status !== 503) console.error(e);
    res.status(status).json({ message: e.message, code: e.code || 'REPORT_ERROR' });
  }
});

async function runArAgingReport(params = {}, options = {}) {
  const queryFn = options.queryFn || wfQuery;
  const salesFilter = String(params?.sales || params?.empCode || params?.salesperson || '').trim();
  const r = await queryFn(REPORTS['ar-aging-summary'].sql, {
    salesFilter: { type: sql.NVarChar(100), value: salesFilter },
  });
  const rows = r.recordset || [];
  let salespersonName = resolveSalespersonName(salesFilter, params?.salesName, rows);
  if (salesFilter && !salespersonName && rows.length === 0 && !options.queryFn) {
    try {
      const lookup = await queryFn(
        `SELECT TOP 1 COALESCE(u.DisplayName, e.EmpName) AS Name
         FROM dbo.EMEmp e WITH (NOLOCK)
         LEFT JOIN wf.AppUser u WITH (NOLOCK) ON u.EmpId = CONVERT(varchar(20), e.EmpID)
         WHERE RTRIM(ISNULL(e.EmpCode, N'')) = @salesFilter
            OR CONVERT(NVARCHAR(50), e.EmpID) = @salesFilter
            OR CONVERT(NVARCHAR(50), u.Id) = @salesFilter
            OR COALESCE(u.DisplayName, e.EmpName, N'') = @salesFilter`,
        { salesFilter: { type: sql.NVarChar(100), value: salesFilter } }
      );
      salespersonName = String(lookup.recordset?.[0]?.Name || '').trim();
    } catch { /* fallback cleanly when lookup fails */ }
  }
  return {
    rows,
    meta: {
      ...(salesFilter ? { filters: { sales: salespersonName || salesFilter } } : {}),
      ...(salespersonName ? { salespersonName } : {}),
    },
  };
}

async function runUnbilled103ByTripReport(params = {}, options = {}) {
  const queryFn = options.queryFn || wfQuery;
  const readGlobalDataWindowFn =
    options.readGlobalDataWindow || require('../services/global-data-window-store').readGlobalDataWindow;
  const { businessDate } = await readGlobalDataWindowFn();

  const scope = require('../services/report-organization-scope').predicate(
    options.scopes,
    { userCol: 'ext.SalesUserId', empCol: 'hd.EmpID' },
    'unbilled103Org',
  );

  const today = new Date();
  const defaultFrom = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 60);
  const from = parseDateParam(params.from, defaultFrom);
  const to = parseDateParam(params.to, today);
  const ymd = d =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const fromStr = ymd(from);
  const toStr = ymd(to);

  const limit = Math.min(Math.max(parseInt(params.limit, 10) || 10000, 1), 10000);
  const salesFilter = String(params?.sales || params?.empCode || params?.salesperson || '').trim();
  const custFilter = String(params?.custCode || '').trim();
  const tripFilter = String(params?.trip || '').trim();

  const sqlText = `
    SELECT TOP (@limit)
      CASE
        WHEN st.TripCode IS NOT NULL AND LTRIM(RTRIM(st.TripCode)) <> N''
          THEN N'Sale Trip: ' + LTRIM(RTRIM(st.TripCode))
        WHEN NULLIF(LTRIM(RTRIM(ISNULL(hd.TransRegistration, N''))), N'') IS NOT NULL
          THEN N'ทะเบียนรถ: ' + LTRIM(RTRIM(hd.TransRegistration))
        ELSE N'ใบสั่งจอง: ' + LTRIM(RTRIM(ISNULL(hd.DocuNo, N'-')))
      END AS TripGroup,
      hd.DocuNo,
      NULLIF(LTRIM(RTRIM(ISNULL(hd.AppvDocuNo, N''))), N'') AS AppvDocuNo,
      CONVERT(VARCHAR(10), hd.DocuDate, 120) AS DocuDate,
      COALESCE(NULLIF(LTRIM(RTRIM(c.CustName)), N''), NULLIF(LTRIM(RTRIM(hd.CustName)), N''), N'ไม่ระบุ') AS CustName,
      COALESCE(NULLIF(LTRIM(RTRIM(u.DisplayName)), N''), NULLIF(LTRIM(RTRIM(emp.EmpName)), N''), N'ไม่ระบุ') AS SalesName,
      COALESCE(NULLIF(LTRIM(RTRIM(hd.TransRegistration)), N''), NULLIF(LTRIM(RTRIM(st.TransRegistration)), N''), N'-') AS TruckPlate,
      dt.GoodName,
      CAST(ISNULL(dt.GoodQty2, 0) AS DECIMAL(18,3)) AS QtyTon,
      CAST(ISNULL(dt.GoodPrice2, 0) AS DECIMAL(18,2)) AS PricePerTon,
      CAST(ISNULL(dt.GoodQty2, 0) * ISNULL(dt.GoodPrice2, 0) AS DECIMAL(18,2)) AS Amount,
      CASE
        WHEN ISNULL(hd.OnHold, 'N') = 'Y' THEN N'พักใบ'
        WHEN NULLIF(LTRIM(RTRIM(ISNULL(hd.AppvDocuNo, N''))), N'') IS NOT NULL OR hd.AppvFlag = 'Y' THEN N'อนุมัติแล้ว'
        ELSE N'รอออกใบสั่งขาย'
      END AS Status
    FROM dbo.SOHD hd WITH (NOLOCK)
    JOIN dbo.SODT dt WITH (NOLOCK) ON dt.SOID = hd.SOID
    LEFT JOIN wf.SalesOrderExt ext WITH (NOLOCK) ON CONVERT(VARCHAR(50), ext.SOID) = CONVERT(VARCHAR(50), hd.SOID)
    LEFT JOIN wf.SalesTrip st WITH (NOLOCK) ON st.TripId = ext.TripId AND ISNULL(st.Status, '') NOT IN ('DELETED', 'CANCELLED')
    LEFT JOIN dbo.EMCust c WITH (NOLOCK) ON c.CustID = hd.CustID
    LEFT JOIN wf.AppUser u WITH (NOLOCK) ON u.Id = ext.SalesUserId
    LEFT JOIN dbo.EMEmp emp WITH (NOLOCK) ON emp.EmpID = hd.EmpID
    WHERE hd.DocuType = 103
      AND ISNULL(hd.DocuStatus, 'N') <> 'C'
      AND ISNULL(ext.IsDeleted, 0) = 0
      AND hd.DocuDate >= @globalStartDate
      AND hd.DocuDate >= CONVERT(datetime, @from, 120)
      AND hd.DocuDate < DATEADD(day, 1, CONVERT(datetime, @to, 120))
      AND (${scope.sql})
      AND NOT EXISTS (
        SELECT 1
        FROM dbo.SODT d104 WITH (NOLOCK)
        JOIN dbo.SOHD h104 WITH (NOLOCK) ON h104.SOID = d104.SOID
        WHERE h104.DocuType = 104
          AND ISNULL(h104.DocuStatus, 'N') <> 'C'
          AND d104.RefSOID = hd.SOID
      )
      AND (
        @salesFilter = N''
        OR RTRIM(ISNULL(emp.EmpCode, N'')) = @salesFilter
        OR CONVERT(NVARCHAR(50), emp.EmpID) = @salesFilter
        OR CONVERT(NVARCHAR(50), ext.SalesUserId) = @salesFilter
        OR COALESCE(u.DisplayName, emp.EmpName, N'') LIKE N'%' + @salesFilter + N'%'
      )
      AND (
        @custFilter = N''
        OR RTRIM(ISNULL(c.CustCode, N'')) = @custFilter
        OR COALESCE(c.CustName, hd.CustName, N'') LIKE N'%' + @custFilter + N'%'
      )
      AND (
        @tripFilter = N''
        OR ISNULL(st.TripCode, N'') LIKE N'%' + @tripFilter + N'%'
      )
    ORDER BY
      CASE
        WHEN st.TripCode IS NOT NULL AND LTRIM(RTRIM(st.TripCode)) <> N'' THEN 0
        WHEN NULLIF(LTRIM(RTRIM(ISNULL(hd.TransRegistration, N''))), N'') IS NOT NULL THEN 1
        ELSE 2
      END,
      CASE WHEN st.TripCode IS NOT NULL AND LTRIM(RTRIM(st.TripCode)) <> N'' THEN LTRIM(RTRIM(st.TripCode)) ELSE N'' END DESC,
      CASE WHEN st.TripCode IS NULL OR LTRIM(RTRIM(st.TripCode)) = N'' THEN COALESCE(NULLIF(LTRIM(RTRIM(hd.TransRegistration)), N''), N'') ELSE N'' END ASC,
      hd.DocuNo ASC,
      dt.ListNo ASC
  `;

  const res = await queryFn(sqlText, {
    ...scope.inputs,
    limit: { type: sql.Int, value: limit },
    globalStartDate: { type: sql.Date, value: businessDate },
    from: { type: sql.VarChar(10), value: fromStr },
    to: { type: sql.VarChar(10), value: toStr },
    salesFilter: { type: sql.NVarChar(100), value: salesFilter },
    custFilter: { type: sql.NVarChar(100), value: custFilter },
    tripFilter: { type: sql.NVarChar(100), value: tripFilter },
  });
  const rows = res.recordset || [];

  let salespersonName = resolveSalespersonName(salesFilter, params?.salesName, rows);
  if (salesFilter && !salespersonName && rows.length === 0 && !options.queryFn) {
    try {
      const lookup = await queryFn(
        `SELECT TOP 1 COALESCE(u.DisplayName, e.EmpName) AS Name
         FROM dbo.EMEmp e WITH (NOLOCK)
         LEFT JOIN wf.AppUser u WITH (NOLOCK) ON u.EmpId = CONVERT(varchar(20), e.EmpID)
         WHERE RTRIM(ISNULL(e.EmpCode, N'')) = @salesFilter
            OR CONVERT(NVARCHAR(50), e.EmpID) = @salesFilter
            OR CONVERT(NVARCHAR(50), u.Id) = @salesFilter
            OR COALESCE(u.DisplayName, e.EmpName, N'') = @salesFilter`,
        { salesFilter: { type: sql.NVarChar(100), value: salesFilter } },
      );
      salespersonName = String(lookup.recordset?.[0]?.Name || '').trim();
    } catch { /* fallback cleanly when lookup fails */ }
  }

  return {
    rows,
    meta: {
      groupBy: ['TripGroup'],
      dateBasis: 'DOCUMENT_DATE',
      filters: {
        from: fromStr,
        to: toStr,
        ...(salesFilter ? { sales: salespersonName || salesFilter } : {}),
        ...(custFilter ? { custCode: custFilter } : {}),
        ...(tripFilter ? { trip: tripFilter } : {}),
      },
      ...(salespersonName ? { salespersonName } : {}),
      isTruncated: rows.length >= limit,
      notes: ['แสดงเฉพาะใบสั่งจองที่ยังไม่ถูกยกเลิกและยังไม่ออกใบสั่งขาย (จัดกลุ่มตาม Sale Trip หรือทะเบียนรถและเลขที่ใบสั่งจอง)'],
    },
  };
}

async function runRemainDeliveryAsOfReport(params = {}, options = {}) {
  const queryFn = options.queryFn || wfQuery;
  const scope = require('../services/report-organization-scope').predicate(
    options.scopes,
    { userCol: 'ext.SalesUserId', empCol: 'hd.EmpID' },
    'remainDeliveryOrg',
  );

  const rawAsOf = String(params?.asOfDate || params?.to || '').trim();
  const parsedAsOf = /^\d{4}-\d{2}-\d{2}$/.test(rawAsOf) && !Number.isNaN(Date.parse(rawAsOf))
    ? rawAsOf
    : bangkokDateIso();

  const limit = Math.min(Math.max(parseInt(params.limit, 10) || 10000, 1), 10000);
  const custFilter = String(params?.custCode || params?.cust || '').trim();
  const goodFilter = String(params?.goodCode || params?.good || '').trim();
  const salesFilter = String(params?.sales || params?.empCode || params?.salesperson || '').trim();
  const docNoFilter = String(params?.docNo || '').trim();

  const isAsOfCurrentOrFuture = parsedAsOf >= bangkokDateIso();
  const scopeIsAll = options.scopes === undefined
    || (Array.isArray(options.scopes) && options.scopes.length > 0 && options.scopes.every(s => Boolean(s?.all)));

  const cteSql = isAsOfCurrentOrFuture
    ? `
    WITH OpenCoupons AS (
      SELECT
        cp.CouponID,
        cp.DocuID,
        cp.SONo,
        cp.GoodID,
        cp.GoodPrice,
        cp.GoodQty,
        hd.DocuDate,
        hd.CustID,
        hd.EmpID,
        ext.SalesUserId
      FROM dbo.WFCoupon cp WITH (NOLOCK)
      JOIN dbo.SOHD hd WITH (NOLOCK) ON hd.SOID = cp.DocuID
      LEFT JOIN wf.SalesOrderExt ext WITH (NOLOCK) ON ext.SOID = CONVERT(VARCHAR(50), hd.SOID)
      WHERE ISNULL(cp.RemaQty, 0) > 0
        AND ISNULL(hd.DocuStatus, 'N') <> 'C'
        AND hd.DocuDate < DATEADD(day, 1, CONVERT(datetime, @asOfDate, 120))
        AND (${scope.sql})
    ),
    CpAgg AS (
      SELECT
        oc.DocuID AS SOID,
        RTRIM(oc.SONo) AS DocuNo,
        oc.DocuDate,
        oc.CustID,
        oc.EmpID,
        MAX(oc.SalesUserId) AS SalesUserId,
        oc.GoodID,
        CAST(oc.GoodPrice AS DECIMAL(18,2)) AS PricePerTon,
        SUM(CAST(oc.GoodQty AS DECIMAL(18,3))) AS OrderQty
      FROM OpenCoupons oc
      GROUP BY oc.DocuID, RTRIM(oc.SONo), oc.DocuDate, oc.CustID, oc.EmpID, oc.GoodID, CAST(oc.GoodPrice AS DECIMAL(18,2))
    ),
    RedAgg AS (
      SELECT
        cp.DocuID AS SOID,
        cp.GoodID,
        CAST(cp.GoodPrice AS DECIMAL(18,2)) AS PricePerTon,
        SUM(CAST(dt.GoodQty AS DECIMAL(18,3))) AS ShippedQty
      FROM dbo.WFRedemtionDT dt WITH (NOLOCK)
      JOIN dbo.WFRedemtionHD hd WITH (NOLOCK) ON hd.RedemtionID = dt.RedemtionID
      JOIN dbo.WFCoupon cp WITH (NOLOCK) ON cp.CouponID = dt.CouponID
      WHERE cp.CouponID IN (SELECT CouponID FROM OpenCoupons)
        AND ISNULL(hd.DocuStatus, 'N') <> 'C'
        AND hd.DocuDate < DATEADD(day, 1, CONVERT(datetime, @asOfDate, 120))
      GROUP BY cp.DocuID, cp.GoodID, CAST(cp.GoodPrice AS DECIMAL(18,2))
    ),
    CrAgg AS (
      SELECT
        cp.DocuID AS SOID,
        cp.GoodID,
        CAST(cp.GoodPrice AS DECIMAL(18,2)) AS PricePerTon,
        SUM(CAST(cr.GoodQty AS DECIMAL(18,3))) AS ReturnedQty
      FROM dbo.WFCrCoupon cr WITH (NOLOCK)
      JOIN dbo.SOInvHD inv WITH (NOLOCK) ON inv.SOInvID = cr.DocuID
      JOIN dbo.WFCoupon cp WITH (NOLOCK) ON cp.CouponID = cr.CouponID
      WHERE cp.CouponID IN (SELECT CouponID FROM OpenCoupons)
        AND inv.Docutype = 109
        AND ISNULL(inv.DocuStatus, 'N') <> 'C'
        AND inv.DocuDate < DATEADD(day, 1, CONVERT(datetime, @asOfDate, 120))
      GROUP BY cp.DocuID, cp.GoodID, CAST(cp.GoodPrice AS DECIMAL(18,2))
    ),
    ClAgg AS (
      SELECT
        cp.DocuID AS SOID,
        cp.GoodID,
        CAST(cp.GoodPrice AS DECIMAL(18,2)) AS PricePerTon,
        SUM(CAST(dt.ClearQty AS DECIMAL(18,3))) AS ClearedQty
      FROM dbo.WFClearCouponDT dt WITH (NOLOCK)
      JOIN dbo.WFClearCouponHD hd WITH (NOLOCK) ON hd.DocuID = dt.DocuID
      JOIN dbo.WFCoupon cp WITH (NOLOCK) ON cp.CouponID = dt.CouponID
      WHERE cp.CouponID IN (SELECT CouponID FROM OpenCoupons)
        AND ISNULL(hd.DocuStatus, 'N') <> 'C'
        AND hd.DocuDate < DATEADD(day, 1, CONVERT(datetime, @asOfDate, 120))
      GROUP BY cp.DocuID, cp.GoodID, CAST(cp.GoodPrice AS DECIMAL(18,2))
    )`
    : `
    WITH CpAgg AS (
      SELECT
        cp.DocuID AS SOID,
        RTRIM(cp.SONo) AS DocuNo,
        hd.DocuDate,
        hd.CustID,
        hd.EmpID,
        MAX(ext.SalesUserId) AS SalesUserId,
        cp.GoodID,
        CAST(cp.GoodPrice AS DECIMAL(18,2)) AS PricePerTon,
        SUM(CAST(cp.GoodQty AS DECIMAL(18,3))) AS OrderQty
      FROM dbo.WFCoupon cp WITH (NOLOCK)
      JOIN dbo.SOHD hd WITH (NOLOCK) ON hd.SOID = cp.DocuID
      LEFT JOIN wf.SalesOrderExt ext WITH (NOLOCK) ON ext.SOID = CONVERT(VARCHAR(50), hd.SOID)
      WHERE ISNULL(hd.DocuStatus, 'N') <> 'C'
        AND hd.DocuDate < DATEADD(day, 1, CONVERT(datetime, @asOfDate, 120))
        AND (${scope.sql})
      GROUP BY cp.DocuID, RTRIM(cp.SONo), hd.DocuDate, hd.CustID, hd.EmpID, cp.GoodID, CAST(cp.GoodPrice AS DECIMAL(18,2))
    ),
    RedAgg AS (
      SELECT
        cp.DocuID AS SOID,
        cp.GoodID,
        CAST(cp.GoodPrice AS DECIMAL(18,2)) AS PricePerTon,
        SUM(CAST(dt.GoodQty AS DECIMAL(18,3))) AS ShippedQty
      FROM dbo.WFRedemtionDT dt WITH (NOLOCK)
      JOIN dbo.WFRedemtionHD hd WITH (NOLOCK) ON hd.RedemtionID = dt.RedemtionID
      JOIN dbo.WFCoupon cp WITH (NOLOCK) ON cp.CouponID = dt.CouponID
      WHERE ISNULL(hd.DocuStatus, 'N') <> 'C'
        AND hd.DocuDate < DATEADD(day, 1, CONVERT(datetime, @asOfDate, 120))${scopeIsAll ? '' : '\n        AND cp.DocuID IN (SELECT SOID FROM CpAgg)'}
      GROUP BY cp.DocuID, cp.GoodID, CAST(cp.GoodPrice AS DECIMAL(18,2))
    ),
    CrAgg AS (
      SELECT
        cp.DocuID AS SOID,
        cp.GoodID,
        CAST(cp.GoodPrice AS DECIMAL(18,2)) AS PricePerTon,
        SUM(CAST(cr.GoodQty AS DECIMAL(18,3))) AS ReturnedQty
      FROM dbo.WFCrCoupon cr WITH (NOLOCK)
      JOIN dbo.SOInvHD inv WITH (NOLOCK) ON inv.SOInvID = cr.DocuID
      JOIN dbo.WFCoupon cp WITH (NOLOCK) ON cp.CouponID = cr.CouponID
      WHERE inv.Docutype = 109
        AND ISNULL(inv.DocuStatus, 'N') <> 'C'
        AND inv.DocuDate < DATEADD(day, 1, CONVERT(datetime, @asOfDate, 120))${scopeIsAll ? '' : '\n        AND cp.DocuID IN (SELECT SOID FROM CpAgg)'}
      GROUP BY cp.DocuID, cp.GoodID, CAST(cp.GoodPrice AS DECIMAL(18,2))
    ),
    ClAgg AS (
      SELECT
        cp.DocuID AS SOID,
        cp.GoodID,
        CAST(cp.GoodPrice AS DECIMAL(18,2)) AS PricePerTon,
        SUM(CAST(dt.ClearQty AS DECIMAL(18,3))) AS ClearedQty
      FROM dbo.WFClearCouponDT dt WITH (NOLOCK)
      JOIN dbo.WFClearCouponHD hd WITH (NOLOCK) ON hd.DocuID = dt.DocuID
      JOIN dbo.WFCoupon cp WITH (NOLOCK) ON cp.CouponID = dt.CouponID
      WHERE ISNULL(hd.DocuStatus, 'N') <> 'C'
        AND hd.DocuDate < DATEADD(day, 1, CONVERT(datetime, @asOfDate, 120))${scopeIsAll ? '' : '\n        AND cp.DocuID IN (SELECT SOID FROM CpAgg)'}
      GROUP BY cp.DocuID, cp.GoodID, CAST(cp.GoodPrice AS DECIMAL(18,2))
    )`;

  const sqlText = `${cteSql}
    SELECT TOP (@limit)
      c.DocuNo,
      CONVERT(VARCHAR(10), c.DocuDate, 120) AS DocuDate,
      COALESCE(NULLIF(LTRIM(RTRIM(cu.CustName)), N''), N'ไม่ระบุ') AS CustName,
      COALESCE(NULLIF(LTRIM(RTRIM(g.GoodName1)), N''), N'ไม่ระบุ') AS GoodName,
      COALESCE(NULLIF(LTRIM(RTRIM(u.DisplayName)), N''), NULLIF(LTRIM(RTRIM(e.EmpName)), N''), N'ไม่ระบุ') AS SalesName,
      c.OrderQty,
      c.PricePerTon,
      CAST(ROUND(c.OrderQty * c.PricePerTon, 2) AS DECIMAL(18,2)) AS OrderAmount,
      ISNULL(r.ShippedQty, CAST(0 AS DECIMAL(18,3))) AS ShippedQty,
      CAST(ISNULL(cr.ReturnedQty, 0) + ISNULL(cl.ClearedQty, 0) AS DECIMAL(18,3)) AS ReturnedQty,
      CAST(c.OrderQty - ISNULL(r.ShippedQty, 0) - ISNULL(cr.ReturnedQty, 0) - ISNULL(cl.ClearedQty, 0) AS DECIMAL(18,3)) AS RemainQty,
      CAST(ROUND((c.OrderQty - ISNULL(r.ShippedQty, 0) - ISNULL(cr.ReturnedQty, 0) - ISNULL(cl.ClearedQty, 0)) * c.PricePerTon, 2) AS DECIMAL(18,2)) AS RemainAmount
    FROM CpAgg c
    LEFT JOIN RedAgg r ON r.SOID = c.SOID AND r.GoodID = c.GoodID AND r.PricePerTon = c.PricePerTon
    LEFT JOIN CrAgg cr ON cr.SOID = c.SOID AND cr.GoodID = c.GoodID AND cr.PricePerTon = c.PricePerTon
    LEFT JOIN ClAgg cl ON cl.SOID = c.SOID AND cl.GoodID = c.GoodID AND cl.PricePerTon = c.PricePerTon
    LEFT JOIN dbo.EMCust cu WITH (NOLOCK) ON cu.CustID = c.CustID
    LEFT JOIN dbo.EMGood g WITH (NOLOCK) ON g.GoodID = c.GoodID
    LEFT JOIN wf.AppUser u WITH (NOLOCK) ON u.Id = c.SalesUserId
    LEFT JOIN dbo.EMEmp e WITH (NOLOCK) ON e.EmpID = c.EmpID
    WHERE (c.OrderQty - ISNULL(r.ShippedQty, 0) - ISNULL(cr.ReturnedQty, 0) - ISNULL(cl.ClearedQty, 0)) > 0
      AND (
        @custFilter = N''
        OR RTRIM(ISNULL(cu.CustCode, N'')) = @custFilter
        OR COALESCE(cu.CustName, N'') LIKE N'%' + @custFilter + N'%'
      )
      AND (
        @goodFilter = N''
        OR RTRIM(ISNULL(g.GoodCode, N'')) = @goodFilter
        OR COALESCE(g.GoodName1, N'') LIKE N'%' + @goodFilter + N'%'
      )
      AND (
        @salesFilter = N''
        OR RTRIM(ISNULL(e.EmpCode, N'')) = @salesFilter
        OR CONVERT(NVARCHAR(50), e.EmpID) = @salesFilter
        OR CONVERT(NVARCHAR(50), c.SalesUserId) = @salesFilter
        OR COALESCE(u.DisplayName, e.EmpName, N'') LIKE N'%' + @salesFilter + N'%'
      )
      AND (
        @docNoFilter = N''
        OR c.DocuNo LIKE N'%' + @docNoFilter + N'%'
      )
    ORDER BY c.DocuDate ASC, c.DocuNo ASC, g.GoodName1 ASC
  `;

  const res = await queryFn(sqlText, {
    ...scope.inputs,
    limit: { type: sql.Int, value: limit },
    asOfDate: { type: sql.VarChar(10), value: parsedAsOf },
    custFilter: { type: sql.NVarChar(100), value: custFilter },
    goodFilter: { type: sql.NVarChar(100), value: goodFilter },
    salesFilter: { type: sql.NVarChar(100), value: salesFilter },
    docNoFilter: { type: sql.NVarChar(100), value: docNoFilter },
  });
  const rows = res.recordset || [];

  let salespersonName = resolveSalespersonName(salesFilter, params?.salesName, rows);
  if (salesFilter && !salespersonName && rows.length === 0 && !options.queryFn) {
    try {
      const lookup = await queryFn(
        `SELECT TOP 1 COALESCE(u.DisplayName, e.EmpName) AS Name
         FROM dbo.EMEmp e WITH (NOLOCK)
         LEFT JOIN wf.AppUser u WITH (NOLOCK) ON u.EmpId = CONVERT(varchar(20), e.EmpID)
         WHERE RTRIM(ISNULL(e.EmpCode, N'')) = @salesFilter
            OR CONVERT(NVARCHAR(50), e.EmpID) = @salesFilter
            OR CONVERT(NVARCHAR(50), u.Id) = @salesFilter
            OR COALESCE(u.DisplayName, e.EmpName, N'') = @salesFilter`,
        { salesFilter: { type: sql.NVarChar(100), value: salesFilter } },
      );
      salespersonName = String(lookup.recordset?.[0]?.Name || '').trim();
    } catch { /* fallback cleanly when lookup fails */ }
  }

  return {
    rows,
    meta: {
      dateBasis: 'AS_OF_DATE',
      filters: {
        asOfDate: parsedAsOf,
        ...(custFilter ? { custCode: custFilter } : {}),
        ...(goodFilter ? { goodCode: goodFilter } : {}),
        ...(salesFilter ? { sales: salespersonName || salesFilter } : {}),
        ...(docNoFilter ? { docNo: docNoFilter } : {}),
      },
      ...(salespersonName ? { salespersonName } : {}),
      isTruncated: rows.length >= limit,
      notes: ['คำนวณยอดค้างขน ณ วันที่เลือก = ยอดสั่งขายตามตั๋วปุ๋ย หักยอดตัดขน หักใบลดหนี้/คืนตั๋ว และหักยอดเคลียร์ตั๋วที่มีผลไม่เกินวันที่เรียกรายงาน'],
    },
  };
}

function parseBookingTicketNos(text) {
  if (typeof text !== 'string' || !text.startsWith('ตั๋วคุม ')) return null;
  const rest = text.slice('ตั๋วคุม '.length);
  if (!rest) return null;
  const tokens = rest.split(', ');
  for (const token of tokens) {
    if (!/^(?:[IK]\d{2}-\d{5}|AI\d{2}-\d{5})$/.test(token)) return null;
  }
  return tokens.join(', ');
}

// ── R-4 รายงานการขนสินค้าตามรายชื่อลูกค้า ────────────────────────────────────
async function runCustomerDispatchReport(params = {},options={}) {
  const organization=require('../services/report-organization-scope').predicate(options.scopes,{userCol:'ext.SalesUserId',empCol:'h.EmpID'},'dispatchOrg');
  const { businessDate } = await require('../services/global-data-window-store').readGlobalDataWindow();
  const today = new Date();
  const defaultFrom = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 30);
  const from = parseDateParam(params.from, defaultFrom);
  const to   = parseDateParam(params.to, today);

  const startOfDay = new Date(from.getFullYear(), from.getMonth(), from.getDate());
  const endOfDay   = new Date(to.getFullYear(), to.getMonth(), to.getDate(), 23, 59, 59, 997);

  const custFilter = String(params.custCode || '').trim();

  const rows = (await wfQuery(`
    SELECT TOP 10000
           h.SOID,
           ISNULL(cu.CustName, h.CustName)                AS CustName,
           CONVERT(VARCHAR(10), h.DocuDate, 120)          AS DocuDate,
           h.DocuNo,
           CASE WHEN bk.DocuDate >= @globalStartDate THEN bk.DocuNo ELSE NULL END AS BookingDocuNo,
           h.RefNo                                        AS TaxInvoiceNo,
           ISNULL(h.TransRegistration, bk.TransRegistration) AS TruckPlate,
           cp.CouponNo,
           ext.ControlTicketNo                            AS ControlTicketNo,
           d.GoodName,
           CAST(d.GoodQty2 AS DECIMAL(18,3))              AS QtyTon,
           CAST(d.GoodPrice2 AS DECIMAL(18,2))            AS PricePerTon,
           CAST(d.GoodQty2 * d.GoodPrice2 AS DECIMAL(18,2)) AS Amount,
           emp.EmpName                                    AS SalesEmpName
    FROM   dbo.SOHD h WITH (NOLOCK)
    JOIN   dbo.SODT d WITH (NOLOCK)      ON d.SOID   = h.SOID
    LEFT JOIN dbo.EMCust cu WITH (NOLOCK)  ON cu.CustID = h.CustID
    LEFT JOIN dbo.EMEmp emp WITH (NOLOCK)  ON emp.EmpID = h.EmpID
    LEFT JOIN dbo.SOHD bk WITH (NOLOCK)    ON bk.SOID = d.RefSOID AND bk.DocuType = 103
    LEFT JOIN dbo.WFCoupon cp WITH (NOLOCK)
           ON cp.DocuID = h.SOID AND cp.RefListno = d.ListNo
    LEFT JOIN wf.SalesOrderExt ext WITH (NOLOCK)
           ON CONVERT(VARCHAR(50), ext.SOID) = CONVERT(VARCHAR(50), h.SOID)
    WHERE  h.DocuType = 104 AND (${organization.sql})
      AND  h.DocuStatus <> 'C'
      AND  d.GoodQty2 > 0
      AND  h.DocuDate >= @from AND h.DocuDate <= @to
      AND  h.DocuDate >= @globalStartDate
      AND  (@cust = '' OR cu.CustCode LIKE @custLike
                       OR ISNULL(cu.CustName, h.CustName) LIKE @custLike)
    ORDER BY CustName, h.DocuDate, h.DocuNo, d.ListNo`,
    {
      ...organization.inputs,from:     { type: sql.DateTime2,   value: startOfDay },
      to:       { type: sql.DateTime2,   value: endOfDay },
      globalStartDate: { type: sql.Date, value: businessDate },
      cust:     { type: sql.NVarChar(60), value: custFilter },
      custLike: { type: sql.NVarChar(64), value: '%' + custFilter + '%' },
    }
  )).recordset || [];

  const missingSoids = [...new Set(
    rows.filter(r => !r.ControlTicketNo && r.SOID != null).map(r => Number(r.SOID)).filter(Number.isSafeInteger)
  )];
  const ticketMap = new Map();
  for (let i = 0; i < missingSoids.length; i += 200) {
    const chunk = missingSoids.slice(i, i + 200);
    const rInputs = {};
    const rParams = chunk.map((id, idx) => {
      const key = `sid${idx}`;
      rInputs[key] = { type: sql.Int, value: id };
      return `@${key}`;
    });
    const remRes = await wfQuery(
      `SELECT r.SOID, r.Remark
       FROM dbo.SOHDRemark r WITH (NOLOCK)
       WHERE r.SOID IN (${rParams.join(',')})
         AND LEFT(r.Remark, 8) = N'ตั๋วคุม '
       ORDER BY r.SOID, r.ListNo`,
      rInputs,
    );
    for (const rem of (remRes.recordset || [])) {
      const sid = Number(rem.SOID);
      if (ticketMap.has(sid)) continue;
      const parsed = parseBookingTicketNos(rem.Remark);
      if (parsed) ticketMap.set(sid, parsed);
    }
  }
  for (const r of rows) {
    if (!r.ControlTicketNo && r.SOID != null) {
      r.ControlTicketNo = ticketMap.get(Number(r.SOID)) || null;
    }
    delete r.SOID;
  }
  return rows;
}

// ── Invoice Candidate Resolution (Enrichment separated from financial lines) ──────────
async function fetchInvoicesByPostIds(invoiceCandidates, options = {}) {
  if (!invoiceCandidates || invoiceCandidates.length === 0) return new Map();

  const tableInv = options.tableInv || 'dbo.SOInvHD';
  const tableCust = options.tableCust || 'dbo.EMCust';
  const queryFn = options.queryFn || wfQuery;

  // Normalize candidate items to { postId, docuType }
  const normalized = invoiceCandidates.map(c => {
    if (typeof c === 'object' && c !== null) {
      return {
        postId: String(c.postId != null ? c.postId : '').trim(),
        docuType: String(c.docuType || options.fromFlag || '107').trim(),
      };
    }
    return {
      postId: String(c || '').trim(),
      docuType: String(options.fromFlag || '107').trim(),
    };
  }).filter(c => c.postId.length > 0);

  if (normalized.length === 0) return new Map();

  // De-duplicate by composite key `${postId}:${docuType}`
  const uniqueItems = [];
  const seenKeys = new Set();
  for (const item of normalized) {
    const key = `${item.postId}:${item.docuType}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      uniqueItems.push(item);
    }
  }

  // Group by docuType for efficient chunked SQL queries
  const groupedByDocuType = new Map();
  for (const item of uniqueItems) {
    if (!groupedByDocuType.has(item.docuType)) {
      groupedByDocuType.set(item.docuType, []);
    }
    groupedByDocuType.get(item.docuType).push(item.postId);
  }

  const resultMap = new Map();
  const chunkSize = 400;

  for (const [docuType, postIds] of groupedByDocuType.entries()) {
    for (let i = 0; i < postIds.length; i += chunkSize) {
      const chunk = postIds.slice(i, i + chunkSize);
      const allNumeric = chunk.every(id => /^-?\d+$/.test(id));
      const paramDefs = {
        docuType: { type: sql.VarChar(10), value: docuType },
      };
      const paramNames = chunk.map((id, idx) => {
        const pName = `id${idx}`;
        if (allNumeric) {
          paramDefs[pName] = { type: sql.Int, value: parseInt(id, 10) };
        } else {
          paramDefs[pName] = { type: sql.VarChar(50), value: id };
        }
        return `@${pName}`;
      });

      const wherePostId = allNumeric
        ? `inv.PostID IN (${paramNames.join(', ')})`
        : `CAST(inv.PostID AS VARCHAR(50)) IN (${paramNames.join(', ')})`;

      const q = `
        SELECT
          CAST(inv.PostID AS VARCHAR(50)) AS PostID,
          CAST(inv.Docutype AS VARCHAR(10)) AS Docutype,
          inv.DocuNo,
          COALESCE(c.CustName, inv.ContactName, N'-') AS CustName
        FROM ${tableInv} inv
        LEFT JOIN ${tableCust} c ON c.CustID = inv.CustID
        WHERE inv.Docutype = @docuType
          AND ${wherePostId}
      `;

      const res = await queryFn(q, paramDefs);
      for (const r of (res.recordset || [])) {
        const pId = String(r.PostID).trim();
        const dType = String(r.Docutype).trim();
        const compositeKey = `${pId}:${dType}`;

        if (!resultMap.has(compositeKey)) {
          resultMap.set(compositeKey, []);
        }
        resultMap.get(compositeKey).push({
          docuNo: r.DocuNo,
          custName: r.CustName,
        });
      }
    }
  }

  return resultMap;
}

// ── R-GL รายงานสรุปสมุดรายวันขายและการลงบัญชี (Native WinSpeed GLHD / GLDT) ──────────
async function runSalesJournalReport(params = {}, options = {}) {
  const tableHD = options.tableHD || 'dbo.GLHD';
  const tableDT = options.tableDT || 'dbo.GLDT';
  const tableAcc = options.tableAcc || 'dbo.EMAcc';
  const queryFn = options.queryFn || wfQuery;
  const { businessDate } = await (options.readGlobalDataWindow || require('../services/global-data-window-store').readGlobalDataWindow)();

  const today = new Date();
  const defaultFrom = new Date(today.getFullYear(), today.getMonth() - 6, today.getDate());
  const from = parseDateParam(params.from, defaultFrom);
  const to   = parseDateParam(params.to, today);

  const startOfDay = new Date(from.getFullYear(), from.getMonth(), from.getDate());
  const endOfDay   = new Date(to.getFullYear(), to.getMonth(), to.getDate(), 23, 59, 59, 997);

  const journalFilter = String(params.journalNo || '').trim();
  const jourId = String(params.jourId || '1001').trim();
  const fromFlag = String(params.fromFlag || '107').trim();

  // Strict enforcement: sales journal supports only FromFlag = 107
  if (fromFlag !== '107') {
    const err = new Error('รายงานสมุดรายวันขายรองรับเฉพาะ FromFlag=107 (ขายเชื่อ) เท่านั้น');
    err.status = 400;
    err.code = 'INVALID_FROM_FLAG';
    throw err;
  }

  const statusParam = String(params.status || 'POSTED').trim().toUpperCase();

  // Status predicate: POSTED (DocuStatus = 'N' and not reversed), CANCELLED, or ALL
  let statusClause = `(gl.DocuStatus = 'N' AND (gl.Revflag IS NULL OR gl.Revflag != 'Y'))`;
  if (statusParam === 'CANCELLED') {
    statusClause = `(gl.DocuStatus = 'C' OR gl.Revflag = 'Y')`;
  } else if (statusParam === 'ALL') {
    statusClause = `(1 = 1)`;
  }

  // Pagination and scope boundary semantics
  const isAllScope = params.limit === 'all' || params.scope === 'all' || params.exportAll === 'true' || params.export === 'true';
  const page = isAllScope ? 1 : Math.max(parseInt(params.page, 10) || 1, 1);
  const limit = isAllScope
    ? Math.min(Math.max(parseInt(params.maxLimit, 10) || 20000, 1), 50000)
    : Math.min(Math.max(parseInt(params.limit, 10) || 10000, 1), 10000);
  const offset = isAllScope ? 0 : (page - 1) * limit;
  const limitPlusOne = limit + 1;

  // Step 1: Select whole voucher headers with TotalSummary and LEFT JOINs.
  // Using TotalSummary as primary source guarantees navigation metadata is NEVER lost even on out-of-range pages or empty filters.
  // Using LEFT JOIN to dt allows detecting headers that have missing GLDT detail lines.
  const q = `
    WITH FilteredHeaders AS (
      SELECT
        gl.GLID,
        gl.DocuNo AS JournalNo,
        CONVERT(VARCHAR(10), gl.DocuDate, 120) AS DocuDate,
        gl.JourID,
        gl.FromFlag,
        gl.FromID,
        gl.DocuStatus,
        gl.Revflag,
        gl.TotaAmnt,
        gl.GLDesc1
      FROM ${tableHD} gl
      WHERE (@jourId = 'ALL' OR gl.JourID = @jourId)
        AND gl.FromFlag = @fromFlag
        AND ${statusClause}
        AND gl.DocuDate >= @from AND gl.DocuDate <= @to
        AND gl.DocuDate >= @globalStartDate
        AND (@journalNo = '' OR gl.DocuNo LIKE @journalNoLike)
    ),
    TotalSummary AS (
      SELECT COUNT(1) AS TotalMatchingVouchers FROM FilteredHeaders
    ),
    -- ROW_NUMBER paging instead of OFFSET/FETCH: SQL Server 2008 R2 (the office WinSpeed server)
    -- has no OFFSET/FETCH and refused the whole report with a syntax error (UAT batch 6, RPT-F1)
    NumberedHeaders AS (
      SELECT fh.*, ROW_NUMBER() OVER (ORDER BY fh.DocuDate DESC, fh.GLID DESC) AS PageRowNo
      FROM FilteredHeaders fh
    ),
    PagedCandidates AS (
      SELECT GLID, JournalNo, DocuDate, JourID, FromFlag, FromID, DocuStatus, Revflag, TotaAmnt, GLDesc1
      FROM NumberedHeaders
      WHERE PageRowNo > @offset AND PageRowNo <= @offset + @limitPlusOne
    ),
    SelectedVouchers AS (
      SELECT TOP (@limit) *
      FROM PagedCandidates
      ORDER BY DocuDate DESC, GLID DESC
    ),
    MoreIndicator AS (
      SELECT CASE WHEN COUNT(1) > @limit THEN 1 ELSE 0 END AS HasMore
      FROM PagedCandidates
    )
    SELECT
      ts.TotalMatchingVouchers,
      COALESCE(mi.HasMore, 0) AS HasMore,
      v.GLID,
      v.JournalNo,
      v.DocuDate,
      v.JourID,
      v.FromFlag,
      v.FromID,
      v.DocuStatus,
      v.Revflag,
      v.TotaAmnt,
      v.GLDesc1 AS HeaderGLDesc,
      dt.ListNo,
      dt.AccID,
      ISNULL(acc.AccCode, N'UNKNOWN') AS AccountCode,
      ISNULL(acc.AccName, N'ไม่ระบุชื่อบัญชี') AS AccountName,
      CAST(dt.DrAmnt AS DECIMAL(14,2)) AS Debit,
      CAST(dt.CrAmnt AS DECIMAL(14,2)) AS Credit,
      ISNULL(dt.GLDesc1, v.GLDesc1) AS DetailGLDesc
    FROM TotalSummary ts
    LEFT JOIN MoreIndicator mi ON 1 = 1
    LEFT JOIN SelectedVouchers v ON 1 = 1
    LEFT JOIN ${tableDT} dt ON dt.GLID = v.GLID
    LEFT JOIN ${tableAcc} acc ON acc.AccID = dt.AccID
    ORDER BY v.DocuDate DESC, v.GLID DESC, dt.ListNo ASC
  `;

  const rawRows = (await queryFn(q, {
    limit:         { type: sql.Int,          value: limit },
    limitPlusOne:  { type: sql.Int,          value: limitPlusOne },
    offset:        { type: sql.Int,          value: offset },
    jourId:        { type: sql.VarChar(10),  value: jourId },
    fromFlag:      { type: sql.VarChar(10),  value: fromFlag },
    from:          { type: sql.DateTime2,    value: startOfDay },
    to:            { type: sql.DateTime2,    value: endOfDay },
    globalStartDate: { type: sql.Date, value: businessDate },
    journalNo:     { type: sql.NVarChar(60), value: journalFilter },
    journalNoLike: { type: sql.NVarChar(64), value: '%' + journalFilter + '%' },
  })).recordset || [];

  // Extract navigation metadata from the TotalSummary row (always present)
  const totalMatching = rawRows.length > 0 ? (Number(rawRows[0].TotalMatchingVouchers) || 0) : 0;
  const hasMore = rawRows.length > 0 ? Boolean(rawRows[0].HasMore) : false;

  // Track all headers selected in this window
  const headerMap = new Map();
  for (const r of rawRows) {
    if (r.GLID != null && !headerMap.has(r.GLID)) {
      headerMap.set(r.GLID, {
        GLID: r.GLID,
        JournalNo: r.JournalNo,
        DocuDate: r.DocuDate,
        JourID: r.JourID,
        FromFlag: r.FromFlag,
        FromID: r.FromID,
        DocuStatus: r.DocuStatus,
        Revflag: r.Revflag,
        TotaAmnt: r.TotaAmnt,
        HeaderGLDesc: r.HeaderGLDesc,
      });
    }
  }
  const selectedVoucherCount = headerMap.size;

  // Filter actual detail rows (excluding header-only rows where ListNo is null)
  const detailRows = rawRows.filter(r => r.GLID != null && r.ListNo != null);
  const vouchersWithDetails = new Set(detailRows.map(r => r.GLID));

  // Identify any vouchers missing GLDT detail rows
  const missingDetailVouchers = [];
  for (const [glid, hdr] of headerMap.entries()) {
    if (!vouchersWithDetails.has(glid)) {
      missingDetailVouchers.push({
        GLID: hdr.GLID,
        JournalNo: hdr.JournalNo,
        DocuDate: hdr.DocuDate,
      });
    }
  }

  // Step 2: Separate invoice candidate resolution without line duplication, typed by (PostID, Docutype)
  const invoiceCandidates = detailRows
    .filter(r => r.FromID != null)
    .map(r => ({ postId: String(r.FromID).trim(), docuType: String(r.FromFlag || fromFlag).trim() }));

  const invMap = await fetchInvoicesByPostIds(invoiceCandidates, options);

  // Step 3: Enrich rows preserving 1:1 cardinality with explicit ambiguity tracking
  const rows = detailRows.map(r => {
    const fromIdKey = r.FromID != null ? String(r.FromID).trim() : '';
    const docuTypeKey = String(r.FromFlag || fromFlag).trim();
    const compositeKey = `${fromIdKey}:${docuTypeKey}`;
    const invList = fromIdKey ? (invMap.get(compositeKey) || []) : [];

    let refInvoice = '-';
    let custName = '-';
    let invoiceAmbiguity = 'NONE';

    if (invList.length === 1) {
      refInvoice = invList[0].docuNo || fromIdKey;
      custName = invList[0].custName || '-';
      invoiceAmbiguity = 'EXACT';
    } else if (invList.length > 1) {
      refInvoice = invList.map(i => i.docuNo).filter(Boolean).join(', ');
      custName = invList.map(i => i.custName).find(n => n && n !== '-') || '-';
      invoiceAmbiguity = 'AMBIGUOUS';
    } else if (fromIdKey) {
      refInvoice = fromIdKey;
      custName = '-';
      invoiceAmbiguity = 'NONE';
    }

    return {
      GLID: r.GLID,
      ListNo: r.ListNo,
      JournalNo: r.JournalNo,
      DocuDate: r.DocuDate,
      AccountCode: r.AccountCode,
      AccountName: r.AccountName,
      Debit: r.Debit,
      Credit: r.Credit,
      RefInvoice: refInvoice,
      InvoiceAmbiguity: invoiceAmbiguity,
      CustName: custName,
      GLDesc: r.DetailGLDesc,
    };
  });

  const totalPages = totalMatching > 0 ? Math.ceil(totalMatching / limit) : 0;
  const isCompleteScope = totalMatching > 0
    ? (offset === 0 && selectedVoucherCount === totalMatching && missingDetailVouchers.length === 0)
    : true;
  const isPartialScope = !isCompleteScope && totalMatching > 0;
  const isTruncated = isPartialScope; // Synonymous for UI/export warning

  rows.meta = {
    scope: isAllScope ? 'all' : 'page',
    page,
    totalPages,
    offset,
    voucherLimit: limit,
    voucherCount: selectedVoucherCount,
    totalMatchingVouchers: totalMatching,
    rowCount: rows.length,
    hasMore,
    hasPrev: offset > 0,
    isCompleteScope,
    isPartialScope,
    isTruncated,
    missingDetailCount: missingDetailVouchers.length,
    missingDetailVouchers,
    jourId,
    fromFlag,
    status: statusParam,
  };

  return rows;
}

// W1-a (plan v2, owner 31 Oct 2026): one row per booking that Sale-App created, following the
// native documents it wrote (AI, 104 + credit approval, 116 + slip, 107). Names show the
// effective user and, under Access As, the real person. Read-only; UTC timestamps shown in ICT.
const NATIVE_STATUS_TH = { PENDING: 'รออนุมัติ', APPROVED: 'อนุมัติแล้ว', CONSUMED: 'ใช้แล้ว', SUPERSEDED: 'ถูกแทนที่', EXPIRED: 'หมดอายุ' };
// W1-b / W1-c audit views. wf timestamps are UTC (SYSUTCDATETIME / GETUTCDATE) → shown in Thai time.
const ictText = col => `CONVERT(varchar(16),DATEADD(hour,7,${col}),120)`;
function auditRange(params = {}) {
  const today = new Date();
  const from = parseDateParam(params.from, new Date(today.getFullYear(), today.getMonth(), today.getDate() - 30));
  const to = parseDateParam(params.to, today);
  const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return {
    from: { type: sql.Date, value: ymd(from) },
    to: { type: sql.Date, value: ymd(to) },
    limit: { type: sql.Int, value: Math.min(Math.max(parseInt(params.limit, 10) || 10000, 1), 10000) },
  };
}

// policy changes are rare, so the whole history is listed (newest first)
async function runPolicyHistoryReport(params = {}, options = {}) {
  const queryFn = options.queryFn || wfQuery;
  const { utcInstant } = await (options.readGlobalDataWindow || require('../services/global-data-window-store').readGlobalDataWindow)();
  const { limit } = auditRange(params);
  const r = await queryFn(`
    SELECT TOP (@limit) ${ictText('pv.CreatedAt')} AS CreatedAt, pv.PolicyName, pv.VersionNumber, pv.SettingKey,
           pv.OldValue, pv.NewValue, ${ictText('pv.EffectiveFrom')} AS EffectiveFrom,
           CASE WHEN pv.ChangedBy = 'SYSTEM_INIT' THEN N'ระบบ (ค่าเริ่มต้น)' ELSE COALESCE(u.DisplayName, pv.ChangedBy) END AS ChangedBy,
           pv.ReasonCode, pv.ReasonText
      FROM wf.PolicyVersion pv
      LEFT JOIN wf.AppUser u ON CAST(u.Id AS varchar(50)) = pv.ChangedBy
     WHERE pv.CreatedAt >= @globalStartUtc
     ORDER BY pv.CreatedAt DESC, pv.PolicyVersionId DESC`, { limit, globalStartUtc: { type: sql.DateTime2, value: utcInstant } });
  return r.recordset || [];
}

const SEQUENCE_PURPOSE = { WfRefSeq: 'เลขอ้างอิงบิลของ Sale-App (WF Ref)', QuoteRefSeq: 'เลขใบเสนอราคาของ Sale-App' };
async function runSequenceCountersReport(_params = {}, options = {}) {
  const queryFn = options.queryFn || wfQuery;
  const r = await queryFn(`
    SELECT SequenceName, CurrentValue, ${ictText('UpdatedAt')} AS UpdatedAt
      FROM wf.SequenceCounter ORDER BY SequenceName`);
  return (r.recordset || []).map(row => ({ ...row, Purpose: SEQUENCE_PURPOSE[row.SequenceName] || '' }));
}

const HOLD_ACTIONS = { HOLD: 'พักใบ', RELEASE: 'ปลดพัก' };
async function runTruckHoldLogReport(params = {}, options = {}) {
  const queryFn = options.queryFn || wfQuery;
  const { utcInstant } = await (options.readGlobalDataWindow || require('../services/global-data-window-store').readGlobalDataWindow)();
  const r = await queryFn(`
    SELECT TOP (@limit) ${ictText('l.ActedAt')} AS ActedAt, RTRIM(h.DocuNo) AS DocuNo, l.EditRequestId, l.Action,
           l.PrevOnHold, l.NewOnHold, l.PrevRemark, l.NewRemark, l.Applied, l.SkipReason, u.DisplayName AS ActedBy
      FROM wf.TruckHoldLog l
      LEFT JOIN dbo.SOHD h ON h.DocuType = 103 AND h.SOID =
           CASE WHEN l.SOID NOT LIKE '%[^0-9]%' AND LEN(l.SOID) BETWEEN 1 AND 9 THEN CAST(l.SOID AS int) END
      LEFT JOIN wf.AppUser u ON u.Id = l.ActedBy
     WHERE CAST(DATEADD(hour,7,l.ActedAt) AS date) BETWEEN @from AND @to
       AND l.ActedAt >= @globalStartUtc
     ORDER BY l.ActedAt DESC, l.Id DESC`, { ...auditRange(params), globalStartUtc: { type: sql.DateTime2, value: utcInstant } });
  return (r.recordset || []).map(({ PrevOnHold, NewOnHold, Applied, Action, ...row }) => ({
    ...row,
    Action: HOLD_ACTIONS[String(Action || '').toUpperCase()] || Action,
    OnHold: `${PrevOnHold || '-'} → ${NewOnHold || '-'}`,
    Applied: Applied ? 'บันทึกแล้ว' : 'ไม่ได้บันทึก',
  }));
}

const ALERT_TYPES = { NEAR_EXPIRY: 'ใกล้หมดอายุ', EXPIRED: 'หมดอายุ' };
const ALERT_STATUS = { ACTIVE: 'ค้างอยู่', RESOLVED: 'ปิดแล้ว' };
async function runTicketAlertHistoryReport(params = {}, options = {}) {
  const queryFn = options.queryFn || wfQuery;
  const { businessDate } = await (options.readGlobalDataWindow || require('../services/global-data-window-store').readGlobalDataWindow)();
  const r = await queryFn(`
    SELECT TOP (@limit) CONVERT(varchar(10),COALESCE(a.AlertDate, CAST(DATEADD(hour,7,a.CreatedAt) AS date)),120) AS AlertDate,
           a.DocuNo, a.CouponNo, COALESCE(a.AlertType, a.AlertKind) AS AlertType, a.LeadDays,
           CONVERT(varchar(10),a.ExpiryDate,120) AS ExpiryDate, a.Status,
           ${ictText('a.CreatedAt')} AS CreatedAt, ${ictText('a.ResolvedAt')} AS ResolvedAt
      FROM wf.ControlTicketAlert a
     WHERE COALESCE(a.AlertDate, CAST(DATEADD(hour,7,a.CreatedAt) AS date)) BETWEEN @from AND @to
       AND COALESCE(a.AlertDate, CAST(DATEADD(hour,7,a.CreatedAt) AS date)) >= @globalStartDate
     ORDER BY COALESCE(a.AlertDate, CAST(DATEADD(hour,7,a.CreatedAt) AS date)) DESC, a.AlertId DESC`, { ...auditRange(params), globalStartDate: { type: sql.Date, value: businessDate } });
  return (r.recordset || []).map(row => ({
    ...row,
    AlertType: ALERT_TYPES[row.AlertType] || row.AlertType,
    Status: ALERT_STATUS[row.Status] || row.Status,
  }));
}

// One row per press of the print button (migration 164). PrintNo counts every print of the
// document, also those before the date range, so a reprint shows as 2, 3, ...
const PRINT_DOC_TYPES = { 104: '104 ใบสั่งจ่ายสินค้า', 116: '116 ใบขน', 107: '107 ใบส่งของ' };
async function runNativePrintLogReport(params = {}, options = {}) {
  const queryFn = options.queryFn || wfQuery;
  const { utcInstant } = await (options.readGlobalDataWindow || require('../services/global-data-window-store').readGlobalDataWindow)();
  const r = await queryFn(`
    WITH numbered AS (
      SELECT p.Id, p.DocType, p.DocuNo, p.PrintedBy, p.PrintedAt,
             ROW_NUMBER() OVER (PARTITION BY p.DocType, p.DocId ORDER BY p.PrintedAt, p.Id) AS PrintNo
        FROM wf.NativePrintLog p)
    SELECT TOP (@limit) ${ictText('n.PrintedAt')} AS PrintedAt, n.DocType, n.DocuNo, n.PrintNo,
           COALESCE(u.DisplayName, u.Username) AS PrintedBy
      FROM numbered n
      LEFT JOIN wf.AppUser u ON u.Id = n.PrintedBy
     WHERE CAST(DATEADD(hour,7,n.PrintedAt) AS date) BETWEEN @from AND @to
       AND n.PrintedAt >= @globalStartUtc
     ORDER BY n.PrintedAt DESC, n.Id DESC`, { ...auditRange(params), globalStartUtc: { type: sql.DateTime2, value: utcInstant } });
  return (r.recordset || []).map(row => ({ ...row, DocType: PRINT_DOC_TYPES[row.DocType] || String(row.DocType) }));
}

async function runNativeDocumentsReport(params = {}, options = {}) {
  const queryFn = options.queryFn || wfQuery;
  const { utcInstant } = await (options.readGlobalDataWindow || require('../services/global-data-window-store').readGlobalDataWindow)();
  const today = new Date();
  const defaultFrom = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 30);
  const from = parseDateParam(params.from, defaultFrom);
  const to = parseDateParam(params.to, today);
  const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const book = ['I', 'K'].includes(String(params.book || '').toUpperCase()) ? String(params.book).toUpperCase() : '';
  const limit = Math.min(Math.max(parseInt(params.limit, 10) || 10000, 1), 10000);
  const ict = col => `CONVERT(varchar(16),DATEADD(hour,7,${col}),120)`;
  const result = await queryFn(`
    SELECT TOP (@limit)
      o.SOID, h.DocuNo AS BookingNo, ${ict('o.CreatedAt')} AS BookingAt, LEFT(h.DocuNo,1) AS Line, h.CustName,
      o.ConfirmedById, o.ConfirmedActorId,
      ba.ApprovalNo AS AiNo, ba.ApproverId AS AiUserId, ba.ApproverActorId AS AiActorId, ba.SelfApproval AS AiSelf, ${ict('ba.ApprovedAt')} AS AiAt,
      cr.Status AS CreditState, cr.ApprovedById AS CreditUserId, cr.ApproverActorId AS CreditActorId, cr.SelfApproval AS CreditSelf,
      dr.DeliveryNo, dr.CouponNo, dr.AppliedById AS DeliveryUserId, dr.ApplierActorId AS DeliveryActorId, ${ict('dr.CreatedAt')} AS DeliveryAt,
      COALESCE(mr.RedemptionNo, mq.SlipNo) AS SlipNo, mq.SlipSource, mq.ExceptionRequired, mq.Status AS RedemptionState,
      mq.RequestedById AS RedReqUserId, mq.RequesterActorId AS RedReqActorId,
      mq.ApprovedById AS RedApprUserId, mq.ApproverActorId AS RedApprActorId, mq.SelfApproval AS RedSelf,
      COALESCE(NULLIF(LTRIM(RTRIM(er.EmpName)), N''), er.EmpCode) AS RecorderEmp, COALESCE(NULLIF(LTRIM(RTRIM(ea.EmpName)), N''), ea.EmpCode) AS ApproverEmp, ${ict('mr.CreatedAt')} AS RedemptionAt,
      ir.InvoiceNo, CONVERT(varchar(10),ir.InvoiceDate,120) AS InvoiceDate, ir.AppliedById AS InvoiceUserId, ir.ApplierActorId AS InvoiceActorId
    FROM wf.NativeBookingOrigin o
    JOIN dbo.SOHD h ON h.SOID=o.SOID AND h.DocuType=103
    LEFT JOIN wf.NativeBookingApproval ba ON ba.SOID=o.SOID
    OUTER APPLY (SELECT TOP 1 q.* FROM wf.NativeDeliveryRequest q WHERE q.SOID=o.SOID ORDER BY q.RequestedAt DESC) cr
    LEFT JOIN wf.NativeDeliveryReceipt dr ON dr.SourceSOID=o.SOID
    LEFT JOIN wf.NativeManualRedemptionReceipt mr ON mr.SourceSOID=o.SOID
    OUTER APPLY (SELECT TOP 1 q.* FROM wf.NativeManualRedemptionRequest q WHERE q.SourceSOID=o.SOID
      AND (mr.RequestId IS NULL OR q.RequestId=mr.RequestId) ORDER BY q.RequestedAt DESC) mq
    LEFT JOIN wf.NativeDocumentApproval na ON na.DocuType=116 AND na.SourceSOID=o.SOID
    LEFT JOIN dbo.EMEmp er ON er.EmpID=na.RecorderEmpID
    LEFT JOIN dbo.EMEmp ea ON ea.EmpID=na.ApproverEmpID
    LEFT JOIN wf.NativeInitialInvoiceReceipt ir ON ir.SourceSOID=o.SOID
    WHERE DATEADD(hour,7,o.CreatedAt)>=@from AND DATEADD(hour,7,o.CreatedAt)<DATEADD(day,1,CONVERT(datetime,@to,120))
      AND o.CreatedAt >= @globalStartUtc
      AND (@book='' OR LEFT(h.DocuNo,1)=@book)
    ORDER BY o.CreatedAt DESC`, {
    limit: { type: sql.Int, value: limit },
    from: { type: sql.VarChar(10), value: ymd(from) },
    to: { type: sql.VarChar(10), value: ymd(to) },
    book: { type: sql.VarChar(1), value: book },
    globalStartUtc: { type: sql.DateTime2, value: utcInstant },
  });
  const raw = await require('../services/native-document-report').attachOperationalReport(result.recordset || [], queryFn);
  const ids = [...new Set(raw.flatMap(r => [r.ConfirmedById, r.ConfirmedActorId, r.AiUserId, r.AiActorId, r.CreditUserId, r.CreditActorId,
    r.DeliveryUserId, r.DeliveryActorId, r.RedReqUserId, r.RedReqActorId, r.RedApprUserId, r.RedApprActorId, r.InvoiceUserId, r.InvoiceActorId])
    .map(Number).filter(n => Number.isSafeInteger(n) && n > 0))];
  const users = new Map();
  if (ids.length) {
    const u = await queryFn(`SELECT Id, Username, DisplayName FROM wf.AppUser WHERE Id IN (${ids.join(',')})`);
    for (const r of u.recordset || []) users.set(Number(r.Id), r.DisplayName || r.Username);
  }
  const who = (userId, actorId, self) => {
    if (userId == null) return null;
    const name = users.get(Number(userId)) || `#${userId}`;
    const actor = actorId != null && Number(actorId) !== Number(userId) ? ` · ทำแทนโดย ${users.get(Number(actorId)) || `#${actorId}`}` : '';
    return name + actor + (self === true || self === 1 ? ' (อนุมัติเอง)' : '');
  };
  const rows = raw.map(r => ({
    BookingNo: r.BookingNo, BookingAt: r.BookingAt, Line: r.Line, CustName: r.CustName,
    Stage: r.InvoiceNo ? '107 แล้ว' : r.RedemptionAt ? '116 แล้ว' : r.DeliveryNo ? '104 แล้ว' : r.AiNo ? 'อนุมัติ AI แล้ว' : 'ยืนยันทริปแล้ว',
    ConfirmedBy: who(r.ConfirmedById, r.ConfirmedActorId),
    AiNo: r.AiNo || null, AiBy: who(r.AiUserId, r.AiActorId, r.AiSelf), AiAt: r.AiAt || null,
    CreditStatus: r.CreditState ? (NATIVE_STATUS_TH[r.CreditState] || r.CreditState) : null,
    CreditBy: who(r.CreditUserId, r.CreditActorId, r.CreditSelf),
    DeliveryNo: r.DeliveryNo || null, CouponNo: r.CouponNo || null, DeliveryBy: who(r.DeliveryUserId, r.DeliveryActorId), DeliveryAt: r.DeliveryAt || null,
    SlipNo: r.SlipNo || null,
    SlipSource: r.SlipSource === 'SCALE' ? 'ตาชั่ง (MoveBill)' : r.SlipSource === 'MANUAL' ? 'กรอกเอง' : null,
    SlipException: r.ExceptionRequired == null ? null : (r.ExceptionRequired === true || r.ExceptionRequired === 1 ? 'ใช่' : 'ไม่ใช่'),
    RedemptionStatus: r.RedemptionState ? (NATIVE_STATUS_TH[r.RedemptionState] || r.RedemptionState) : null,
    RedemptionBy: who(r.RedReqUserId, r.RedReqActorId), RedemptionApprovedBy: who(r.RedApprUserId, r.RedApprActorId, r.RedSelf),
    RecorderEmp: r.RecorderEmp || null, ApproverEmp: r.ApproverEmp || null, RedemptionAt: r.RedemptionAt || null,
    InvoiceNo: r.InvoiceNo || null, InvoiceDate: r.InvoiceDate || null, InvoiceBy: who(r.InvoiceUserId, r.InvoiceActorId),
  }));
  return { rows, meta: { from: ymd(from), to: ymd(to), book: book || 'ALL', isTruncated: raw.length >= limit } };
}

module.exports = router;
module.exports.resolveReportTemplate = resolveReportTemplate;
module.exports.getReportCatalogConfig = getReportCatalogConfig;
module.exports.resolveIsoStamp = resolveIsoStamp;
module.exports.__testing = { REPORTS, REPORT_ROLES, DEFAULT_REPORT_ORDER, ORDERED_REPORT_KEYS, reportCatalog: catalog, runReport, runArAgingReport, runUnbilled103ByTripReport, runRemainDeliveryAsOfReport, runCustomerDispatchReport, runSalesJournalReport, runNativeDocumentsReport, fetchInvoicesByPostIds, resolveReportTemplate,
  runPolicyHistoryReport, runSequenceCountersReport, runTruckHoldLogReport, runTicketAlertHistoryReport, runNativePrintLogReport,
  getReportCatalogConfig, saveReportCatalogConfig, resolveIsoStamp, isUserAdmin, canRunReport, canRunReportAsync };

