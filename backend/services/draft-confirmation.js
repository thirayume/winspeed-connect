'use strict';
const {sql,wfQuery}=require('../db');
const {enqueue}=require('./outbox');
const {advanceDocuNoCounter,readBookCounter,RUN_CODE_BY_PREFIX}=require('./winspeed-counter');
const {writeAudit,auditUser,SCREEN}=require('./winspeed-audit');
const {resolveApprovalPolicy}=require('./approval');
const {calculateConfirmationPickupDue,normalizeDateString,getBangkokDateString,diffBangkokCalendarDays}=require('./so-pickup-policy');
const {advanceAppliedClaimAtConfirm}=require('./rebate-claim-apply');
const {matchGiveawayItem,findMatchingQuota}=require('./giveaway-matcher');
const {
  linePieces,
  classifyGiveawayCatalogGood,
  isFertilizerGiveawayGroup,
  checkGiveawayQuota,
  quotaErrorMessage,
  acquireGiveawayLocksTx,
} = require('./giveaway-quota');
const {captureBookingOrigin}=require('./initial-booking-ai');
const {assertPricesAboveCost,assertPriceBookLinesSellable}=require('./cost-authority');
const {hasRole,canConfirmWithoutCounterVerify}=require('./role-capabilities');
const {isControlTicketPlate,isPlaceholderPlate,isCutTicketLine,isMixedCutTicketLines,formatPlateForBillLines,resolvePromoZeroControlTicket}=require('./plate-utils');
const {hasColumn}=require('./request-context');
const {resolveTraceStamp}=require('./record-trace');
const AI_APPROVER_ERROR_MESSAGES={
  ND_AI_APPROVER_UNCONFIGURED:'ยังไม่ได้ตั้งค่าตำแหน่งผู้ลงนามอนุมัติ AI ในหน้าตั้งค่าระบบ (NATIVE_AI_APPROVER_POSITION)',
  ND_AI_APPROVER_UNRESOLVED:'ไม่พบผู้ดำรงตำแหน่งผู้ลงนามอนุมัติ AI ที่ผูกกับรหัสพนักงาน WinSpeed',
  ND_AI_APPROVER_AMBIGUOUS:'พบผู้ดำรงตำแหน่งผู้ลงนามอนุมัติ AI มากกว่า 1 คน กรุณาตรวจสอบผังองค์กร',
};
const fail=(message,status=400)=>{throw Object.assign(new Error(message),{status});};
function assertLegacyRebateAllowed(so,env=process.env){
 const rebateDiscountAmt=Number(so.RebateDiscountAmt)||0;
 if(env.REBATE_POOL_103_ENABLED==='true' && Math.max(0,rebateDiscountAmt-(Number(so.ClaimDiscountAmt)||0))>0)
   fail('ยอดรีเบทแบบเดิมไม่สามารถใช้กับระบบใหม่ กรุณาใช้คำขอ Rebate ของลูกค้า',409);
}
async function verifyApprovedLegacyClaim(so,query,env=process.env){
 if(env.REBATE_POOL_103_ENABLED!=='true')return;
 const amount=Number(so.ClaimDiscountAmt||0),discount=Number(so.RebateDiscountAmt||0),claimId=Number(so.AppliedRebateClaimId||0);
 if(!Number.isFinite(amount)||!Number.isFinite(discount)||amount<0||discount<0||amount>discount||
    (amount>0&&(!Number.isSafeInteger(claimId)||claimId<1))||(claimId>0&&amount<=0))
   fail('ยอดเคลมเดิมที่ผูกกับบิลไม่ถูกต้อง กรุณาตรวจสอบก่อนยืนยัน',409);
 if(amount===0)return;
 const rows=(await query(`SELECT Id FROM wf.RebateClaim WITH(UPDLOCK,HOLDLOCK)
   WHERE Id=@claimId AND AppliedDraftSoId=@draftId AND CustId=@custId AND Status='APPROVED'
     AND CAST(COALESCE(CustomerAmount,ClaimAmt,0) AS decimal(18,2))=CAST(@amount AS decimal(18,2))`,{
   claimId:{type:sql.Int,value:claimId},draftId:{type:sql.Int,value:Number(so.Id)},
   custId:{type:sql.NVarChar(20),value:String(so.CustId||'')},amount:{type:sql.Decimal(18,2),value:amount}
 })).recordset||[];
 if(rows.length!==1)fail('ยอดเคลมเดิมที่อนุมัติไม่ตรงกับบิล กรุณาตรวจสอบก่อนยืนยัน',409);
}
function transactionQuery(tx) { return async (text,inputs={})=>{
  const r=new sql.Request(tx);for(const [k,{type,value}] of Object.entries(inputs))r.input(k,type,value);return r.query(text);
}; }
async function lockConfirmationResource(tx, resource) {
 const r=await tx.request().input('resource',sql.NVarChar(255),resource).query(`
 DECLARE @result INT;
 EXEC @result=sp_getapplock @Resource=@resource,@LockMode='Exclusive',@LockOwner='Transaction',@LockTimeout=10000;
 SELECT @result AS LockResult;`);
 if (!(Number(r.recordset?.[0]?.LockResult)>=0)) fail('Confirmation lock unavailable',409);
}
// Caller owns the transaction. Trip lock precedes sorted draft locks on both entry paths.
async function confirmDraft({tx:confirmationTx,draftId,user,ip,expectedRevision,expectedTripId,explicitPickup,truckPlate}) {
 const req={user,ip}; const confirmationQuery=transactionQuery(confirmationTx);
 const confirmStamp=resolveTraceStamp(user);
 await lockConfirmationResource(confirmationTx,'ConfirmSO_'+draftId);
 let so=(await confirmationQuery('SELECT * FROM wf.SalesOrder WITH (UPDLOCK,HOLDLOCK) WHERE Id=@id', {id:{type:sql.Int,value:Number(draftId)}})).recordset[0];
 if(!so || so.Status!=='DRAFT') fail('Draft already converted or unavailable',409);
 await require('./coupon-authorization-hold').assertCarrierHasNoActiveAuthorization(confirmationTx,so.Id,so.WfRef);
 if(expectedTripId!==undefined && Number(so.TripId||0)!==Number(expectedTripId||0)) fail('Trip membership changed; reload',409);
 if(expectedRevision!==undefined && Number(so.DocumentRevision)!==Number(expectedRevision)) fail('SO revision changed; reload',409);
 if(!hasRole(user,'COUNTER_SALES','APPROVER','ACCOUNTING','MANAGER','C_LEVEL','ADMIN') && hasRole(user,'SALES') && Number(so.SalesUserId)!==Number(user.sub)) fail('Cannot confirm another salesperson document',403);
 if(!canConfirmWithoutCounterVerify(user) && !so.VerifiedAt) fail('ต้องตรวจซ้ำ (Counter-Sales) ก่อนยืนยัน (FR-022)');
 const isControlTicket = Boolean(so.IsControlTicket || so.IsPromoZeroControlTicket) || isControlTicketPlate(so.TruckPlate) || so.SoPrefix === 'AI';
 if(isControlTicket){
  const roles=require('./role-capabilities'),actor=require('./business-identity').actorPerspective(user);
  if(!roles.hasPermission(user,'so.control-ticket')||!roles.hasPermission(actor,'so.control-ticket'))fail('เฉพาะ Counter Sale และผู้มีสิทธิ์เท่านั้นที่จำหน่ายตั๋วปุ๋ยได้',403);
 }
 const isNoTruck = Boolean(so.NoTruckRequired) || isControlTicket;
 if (isControlTicket) {
   const currentPlate = String(so.TruckPlate || '').trim();
   so.TruckPlate = isControlTicketPlate(currentPlate) ? currentPlate.slice(0, 100) : 'ตั๋วคุม';
   so.NoTruckRequired = 1;
   await confirmationQuery('UPDATE wf.SalesOrder SET NoTruckRequired = 1, TruckPlate = @plate, UpdatedBy = @updatedBy, UpdatedActorUserId = @updatedActor, UpdatedAt = GETUTCDATE() WHERE Id = @id', {
     plate: { type: sql.NVarChar(100), value: so.TruckPlate },
     updatedBy: { type: sql.Int, value: confirmStamp.userId },
     updatedActor: { type: sql.Int, value: confirmStamp.actorUserId },
     id: { type: sql.Int, value: so.Id }
   });
 } else {
   const rawPlate = String(truckPlate === undefined ? so.TruckPlate || '' : truckPlate || '').trim();
   const cleanPlate = !isPlaceholderPlate(rawPlate) ? rawPlate : null;
   so.TruckPlate = cleanPlate;
 }
 if (!so.TruckPlate && !isNoTruck) fail('ต้องระบุทะเบียนรถหรือไม่ใช้รถก่อนยืนยัน');
 const approvals=(await confirmationQuery('SELECT Status,DocumentRevision FROM wf.PriceApproval WITH (UPDLOCK,HOLDLOCK) WHERE SoId=@id',{id:{type:sql.Int,value:so.Id}})).recordset;
 if(so.RequiresPriceApproval && (so.PriceApprovalStatus!=='APPROVED' || approvals.some(a=>a.Status==='PENDING') || !approvals.some(a=>a.Status==='APPROVED' && Number(a.DocumentRevision)===Number(so.DocumentRevision))))fail('การอนุมัติราคาไม่ครบหรือไม่ตรง revision');
 const quote=(await confirmationQuery(`SELECT TOP 1 q.Id FROM wf.QuotationSourceSO src JOIN wf.Quotation q ON q.Id=src.QuoteId
 WHERE src.SoId=@id AND q.Status IN ('DRAFT','SENT','EXPIRED') AND NOT EXISTS
 (SELECT 1 FROM wf.QuotationSourceSO a JOIN wf.Quotation aq ON aq.Id=a.QuoteId WHERE a.SoId=@id AND aq.Status='ACCEPTED')`,{id:{type:sql.Int,value:so.Id}})).recordset[0];
 if(quote)fail('ต้องยืนยันใบเสนอราคาก่อน');
 const lines=(await confirmationQuery('SELECT * FROM wf.SalesOrderLine WITH (UPDLOCK,HOLDLOCK) WHERE SoId=@id ORDER BY LineNum',{id:{type:sql.Int,value:so.Id}})).recordset;
 if(!lines.length)fail('ไม่พบรายการสินค้า');
 const promoResolved = resolvePromoZeroControlTicket({
   isPromoZeroControlTicket: Boolean(so.IsPromoZeroControlTicket),
   soPrefix: so.SoPrefix,
   truckPlate: so.TruckPlate,
   lines,
 });
 const isPromoZeroValidated = promoResolved.isPromoZeroControlTicket;
 if (!isControlTicket) {
   if (so.TruckPlate) {
     so.TruckPlate = formatPlateForBillLines(so.TruckPlate, lines, 30);
   }
   await confirmationQuery('UPDATE wf.SalesOrder SET TruckPlate = @plate, UpdatedBy = @updatedBy, UpdatedActorUserId = @updatedActor, UpdatedAt = GETUTCDATE() WHERE Id = @id', {
     plate: { type: sql.NVarChar(100), value: so.TruckPlate },
     updatedBy: { type: sql.Int, value: confirmStamp.userId },
     updatedActor: { type: sql.Int, value: confirmStamp.actorUserId },
     id: { type: sql.Int, value: so.Id },
   });
 }
 if(lines.every(l=>l.IsGiveaway))fail('บิลต้องมีสินค้าขายอย่างน้อย 1 รายการ ของแถมอย่างเดียวออกใบสั่งจองไม่ได้');
 // Classify 1003/1004 fertilizer giveaways server-side for mixed-bill rule, approval gate, blended cost & 4-bucket ListNo
 const fertGiveawaySet = new Set();
 for (const l of lines) {
   if (!l.IsGiveaway) continue;
   const gid = l.GoodId ?? l.goodId;
   const cat = await classifyGiveawayCatalogGood(confirmationQuery, gid);
   const isFert = cat.found
     ? Boolean(cat.isFertilizerGood)
     : isFertilizerGiveawayGroup(l.GoodGroupId ?? l.goodGroupId ?? l.GoodGroupID ?? l._serverGoodGroupId);
   if (isFert) {
     fertGiveawaySet.add(l);
     l._serverGoodGroupId = cat.found ? cat.goodGroupId : Number(l.GoodGroupId ?? l.goodGroupId ?? 1003);
     l._isFertilizerGiveaway = true;
   }
 }
 if (!isPromoZeroValidated && fertGiveawaySet.size > 0) {
   const hasPaidCommercialLine = lines.some(l =>
     !l.IsGiveaway && !isCutTicketLine(l) && !l.IsRebateTicket && Number(l.PricePerTon || 0) > 0
   );
   if (!hasPaidCommercialLine) {
     fail('บิลแถมปุ๋ย (฿0) ต้องเป็นบิลผสมที่มีรายการขายปกติอย่างน้อย 1 รายการ กรุณาใช้ "ตั๋วคุม 0 บาท" สำหรับบิลแถมล้วน', 400);
   }
   const unapprovedFert = lines.some(l =>
     fertGiveawaySet.has(l) && String(l.GiveawayApprovalStatus || '').toUpperCase() !== 'APPROVED'
   );
   if (unapprovedFert) {
     throw Object.assign(new Error('รายการแถมปุ๋ย (103→107) ต้องได้รับอนุมัติจากผู้จัดการ/ผู้บริหารก่อนยืนยัน'), {
       status: 409,
       code: 'FERTILIZER_GIVEAWAY_APPROVAL_REQUIRED',
     });
   }
 }
 if(lines.some(l=>l.IsGiveaway && l.GiveawayApprovalStatus!=='APPROVED'))fail('ของแถมยังไม่ได้รับอนุมัติ');
 const credit=(await confirmationQuery('SELECT CreditHold FROM wf.CreditMaster WITH (UPDLOCK,HOLDLOCK) WHERE CustId=@c',{c:{type:sql.NVarChar(20),value:String(so.CustId)}})).recordset[0];
 if(credit?.CreditHold) {const policy=await resolveApprovalPolicy('CREDIT_OVERRIDE');if(user.role!=='ADMIN' && user.role!==policy?.RequiredRole)fail('ลูกค้าถูกระงับเครดิต ต้องอนุมัติก่อน');}
 if (so.ReservedSOID) {
   const reservedRow = (await confirmationQuery(`
     SELECT TOP 1 SOID, RTRIM(DocuNo) AS DocuNo, ISNULL(DocuStatus, 'N') AS DocuStatus
     FROM dbo.SOHD WITH (UPDLOCK, HOLDLOCK)
     WHERE SOID = @rsoid AND DocuType = 103
   `, { rsoid: { type: sql.Int, value: Number(so.ReservedSOID) } })).recordset?.[0];
   if (!reservedRow || reservedRow.DocuStatus === 'C') {
     fail('เอกสาร 103 ที่จองไว้ใน WinSpeed ถูกยกเลิกหรือไม่พบ กรุณาตรวจสอบก่อนยืนยัน', 409);
   }
   const { inspectReservedNativeState, promoteDriftedDraftInTx } = require('./draft-auto-promote');
   const nativeState = await inspectReservedNativeState(confirmationQuery, so.ReservedSOID);
   if (nativeState?.isDrifted) {
     await promoteDriftedDraftInTx({
       tx: confirmationTx,
       draftId: so.Id,
       user,
       ip,
       nativeState,
     });
     return {
       id: String(so.ReservedSOID),
       soid: String(so.ReservedSOID),
       wfRef: nativeState.docuNo || so.WfRef,
       status: 'CONFIRMED',
       isControlTicket: false,
       isPromoZeroControlTicket: Boolean(so.IsPromoZeroControlTicket),
       alreadyProcessedInWinSpeed: true,
       reasonCode: nativeState.reasonCode,
     };
   }
 } else {
   const collision=(await confirmationQuery('SELECT TOP 1 SOID FROM dbo.SOHD WHERE DocuType=103 AND DocuNo=@ref',{ref:{type:sql.NVarChar(30),value:so.WfRef}})).recordset[0];
   // R12 K-F1: WINSpeed may have issued this number since the draft was saved (its counter passed it)
   const counterPassed=await bookCounterPassed(confirmationQuery,so.SoPrefix,so.WfRef);
   if(collision || counterPassed) {
     const previous=so.WfRef;so.WfRef=await allocateWorkflowRef(confirmationTx,so.SoPrefix);
     await confirmationQuery('UPDATE wf.SalesOrder SET WfRef=@ref,UpdatedBy=@updatedBy,UpdatedActorUserId=@updatedActor,UpdatedAt=GETUTCDATE() WHERE Id=@id',{ref:{type:sql.NVarChar(30),value:so.WfRef},updatedBy:{type:sql.Int,value:confirmStamp.userId},updatedActor:{type:sql.Int,value:confirmStamp.actorUserId},id:{type:sql.Int,value:so.Id}});
     await audit(confirmationTx,so.Id,user.sub,'WFREF_REASSIGNED','DRAFT','DRAFT',previous+' -> '+so.WfRef,ip);
   }
 }
 // Enforce Tier 1 (personal) & Tier 2 (central net stock) giveaway quota AFTER the drifted
 // auto-promote early-return above so physically weighed drafts still promote & quarantine excess.
 if (lines.some(l => l.IsGiveaway)) {
   const gwGoodIds = lines.filter(l => l.IsGiveaway && (l.GoodId || l.goodId)).map(l => String(l.GoodId || l.goodId));
   await acquireGiveawayLocksTx(confirmationQuery, { goodIds: gwGoodIds });
   const confirmQuota = await checkGiveawayQuota({
     queryFn: confirmationQuery,
     salesUserId: so.SalesUserId || req.user?.sub,
     lines,
     excludeSoId: so.Id,
   });
   if (!confirmQuota.ok) {
     const p = confirmQuota.problems[0] || {};
     const code = p.reason === 'CENTRAL_STOCK_INSUFFICIENT'
       ? 'GIVEAWAY_CENTRAL_STOCK_INSUFFICIENT'
       : p.reason === 'NO_BUDGET_LINE'
         ? 'GIVEAWAY_NO_BUDGET_LINE'
         : 'GIVEAWAY_QUOTA_INSUFFICIENT';
     throw Object.assign(new Error(quotaErrorMessage(confirmQuota.problems)), {
       status: 409,
       code,
       canBorrow: Boolean(p.canBorrow),
       problems: confirmQuota.problems,
     });
   }
 }
 const pickupResult=await calculateConfirmationPickupDue({explicitDate:explicitPickup || (so.PickupDueType==='EXPLICIT' ? normalizeDateString(so.PickupDueDate,{isWallClock:true}) : null),confirmedAt:new Date()});
 if(pickupResult.policy.strictMode && diffBangkokCalendarDays(pickupResult.pickupDueDate,getBangkokDateString())<0)fail('ไม่อนุญาตวันรับสินค้าในอดีต (Strict Mode)');
 const rebateDiscountAmt=Number(so.RebateDiscountAmt)||0;
 // The old sales-ledger balance is not the new customer shipment ledger.
 // Keep already-approved legacy claims usable, but never spend an additional
 // legacy ledger amount once the new pool is enabled.
 assertLegacyRebateAllowed(so);
 await verifyApprovedLegacyClaim(so,confirmationQuery);

 // R9-1: Reject if total discount exceeds bill subtotal
 const billSubtotal = lines.reduce((sum, l) => sum + (l.IsGiveaway ? 0 : Number(l.QtyTon || 0) * Number(l.PricePerTon || 0)), 0);
 if (rebateDiscountAmt > billSubtotal) {
   fail(`ยอดส่วนลด Rebate (฿${rebateDiscountAmt.toLocaleString()}) เกินมูลค่าสินค้าในบิล (฿${billSubtotal.toLocaleString()})`, 400);
 }
 await assertPriceBookLinesSellable({ lines, asOfDate: so.DeliveryDate || null, queryFn: confirmationQuery });
 await assertPricesAboveCost({ lines, asOfDate: so.DeliveryDate || null, rebateDiscountAmt, queryFn: confirmationQuery, isPromoZeroControlTicketValidated: isPromoZeroValidated });
 const isMixedOrder = isMixedCutTicketLines(lines);
 // 4-bucket ListNo order matching Migration 329 (wf.sp_ConfirmSalesOrder):
 //   Bucket 0: Paid commercial sale lines (dbo.SODT + SalesOrderLineExt)
 //   Bucket 1: Approved 1003/1004 fertilizer giveaway lines (dbo.SODT @ ฿0, FreeFlag='N' + SalesOrderLineExt IsGiveaway=1)
 //   Bucket 2: Excluded mixed cut-ticket lines (SalesOrderLineExt only)
 //   Bucket 3: Promo 1005 / Bag 1000 giveaway lines (SalesOrderLineExt only)
 const bucket0PaidLines = lines
   .filter(l => !l.IsGiveaway && (!isMixedOrder || !isCutTicketLine(l)))
   .sort((a, b) => Number(a.LineNum) - Number(b.LineNum));
 const bucket1FertGwLines = lines
   .filter(l => fertGiveawaySet.has(l) && String(l.GiveawayApprovalStatus || '').toUpperCase() === 'APPROVED')
   .sort((a, b) => Number(a.LineNum) - Number(b.LineNum));
 const bucket2ExcludedCutLines = isMixedOrder
   ? lines.filter(l => !l.IsGiveaway && isCutTicketLine(l)).sort((a, b) => Number(a.LineNum) - Number(b.LineNum))
   : [];
 const bucket3PromoBagLines = lines
   .filter(l => l.IsGiveaway && !bucket1FertGwLines.includes(l))
   .sort((a, b) => Number(a.LineNum) - Number(b.LineNum));
 const sodtDraftLines = [...bucket0PaidLines, ...bucket1FertGwLines];
 const sodtLineNoMap = new Map(sodtDraftLines.map((l, idx) => [l, idx + 1]));
 let rebatePriceDecisions=null, rebateQuery=null;
 if(process.env.REBATE_POOL_103_ENABLED==='true') {
   const missingModeLines = isPromoZeroValidated ? [] : lines.filter(l =>
     !l.IsGiveaway &&
     !l.IsRebateTicket &&
     !l.IsCouponDrawn &&
     !l.IsControlTicketDrawn &&
     !['POOL', 'CASH'].includes(l.RebatePricingMode)
   );
   if (missingModeLines.length > 0) {
     const defaultSettingRows = await confirmationQuery(
       `SELECT TOP 1 SettingValue FROM wf.SystemSetting WITH (NOLOCK) WHERE SettingKey = 'REBATE_DEFAULT_PRICING_MODE'`
     ).then(r => r.recordset || []).catch(() => []);
     const rawDefault = defaultSettingRows[0]?.SettingValue ?? 'POOL';
     const defaultMode = ['POOL', 'CASH'].includes(String(rawDefault || '').toUpperCase()) ? String(rawDefault).toUpperCase() : 'POOL';
     for (const l of missingModeLines) {
       await confirmationQuery(
         `UPDATE wf.SalesOrderLine SET RebatePricingMode = @mode
          WHERE SoId = @soId AND LineNum = @lineNum AND RebatePricingMode IS NULL`,
         {
           mode: { type: sql.VarChar(8), value: defaultMode },
           soId: { type: sql.Int, value: Number(so.Id) },
           lineNum: { type: sql.Int, value: Number(l.LineNum) },
         }
       );
       l.RebatePricingMode = defaultMode;
     }
   }
   let nextExtraLineNo = sodtDraftLines.length;
   const linesForRebate = lines.map(l => (
     sodtLineNoMap.has(l)
       ? { ...l, LineNum: sodtLineNoMap.get(l) }
       : { ...l, LineNum: ++nextExtraLineNo }
   ));
   const {transactionQuery:rebateTransactionQuery}=require('./rebate-sql');
   const {stageBookingInvoicePrices}=require('./rebate-booking-transaction');
   rebateQuery=rebateTransactionQuery(confirmationTx,sql);
   try {
     rebatePriceDecisions=await stageBookingInvoicePrices(rebateQuery,{draft:so,lines:linesForRebate,
       saleDate:getBangkokDateString(pickupResult.confirmedAt)});
   } catch (err) {
     if (err && typeof err === 'object') {
       if (err.draftId == null) err.draftId = Number(so.Id);
       if (err.wfRef == null && so.WfRef) err.wfRef = so.WfRef;
     }
     throw err;
   }
 }
 let newSoid=null;
      // 1. Persist pickup due date to draft before conversion
      await confirmationQuery(`
        UPDATE wf.SalesOrder
        SET PickupDueDate = @pDueDate,
            PickupDueType = @pDueType,
            ConfirmedAt = @confirmedAt,
            PickupPolicySnapshotId = @pSnapId,
            UpdatedBy = @updatedBy,
            UpdatedActorUserId = @updatedActor,
            UpdatedAt = GETUTCDATE()
        WHERE Id = @soId
      `, {
        soId: { type: sql.Int, value: so.Id },
        pDueDate: { type: sql.Date, value: pickupResult.pickupDueDate ? new Date(pickupResult.pickupDueDate) : null },
        pDueType: { type: sql.VarChar(20), value: pickupResult.pickupDueType },
        confirmedAt: { type: sql.DateTime2, value: pickupResult.confirmedAt },
        pSnapId: { type: sql.Int, value: pickupResult.pickupPolicySnapshotId },
        updatedBy: { type: sql.Int, value: confirmStamp.userId },
        updatedActor: { type: sql.Int, value: confirmStamp.actorUserId },
      });

      // 2. เรียก Stored Procedure เพื่อย้ายข้อมูลจาก wf.SalesOrder ไป SOHD (Winspeed)
      const spReq = new sql.Request(confirmationTx);
      spReq.input('SoId', sql.Int, so.Id);
      spReq.output('NewSoid', sql.VarChar(50));
      let spRes;
      try {
        spRes = await spReq.execute('wf.sp_ConfirmSalesOrder');
      } catch (spErr) {
        if (/FERTILIZER_GIVEAWAY_APPROVAL_REQUIRED/i.test(String(spErr?.message || ''))) {
          throw Object.assign(new Error('รายการแถมปุ๋ย (103→107) ต้องได้รับอนุมัติจากผู้จัดการ/ผู้บริหารก่อนยืนยัน'), {
            status: 409,
            code: 'FERTILIZER_GIVEAWAY_APPROVAL_REQUIRED',
          });
        }
        throw spErr;
      }
      
      newSoid = spRes.output.NewSoid;
      if (!newSoid) throw new Error('ย้ายข้อมูลไปยัง Winspeed ไม่สำเร็จ (ไม่ได้ SOID กลับมา)');

      // Auto-issue AI (119) approval atomically inside confirmation via wf stored procedure (ownership chaining)
      let issuedAiNo = null;
      const aiProcCheck = (await confirmationQuery(
        `SELECT CASE WHEN OBJECT_ID('wf.usp_AutoIssueBookingAI', 'P') IS NOT NULL THEN 1 ELSE 0 END AS HasProc`
      )).recordset?.[0];
      if (Number(aiProcCheck?.HasProc || 0) === 1) {
        const aiReq = new sql.Request(confirmationTx);
        aiReq.input('SOID', sql.Int, Number(newSoid));
        aiReq.input('UserId', sql.Int, Number(req.user?.sub || req.user?.id || 0));
        aiReq.input('AuditUser', sql.NVarChar(100), auditUser(req.user));
        aiReq.output('AiNo', sql.VarChar(30));
        try {
          const aiRes = await aiReq.execute('wf.usp_AutoIssueBookingAI');
          const rawAi = aiRes?.output?.AiNo ?? aiRes?.recordset?.[0]?.AiNo ?? null;
          issuedAiNo = rawAi ? String(rawAi).trim() : null;
        } catch (aiErr) {
          const code = /\b(ND_AI_APPROVER_(?:UNCONFIGURED|UNRESOLVED|AMBIGUOUS))\b/.exec(String(aiErr?.message || ''))?.[1];
          if (code && AI_APPROVER_ERROR_MESSAGES[code]) {
            throw Object.assign(new Error(`${AI_APPROVER_ERROR_MESSAGES[code]} (${code})`), { status: 409, code });
          }
          throw aiErr;
        }
      }
      if(rebatePriceDecisions && rebatePriceDecisions.length) {
        const {finalizeBookingPriceSnapshots}=require('./rebate-booking-transaction');
        // Ticket / drawn / approved ฿0 fertilizer giveaway lines in dbo.SODT have no price decision.
        const ticketLineNos = sodtDraftLines
          .map((l, i) => (l.IsRebateTicket || (!isMixedOrder && isCutTicketLine(l)) || fertGiveawaySet.has(l)) ? i + 1 : null)
          .filter(Boolean);
        await finalizeBookingPriceSnapshots(rebateQuery,{bookingId:newSoid,decisions:rebatePriceDecisions,ticketLineNos});
      }
      // Owner, 22 Nov 2026: a Rebate ticket line deducts its tickets when the 103 is issued (migration 258).
      if(lines.some(l=>l.IsRebateTicket)) {
        const {transactionQuery:ticketTransactionQuery}=require('./rebate-sql');
        const window=await require('./global-data-window-store').readGlobalDataWindow();
        await require('./rebate-ticket-lines').reserveTicketLinesAtConfirm(ticketTransactionQuery(confirmationTx,sql),{
          user,bookingId:Number(newSoid),draft:so,lines,startDate:window.businessDate});
      }

      // 3. Ensure native SO preserves PickupDueDate, PickupDueType, ConfirmedAt, PickupPolicySnapshotId, NoTruckRequired (SO-03, C1)
      // R9-8: Remove redundant UPDATE dbo.SOHD SET TransRegistration (sp_ConfirmSalesOrder already wrote the plate)
      const { hasAttributionColumns } = require('./sales-attribution');
      const hasPromoZeroExtCol = await hasColumn(confirmationQuery, 'wf.SalesOrderExt', 'IsPromoZeroControlTicket');
      const hasAttrExtCols = await hasAttributionColumns(confirmationQuery, 'wf.SalesOrderExt');
      await confirmationQuery(`
        UPDATE wf.SalesOrderExt
        SET SourceDraftId = @sourceDraftId,
            PickupDueDate = @pDueDate,
            PickupDueType = @pDueType,
            ConfirmedAt = @confirmedAt,
            PickupPolicySnapshotId = @pSnapId,
            NoTruckRequired = @noTruckRequired,
            AppliedRebateClaimId = @appliedRebateClaimId,
            ClaimDiscountAmt = @claimDiscountAmt,
            SplitSpecified = @splitSpecified,
            ${hasPromoZeroExtCol ? 'IsPromoZeroControlTicket = @isPromoZeroControlTicket,' : ''}
            ${hasAttrExtCols ? 'CustomerPrimaryEmpId = COALESCE(CustomerPrimaryEmpId, @customerPrimaryEmpId), CustomerPrimarySalesUserId = COALESCE(CustomerPrimarySalesUserId, @customerPrimarySalesUserId), ResolvedEmpId = COALESCE(ResolvedEmpId, @resolvedEmpId), EmpIdSource = COALESCE(EmpIdSource, @empIdSource),' : ''}
            EnteredActorUserId = COALESCE(EnteredActorUserId, @enteredActorUserId),
            UpdatedBy = @updatedBy,
            UpdatedActorUserId = @updatedActor,
            UpdatedAt = GETUTCDATE()
        WHERE SOID = @newSoid;
      `, {
        newSoid: { type: sql.VarChar(50), value: String(newSoid) },
        sourceDraftId: {type:sql.Int,value:so.Id},
        pDueDate: { type: sql.Date, value: pickupResult.pickupDueDate ? new Date(pickupResult.pickupDueDate) : null },
        pDueType: { type: sql.VarChar(20), value: pickupResult.pickupDueType },
        confirmedAt: { type: sql.DateTime2, value: pickupResult.confirmedAt },
        pSnapId: { type: sql.Int, value: pickupResult.pickupPolicySnapshotId },
        noTruckRequired: { type: sql.Bit, value: isControlTicket ? 1 : (so.NoTruckRequired ? 1 : 0) },
        appliedRebateClaimId: { type: sql.Int, value: so.AppliedRebateClaimId ? Number(so.AppliedRebateClaimId) : null },
        claimDiscountAmt: { type: sql.Decimal(12, 2), value: Number(so.ClaimDiscountAmt || 0) },
        splitSpecified: { type: sql.Bit, value: so.SplitSpecified ? 1 : 0 },
        ...(hasPromoZeroExtCol ? { isPromoZeroControlTicket: { type: sql.Bit, value: isPromoZeroValidated ? 1 : 0 } } : {}),
        ...(hasAttrExtCols ? {
          customerPrimaryEmpId: { type: sql.Int, value: so.CustomerPrimaryEmpId ? Number(so.CustomerPrimaryEmpId) : null },
          customerPrimarySalesUserId: { type: sql.Int, value: so.CustomerPrimarySalesUserId ? Number(so.CustomerPrimarySalesUserId) : null },
          resolvedEmpId: { type: sql.Int, value: so.ResolvedEmpId ? Number(so.ResolvedEmpId) : null },
          empIdSource: { type: sql.NVarChar(40), value: so.EmpIdSource || null },
        } : {}),
        enteredActorUserId: { type: sql.Int, value: so.EnteredActorUserId ? Number(so.EnteredActorUserId) : null },
        updatedBy: { type: sql.Int, value: confirmStamp.userId },
        updatedActor: { type: sql.Int, value: confirmStamp.actorUserId }
      });

      const allSortedDraftLines = [
        ...bucket0PaidLines,
        ...bucket1FertGwLines,
        ...bucket2ExcludedCutLines,
        ...bucket3PromoBagLines,
      ];
      const isSplitSpecified = Boolean(so.SplitSpecified);
      for (let idx = 0; idx < allSortedDraftLines.length; idx++) {
        const dl = allSortedDraftLines[idx];
        const isFertGiveaway = fertGiveawaySet.has(dl) || (Boolean(dl.IsGiveaway) && Number(dl.QtyTon || 0) > 0);
        if (dl.IsGiveaway && !isFertGiveaway) continue;
        const listNo = idx + 1;
        const masterQty = dl.MasterQty == null && dl.ChildQty == null
          ? Number(dl.QtyTon || 0)
          : Number(dl.MasterQty || 0);
        const childQty = Number(dl.ChildQty || 0);
        const salesMasterQty = isSplitSpecified ? masterQty : null;
        const salesChildQty = isSplitSpecified ? childQty : null;
        await confirmationQuery(`
          IF EXISTS (SELECT 1 FROM wf.SalesOrderLineExt WHERE SOID = @soid AND ListNo = @listNo)
            UPDATE wf.SalesOrderLineExt
            SET MasterQty = @masterQty,
                ChildQty = @childQty,
                SalesMasterQty = @salesMasterQty,
                SalesChildQty = @salesChildQty,
                IsGiveaway = CASE WHEN @isGiveaway = 1 THEN 1 ELSE IsGiveaway END
            WHERE SOID = @soid AND ListNo = @listNo;
          ELSE
            INSERT INTO wf.SalesOrderLineExt (SOID, ListNo, IsGiveaway, MasterQty, ChildQty, SalesMasterQty, SalesChildQty)
            VALUES (@soid, @listNo, @isGiveaway, @masterQty, @childQty, @salesMasterQty, @salesChildQty);
        `, {
          soid: { type: sql.VarChar(50), value: String(newSoid) },
          listNo: { type: sql.Int, value: listNo },
          isGiveaway: { type: sql.Bit, value: isFertGiveaway ? 1 : 0 },
          masterQty: { type: sql.Decimal(12, 3), value: masterQty },
          childQty: { type: sql.Decimal(12, 3), value: childQty },
          salesMasterQty: { type: sql.Decimal(12, 3), value: salesMasterQty },
          salesChildQty: { type: sql.Decimal(12, 3), value: salesChildQty },
        });
      }

      // 4. Carry over coupon reservations from draft SO to confirmed native SOID
      await confirmationQuery(`
        UPDATE wf.CouponReservation
        SET CarrierSoId = @newSoid,
            CarrierDocuNo = @wfRef,
            ExpiresAt = NULL,
            UpdatedAt = GETUTCDATE()
        WHERE CarrierSoId = @oldSoId
      `, {
        newSoid: { type: sql.VarChar(50), value: String(newSoid) },
        oldSoId: { type: sql.VarChar(50), value: String(so.Id) },
        wfRef: {type:sql.VarChar(50),value:so.WfRef}
      });


    // ตั๋วปุ๋ยไม่ได้ออกที่ขั้นนี้ — sp_ConfirmSalesOrder สร้างใบสั่งจอง (103)
    // และตั๋วผูกกับใบส่งขาย (104) เท่านั้น (111,210 แถวในระบบเป็น 104 ล้วน
    // ส่วนใบสั่งจองจริง 61,439 ใบเป็น CouponFlag='N' ทุกใบ ซึ่งถูกต้องแล้ว)
    // ใบส่งขายกับตั๋วเกิดตอนเจ้าหน้าที่เปิดเอกสารต่อใน WINSpeed · ดู 098/099

    if (true) {
      await confirmationQuery(`
        UPDATE q
        SET q.Status = 'CONVERTED',
            q.ConvertedSoId = COALESCE(q.ConvertedSoId, @sourceSoId),
            q.UpdatedBy = @updatedBy,
            q.UpdatedActorUserId = @updatedActor,
            q.UpdatedAt = GETUTCDATE()
        FROM wf.Quotation q
        WHERE q.Status = 'ACCEPTED'
          AND EXISTS (
            SELECT 1
            FROM wf.QuotationSourceSO src
            WHERE src.QuoteId = q.Id
              AND src.SoId = @sourceSoId
          )
          AND NOT EXISTS (
            SELECT 1
            FROM wf.QuotationSourceSO src
            LEFT JOIN wf.SalesOrder draftSo ON draftSo.Id = src.SoId
            WHERE src.QuoteId = q.Id
              AND draftSo.Status = 'DRAFT'
          )
      `, {
        sourceSoId: { type: sql.Int, value: so.Id },
        updatedBy: { type: sql.Int, value: confirmStamp.userId },
        updatedActor: { type: sql.Int, value: confirmStamp.actorUserId },
      });
    }

    // 2. (Moved to SHIPPED) ตั้ง Rebate accrual
    // await bookRebateAccrual({ ...so, Id: newSoid }, lines, req.user.sub);

    // R9-1: Separate claim-sourced amount from ledger-sourced "เบิก Rebate มาใช้" amount
    const claimDiscountAmt = Number(so.ClaimDiscountAmt || 0);
    const ledgerDiscountToConsume = Math.max(0, rebateDiscountAmt - claimDiscountAmt);

    // 2.5 Consume Rebate (FIFO) - only for the ledger portion to avoid double deduction!
    if (ledgerDiscountToConsume > 0) {
      await consumeRebateAccrual(so.CustId, newSoid, ledgerDiscountToConsume, confirmationQuery);
    }

    // 2.6 Advance applied rebate claim status to CN_ISSUED (R10-2, R10.1-1: Fail closed if unverified; wf.RebateClaim has no UpdatedAt)
    // L-3: Set RemainingAmt = 0, store WinSpeed DocuNo (e.g. I69-04233) in AppliedSoDocuNo, and append SOID in Note
    const appliedClaimId = so.AppliedRebateClaimId ? Number(so.AppliedRebateClaimId) : null;
    if (appliedClaimId) {
      const docR = await confirmationQuery(`SELECT DocuNo FROM dbo.SOHD WHERE SOID = @soid`, {
        soid: { type: sql.VarChar(50), value: String(newSoid) }
      });
      const resolvedDocuNo = docR.recordset?.[0]?.DocuNo || so.WfRef || String(newSoid);

      await advanceAppliedClaimAtConfirm(confirmationQuery, {
        claimId: appliedClaimId,
        draftId: so.Id,
        custId: String(so.CustId),
        docuNo: resolvedDocuNo,
        soid: newSoid
      });
    }

    // 2.7 Auto-deduct Giveaway Quota (FR-AutoDeduct, U-4, U-5)
    // GoodGroupID = 1000 ("กระสอบ (แถม)") is exempt from regional giveaway quota withdrawals.
    await deductGiveawayWithdrawalsAtConfirm({
      confirmationQuery,
      lines,
      so,
      req,
      newSoid,
    });

    // 3. Audit log (บันทึกโดยใช้ newSoid)
    await audit(confirmationTx, newSoid, req.user.sub, 'CONFIRMED', 'DRAFT', 'CONFIRMED', null, req.ip);
    await captureBookingOrigin({query:confirmationQuery,soid:newSoid,sourceDraftId:so.Id,salesUserId:so.SalesUserId,user});
    
    // ยกเลิก 03/09/2569 — ไม่ผลักใบชั่งล่วงหน้าเข้า MySQL อีกแล้ว
    // insertPreWeighTicket(so).catch(err => console.error('[truckscale] Push error:', err));
    
    // เดินตัวนับของ WINSpeed ให้ทันเลขที่แอปเพิ่งออกไป ไม่งั้นหน้าจอ WINSpeed
    // จะเสนอเลขที่ถูกใช้ไปแล้วให้พนักงานคนถัดไป
    await advanceDocuNoCounter(so.WfRef, {query: confirmationQuery, strict: true});

    // ขั้นนี้สร้างหรือปลด Hold แถวใน dbo.SOHD ผ่าน sp_ConfirmSalesOrder — เอกสารที่โผล่ใน
    // WINSpeed โดยไม่มีรอยว่าใครสร้าง คือสิ่งที่ผู้ตรวจถามหาเป็นอันดับแรก
    const aiNoteSuffix = issuedAiNo ? ` · ออก AI ${issuedAiNo}` : '';
    await writeAudit({ screen: SCREEN.SO_CONFIRM, action: so.ReservedSOID ? 'U' : 'I', docuNo: so.WfRef,
      docuDate: so.DeliveryDate || new Date(), refId: newSoid, username: auditUser(req.user),
      note: so.ReservedSOID
        ? `ยืนยันใบสั่งขายจากแอปและปลด Hold (OnHold=N · ลูกค้า ${so.CustId})${aiNoteSuffix}`
        : `ยืนยันใบสั่งขายจากแอป (ลูกค้า ${so.CustId})${aiNoteSuffix}` }, {query: confirmationQuery, strict: true});

    // FR-029 outbox: reliable integration event (idempotent ต่อ SO)
    await enqueue('SO_CONFIRMED', newSoid, { soId: newSoid, custId: so.CustId, by: req.user.sub }, `SO_CONFIRMED:${newSoid}`, {query: confirmationQuery, strict: true});
    return ({
      id: newSoid,
      wfRef: so.WfRef,
      isControlTicket: Boolean(isControlTicket),
      isPromoZeroControlTicket: Boolean(isPromoZeroValidated),
      status: 'CONFIRMED',
      aiNo: issuedAiNo,
      pickupDueDate: pickupResult.pickupDueDate,
      pickupDueType: pickupResult.pickupDueType,
      confirmedAt: pickupResult.confirmedAt,
      pickupPolicySnapshotId: pickupResult.pickupPolicySnapshotId,
    });

}

