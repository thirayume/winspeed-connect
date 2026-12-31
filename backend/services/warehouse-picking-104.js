'use strict';

const { sql, wfTransaction, wfQuery } = require('../db');
const { businessIds } = require('./business-identity');
const { planDelivery } = require('./native-document-plan');
const { planXml, queryFor } = require('./native-document-service');
const { creditSummary, input } = require('./native-document-source');
const { readApprovedSalesVat } = require('./native-sales-vat-approval');
const { writeAudit, auditUser, SCREEN } = require('./winspeed-audit');
const { findIssuedDeliveryInfo } = require('./native-status');
const { isControlTicketPlate } = require('./plate-utils');
const { hasColumn } = require('./request-context');

function fail(code, message, status = 409, extra = {}) {
  return Object.assign(new Error(message), { code, status, ...extra });
}

const ERROR_MESSAGES = {
  PICKING_CREDIT_HOLD: 'ลูกค้าติดเงื่อนไขวงเงินเครดิต กรุณาให้ฝ่ายบัญชีอนุมัติวงเงินก่อนเริ่มรับสินค้า',
  PRICE_APPROVAL_PENDING: 'บิลนี้ยังมีคำขออนุมัติราคาต่ำกว่าประกาศรออนุมัติอยู่ กรุณารอการอนุมัติก่อน',
  PICKING_EMP_MAPPING_REQUIRED: 'บัญชีผู้ใช้งานคลังสินค้ายังไม่ได้ผูกกับรหัสพนักงาน WinSpeed กรุณาให้ผู้ดูแลตั้งค่า',
  PICKING_BOOKING_UNAVAILABLE: 'สถานะใบสั่งจอง (103) ไม่พร้อมเริ่มรับสินค้า หรือถูกยกเลิก/พักเอกสารใน WinSpeed แล้ว',
  PICKING_AI_APPROVAL_REQUIRED: 'ใบสั่งจอง (103) ยังไม่ได้อนุมัติ AI จึงยังออกใบสั่งขาย (104) ไม่ได้',
  ND_VAT_APPROVAL_REQUIRED: 'กรุณาให้ฝ่ายบัญชียืนยันกลุ่ม VAT ขายและบัญชีภาษีขายก่อนออกใบสั่งขายที่มี VAT',
  ND_PERIOD_UNAVAILABLE: 'งวดบัญชีของวันที่เอกสารยังไม่เปิดหรือไม่ชัดเจน กรุณาให้ฝ่ายบัญชีตรวจสอบ',
  ND_COUNTER_UNSUPPORTED: 'เล่มเลขเอกสาร AI หรือ 104 ใน WinSpeed ยังไม่พร้อมใช้งาน กรุณาติดต่อผู้ดูแล',
  ND_NUMBER_EXHAUSTED: 'เลขที่เอกสาร AI หรือ 104 เต็มช่วงที่กำหนดแล้ว กรุณาติดต่อผู้ดูแล',
  ND_PACKAGING_INVALID: 'ขนาดบรรจุหรือจำนวนกระสอบของสินค้าไม่ลงตัว กรุณาตรวจสอบข้อมูลสินค้า (GoodWeight)',
  ND_ZERO_LINE_UNVERIFIED: 'พบรายการราคา 0 บาทที่ยังไม่มีหลักฐานการตัดตั๋ว/รีเบท',
  PICKING_PURE_CUT_TICKET_NO_104: 'บิลตัดตั๋วล้วนไม่ออกใบสั่งขาย (104) กรุณาออกใบเบิกตัดตั๋ว (116) แทน',
  ND_AI_APPROVER_UNCONFIGURED: 'ยังไม่ได้ตั้งค่าตำแหน่งผู้ลงนามอนุมัติ AI ในหน้าตั้งค่าระบบ (NATIVE_AI_APPROVER_POSITION)',
  ND_AI_APPROVER_UNRESOLVED: 'ไม่พบผู้ดำรงตำแหน่งผู้ลงนามอนุมัติ AI ที่ผูกกับรหัสพนักงาน WinSpeed',
  ND_AI_APPROVER_AMBIGUOUS: 'พบผู้ดำรงตำแหน่งผู้ลงนามอนุมัติ AI มากกว่า 1 คน กรุณาตรวจสอบผังองค์กร',
  ND_DELIVERY_SOURCE_CHANGED: 'ข้อมูลหัวเอกสารใบสั่งจองมีการเปลี่ยนแปลง กรุณาตรวจสอบเอกสารอีกครั้ง',
  ND_DELIVERY_LINES_CHANGED: 'ข้อมูลรายการสินค้าในใบสั่งจองไม่พร้อมออก 104 (ตรวจสอบหน่วยตัน/บรรจุภัณฑ์/ExpnID)',
  ND_TARGET_NOT_READY: 'ระบบฐานข้อมูลปลายทางยังไม่พร้อมใช้งานการออก 104 อัตโนมัติ',
  FERTILIZER_GIVEAWAY_APPROVAL_REQUIRED: 'รายการของแถมปุ๋ย (1003/1004) ยังไม่ได้รับการอนุมัติจากผู้จัดการ/ผู้บริหาร จึงยังไม่สามารถออกใบสั่งขาย (104) ได้',
};

