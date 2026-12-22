'use strict';

// Authorized reconciliation between an issued Sale-App 103 booking's latest
// wf.RebateBookingPriceSnapshot and the current state in WinSpeed (dbo.SOHD /
// dbo.SODT). Unlike normal Sale-App SO editing, reconciliation MUST NOT block
// on WGHD, 104, or DocuStatus = 'Y' (real PROD orders already carry them). It
// blocks ONLY when wf.RebateShipmentAccrual already exists for the booking.

const { getLatestBookingPriceSnapshots, assertBookingSnapshotRevisable, saveBookingPriceSnapshots } = require('./rebate-booking-snapshot');
const { readCurrentServerAndDb, normDate } = require('./rebate-booking-transaction');
const { resolveRebateBasePrice, readDecisionLimits, fingerprintRebateDecision, limitOptions } = require('./rebate-price-authority');
const { calculateOrderPricingAndRebate } = require('./rebate-calculator-service');
const { shipmentUnits, shipmentMoney } = require('./rebate-shipment-accrual');
const { businessIds, actorPerspective } = require('./business-identity');

const positive = n => Number.isSafeInteger(n) && n > 0 && n <= 2147483647;
const round2 = n => Math.round(Number(n || 0) * 100) / 100;
const round3 = n => Math.round(Number(n || 0) * 1000) / 1000;