async function allocateWorkflowRef(tx, soPrefix) {
  const yy = (new Date().getFullYear() + 543 - 2500).toString().slice(-2);
  const prefixYear = `${soPrefix}${yy}`;
  // UPDLOCK + HOLDLOCK บน wf.SalesOrder ทำให้คำขอที่เข้ามาพร้อมกันเข้าคิวกัน
  // ตัวที่สองจะรอจนตัวแรก commit แล้วจึงเห็นแถวใหม่และคำนวณ MAX ได้ถูก
  // dbo.SOHD อ่านด้วย NOLOCK เท่านั้น — ห้ามล็อกตารางของ WINSpeed
  const maxResult = await tx.request()
    .input('prefixYear', sql.NVarChar(10), prefixYear)
    .query(`
      SELECT ISNULL(MAX(RefSuffix), 0) AS MaxSuffix
      FROM (
        SELECT CASE
          WHEN SUBSTRING(WfRef, LEN(@prefixYear) + 2, 20) NOT LIKE '%[^0-9]%'
           AND SUBSTRING(WfRef, LEN(@prefixYear) + 2, 20) <> ''
           AND LEN(SUBSTRING(WfRef, LEN(@prefixYear) + 2, 20)) <= 15
          THEN CONVERT(BIGINT, SUBSTRING(WfRef, LEN(@prefixYear) + 2, 20))
        END AS RefSuffix
        FROM wf.SalesOrder WITH (UPDLOCK, HOLDLOCK)
        WHERE WfRef LIKE @prefixYear + '-%'
        UNION ALL
        SELECT CASE
          WHEN SUBSTRING(DocuNo, LEN(@prefixYear) + 2, 20) NOT LIKE '%[^0-9]%'
           AND SUBSTRING(DocuNo, LEN(@prefixYear) + 2, 20) <> ''
           AND LEN(SUBSTRING(DocuNo, LEN(@prefixYear) + 2, 20)) <= 15
          THEN CONVERT(BIGINT, SUBSTRING(DocuNo, LEN(@prefixYear) + 2, 20))
        END AS RefSuffix
        FROM dbo.SOHD WITH (NOLOCK)
        WHERE DocuType = 103 AND DocuNo LIKE @prefixYear + '-%'
      ) refs
      WHERE RefSuffix IS NOT NULL;
    `);
  // เดินทีละหนึ่ง
  //
  // เดิมเป็น MAX + NEXT VALUE FOR wf.WfRefSeq ซึ่ง WfRefSeq เป็นตัวนับที่โตขึ้นเรื่อย ๆ
  // ไม่เคยรีเซ็ต ผลคือช่องว่างของเลขที่เอกสาร **ขยายแบบทวีคูณ** เพราะเลขที่เพิ่งจอง
  // กลายเป็น MAX ของรอบถัดไป แล้วถูกบวกด้วยค่าลำดับที่โตขึ้นอีก
  //
  //   วัดจริงบน UAT — เริ่มที่ I69-02422 สร้างสามใบติดกันได้
  //     I69-02425 · I69-02428 · I69-02432
  //   สามใบกินเลขไป 10 หมายเลข ข้ามทิ้ง 7 หมายเลข
  //
  // เลขที่เอกสารขายเป็นหลักฐานทางภาษี ช่องว่างต้องอธิบายได้เสมอว่าหายไปไหน
  // ความปลอดภัยจากการชนกันมาจาก unique index บน WfRef คู่กับการล็อกด้านบน
  // ไม่ใช่จากการเว้นช่วงเลขทิ้งไว้
  // R12 K-F1: WINSpeed's own counter for this prefix (I or K, whichever table holds it now)
  // is the third source, so the app never issues a number WINSpeed already gave out
  const runQuery = (text, inputs = {}) => {
    const r = tx.request();
    for (const [k, v] of Object.entries(inputs)) r.input(k, v.type, v.value);
    return r.query(text);
  };
  const counterSuffix = await bookCounterSuffix(runQuery, soPrefix, prefixYear);
  const nextSuffix = Math.max(Number(maxResult.recordset?.[0]?.MaxSuffix || 0), counterSuffix) + 1;
  return `${prefixYear}-${String(nextSuffix).padStart(5, '0')}`;
}