function pickingErrorToHttp(err) {
  if (!err) return { status: 500, code: 'PICKING_FAILED', message: 'เกิดข้อผิดพลาดในการเริ่มรับสินค้า' };
  const text = String(err.message || '');
  const matched = err.code || /\b((?:PICKING|ND|PRICE|FERTILIZER)_[A-Z0-9_]+)\b/.exec(text)?.[1];
  if (matched && ERROR_MESSAGES[matched]) {
    const status = err.status || (matched === 'ND_TARGET_NOT_READY' ? 503 : 409);
    return {
      status,
      code: matched,
      message: err.status && err.code === matched ? text : `${ERROR_MESSAGES[matched]} (${matched})`,
    };
  }
  if (err.status && err.status >= 400 && err.status < 600) {
    return { status: err.status, code: matched || 'PICKING_FAILED', message: text };
  }
  return { status: 503, code: matched || 'PICKING_FAILED', message: text || 'ไม่สามารถเริ่มรับสินค้าและออก 104 ได้' };
}

async function hasUnexpiredCreditApproval(q, soid) {
  const r = await q(`
    SELECT TOP 1 1 AS ok
    FROM (
      SELECT 1 AS Flag
      FROM wf.NativeDocumentRequest WITH (UPDLOCK, HOLDLOCK)
      WHERE OBJECT_ID('wf.NativeDocumentRequest', 'U') IS NOT NULL
        AND DocuType = 104 AND SourceId = @soid AND Status = 'APPROVED' AND ExpiresAtUtc > GETUTCDATE()
      UNION ALL
      SELECT 1 AS Flag
      FROM wf.NativeDeliveryRequest WITH (UPDLOCK, HOLDLOCK)
      WHERE OBJECT_ID('wf.NativeDeliveryRequest', 'U') IS NOT NULL
        AND SOID = @soid AND Status = 'APPROVED' AND ExpiresAt > GETUTCDATE()
    ) t`, { soid: input(sql.Int, Number(soid)) });
  return Boolean(r.recordset?.length);
}

