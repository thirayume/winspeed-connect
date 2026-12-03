'use strict';

// Transaction primitive for a reviewed 103 pricing decision. Not mounted as a
// route until the preview, booking gate and shipment ledger are integrated.
// The query must run inside the caller's transaction; user must come from the
// trusted authentication/identity-mapping middleware, never from request JSON.
const { hasPermission, hasRole } = require('./role-capabilities');
const { approvalIdentity, managerApprovesOwn } = require('./approval-identity');
const { businessIds, actorPerspective } = require('./business-identity');
const { getVisibleScope, inScope } = require('./visible-scope');
const { prepareRebateBookingDecisions } = require('./rebate-booking-decisions');
const { readDecisionLimits } = require('./rebate-price-authority');

function fail(code, status=409) { throw Object.assign(new Error(code), {code,status}); }
const positive=n=>Number.isSafeInteger(n) && n>0 && n<=2147483647;

async function resolveMissingRebateModes(query, lines, { persistDraftId = null } = {}) {
  const missing = (lines || []).filter(
    l =>
      !l.IsGiveaway &&
      !l.IsRebateTicket &&
      !l.IsCouponDrawn &&
      !l.IsControlTicketDrawn &&
      !['POOL', 'CASH'].includes(l.RebatePricingMode)
  );
  if (missing.length === 0) return lines;

  const settingRows = (await query(
    `SELECT TOP 1 SettingValue FROM wf.SystemSetting WITH (NOLOCK) WHERE SettingKey = 'REBATE_DEFAULT_PRICING_MODE'`
  )).recordset || [];
  const rawDefault = settingRows[0]?.SettingValue ?? 'POOL';
  const defaultMode = ['POOL', 'CASH'].includes(String(rawDefault || '').toUpperCase())
    ? String(rawDefault).toUpperCase()
    : 'POOL';

  const cloned = lines.map(l => ({ ...l }));
  for (const l of cloned) {
    if (
      !l.IsGiveaway &&
      !l.IsRebateTicket &&
      !l.IsCouponDrawn &&
      !l.IsControlTicketDrawn &&
      !['POOL', 'CASH'].includes(l.RebatePricingMode)
    ) {
      if (positive(persistDraftId)) {
        await query(
          `UPDATE wf.SalesOrderLine SET RebatePricingMode = @mode
           WHERE SoId = @soId AND LineNum = @lineNum AND RebatePricingMode IS NULL`,
          { mode: defaultMode, soId: Number(persistDraftId), lineNum: Number(l.LineNum) }
        );
      }
      l.RebatePricingMode = defaultMode;
    }
  }
  return cloned;
}

async function previewBookingPricing(query,{user,draftId,windowStartUtc}={},overrides={}) {
  if(typeof query!=='function' || !positive(draftId) || !(windowStartUtc instanceof Date) ||
     !Number.isFinite(windowStartUtc.getTime())) fail('REBATE_APPROVAL_INPUT_INVALID',400);
  const actor=actorPerspective(user),business=businessIds(user);
  if(![business.actor,business.effective].every(positive)) fail('IDENTITY_BINDING_INVALID',409);
  if(!hasPermission(user,'rebate.approve-over-limit') || !hasPermission(actor,'rebate.approve-over-limit'))
    fail('REBATE_APPROVAL_PERMISSION_REQUIRED',403);
  const row=(await query(`SELECT Id,Status,DocumentRevision,SalesUserId,CustId,CreatedAt,
      CONVERT(varchar(10),DATEADD(hour,7,GETUTCDATE()),23) AS SaleDate
    FROM wf.SalesOrder WITH(UPDLOCK,HOLDLOCK) WHERE Id=@draftId AND CreatedAt>=@windowStartUtc`,{draftId,windowStartUtc})).recordset?.[0];
  if(!row || row.Status!=='DRAFT' || !positive(Number(row.SalesUserId))) fail('REBATE_APPROVAL_DRAFT_NOT_FOUND',404);
  const scope=overrides.getVisibleScope || getVisibleScope;
  const effectiveScope=await scope(user,query),actorScope=await scope(actor,query);
  if(!inScope(effectiveScope,{userId:row.SalesUserId}) || !inScope(actorScope,{userId:row.SalesUserId}))
    fail('REBATE_APPROVAL_DRAFT_NOT_FOUND',404);
  const rawLines=(await query(`SELECT * FROM wf.SalesOrderLine WITH(UPDLOCK,HOLDLOCK)
    WHERE SoId=@draftId ORDER BY LineNum`,{draftId})).recordset || [];
  const lines=await resolveMissingRebateModes(query, rawLines);
  const decisions=await prepareRebateBookingDecisions(query,{draft:row,lines,saleDate:row.SaleDate});
  return {draftId,revision:Number(row.DocumentRevision),saleDate:row.SaleDate,lines:decisions.map(d=>({
    lineNo:d.lineNo,goodId:d.goodId,quantityTon:d.quantity,basePrice:d.source.basePrice,
    sellingPrice:d.sellingPrice,invoicePrice:d.calculation.invoiceUnitPrice,rebatePerTon:d.calculation.rebatePerTon,
    requiresManagerApproval:d.calculation.requiresManagerApproval,fingerprint:d.fingerprint}))};
}