async function bookCounterSuffix(queryFn, soPrefix, prefixYear) {
  const runCode = RUN_CODE_BY_PREFIX[String(soPrefix || '').slice(0, 1)];
  if (!runCode) return 0;
  try {
    const { lastNo } = await readBookCounter(queryFn, runCode, soPrefix);
    const m = new RegExp(`^${prefixYear}-(\\d{5})$`).exec(String(lastNo || ''));
    return m ? Number(m[1]) : 0;
  } catch {
    return 0;
  }
}

async function bookCounterPassed(queryFn, soPrefix, wfRef) {
  const ref = String(wfRef || '');
  const m = /^([IK]\d{2})-(\d{5})$/.exec(ref);
  if (!m) return false;
  return (await bookCounterSuffix(queryFn, soPrefix, m[1])) >= Number(m[2]);
}

async function audit(tx, soId, userId, action, fromStatus, toStatus, note, ipAddress) {
  // R12 item 4: record the Access As actor next to the effective user (column from migration 144)
  const { currentActorId, hasColumn } = require('./request-context');
  const withActor = await hasColumn(wfQuery, 'wf.SalesOrderAudit', 'ActorUserId');
  const sqlStr = withActor ? `
    INSERT INTO wf.SalesOrderAudit (SoId, UserId, Action, FromStatus, ToStatus, Note, IpAddress, ActorUserId)
    VALUES (@soId, @userId, @action, @fromStatus, @toStatus, @note, @ip, @actorUserId)
  ` : `
    INSERT INTO wf.SalesOrderAudit (SoId, UserId, Action, FromStatus, ToStatus, Note, IpAddress)
    VALUES (@soId, @userId, @action, @fromStatus, @toStatus, @note, @ip)
  `;
  const params = {
    ...(withActor ? { actorUserId: { type: sql.Int, value: currentActorId() ?? userId } } : {}),
    soId:       { type: sql.VarChar(50),  value: String(soId) },
    userId:     { type: sql.Int,          value: userId },
    action:     { type: sql.NVarChar(50), value: action },
    fromStatus: { type: sql.NVarChar(20), value: fromStatus || null },
    toStatus:   { type: sql.NVarChar(20), value: toStatus || null },
    note:       { type: sql.NVarChar(500),value: note || null },
    ip:         { type: sql.NVarChar(45), value: ipAddress || null },
  };

  if (tx && typeof tx.request === 'function') {
    const req = tx.request();
    for (const [k, { type, value }] of Object.entries(params)) req.input(k, type, value);
    await req.query(sqlStr);
  } else {
    await wfQuery(sqlStr, params);
  }
}