async function ensureSalesOrderExtTx(q, soid) {
  const soidStr = String(soid);
  await q(`
    IF NOT EXISTS (SELECT 1 FROM wf.SalesOrderExt WITH (UPDLOCK, HOLDLOCK) WHERE SOID = @soidStr)
    BEGIN
      INSERT INTO wf.SalesOrderExt (SOID, WfRef, SoPrefix, SalesUserId, CreditDays, TruckRemark, BillRemark, TranspId)
      SELECT CONVERT(VARCHAR(50), hd.SOID),
             hd.DocuNo,
             CASE WHEN LEFT(hd.DocuNo, 2) = 'AI' THEN 'AI'
                  WHEN LEFT(hd.DocuNo, 1) IN ('I', 'K') THEN LEFT(hd.DocuNo, 1)
                  ELSE 'W' END,
             u.Id, hd.CreditDays, hd.Desc1, hd.Desc2, hd.TranspID
      FROM dbo.SOHD hd
      OUTER APPLY (
        SELECT TOP 1 a.Id FROM wf.AppUser a
        WHERE RTRIM(a.EmpId) = RTRIM(CONVERT(NVARCHAR(20), hd.EmpID))
        ORDER BY a.IsActive DESC, a.Id
      ) u
      WHERE hd.SOID = @soid;
    END`,
    {
      soid: input(sql.Int, Number(soid)),
      soidStr: input(sql.VarChar(50), soidStr),
    });
}