async function listPendingBookingPricing(query, { user, windowStartUtc } = {}, overrides = {}) {
  if (typeof query !== 'function' || !(windowStartUtc instanceof Date) || !Number.isFinite(windowStartUtc.getTime())) {
    fail('REBATE_APPROVAL_INPUT_INVALID', 400);
  }
  const actor = actorPerspective(user);
  const business = businessIds(user);
  if (![business.actor, business.effective].every(positive)) fail('IDENTITY_BINDING_INVALID', 409);
  if (!hasPermission(user, 'rebate.approve-over-limit') || !hasPermission(actor, 'rebate.approve-over-limit')) {
    fail('REBATE_APPROVAL_PERMISSION_REQUIRED', 403);
  }

  const scope = overrides.getVisibleScope || getVisibleScope;
  const effectiveScope = await scope(user, query);
  const actorScope = await scope(actor, query);

  const drafts = (await query(`
    SELECT TOP 50 o.Id, o.WfRef, o.Status, o.DocumentRevision, o.SalesUserId, o.CustId, o.CustName,
           o.TruckPlate, o.TripId, o.CreatedAt,
           u.DisplayName AS SalesName,
           CONVERT(varchar(10), DATEADD(hour, 7, GETUTCDATE()), 23) AS SaleDate
    FROM wf.SalesOrder o WITH (NOLOCK)
    LEFT JOIN wf.AppUser u WITH (NOLOCK) ON u.Id = o.SalesUserId
    WHERE o.Status = 'DRAFT' AND o.CreatedAt >= @windowStartUtc
    ORDER BY o.Id DESC
  `, { windowStartUtc })).recordset || [];

  const visibleDrafts = drafts.filter(
    d => positive(Number(d.SalesUserId)) &&
         inScope(effectiveScope, { userId: d.SalesUserId }) &&
         inScope(actorScope, { userId: d.SalesUserId })
  );
  if (visibleDrafts.length === 0) return [];

  const draftIds = visibleDrafts.map(d => Number(d.Id));
  const idPlaceholders = draftIds.map((_, i) => `@d${i}`).join(',');
  const idInputs = Object.fromEntries(draftIds.map((id, i) => [`d${i}`, id]));

  const allLines = (await query(
    `SELECT * FROM wf.SalesOrderLine WITH (NOLOCK) WHERE SoId IN (${idPlaceholders}) ORDER BY SoId, LineNum`,
    idInputs
  )).recordset || [];
  const existingApprovals = (await query(
    `SELECT DraftId, [LineNo], DocumentRevision, DecisionFingerprint, Decision
     FROM wf.RebatePriceApprovalEvidence WITH (NOLOCK)
     WHERE DraftId IN (${idPlaceholders}) AND Decision = 'APPROVED'`,
    idInputs
  )).recordset || [];

  const linesByDraft = new Map();
  for (const l of allLines) {
    const sid = Number(l.SoId);
    if (!linesByDraft.has(sid)) linesByDraft.set(sid, []);
    linesByDraft.get(sid).push(l);
  }
  const approvedSet = new Set(
    existingApprovals.map(a => `${Number(a.DraftId)}|${Number(a.LineNo)}|${Number(a.DocumentRevision)}|${String(a.DecisionFingerprint || '').trim()}`)
  );

  let limits;
  try {
    limits = await readDecisionLimits();
  } catch {
    return [];
  }

  const out = [];
  for (const draft of visibleDrafts) {
    const rawDraftLines = linesByDraft.get(Number(draft.Id)) || [];
    if (rawDraftLines.length === 0) continue;
    let effectiveLines;
    let decisions;
    try {
      effectiveLines = await resolveMissingRebateModes(query, rawDraftLines);
      decisions = await prepareRebateBookingDecisions(query, {
        draft,
        lines: effectiveLines,
        saleDate: draft.SaleDate,
        limits,
      });
    } catch {
      continue;
    }

    const lineNameMap = new Map(effectiveLines.map(l => [Number(l.LineNum), l.GoodName || null]));
    const pendingLines = decisions
      .filter(d => d.calculation.requiresManagerApproval)
      .filter(d => !approvedSet.has(`${Number(draft.Id)}|${d.lineNo}|${Number(draft.DocumentRevision)}|${d.fingerprint}`))
      .map(d => ({
        lineNo: d.lineNo,
        goodId: d.goodId,
        goodName: lineNameMap.get(d.lineNo) || null,
        quantityTon: d.quantity,
        basePrice: d.source.basePrice,
        sellingPrice: d.sellingPrice,
        invoicePrice: d.calculation.invoiceUnitPrice,
        rebatePerTon: d.calculation.rebatePerTon,
        requiresManagerApproval: true,
        fingerprint: d.fingerprint,
      }));

    if (pendingLines.length > 0) {
      out.push({
        draftId: Number(draft.Id),
        wfRef: draft.WfRef || null,
        custId: draft.CustId || null,
        custName: draft.CustName || null,
        truckPlate: draft.TruckPlate || null,
        tripId: draft.TripId != null ? Number(draft.TripId) : null,
        salesUserId: Number(draft.SalesUserId),
        salesName: draft.SalesName || null,
        revision: Number(draft.DocumentRevision),
        saleDate: draft.SaleDate,
        lines: pendingLines,
      });
    }
  }
  return out;
}