async function consumeRebateAccrual(custId, newSoid, rebateDiscountAmt, queryFn = wfQuery) {
  if (!rebateDiscountAmt || rebateDiscountAmt <= 0) return;
  let remainingToDeduct = Number(rebateDiscountAmt);

  const ledgersR = await queryFn(
    `SELECT Id, RemainingAmt FROM wf.RebateLedger WITH (UPDLOCK,HOLDLOCK) 
     WHERE CustId = @custId AND Status = 'PENDING' AND RemainingAmt > 0 AND ReversedFlag = 0 
     ORDER BY CreatedAt ASC`,
    { custId: { type: sql.VarChar(20), value: String(custId || '') } }
  );

  const availableCents = ledgersR.recordset.reduce((sum,row) => sum + Math.round(Number(row.RemainingAmt)*100),0);
  if (availableCents < Math.round(remainingToDeduct*100)) {
    const error = new Error('ยอด Rebate คงเหลือไม่เพียงพอ');
    error.status = 409;
    throw error;
  }
  for (const ledger of ledgersR.recordset) {
    if (remainingToDeduct <= 0) break;
    
    const deduct = Math.min(remainingToDeduct, Number(ledger.RemainingAmt));
    remainingToDeduct -= deduct;
    
    await queryFn(
      `UPDATE wf.RebateLedger 
       SET RemainingAmt = RemainingAmt - @deduct,
           Status = CASE WHEN RemainingAmt - @deduct <= 0 THEN 'CLAIMED' ELSE Status END
       WHERE Id = @id`,
      { deduct: { type: sql.Decimal(12,2), value: deduct }, id: { type: sql.Int, value: ledger.Id } }
    );
    
    await queryFn(
      `INSERT INTO wf.RebateUsage (LedgerId, AppliedSOID, DeductedAmt) VALUES (@ledgerId, @soid, @deduct)`,
      { ledgerId: { type: sql.Int, value: ledger.Id }, soid: { type: sql.VarChar(50), value: newSoid }, deduct: { type: sql.Decimal(12,2), value: deduct } }
    );
  }
}