async function startPickingAndIssue104({ soid, wfRef, createdAt, user, ip }, deps = {}) {
  const idNum = Number(soid);
  if (!Number.isSafeInteger(idNum) || idNum <= 0) {
    throw fail('PICKING_BOOKING_UNAVAILABLE', 'ต้องระบุใบสั่งจอง (103) ที่ถูกต้องเพื่อเริ่มรับสินค้า', 400);
  }
  const runTx = deps.transaction || ((fn, opts) => wfTransaction(fn, opts));
  const checkCredit = deps.creditSummary || creditSummary;
  const checkVat = deps.readApprovedSalesVat || readApprovedSalesVat;
  const doWriteAudit = deps.writeAudit || writeAudit;
  const ids = businessIds(user);
  const { resolveActorIfDifferent } = require('./record-trace');
  const actorIfDiff = resolveActorIfDifferent(ids.effective, ids.actor);

  const txResult = await runTx(async tx => {
    const q = queryFor(tx);
    const lock = (await q(`DECLARE @r int; EXEC @r = sp_getapplock @Resource='WF_NATIVE_DOCUMENTS_V3', @LockMode='Exclusive', @LockOwner='Transaction', @LockTimeout=5000; SELECT @r AS Result`)).recordset?.[0]?.Result;
    if (lock !== undefined && (!Number.isInteger(lock) || lock < 0)) {
      throw fail('PICKING_BUSY', 'ระบบกำลังดำเนินการเอกสารอื่นอยู่ กรุณาลองใหม่อีกครั้ง', 409);
    }

    const amount = column => `CONVERT(varchar(40), CONVERT(decimal(18,4), ${column}))`;
    const row = (await q(`
      SELECT h.SOID AS soid, RTRIM(h.DocuNo) AS docNo, h.DocuType AS docType,
             RTRIM(ISNULL(h.DocuStatus, '')) AS docStatus,
             RTRIM(ISNULL(h.OnHold, 'N')) AS onHold,
             RTRIM(ISNULL(h.ClearSO, 'N')) AS clearSo,
             RTRIM(ISNULL(h.AppvFlag, 'W')) AS appvFlag,
             NULLIF(RTRIM(ISNULL(h.AppvDocuNo, '')), '') AS aiNo,
             h.CustID AS custId, h.BrchID AS brchId,
             ${amount('h.SumGoodAmnt')} AS gross,
             ${amount('ISNULL(h.BillDiscAmnt, 0)')} AS discount,
             ${amount('h.BillAftrDiscAmnt')} AS taxBase,
             ${amount('ISNULL(h.VatAmnt, 0)')} AS tax,
             ${amount('h.NetAmnt')} AS net,
             ${amount('ISNULL(h.VatRate, 0)')} AS vatRate,
             h.VatType AS vatType,
             RTRIM(ISNULL(h.TransRegistration, '')) AS transRegistration,
             e.SourceDraftId AS sourceDraftId
      FROM dbo.SOHD h WITH (UPDLOCK, HOLDLOCK)
      LEFT JOIN wf.SalesOrderExt e WITH (UPDLOCK, HOLDLOCK) ON e.SOID = CONVERT(varchar(50), h.SOID)
      WHERE h.SOID = @soid AND h.DocuType = 103`, { soid: input(sql.Int, idNum) })).recordset?.[0];

    if (!row || row.docStatus === 'C' || row.onHold === 'Y' || row.clearSo === 'Y') {
      throw fail('PICKING_BOOKING_UNAVAILABLE', ERROR_MESSAGES.PICKING_BOOKING_UNAVAILABLE, 409);
    }
    // Merged 103 + AI workflow: legacy 103s without AI are auto-approved inside wf.usp_WarehouseStartPickingIssue104 (Step 1).

    await ensureSalesOrderExtTx(q, idNum);

    // Check if an active 104 delivery already exists (idempotent replay).
    const existing = await findIssuedDeliveryInfo(idNum, q);
    if (existing) {
      await q(`UPDATE dbo.SOHD SET PkgStatus='Y' WHERE SOID=@soid AND ISNULL(PkgStatus, 'N') <> 'Y'`,
        { soid: input(sql.Int, idNum) });
      await q(`UPDATE wf.SalesOrderExt SET UpdatedBy=@uid, UpdatedActorUserId=@actorDiff, UpdatedAt=GETUTCDATE() WHERE SOID=@soidStr`,
        {
          soidStr: input(sql.VarChar(50), String(idNum)),
          uid: input(sql.Int, ids.effective),
          actorDiff: input(sql.Int, actorIfDiff),
        });
      return {
        bookingSoid: idNum,
        aiNo: existing.aiNo || row.aiNo || null,
        deliverySoid: existing.soid,
        deliveryNo: existing.docuNo,
        financeSoInvId: null,
        alreadyIssued: true,
      };
    }

    if (row.sourceDraftId) {
      const pendingPrice = (await q(`
        SELECT TOP 1 Id FROM wf.PriceApproval WITH (UPDLOCK, HOLDLOCK)
        WHERE SoId = @draftId AND Status = 'PENDING'`,
        { draftId: input(sql.Int, Number(row.sourceDraftId)) })).recordset?.[0];
      if (pendingPrice) {
        throw fail('PRICE_APPROVAL_PENDING', ERROR_MESSAGES.PRICE_APPROVAL_PENDING, 409);
      }
    }

    // Policy A1: check credit limit / credit hold before auto-issuing AI + 104
    const credit = await checkCredit(q, row.custId, row.net);
    const creditBlocked = Boolean(credit && (credit.creditHold || credit.blocked || credit.isCreditLimitExceeded));
    if (creditBlocked && !(await hasUnexpiredCreditApproval(q, idNum))) {
      const reasons = Array.isArray(credit.blockReasons) && credit.blockReasons.length > 0
        ? credit.blockReasons.join(' · ')
        : credit.creditHold
          ? 'สถานะลูกหนี้ถูกระงับชั่วคราว (Credit Hold)'
          : `ยอดเกินวงเงินเครดิต ${Number(credit.creditExcessAmount || 0).toLocaleString('th-TH', { maximumFractionDigits: 2 })} บาท`;
      throw fail('PICKING_CREDIT_HOLD',
        `ไม่สามารถเริ่มรับสินค้าและออก 104 ได้: ${reasons} กรุณาให้ฝ่ายบัญชีอนุมัติวงเงินก่อน`, 409);
    }

    if (Number(row.tax) > 0) {
      const dbName = (await q(`SELECT DB_NAME() AS DbName`)).recordset?.[0]?.DbName;
      const vatOk = await checkVat(q, { dbName, soid: idNum, docuType: 103 });
      if (!vatOk) throw fail('ND_VAT_APPROVAL_REQUIRED', ERROR_MESSAGES.ND_VAT_APPROVAL_REQUIRED, 409);
    }

    row.lines = (await q(`
      SELECT d.ListNo AS [lineNo], d.GoodID AS goodId, d.GoodName AS goodName,
             ${amount('d.GoodQty2')} AS quantity, ${amount('d.RemaQty')} AS remaining,
             ${amount('d.GoodPrice2')} AS price, ${amount('d.GoodAmnt')} AS amount,
             ${amount('g.GoodWeight')} AS packKg,
             CONVERT(bit, CASE WHEN EXISTS (
               SELECT 1 FROM wf.RebateTicketRedemptionReceipt r WITH (UPDLOCK, HOLDLOCK)
               JOIN wf.RebateTicketReceiptState s WITH (UPDLOCK, HOLDLOCK)
                 ON s.ReceiptId = r.Id AND s.Status IN ('RESERVED', 'FINAL')
               WHERE r.BookingSOID = d.SOID AND r.BookingLineNo = d.ListNo AND r.Treatment = 'ZERO'
             ) THEN 1 ELSE 0 END) AS rebateTicketVerified,
             CONVERT(bit, CASE WHEN g.GoodGroupID IN (1003, 1004) AND EXISTS (
               SELECT 1 FROM wf.SalesOrderLineExt fle WITH (UPDLOCK, HOLDLOCK)
               WHERE fle.SOID = CONVERT(varchar(50), d.SOID)
                 AND fle.ListNo = d.ListNo
                 AND ISNULL(fle.IsGiveaway, 0) = 1
                 AND fle.GiveawayApprovalStatus = 'APPROVED'
             ) THEN 1 ELSE 0 END) AS fertilizerGiveawayVerified
      FROM dbo.SODT d WITH (UPDLOCK, HOLDLOCK)
      JOIN dbo.EMGood g WITH (HOLDLOCK) ON g.GoodID = d.GoodID
      WHERE d.SOID = @soid
      ORDER BY d.ListNo`, { soid: input(sql.Int, idNum) })).recordset || [];

    let isVerifiedPromoZero = false;
    if (row.lines.some(l => Number(l.price) === 0 && !l.rebateTicketVerified && !l.fertilizerGiveawayVerified)) {
      let hasPromoZeroFlag = Boolean(row.isPromoZeroControlTicket);
      if (!hasPromoZeroFlag && await hasColumn(q, 'wf.SalesOrderExt', 'IsPromoZeroControlTicket')) {
        const promoRes = await q(
          `SELECT ISNULL(IsPromoZeroControlTicket, 0) AS IsPromoZeroControlTicket FROM wf.SalesOrderExt WITH (UPDLOCK, HOLDLOCK) WHERE SOID = @soidStr`,
          { soidStr: input(sql.VarChar(50), String(idNum)) }
        );
        hasPromoZeroFlag = Boolean(promoRes.recordset?.[0]?.IsPromoZeroControlTicket);
      }
      const plateToCheck = String(row.transRegistration || '').trim() || String(
        (await q(`SELECT TOP 1 TransRegistration FROM dbo.SOHD WITH (NOLOCK) WHERE SOID = @soid`, { soid: input(sql.Int, idNum) })).recordset?.[0]?.TransRegistration || ''
      ).trim();
      isVerifiedPromoZero = Boolean(
        hasPromoZeroFlag &&
        String(row.docNo || '').trim().toUpperCase().startsWith('K') &&
        isControlTicketPlate(plateToCheck)
      );
      if (isVerifiedPromoZero) {
        for (const l of row.lines) {
          if (Number(l.price) === 0) l.promoZeroControlTicketVerified = true;
        }
      }
    }

    if (row.lines.length > 0 && row.lines.every(l => Number(l.price) === 0 && !l.rebateTicketVerified && !l.promoZeroControlTicketVerified && !l.fertilizerGiveawayVerified)) {
      const bookingPlate = String(row.transRegistration || '').trim() || String(
        (await q(`SELECT TOP 1 TransRegistration FROM dbo.SOHD WITH (NOLOCK) WHERE SOID = @soid`, { soid: input(sql.Int, idNum) })).recordset?.[0]?.TransRegistration || ''
      ).trim();
      if (bookingPlate.includes('ตัดตั๋ว')) {
        throw fail('PICKING_PURE_CUT_TICKET_NO_104', ERROR_MESSAGES.PICKING_PURE_CUT_TICKET_NO_104, 409);
      }
    }

    const plan = planDelivery(row);
    const xml = planXml(plan, idNum);

    const execRes = await q(
      `EXEC wf.usp_WarehouseStartPickingIssue104 @SOID=@soid, @UserId=@uid, @ActorId=@aid, @Plan=@plan`,
      {
        soid: input(sql.Int, idNum),
        uid: input(sql.Int, ids.effective),
        aid: input(sql.Int, ids.actor),
        plan: input(sql.Xml, xml),
      }
    );
    const issued = execRes.recordset?.[0];
    if (!issued || !issued.DeliveryNo) {
      throw fail('PICKING_ISSUE_104_FAILED', 'ไม่สามารถออกใบสั่งขาย 104 จากขั้นตอนเริ่มรับสินค้าได้', 503);
    }

    // Carry TransRegistration from the source 103 booking onto the newly issued 104 delivery if blank.
    if (issued.DeliverySOID) {
      await q(`
        UPDATE d
        SET d.TransRegistration = b.TransRegistration
        FROM dbo.SOHD d
        JOIN dbo.SOHD b ON b.SOID = @soid AND b.DocuType = 103
        WHERE d.SOID = @deliverySoid AND d.DocuType = 104
          AND NULLIF(LTRIM(RTRIM(ISNULL(d.TransRegistration, ''))), '') IS NULL
          AND NULLIF(LTRIM(RTRIM(ISNULL(b.TransRegistration, ''))), '') IS NOT NULL`,
        { soid: input(sql.Int, idNum), deliverySoid: input(sql.Int, Number(issued.DeliverySOID)) });
    }

    await q(`UPDATE wf.SalesOrderExt SET UpdatedBy=@uid, UpdatedActorUserId=@actorDiff, UpdatedAt=GETUTCDATE() WHERE SOID=@soidStr`,
      {
        soidStr: input(sql.VarChar(50), String(idNum)),
        uid: input(sql.Int, ids.effective),
        actorDiff: input(sql.Int, actorIfDiff),
      });

    await q(`
      INSERT INTO wf.SalesOrderAudit (SoId, UserId, Action, FromStatus, ToStatus, Note, IpAddress, ActorUserId)
      VALUES (@soId, @userId, 'PICKING', 'CONFIRMED', 'PICKING', @note, @ip, @actorUserId)`,
      {
        soId: input(sql.VarChar(50), String(idNum)),
        userId: input(sql.Int, ids.effective),
        actorUserId: input(sql.Int, ids.actor),
        note: input(sql.NVarChar(500), `เริ่มรับสินค้า + ออก AI ${issued.AiNo || '-'} และ 104 ${issued.DeliveryNo}`.slice(0, 500)),
        ip: input(sql.NVarChar(45), ip || null),
      });

    return {
      bookingSoid: idNum,
      aiNo: issued.AiNo || row.aiNo || null,
      deliverySoid: Number(issued.DeliverySOID),
      deliveryNo: String(issued.DeliveryNo).trim(),
      financeSoInvId: issued.FinanceSOInvID != null ? Number(issued.FinanceSOInvID) : null,
      alreadyIssued: Boolean(issued.AlreadyIssued),
    };
  }, { isolationLevel: sql.ISOLATION_LEVEL.SERIALIZABLE });

  await doWriteAudit({
    screen: SCREEN.SO_PICKING,
    action: 'U',
    docuNo: wfRef || String(soid),
    docuDate: createdAt,
    refId: idNum,
    username: auditUser(user),
    note: `PkgStatus=Y; AI=${txResult.aiNo || '-'}; 104=${txResult.deliveryNo || '-'}`,
  });

  return txResult;
}

module.exports = { startPickingAndIssue104, pickingErrorToHttp };