async function reviewBookingPricing(query, {user,draftId,expectedRevision,expectedFingerprint,lineNo,reason,windowStartUtc}={}, overrides={}) {
  if(typeof query!=='function' || !positive(draftId) || !positive(expectedRevision) || !positive(lineNo) ||
     !/^[a-f0-9]{64}$/.test(String(expectedFingerprint||'')) || typeof reason!=='string' ||
     reason.trim().length<5 || reason.trim().length>500 || !(windowStartUtc instanceof Date) ||
     !Number.isFinite(windowStartUtc.getTime())) fail('REBATE_APPROVAL_INPUT_INVALID',400);
  const identity=approvalIdentity(user), actor=actorPerspective(user), business=businessIds(user);
  if(![business.actor,business.effective].every(positive)) fail('IDENTITY_BINDING_INVALID',409);
  if(!hasPermission(user,'rebate.approve-over-limit') || !hasPermission(actor,'rebate.approve-over-limit'))
    fail('REBATE_APPROVAL_PERMISSION_REQUIRED',403);
  const row=(await query(`SELECT Id,Status,DocumentRevision,SalesUserId,CustId,CreatedAt,
      CONVERT(varchar(10),DATEADD(hour,7,GETUTCDATE()),23) AS SaleDate
    FROM wf.SalesOrder WITH(UPDLOCK,HOLDLOCK) WHERE Id=@draftId AND CreatedAt>=@windowStartUtc`,{draftId,windowStartUtc})).recordset?.[0];
  if(!row || row.Status!=='DRAFT') fail('REBATE_APPROVAL_DRAFT_NOT_FOUND',404);
  if(!positive(Number(row.SalesUserId))) fail('REBATE_APPROVAL_DRAFT_NOT_FOUND',404);
  if(Number(row.DocumentRevision)!==expectedRevision) fail('REBATE_APPROVAL_STALE');
  const scope=overrides.getVisibleScope || getVisibleScope;
  const effectiveScope=await scope(user,query);
  const actorScope=await scope(actor,query);
  if(!inScope(effectiveScope,{userId:row.SalesUserId}) || !inScope(actorScope,{userId:row.SalesUserId}))
    fail('REBATE_APPROVAL_DRAFT_NOT_FOUND',404);
  // Owner, 27 Nov 2026: MANAGER and above (MANAGER, C_LEVEL, ADMIN) may self-approve; both Access As identities must qualify.
  if([business.actor,business.effective].includes(Number(row.SalesUserId)) &&
      !managerApprovesOwn(identity)) fail('REBATE_APPROVAL_SELF_FORBIDDEN',403);
  const rawLines=(await query(`SELECT * FROM wf.SalesOrderLine WITH(UPDLOCK,HOLDLOCK)
    WHERE SoId=@draftId ORDER BY LineNum`,{draftId})).recordset || [];
  const lines=await resolveMissingRebateModes(query, rawLines, { persistDraftId: draftId });
  const decisions=await prepareRebateBookingDecisions(query,{draft:row,lines,saleDate:row.SaleDate});
  const decision=decisions.find(d=>d.lineNo===lineNo);
  if(!decision || decision.fingerprint!==expectedFingerprint) fail('REBATE_APPROVAL_STALE');
  if(!decision.calculation.requiresManagerApproval) fail('REBATE_APPROVAL_NOT_REQUIRED');
  const existing=(await query(`SELECT Id,Decision,ActorPrimaryId,EffectivePrimaryId,ActorBusinessId,EffectiveBusinessId,Reason
    FROM wf.RebatePriceApprovalEvidence WITH(UPDLOCK,HOLDLOCK) WHERE DecisionFingerprint=@fingerprint`,
    {fingerprint:expectedFingerprint})).recordset || [];
  if(existing.length>1) fail('REBATE_APPROVAL_CONFLICT');
  if(existing.length===1) {
    const e=existing[0];
    if(!Number.isSafeInteger(Number(e.Id)) || Number(e.Id)<=0 || e.Decision!=='APPROVED' || Number(e.ActorPrimaryId)!==identity.actorId ||
       Number(e.EffectivePrimaryId)!==identity.effectiveId || Number(e.ActorBusinessId)!==business.actor ||
       Number(e.EffectiveBusinessId)!==business.effective || String(e.Reason).trim()!==reason.trim()) fail('REBATE_APPROVAL_CONFLICT');
    return {id:Number(e.Id),fingerprint:expectedFingerprint,saleDate:row.SaleDate,replayed:true};
  }
  const inserted=await query(`INSERT wf.RebatePriceApprovalEvidence
    (DecisionFingerprint,DraftId,[LineNo],DocumentRevision,Decision,ActorPrimaryId,EffectivePrimaryId,ActorBusinessId,EffectiveBusinessId,Reason)
    OUTPUT INSERTED.Id VALUES(@fingerprint,@draftId,@lineNo,@revision,'APPROVED',@actorPrimary,@effectivePrimary,@actorBusiness,@effectiveBusiness,@reason)`,
  {fingerprint:expectedFingerprint,draftId,lineNo,revision:expectedRevision,actorPrimary:identity.actorId,
    effectivePrimary:identity.effectiveId,actorBusiness:business.actor,effectiveBusiness:business.effective,reason:reason.trim()});
  const id=Number(inserted.recordset?.[0]?.Id);
  if(!Number.isSafeInteger(id) || id<=0) fail('REBATE_APPROVAL_CONFLICT');
  return {id,fingerprint:expectedFingerprint,saleDate:row.SaleDate,replayed:false};
}
module.exports={previewBookingPricing,reviewBookingPricing,listPendingBookingPricing};