async function deductGiveawayWithdrawalsAtConfirm({ confirmationQuery, lines = [], so = {}, req = {}, newSoid }) {
  const giveawayLines = (lines || []).filter(l => l && (l.IsGiveaway || l.isGiveaway));
  const targetSalesUserId = so.SalesUserId || req.user?.sub;
  for (const gl of giveawayLines) {
    const goodId = gl.GoodId || gl.goodId;
    const cat = await classifyGiveawayCatalogGood(confirmationQuery, goodId);
    if (cat.found && (!cat.isCatalogGiveaway || cat.isBagGiveaway || cat.isFertilizerGood)) {
      // Non-catalog giveaways (e.g., fertilizer 1003/1004) and bag giveaways (1000) never deduct regional giveaway quota.
      continue;
    }

    let mapBrand = null;
    let mapItem = null;
    try {
      const mapRows = (await confirmationQuery(`
        SELECT Brand, ItemName FROM wf.GiveawayItemMapping
        WHERE GoodID = @g AND ISNUMERIC(Brand) = 0 AND ItemName NOT IN (N'รถเกษตร', N'ปุ๋ยเทพ')
        ORDER BY Id ASC
      `, { g: { type: sql.VarChar(50), value: String(goodId) } })).recordset;
      if (mapRows && mapRows.length > 0) {
        mapBrand = mapRows[0].Brand;
        mapItem = mapRows[0].ItemName;
      }
    } catch {}

    const matched = matchGiveawayItem({
      goodId,
      goodName: gl.GoodName || gl.goodName,
      brand: mapBrand,
      itemName: mapItem,
    });

    let y = new Date().getFullYear();
    if (y < 2500) y += 543;
    let regRow = (await confirmationQuery(`SELECT TOP 1 Region, EmpId, EmpCode FROM wf.GiveawayBudget WHERE SalesUserId=@su AND PeriodYear=@y`, { su: { type: sql.Int, value: targetSalesUserId }, y: { type: sql.Int, value: y } })).recordset?.[0];
    if (!regRow && req.user?.sub) {
      regRow = (await confirmationQuery(`SELECT TOP 1 Region, EmpId, EmpCode FROM wf.GiveawayBudget WHERE SalesUserId=@su AND PeriodYear=@y`, { su: { type: sql.Int, value: req.user.sub }, y: { type: sql.Int, value: y } })).recordset?.[0];
    }
    if (!regRow && targetSalesUserId) {
      try {
        const userRow = (await confirmationQuery(`
          SELECT TOP 1 u.EmpId, e.EmpCode, sr.RegionName AS Region
          FROM wf.AppUser u WITH (NOLOCK)
          LEFT JOIN dbo.EMEmp e WITH (NOLOCK) ON e.EmpID = u.EmpId
          OUTER APPLY (
            SELECT TOP 1 x.RegionCode FROM wf.UserSaleArea x
            WHERE x.UserId = u.Id ORDER BY x.IsPrimary DESC, x.Id ASC
          ) ua
          LEFT JOIN wf.SaleRegion sr ON sr.RegionCode = ua.RegionCode
          WHERE u.Id = @su
        `, { su: { type: sql.Int, value: targetSalesUserId } })).recordset?.[0];
        if (userRow) {
          regRow = {
            Region: userRow.Region || 'ส่วนกลาง',
            EmpId: userRow.EmpId != null ? String(userRow.EmpId) : null,
            EmpCode: userRow.EmpCode || null,
          };
        }
      } catch { /* fallback below */ }
    }
    if (!regRow) {
      regRow = { Region: 'ส่วนกลาง', EmpId: null, EmpCode: null };
    }
    {
      // U-4: เขียนชื่อตรา/รายการ/รหัสสินค้าตามบรรทัดงบจริงเพื่อให้ยอดเบิกตัดงบบรรทัดเดียวกับที่ตรวจโควต้า
      const budgetRows = (await confirmationQuery(
        `SELECT * FROM wf.GiveawayBudget WHERE Region=@rg AND PeriodYear=@y`,
        { rg: { type: sql.NVarChar(60), value: regRow.Region }, y: { type: sql.Int, value: y } }
      )).recordset || [];
      const userSpecificRows = budgetRows.filter(r => Number(r.SalesUserId) === Number(targetSalesUserId));
      const budgetPool = userSpecificRows.length > 0 ? [...userSpecificRows, ...budgetRows.filter(r => r.SalesUserId == null)] : budgetRows;
      const budgetLine = findMatchingQuota({ goodId, goodName: gl.GoodName || gl.goodName, brand: mapBrand, itemName: mapItem }, budgetPool);
      if (budgetLine) { matched.brand = budgetLine.Brand; matched.itemName = budgetLine.ItemName; }
      const pieceQty = linePieces(gl);
      const goodIdVal = budgetLine?.GoodId ?? gl.GoodId ?? gl.goodId ?? null;
      const goodCodeVal = budgetLine?.GoodCode ?? gl.GoodCode ?? gl.goodCode ?? null;
      const goodNameVal = budgetLine?.GoodName ?? gl.GoodName ?? gl.goodName ?? null;
      const hasWdGoodCol = Boolean((await confirmationQuery(
        `SELECT COL_LENGTH('wf.GiveawayWithdrawal', 'GoodId') AS Len`
      )).recordset?.[0]?.Len);
      const hasWdIssueDateCol = Boolean((await confirmationQuery(
        `SELECT COL_LENGTH('wf.GiveawayWithdrawal', 'IssueDate') AS Len`
      )).recordset?.[0]?.Len);
      if (hasWdGoodCol && hasWdIssueDateCol) {
        await confirmationQuery(`
          INSERT INTO wf.GiveawayWithdrawal (SalesUserId, EmpId, EmpCode, Region, PeriodYear, IssueMonth, IssueDate, Brand, ItemName, GoodId, GoodCode, GoodName, Qty, CustId, SoId, Note, Source, ReconciledStatus)
          VALUES (@su, @ei, @ec, @rg, @y, @mo, CONVERT(DATE, DATEADD(hour, 7, GETUTCDATE())), @br, @it, @gid, @gc, @gn, @qy, @cu, @so, @nt, 'APP', N'UNMATCHED')
        `, {
          su: { type: sql.Int, value: targetSalesUserId },
          ei: { type: sql.NVarChar(20), value: regRow.EmpId || null },
          ec: { type: sql.NVarChar(20), value: regRow.EmpCode || null },
          rg: { type: sql.NVarChar(60), value: regRow.Region },
          y: { type: sql.Int, value: y },
          mo: { type: sql.Int, value: new Date().getMonth() + 1 },
          br: { type: sql.NVarChar(50), value: matched.brand },
          it: { type: sql.NVarChar(100), value: matched.itemName },
          gid: { type: sql.VarChar(50), value: goodIdVal != null ? String(goodIdVal) : null },
          gc: { type: sql.NVarChar(50), value: goodCodeVal || null },
          gn: { type: sql.NVarChar(200), value: goodNameVal || null },
          qy: { type: sql.Decimal(12,2), value: pieceQty },
          cu: { type: sql.NVarChar(20), value: so.CustId ? String(so.CustId) : null },
          so: { type: sql.Int, value: Number(newSoid) },
          nt: { type: sql.NVarChar(300), value: `ตัดโควต้าอัตโนมัติจากบิล ${so.WfRef || so.Id}` },
        });
      } else if (hasWdGoodCol) {
        await confirmationQuery(`
          INSERT INTO wf.GiveawayWithdrawal (SalesUserId, EmpId, EmpCode, Region, PeriodYear, IssueMonth, Brand, ItemName, GoodId, GoodCode, GoodName, Qty, CustId, SoId, Note, Source)
          VALUES (@su, @ei, @ec, @rg, @y, @mo, @br, @it, @gid, @gc, @gn, @qy, @cu, @so, @nt, 'APP')
        `, {
          su: { type: sql.Int, value: targetSalesUserId },
          ei: { type: sql.NVarChar(20), value: regRow.EmpId || null },
          ec: { type: sql.NVarChar(20), value: regRow.EmpCode || null },
          rg: { type: sql.NVarChar(60), value: regRow.Region },
          y: { type: sql.Int, value: y },
          mo: { type: sql.Int, value: new Date().getMonth() + 1 },
          br: { type: sql.NVarChar(50), value: matched.brand },
          it: { type: sql.NVarChar(100), value: matched.itemName },
          gid: { type: sql.VarChar(50), value: goodIdVal != null ? String(goodIdVal) : null },
          gc: { type: sql.NVarChar(50), value: goodCodeVal || null },
          gn: { type: sql.NVarChar(200), value: goodNameVal || null },
          qy: { type: sql.Decimal(12,2), value: pieceQty },
          cu: { type: sql.NVarChar(20), value: so.CustId ? String(so.CustId) : null },
          so: { type: sql.Int, value: Number(newSoid) },
          nt: { type: sql.NVarChar(300), value: `ตัดโควต้าอัตโนมัติจากบิล ${so.WfRef || so.Id}` },
        });
      } else {
        await confirmationQuery(`
          INSERT INTO wf.GiveawayWithdrawal (SalesUserId, EmpId, EmpCode, Region, PeriodYear, IssueMonth, Brand, ItemName, Qty, CustId, SoId, Note, Source)
          VALUES (@su, @ei, @ec, @rg, @y, @mo, @br, @it, @qy, @cu, @so, @nt, 'APP')
        `, {
          su: { type: sql.Int, value: targetSalesUserId },
          ei: { type: sql.NVarChar(20), value: regRow.EmpId || null },
          ec: { type: sql.NVarChar(20), value: regRow.EmpCode || null },
          rg: { type: sql.NVarChar(60), value: regRow.Region },
          y: { type: sql.Int, value: y },
          mo: { type: sql.Int, value: new Date().getMonth() + 1 },
          br: { type: sql.NVarChar(50), value: matched.brand },
          it: { type: sql.NVarChar(100), value: matched.itemName },
          qy: { type: sql.Decimal(12,2), value: pieceQty },
          cu: { type: sql.NVarChar(20), value: so.CustId ? String(so.CustId) : null },
          so: { type: sql.Int, value: Number(newSoid) },
          nt: { type: sql.NVarChar(300), value: `ตัดโควต้าอัตโนมัติจากบิล ${so.WfRef || so.Id}` },
        });
      }
    }
  }
}

module.exports={confirmDraft,deductGiveawayWithdrawalsAtConfirm,lockConfirmationResource,allocateWorkflowRef,consumeRebateAccrual,advanceAppliedClaimAtConfirm,assertLegacyRebateAllowed,verifyApprovedLegacyClaim};