async function previewBookingReconcile(query, bookingSoId, { lock = false, limits = null, lineOverrides = null } = {}) {
  const soId = Number(bookingSoId);
  if (typeof query !== 'function' || !positive(soId)) {
    throw Object.assign(new Error('เลขที่ภายในใบจองไม่ถูกต้อง'), { code: 'INVALID_BOOKING_SOID', status: 400 });
  }
  const hint = lock ? ' WITH(UPDLOCK,HOLDLOCK)' : ' WITH(NOLOCK)';

  const sohd = (await query(`SELECT h.SOID, RTRIM(h.DocuNo) AS DocuNo, h.DocuType, RTRIM(ISNULL(h.DocuStatus,'N')) AS DocuStatus,
      h.CustID, RTRIM(h.CustName) AS CustName, h.EmpID, CONVERT(varchar(10), h.DocuDate, 23) AS SaleDate,
      RTRIM(ISNULL(h.AppvDocuNo,'')) AS AppvDocuNo, RTRIM(ISNULL(h.AppvFlag,'')) AS AppvFlag
    FROM dbo.SOHD h${hint}
    WHERE h.SOID=@soId AND h.DocuType=103`, { soId })).recordset?.[0];
  if (!sohd) {
    throw Object.assign(new Error('ไม่พบใบสั่งจอง (103) นี้ในระบบ'), { code: 'BOOKING_NOT_FOUND', status: 404 });
  }

  const ext = (await query(`SELECT SOID, RTRIM(ISNULL(WfRef,'')) AS WfRef, SalesUserId
    FROM wf.SalesOrderExt${hint}
    WHERE SOID=CONVERT(varchar(50), @soId)`, { soId })).recordset?.[0] || null;

  const sodtRows = (await query(`SELECT d.SOID, d.ListNo, d.GoodID,
      RTRIM(COALESCE(NULLIF(g.GoodCode,''), '')) AS GoodCode,
      RTRIM(COALESCE(NULLIF(d.GoodName,''), g.GoodName1, '')) AS GoodName,
      d.GoodQty2, d.GoodPrice2, d.MasterQty, d.ChildQty, RTRIM(ISNULL(d.FreeFlag,'N')) AS FreeFlag
    FROM dbo.SODT d${hint}
    LEFT JOIN dbo.EMGood g WITH(NOLOCK) ON g.GoodID=d.GoodID
    WHERE d.SOID=@soId AND d.DocuType=103
    ORDER BY d.ListNo`, { soId })).recordset || [];

  const lineExtRows = (await query(`SELECT ListNo, IsGiveaway, MasterQty, ChildQty, LoadSequence, NetPricePerTon
    FROM wf.SalesOrderLineExt${hint}
    WHERE SOID=CONVERT(varchar(50), @soId)
    ORDER BY ListNo`, { soId })).recordset || [];

  const latest = await getLatestBookingPriceSnapshots(query, soId, { lock });
  const accrualCount = Number((await query(`SELECT COUNT(*) AS Cnt
    FROM wf.RebateShipmentAccrual${hint}
    WHERE BookingSOID=@soId`, { soId })).recordset?.[0]?.Cnt || 0);

  const openIncidents = (await query(`SELECT Id, IncidentType, Severity, Detail, OccurredAt
    FROM wf.RuleIncident${hint}
    WHERE SOID=@soId AND IncidentType='BOOKING_CHANGED_IN_WINSPEED' AND Status='OPEN'
    ORDER BY Id`, { soId })).recordset || [];

  const hasSnapshot = latest.rows.length > 0;
  const canReconcile = hasSnapshot && accrualCount === 0;
  const blockReason = !hasSnapshot
    ? 'ใบจองนี้ไม่มี RebateBookingPriceSnapshot ให้ตรวจสอบ'
    : accrualCount > 0
      ? 'ใบจองนี้มีการบันทึกยอดรีเบทจากการขนส่งแล้ว ไม่สามารถ Reconcile Snapshot ได้'
      : null;

  const hasDocuNoDrift = Boolean(ext && sohd.DocuNo && ext.WfRef && sohd.DocuNo !== ext.WfRef);

  // Build prior snapshot map by GoodId (D3) and by LineNo (for drift comparison)
  const priorByGoodId = new Map();
  const priorByLineNo = new Map();
  for (const s of latest.rows) {
    const gid = Number(s.GoodId);
    const lno = Number(s.LineNo);
    if (positive(gid) && !priorByGoodId.has(gid)) priorByGoodId.set(gid, s);
    if (positive(lno)) priorByLineNo.set(lno, s);
  }

  const serverInfo = hasSnapshot ? await readCurrentServerAndDb(query) : null;
  let freshLimits = limits || null;
  const priorMeta = hasSnapshot ? latest.rows[0] : null;
  const draftId = priorMeta ? Number(priorMeta.DraftId) : null;
  const documentRevision = priorMeta ? Number(priorMeta.DocumentRevision) : null;
  const priorSnapshotRevision = latest.snapshotRevision;
  const nextSnapshotRevision = priorSnapshotRevision != null ? priorSnapshotRevision + 1 : null;

  const proposedLines = [];
  const stagedDecisions = [];
  const ticketLineNos = [];
  const overrides = lineOverrides && typeof lineOverrides === 'object' ? lineOverrides : {};

  if (hasSnapshot) {
    for (const d of sodtRows) {
      const lineNo = Number(d.ListNo);
      const goodId = Number(d.GoodID);
      const qtyUnits = shipmentUnits(d.GoodQty2, 3);
      const invUnits = shipmentUnits(d.GoodPrice2, 2);
      const qtyStr = `${qtyUnits / 1000n}.${String(qtyUnits % 1000n).padStart(3, '0')}`;
      const invPriceStr = shipmentMoney(invUnits);
      const invPriceNum = Number(invPriceStr);

      if (invUnits === 0n) {
        ticketLineNos.push(lineNo);
        proposedLines.push({
          lineNo,
          goodId,
          goodCode: d.GoodCode,
          goodName: d.GoodName,
          isNonCommercial: true,
          quantityTon: Number(qtyStr),
          invoicePrice: 0,
          basePrice: 0,
          sellingPrice: 0,
          mode: null,
          rebatePerTon: 0,
          totalRebate: 0,
          matchedFromPriorGood: false,
          ambiguousPoolDiscount: false,
          priorSellingPrice: null,
          priorRebatePerTon: null,
          priorLine: priorByLineNo.get(lineNo) || null,
          status: 'TICKET_OR_ZERO',
        });
        continue;
      }

      const priorGood = priorByGoodId.get(goodId) || null;
      const priorLine = priorByLineNo.get(lineNo) || null;
      let source;
      let lineLimits;
      let lineSaleDate;
      let basePriceError = null;

      if (priorGood) {
        lineSaleDate = normDate(priorGood.SaleDate) || normDate(sohd.SaleDate);
        source = {
          database: serverInfo.database,
          server: serverInfo.server,
          setPriceId: Number(priorGood.SetPriceId),
          listNo: Number(priorGood.SetPriceListNo),
          goodId,
          saleDate: lineSaleDate,
          beginDate: normDate(priorGood.PriceBegin),
          endDate: normDate(priorGood.PriceEnd),
          basePrice: shipmentMoney(shipmentUnits(priorGood.BasePrice, 2)),
        };
        lineLimits = {
          standard: Number(priorGood.StandardLimitPerTon),
          max: Number(priorGood.MaxLimitPerTon),
        };
        if (!Number.isSafeInteger(lineLimits.standard) || !Number.isSafeInteger(lineLimits.max)) {
          if (!freshLimits) freshLimits = await readDecisionLimits();
          lineLimits = { standard: freshLimits.standard, max: freshLimits.max };
        }
      } else {
        lineSaleDate = normDate(sohd.SaleDate);
        try {
          const resolved = await resolveRebateBasePrice(query, {
            goodId,
            saleDate: lineSaleDate,
            custId: positive(Number(sohd.CustID)) ? Number(sohd.CustID) : null,
          });
          source = { ...resolved, database: serverInfo.database, server: serverInfo.server };
        } catch (err) {
          basePriceError = err?.code || err?.message || 'REBATE_BASE_PRICE_UNAVAILABLE';
        }
        if (!freshLimits) freshLimits = await readDecisionLimits();
        lineLimits = { standard: freshLimits.standard, max: freshLimits.max };
      }

      if (basePriceError || !source) {
        proposedLines.push({
          lineNo,
          goodId,
          goodCode: d.GoodCode,
          goodName: d.GoodName,
          isNonCommercial: false,
          quantityTon: Number(qtyStr),
          invoicePrice: invPriceNum,
          basePrice: null,
          sellingPrice: invPriceNum,
          mode: null,
          rebatePerTon: null,
          totalRebate: null,
          matchedFromPriorGood: Boolean(priorGood),
          ambiguousPoolDiscount: false,
          priorSellingPrice: priorGood ? Number(priorGood.SellingPrice) : null,
          priorRebatePerTon: priorGood ? Number(priorGood.RebatePerTon) : null,
          error: basePriceError,
        });
        continue;
      }

      const basePriceNum = Number(source.basePrice);
      const ambiguousPoolDiscount = Boolean(
        priorGood &&
        Number(priorGood.IsCashDiscount) === 0 &&
        Number(priorGood.SellingPrice) < basePriceNum &&
        invPriceNum === basePriceNum
      );

      // Determine mode and sellingPrice (apply override only when valid for CK constraint)
      const override = overrides[lineNo] ?? overrides[String(lineNo)] ?? null;
      let isCashDiscount;
      let sellingPriceStr = invPriceStr;

      if (invPriceNum < basePriceNum) {
        // CK_RebateBookingPriceSnapshot_LimitValues forbids POOL when InvoicePrice < BasePrice
        isCashDiscount = true;
        sellingPriceStr = invPriceStr;
      } else if (ambiguousPoolDiscount && override && override.mode === 'POOL' && override.sellingPrice != null) {
        const reqSell = Number(override.sellingPrice);
        if (!Number.isFinite(reqSell) || reqSell < 0 || reqSell > basePriceNum) {
          throw Object.assign(new Error(`ราคาขาย (SellingPrice) ของบรรทัดที่ ${lineNo} ไม่ถูกต้อง`), {
            code: 'RECONCILE_INVALID_OVERRIDE', status: 400,
          });
        }
        isCashDiscount = false;
        sellingPriceStr = shipmentMoney(shipmentUnits(reqSell.toFixed(2), 2));
      } else {
        isCashDiscount = override && override.mode === 'CASH' ? true : false;
        sellingPriceStr = invPriceStr;
      }

      const calculation = calculateOrderPricingAndRebate(
        source.basePrice,
        sellingPriceStr,
        qtyStr,
        isCashDiscount,
        limitOptions(lineLimits)
      );

      if (calculation.requiresManagerApproval) {
        throw Object.assign(
          new Error(`บรรทัดที่ ${lineNo} (${d.GoodCode || goodId}) ส่วนลดเกินเพดานปกติ (${lineLimits.standard} บาท/ตัน) ไม่สามารถ Reconcile เป็น POOL โดยไม่มีหลักฐานอนุมัติได้`),
          { code: 'UNLOCKED_EDIT_NEEDS_APPROVAL', status: 409, lineNo, goodId }
        );
      }

      const decisionBase = {
        draftId,
        lineNo,
        revision: documentRevision,
        goodId,
        saleDate: lineSaleDate,
        source,
        quantity: qtyStr,
        sellingPrice: sellingPriceStr,
        isCashDiscount,
        limits: lineLimits,
        calculation,
      };
      const fingerprint = fingerprintRebateDecision(decisionBase);
      stagedDecisions.push({ ...decisionBase, fingerprint });

      const priorMatch = priorLine &&
        Number(priorLine.GoodId) === goodId &&
        shipmentUnits(priorLine.QuantityTon, 3) === qtyUnits &&
        shipmentUnits(priorLine.InvoicePrice, 2) === invUnits &&
        shipmentUnits(priorLine.RebatePerTon, 2) === shipmentUnits(calculation.rebatePerTon, 2) &&
        Number(priorLine.IsCashDiscount) === Number(isCashDiscount) &&
        shipmentUnits(priorLine.SellingPrice, 2) === shipmentUnits(sellingPriceStr, 2);

      proposedLines.push({
        lineNo,
        goodId,
        goodCode: d.GoodCode,
        goodName: d.GoodName,
        isNonCommercial: false,
        quantityTon: Number(qtyStr),
        invoicePrice: Number(calculation.invoiceUnitPrice),
        basePrice: basePriceNum,
        sellingPrice: Number(sellingPriceStr),
        mode: isCashDiscount ? 'CASH' : 'POOL',
        rebatePerTon: Number(calculation.rebatePerTon),
        totalRebate: Number(calculation.totalRebateEarned),
        matchedFromPriorGood: Boolean(priorGood),
        ambiguousPoolDiscount,
        priorSellingPrice: priorGood ? Number(priorGood.SellingPrice) : null,
        priorRebatePerTon: priorGood ? Number(priorGood.RebatePerTon) : null,
        priorLineNo: priorLine ? Number(priorLine.LineNo) : null,
        priorLineGoodId: priorLine ? Number(priorLine.GoodId) : null,
        priorLineQtyTon: priorLine ? Number(priorLine.QuantityTon) : null,
        priorLineInvoicePrice: priorLine ? Number(priorLine.InvoicePrice) : null,
        priorLineRebatePerTon: priorLine ? Number(priorLine.RebatePerTon) : null,
        status: !priorLine ? 'ADDED' : (priorMatch ? 'UNCHANGED' : 'CHANGED'),
        standardLimitPerTon: lineLimits.standard,
        maxLimitPerTon: lineLimits.max,
      });
    }
  }

  // Detect Snapshot Drift (including line removals or count changes)
  const commercialCount = stagedDecisions.length;
  const hasUnresolvedBasePrice = proposedLines.some(l => l.error);
  const hasSnapshotDrift = hasSnapshot && (
    commercialCount !== latest.rows.length ||
    proposedLines.some(l => !l.isNonCommercial && l.status !== 'UNCHANGED')
  );

  // Detect SalesOrderLineExt drift (missing/extra non-giveaway rows or zeroed MasterQty)
  const nonGiveawayExt = lineExtRows.filter(e => !e.IsGiveaway);
  const extByListNo = new Map(nonGiveawayExt.map(e => [Number(e.ListNo), e]));
  const sodtListNos = new Set(sodtRows.map(d => Number(d.ListNo)));
  let hasLineExtDrift = false;
  for (const d of sodtRows) {
    const extRow = extByListNo.get(Number(d.ListNo));
    const expectedMasterQty = Number(d.MasterQty || 0) > 0 ? round3(d.MasterQty) : round3(d.GoodQty2);
    if (!extRow || round3(extRow.MasterQty || 0) !== expectedMasterQty) {
      hasLineExtDrift = true;
      break;
    }
  }
  if (!hasLineExtDrift) {
    for (const e of nonGiveawayExt) {
      if (!sodtListNos.has(Number(e.ListNo))) {
        hasLineExtDrift = true;
        break;
      }
    }
  }

  return {
    booking: {
      soId: Number(sohd.SOID),
      docuNo: sohd.DocuNo,
      wfRef: ext?.WfRef || null,
      docuStatus: sohd.DocuStatus,
      custId: Number(sohd.CustID),
      custName: sohd.CustName,
      empId: sohd.EmpID != null ? Number(sohd.EmpID) : null,
      salesUserId: ext?.SalesUserId != null ? Number(ext.SalesUserId) : null,
      saleDate: normDate(sohd.SaleDate),
      appvDocuNo: sohd.AppvDocuNo || null,
      appvFlag: sohd.AppvFlag || null,
    },
    canReconcile: canReconcile && !hasUnresolvedBasePrice,
    blockReason: blockReason || (hasUnresolvedBasePrice ? 'ไม่พบราคาประกาศอ้างอิงสำหรับสินค้าบางรายการที่เพิ่มใหม่' : null),
    priorSnapshotRevision,
    nextSnapshotRevision: hasSnapshotDrift ? nextSnapshotRevision : priorSnapshotRevision,
    hasSnapshotDrift,
    hasLineExtDrift,
    hasDocuNoDrift,
    accrualCount,
    priorLines: latest.rows.map(s => ({
      lineNo: Number(s.LineNo),
      goodId: Number(s.GoodId),
      quantityTon: Number(s.QuantityTon),
      basePrice: Number(s.BasePrice),
      sellingPrice: Number(s.SellingPrice),
      invoicePrice: Number(s.InvoicePrice),
      mode: Number(s.IsCashDiscount) === 1 ? 'CASH' : 'POOL',
      rebatePerTon: Number(s.RebatePerTon),
      totalRebate: Number(s.TotalRebate),
      revisionSource: s.RevisionSource || 'CONFIRM',
    })),
    proposedLines,
    openIncidents: openIncidents.map(i => ({
      id: Number(i.Id),
      incidentType: i.IncidentType,
      severity: i.Severity,
      detail: i.Detail,
      occurredAt: i.OccurredAt,
    })),
    // Internal fields for executeBookingReconcile (stripped by HTTP route)
    _internal: {
      stagedDecisions,
      ticketLineNos,
      sodtRows,
      lineExtRows,
    },
  };
}

function toPublicPreview(preview) {
  const { _internal, ...rest } = preview;
  return rest;
}

async function executeBookingReconcile({
  txQuery,
  tx,
  bookingSoId,
  reason,
  lineOverrides = {},
  limits = null,
  user,
  ipAddress = null,
  logChangeEvent,
}) {
  const cleanReason = String(reason || '').trim();
  if (cleanReason.length < 3) {
    throw Object.assign(new Error('กรุณาระบุเหตุผลการซิงค์/ตรึง Snapshot อย่างน้อย 3 ตัวอักษร'), {
      code: 'RECONCILE_REASON_REQUIRED', status: 400,
    });
  }
  const ids = businessIds(user);
  if (!ids.actor || !ids.effective) {
    throw Object.assign(new Error('INCIDENT_AUDIT_IDENTITY_REQUIRED'), { status: 403 });
  }

  // Lock SOHD first, then check accrual (does NOT block on WGHD / 104 / DocuStatus='Y')
  await assertBookingSnapshotRevisable(txQuery, bookingSoId, { allowDownstreamDelivery: true });
  const preview = await previewBookingReconcile(txQuery, bookingSoId, { lock: true, limits, lineOverrides });
  if (!preview.canReconcile) {
    throw Object.assign(new Error(preview.blockReason || 'ไม่สามารถ Reconcile Snapshot ได้'), {
      code: preview.accrualCount > 0 ? 'REBATE_BOOKING_ACCRUED' : 'RECONCILE_UNAVAILABLE',
      status: 409,
    });
  }

  let newSnapshotRevision = preview.priorSnapshotRevision;
  if (preview.hasSnapshotDrift) {
    if (!preview._internal.stagedDecisions.length) {
      throw Object.assign(new Error('ใบจองต้องมีรายการสินค้าขายอย่างน้อย 1 รายการ'), {
        code: 'REBATE_BOOKING_EMPTY_COMMERCIAL', status: 409,
      });
    }
    const saved = await saveBookingPriceSnapshots(txQuery, {
      bookingId: preview.booking.soId,
      decisions: preview._internal.stagedDecisions,
      ticketLineNos: preview._internal.ticketLineNos,
      snapshotRevision: preview.nextSnapshotRevision,
      revisionSource: 'WINSPEED_RECONCILE',
      revisedByUserId: ids.effective,
      revisedActorUserId: ids.actor,
      revisionReason: cleanReason,
    });
    newSnapshotRevision = saved.snapshotRevision;
  }

  // Sync wf.SalesOrderLineExt non-giveaway rows to match current dbo.SODT
  const soIdStr = String(preview.booking.soId);
  const sodtRows = preview._internal.sodtRows;
  const currentListNos = new Set(sodtRows.map(d => Number(d.ListNo)));
  const nonGiveawayExt = preview._internal.lineExtRows.filter(e => !e.IsGiveaway);
  for (const e of nonGiveawayExt) {
    const lno = Number(e.ListNo);
    if (!currentListNos.has(lno)) {
      await txQuery(`DELETE FROM wf.SalesOrderLineExt WHERE SOID=@soIdStr AND ListNo=@listNo AND ISNULL(IsGiveaway,0)=0`,
        { soIdStr, listNo: lno });
    }
  }
  const existingNonGiveaway = new Set(nonGiveawayExt.map(e => Number(e.ListNo)));
  for (const d of sodtRows) {
    const lno = Number(d.ListNo);
    const effectiveMasterQty = Number(d.MasterQty || 0) > 0 ? round3(d.MasterQty) : round3(d.GoodQty2);
    const effectiveChildQty = Number(d.ChildQty || 0) > 0 ? round3(d.ChildQty) : 0;
    const netPrice = round2(d.GoodPrice2);
    if (existingNonGiveaway.has(lno)) {
      await txQuery(`UPDATE wf.SalesOrderLineExt
        SET MasterQty=CAST(@masterQty AS decimal(12,3)),
            ChildQty=CAST(@childQty AS decimal(12,3)),
            LoadSequence=COALESCE(LoadSequence, @listNo)
        WHERE SOID=@soIdStr AND ListNo=@listNo AND ISNULL(IsGiveaway,0)=0`,
      { soIdStr, listNo: lno, masterQty: effectiveMasterQty, childQty: effectiveChildQty });
    } else {
      await txQuery(`INSERT INTO wf.SalesOrderLineExt
        (SOID, ListNo, NetPricePerTon, IsGiveaway, RebateBooked, MasterQty, ChildQty, LoadSequence)
        VALUES (@soIdStr, @listNo, CAST(@netPrice AS decimal(12,2)), 0, 0,
                CAST(@masterQty AS decimal(12,3)), CAST(@childQty AS decimal(12,3)), @listNo)`,
      { soIdStr, listNo: lno, netPrice, masterQty: effectiveMasterQty, childQty: effectiveChildQty });
    }
  }

  // Sync WfRef when WinSpeed changed DocuNo (e.g. K69-03734 -> I69-05827)
  if (preview.hasDocuNoDrift) {
    await txQuery(`UPDATE wf.SalesOrderExt SET WfRef=@docuNo, UpdatedAt=GETUTCDATE() WHERE SOID=@soIdStr`,
      { soIdStr, docuNo: preview.booking.docuNo });
  }

  // Acknowledge all OPEN BOOKING_CHANGED_IN_WINSPEED incidents for this booking
  const ackNote = `[Reconcile Rev ${newSnapshotRevision}] ${cleanReason}`.slice(0, 500);
  const ackedRows = (await txQuery(`
    DECLARE @acked TABLE (Id INT NOT NULL);
    UPDATE wf.RuleIncident
    SET Status='ACK', AckBy=@ackBy, AckAt=SYSUTCDATETIME(), AckNote=@ackNote
    OUTPUT INSERTED.Id INTO @acked
    WHERE SOID=@soId AND IncidentType='BOOKING_CHANGED_IN_WINSPEED' AND Status='OPEN';
    SELECT Id FROM @acked;`,
  { soId: preview.booking.soId, ackBy: ids.effective, ackNote })).recordset || [];
  const ackedIncidentIds = ackedRows.map(r => Number(r.Id));

  if (typeof logChangeEvent === 'function' && tx) {
    await logChangeEvent(tx, {
      entityType: 'BOOKING_SNAPSHOT_RECONCILE',
      entityId: String(preview.booking.soId),
      action: 'RECONCILE',
      beforeJson: {
        snapshotRevision: preview.priorSnapshotRevision,
        wfRef: preview.booking.wfRef,
        hasSnapshotDrift: preview.hasSnapshotDrift,
        hasLineExtDrift: preview.hasLineExtDrift,
        hasDocuNoDrift: preview.hasDocuNoDrift,
      },
      afterJson: {
        snapshotRevision: newSnapshotRevision,
        docuNo: preview.booking.docuNo,
        ackedIncidentIds,
        effectiveUserId: ids.effective,
        actorUserId: ids.actor,
      },
      reasonCode: 'WINSPEED_BOOKING_RECONCILE',
      reasonText: cleanReason,
      userId: String(ids.effective),
      ipAddress,
    });
  }

  return {
    soId: preview.booking.soId,
    docuNo: preview.booking.docuNo,
    priorSnapshotRevision: preview.priorSnapshotRevision,
    newSnapshotRevision,
    snapshotCreated: preview.hasSnapshotDrift,
    lineExtSynced: preview.hasLineExtDrift,
    wfRefUpdated: preview.hasDocuNoDrift,
    ackedIncidentIds,
  };
}

module.exports = {
  previewBookingReconcile,
  toPublicPreview,
  executeBookingReconcile,
  actorPerspective,
};
