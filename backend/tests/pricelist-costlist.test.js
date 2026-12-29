'use strict';

/**
 * pricelist-costlist.test.js — Verifies:
 *  1. Role separation (SEPARATION = 0, master.manage vs pricing.* vs cost.*)
 *  2. Confidential Costlist service (cost-authority.js): hard floor blocking, rebate-per-ton
 *     dilution protection, non-commercial line exemption, and ZERO leak of cost data / "ราคาทุน"
 *  3. Suspended ("งดขาย") Pricelist item enforcement (GOOD_SUSPENDED_ON_PRICELIST)
 *  4. Two-way WinSpeed Sync on Editable Pricelist (/api/pricebook): DRAFT & ACTIVE editing,
 *     header date sync, per-line upsert, SUSPENDED delete, Special Price sync + cost floor guard
 *  5. Confidential Costlist API (/api/costbook): 403 for non-cost roles, full access for cost roles
 *  6. Quotation & Price Approval cost floor guard + SO price-indicator neutral belowThreshold flags
 *  7. Pricelist & Costlist Reports (pricelist-report.js + /api/reports): -2..+2 contiguous window
 *     validation, weekly & monthly comparison, XLSX workbook generation, and costlist_sheet RBAC
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const XLSX = require('xlsx');
const h = require('./helpers/route-harness.cjs');

const LEAK_REGEX = /ราคาทุน|costprice|cost\s*price|costbook|\b15000\b|15,000|\b12000\b|12,000/i;

function assertNoCostLeak(payload, context = '') {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload || '');
  assert.ok(!LEAK_REGEX.test(text), `Confidential cost info leaked (${context}): ${text}`);
}

const activeCostBooks = [
  {
    Id: 10,
    Name: 'ต้นทุน พ.ย. 2569',
    EffectiveMonth: '2026-11',
    EffectiveFrom: '2026-11-01',
    EffectiveTo: '2026-11-30',
    Status: 'ACTIVE',
  },
];

const activeCostLines = [
  { CostBookId: 10, Id: 101, GoodId: '1094', GoodCode: '7-12044000BB', GoodName: '12-4-40 เชิงผสม ตรารถเกษตร', GoodGroupId: 1001, GoodGroupName: 'ปุ๋ยสูตร', CostPrice: 15000, Unit: 'ตัน', Note: null },
  { CostBookId: 10, Id: 102, GoodId: '2001', GoodCode: '1-46000000BB', GoodName: '46-0-0 ยูเรีย', GoodGroupId: 1004, GoodGroupName: 'แม่ปุ๋ย', CostPrice: 12000, Unit: 'ตัน', Note: null },
];

const priceBooks = [
  {
    Id: 1,
    Name: 'ตารางราคา ก.ย. 2569',
    EffectiveMonth: '2026-09',
    EffectiveFrom: '2026-09-01',
    EffectiveTo: '2026-09-30',
    Status: 'ARCHIVED',
    SourceSetPriceIds: '501',
    Note: null,
  },
  {
    Id: 2,
    Name: 'ตารางราคา ต.ค. 2569',
    EffectiveMonth: '2026-10',
    EffectiveFrom: '2026-10-01',
    EffectiveTo: '2026-10-31',
    Status: 'ARCHIVED',
    SourceSetPriceIds: '502',
    Note: null,
  },
  {
    Id: 3,
    Name: 'ตารางราคา WinSpeed (SPL6911-00005)',
    EffectiveMonth: '2026-11',
    EffectiveFrom: '2026-11-01',
    EffectiveTo: '2026-11-15',
    Status: 'ACTIVE',
    SourceSetPriceIds: '503',
    Note: null,
  },
  {
    Id: 4,
    Name: 'ตารางราคา พ.ย. 2569 (ครึ่งหลัง)',
    EffectiveMonth: '2026-11',
    EffectiveFrom: '2026-11-16',
    EffectiveTo: '2026-11-30',
    Status: 'APPROVED',
    SourceSetPriceIds: '504',
    Note: null,
  },
  {
    Id: 5,
    Name: 'ตารางราคา ธ.ค. 2569',
    EffectiveMonth: '2026-12',
    EffectiveFrom: '2026-12-01',
    EffectiveTo: '2026-12-31',
    Status: 'DRAFT',
    SourceSetPriceIds: '505',
    Note: null,
  },
];

let nextBookId = 100;
let nextLineId = 1000;
let mockWinSpeedSets = [];
let mockWinSpeedLines = [];

function toIsoDateOnly(v) {
  if (!v) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
}

let mutableBookLines = [
  { Id: 11, PriceBookId: 1, GoodId: '1094', GoodCode: '7-12044000BB', GoodName: '12-4-40 เชิงผสม ตรารถเกษตร', GoodGroupId: 1001, GoodGroupName: 'ปุ๋ยสูตร', Unit: 'ตัน', Price: 16800, LineStatus: 'ACTIVE', Note: null, WinSpeedSetPriceId: 501, WinSpeedListNo: 1 },
  { Id: 12, PriceBookId: 2, GoodId: '1094', GoodCode: '7-12044000BB', GoodName: '12-4-40 เชิงผสม ตรารถเกษตร', GoodGroupId: 1001, GoodGroupName: 'ปุ๋ยสูตร', Unit: 'ตัน', Price: 17000, LineStatus: 'ACTIVE', Note: null, WinSpeedSetPriceId: 502, WinSpeedListNo: 1 },
  { Id: 13, PriceBookId: 3, GoodId: '1094', GoodCode: '7-12044000BB', GoodName: '12-4-40 เชิงผสม ตรารถเกษตร', GoodGroupId: 1001, GoodGroupName: 'ปุ๋ยสูตร', Unit: 'ตัน', Price: 17200, LineStatus: 'ACTIVE', Note: null, WinSpeedSetPriceId: 503, WinSpeedListNo: 1 },
  { Id: 14, PriceBookId: 3, GoodId: '2001', GoodCode: '1-46000000BB', GoodName: '46-0-0 ยูเรีย', GoodGroupId: 1004, GoodGroupName: 'แม่ปุ๋ย', Unit: 'ตัน', Price: 13500, LineStatus: 'DISCONTINUING', Note: 'ใกล้หมดสต็อก', WinSpeedSetPriceId: 503, WinSpeedListNo: 2 },
  { Id: 15, PriceBookId: 3, GoodId: '3001', GoodCode: '7-16080800BB', GoodName: '16-8-8 เชิงผสม', GoodGroupId: 1001, GoodGroupName: 'ปุ๋ยสูตร', Unit: 'ตัน', Price: null, LineStatus: 'SUSPENDED', Note: 'งดขายชั่วคราว', WinSpeedSetPriceId: 503, WinSpeedListNo: 3 },
  { Id: 16, PriceBookId: 4, GoodId: '1094', GoodCode: '7-12044000BB', GoodName: '12-4-40 เชิงผสม ตรารถเกษตร', GoodGroupId: 1001, GoodGroupName: 'ปุ๋ยสูตร', Unit: 'ตัน', Price: 17300, LineStatus: 'ACTIVE', Note: null, WinSpeedSetPriceId: 504, WinSpeedListNo: 1 },
  { Id: 18, PriceBookId: 4, GoodId: '2001', GoodCode: '1-46000000BB', GoodName: '46-0-0 ยูเรีย', GoodGroupId: 1004, GoodGroupName: 'แม่ปุ๋ย', Unit: 'ตัน', Price: 13600, LineStatus: 'DISCONTINUING', Note: 'ใกล้หมดสต็อก', WinSpeedSetPriceId: 504, WinSpeedListNo: 2 },
  { Id: 19, PriceBookId: 4, GoodId: '3001', GoodCode: '7-16080800BB', GoodName: '16-8-8 เชิงผสม', GoodGroupId: 1001, GoodGroupName: 'ปุ๋ยสูตร', Unit: 'ตัน', Price: null, LineStatus: 'SUSPENDED', Note: 'งดขายชั่วคราว', WinSpeedSetPriceId: 504, WinSpeedListNo: 3 },
  { Id: 17, PriceBookId: 5, GoodId: '1094', GoodCode: '7-12044000BB', GoodName: '12-4-40 เชิงผสม ตรารถเกษตร', GoodGroupId: 1001, GoodGroupName: 'ปุ๋ยสูตร', Unit: 'ตัน', Price: 17500, LineStatus: 'ACTIVE', Note: null, WinSpeedSetPriceId: 505, WinSpeedListNo: 1 },
];

const procCalls = [];

const db = h.installDbStub((call) => {
  const { kind, text, inputs, proc } = call;

  if (kind === 'proc') {
    procCalls.push({ proc, inputs: { ...inputs } });
    if (proc === 'wf.sp_PriceBookSyncHeaderDatesToWinSpeed') {
      const ws = mockWinSpeedSets.find(s => Number(s.SetPriceID) === Number(inputs.SetPriceID));
      if (ws) {
        if (inputs.BeginDate) ws.BeginDate = toIsoDateOnly(inputs.BeginDate);
        if (inputs.EndDate) ws.EndDate = toIsoDateOnly(inputs.EndDate);
      }
    }
    if (proc === 'wf.sp_PriceBookUpsertWinSpeedLine') {
      return { recordset: [], rowsAffected: [1], output: { ListNo: inputs.ListNo || 1 } };
    }
    if (proc === 'wf.sp_PriceBookUpsertSpecialWinSpeedPrice') {
      return { recordset: [], rowsAffected: [1], output: { SetPriceID: inputs.SetPriceID || 900 } };
    }
    if (proc === 'wf.sp_PriceBookCreateWinSpeedSet') {
      return { recordset: [], rowsAffected: [1], output: { NewSetPriceID: 600, DocuNo: 'WEB-20261111-0001' } };
    }
    return { recordset: [], rowsAffected: [1], output: {} };
  }

  // Schema & migration checks
  if (/COL_LENGTH\('wf\.PriceBook'/i.test(text)) {
    return [{ HasPb: 1, HasLine: 1, HasSp: 1, HasSpProc: 1 }];
  }
  if (/COL_LENGTH\('wf\.QuotationLine',\s*'IsGiveaway'\)/i.test(text)) {
    return [{ HasCol: 1 }];
  }
  if (/OBJECT_ID\('dbo\.SOHD'/i.test(text)) {
    return [{ HasNativeTables: 1, HasLinkColumns: 1 }];
  }
  if (/OBJECT_ID\('wf\.Quotation'/i.test(text) || /sys\.objects/i.test(text)) {
    return [{ cnt: 1, Id: 1, ok: 1 }];
  }
  if (/FROM wf\.SystemSettings/i.test(text)) {
    return [{ SettingValue: '3' }];
  }

  // User scope checks
  if (/SELECT Id, EmpId, PositionCode FROM wf\.AppUser WHERE Id = @id/i.test(text)) {
    return [{ Id: inputs.id, EmpId: null, PositionCode:Number(inputs.id)===25?'QA-PRICING-MGR':Number(inputs.id)===99?'QA-PRICING-SALES':null }];
  }

  if(text.includes('SELECT PositionCode,ReportsTo,RecordScope,IsActive'))return [{PositionCode:inputs.pos,RecordScope:'ORG',IsActive:1}];
  if(text.includes(';WITH tree AS'))return [{Id:Number(inputs.id),EmpId:null},...(inputs.pos==='QA-PRICING-MGR'?[{Id:99,EmpId:null}]:[])];

  // Master lookup
  if (/FROM dbo\.EMGoodGroup/i.test(text) || /FROM dbo\.EMGood\b/i.test(text)) {
    const gid = Number(inputs.gidInt ?? inputs.gid0 ?? inputs.gid ?? 0);
    const gcode = String(inputs.gcode ?? inputs.gc0 ?? '');
    if (gid === 1094 || gcode === '7-12044000BB') {
      return [{ GoodID: 1094, GoodCode: '7-12044000BB', GoodName1: '12-4-40 เชิงผสม ตรารถเกษตร', GoodGroupID: 1001, GoodGroupName: 'ปุ๋ยสูตร' }];
    }
    if (gid === 2001 || gcode === '1-46000000BB') {
      return [{ GoodID: 2001, GoodCode: '1-46000000BB', GoodName1: '46-0-0 ยูเรีย', GoodGroupID: 1004, GoodGroupName: 'แม่ปุ๋ย' }];
    }
    if (gid === 3001 || gcode === '7-16080800BB') {
      return [{ GoodID: 3001, GoodCode: '7-16080800BB', GoodName1: '16-8-8 เชิงผสม', GoodGroupID: 1001, GoodGroupName: 'ปุ๋ยสูตร' }];
    }
    return [];
  }
  if (/FROM dbo\.EMCust\b/i.test(text)) {
    return [{ CustID: 1078, CustCode: '0330005', CustName: 'ร้านทดสอบจำกัด' }];
  }

  // CostBook queries
  if (/FROM wf\.CostBookLine cbl/i.test(text) && /JOIN wf\.CostBook cb/i.test(text)) {
    const gid = String(inputs.goodId || '');
    const gcode = String(inputs.goodCode || '');
    return activeCostLines
      .filter(l => (gid && l.GoodId === gid) || (gcode && l.GoodCode === gcode))
      .map(l => ({ ...l, CostBookName: activeCostBooks[0].Name, EffectiveMonth: '2026-11', EffectiveFrom: '2026-11-01', EffectiveTo: '2026-11-30' }));
  }
  if (/FROM wf\.CostBook\b/i.test(text) && !/^\s*SELECT\s+l\./i.test(text)) {
    if (inputs.id) return activeCostBooks.filter(b => b.Id === Number(inputs.id));
    return activeCostBooks;
  }
  if (/FROM wf\.CostBookLine/i.test(text)) {
    if (/CostBookId IN/i.test(text)) {
      assert.match(text, /l\.Note\s+AS\s+Remark/i, 'CostBookLine schema stores Note, not Remark');
      assert.doesNotMatch(text, /l\.Remark\b/i);
      const bidSet = new Set(Object.entries(inputs).filter(([k]) => k.startsWith('bid')).map(([, v]) => Number(v)));
      return activeCostLines
        .filter(l => bidSet.size === 0 || bidSet.has(Number(l.CostBookId)))
        .map(l => ({ ...l, BookId: l.CostBookId, Remark: l.Note }));
    }
    return activeCostLines.filter(l => Number(l.CostBookId) === Number(inputs.id || 10));
  }

  // PriceBook queries
  if (/FROM wf\.PriceBookSpecialPrice/i.test(text)) {
    if (/spb\d/.test(text)) {
      assert.doesNotMatch(text,/sp\.(?:Status|ReasonText|RequestedAt)\b/i,'Special price table uses ApprovedPrice/ApprovedAt, Note and CreatedAt');
      assert.match(text,/sp\.Note AS ReasonText/i);
    }
    if (/INSERT INTO wf\.PriceBookSpecialPrice/i.test(text)) return [{ Id: 501 }];
    if (/UPDATE wf\.PriceBookSpecialPrice/i.test(text)) return { recordset: [], rowsAffected: [1] };
    if (/WHERE sp\.Id=@id/i.test(text) || /WHERE sp\.Id = @id/i.test(text)) {
      return [{
        Id: Number(inputs.id || 501),
        PriceBookId: 3,
        CustId: '1078',
        CustName: 'ร้านทดสอบจำกัด',
        GoodId: '1094',
        GoodName: '12-4-40 เชิงผสม ตรารถเกษตร',
        RequestedBy: 99,
        ApprovedPrice: Number(inputs.id) === 501 ? 15800 : null,
        BookStatus: 'ACTIVE',
        EffectiveMonth: '2026-11',
        EffectiveFrom: '2026-11-01',
        EffectiveTo: '2026-11-15',
        WinSpeedSetPriceId: null,
      }];
    }
    return [{
      Id: 501, PriceBookId: 3, CustId: '1078', CustName: 'ร้านทดสอบจำกัด',
      GoodId: '1094', GoodName: '12-4-40 เชิงผสม ตรารถเกษตร',
      RequestedPrice: 15800, ApprovedPrice: 15800, Note: 'ขอราคาพิเศษ', ReasonText: 'ขอราคาพิเศษ', Status: 'APPROVED',
    }];
  }

  if (/INSERT INTO wf\.PriceBookLine/i.test(text)) {
    const newLine = {
      Id: nextLineId++,
      PriceBookId: Number(inputs.b ?? inputs.newId),
      GoodId: String(inputs.g || ''),
      GoodCode: inputs.gc || null,
      GoodName: inputs.gn || inputs.n || '',
      Unit: inputs.u || 'ตัน',
      Price: inputs.p != null ? Number(inputs.p) : null,
      LineStatus: inputs.ls || 'ACTIVE',
      Note: inputs.note || null,
      WinSpeedSetPriceId: inputs.wsSid ?? inputs.wsSetId ?? null,
      WinSpeedListNo: inputs.wsLno ?? inputs.wsListNo ?? null,
    };
    mutableBookLines.push(newLine);
    return { recordset: [{ Id: newLine.Id }], rowsAffected: [1] };
  }
  if (/FROM wf\.PriceBookLine/i.test(text)) {
    if (/LineStatus = 'SUSPENDED'/i.test(text)) {
      return mutableBookLines.filter(l => l.PriceBookId === 3 && l.LineStatus === 'SUSPENDED');
    }
    if (/WHERE Id=@lid AND PriceBookId=@id/i.test(text)) {
      return mutableBookLines.filter(l => l.Id === Number(inputs.lid) && l.PriceBookId === Number(inputs.id));
    }
    if (/PriceBookId\s*=\s*@bid/i.test(text)) {
      const bid = Number(inputs.bid);
      return mutableBookLines.filter(l => l.PriceBookId === bid && (/ISNULL\(LineStatus,\s*'ACTIVE'\)\s*<>\s*'SUSPENDED'/i.test(text) ? l.LineStatus !== 'SUSPENDED' : true));
    }
    if (/WHERE PriceBookId = @b AND GoodId = @g/i.test(text) || /WHERE PriceBookId=@b AND GoodId=@g/i.test(text)) {
      return mutableBookLines.filter(l => l.PriceBookId === Number(inputs.b) && String(l.GoodId) === String(inputs.g));
    }
    if (/WHERE PriceBookId = @id/i.test(text) || /WHERE PriceBookId=@id/i.test(text)) {
      return mutableBookLines.filter(l => l.PriceBookId === Number(inputs.id));
    }
    if (/PriceBookId IN/i.test(text)) {
      assert.match(text, /l\.Note\s+AS\s+Remark/i, 'PriceBookLine schema stores Note, not Remark');
      assert.doesNotMatch(text, /l\.Remark\b/i);
      const bidSet = new Set(Object.entries(inputs).filter(([k]) => k.startsWith('bid')).map(([, v]) => Number(v)));
      return mutableBookLines
        .filter(l => bidSet.size === 0 || bidSet.has(Number(l.PriceBookId)))
        .map(l => ({ ...l, BookId: l.PriceBookId, Remark: l.Note }));
    }
    return mutableBookLines.filter(l => l.PriceBookId === 3);
  }
  if (/UPDATE wf\.PriceBookLine/i.test(text)) {
    const line = mutableBookLines.find(l => l.Id === Number(inputs.lid));
    if (line) {
      if ('p' in inputs) line.Price = inputs.p;
      if ('ls' in inputs) line.LineStatus = inputs.ls;
      if ('note' in inputs) line.Note = inputs.note;
      if ('wsSid' in inputs || 'sid' in inputs) line.WinSpeedSetPriceId = inputs.wsSid ?? inputs.sid;
      if ('wsLno' in inputs || 'lno' in inputs) line.WinSpeedListNo = inputs.wsLno ?? inputs.lno;
    }
    return { recordset: [], rowsAffected: [1] };
  }

  if (/INSERT INTO wf\.PriceBook\b/i.test(text)) {
    const newId = nextBookId++;
    priceBooks.push({
      Id: newId,
      Name: inputs.n,
      EffectiveMonth: inputs.m,
      EffectiveFrom: toIsoDateOnly(inputs.ef),
      EffectiveTo: toIsoDateOnly(inputs.et),
      Status: inputs.st || 'DRAFT',
      SourceSetPriceIds: inputs.sids || null,
      Note: inputs.note || null,
    });
    return { recordset: [{ Id: newId }], rowsAffected: [1] };
  }
  if (/FROM wf\.PriceBook\b/i.test(text)) {
    if (inputs.id) return priceBooks.filter(b => b.Id === Number(inputs.id));
    if (/WHERE Status = 'ACTIVE'/i.test(text) && inputs.from && inputs.to) {
      const exId = inputs.exId != null ? Number(inputs.exId) : null;
      const fromStr = toIsoDateOnly(inputs.from);
      const toStr = toIsoDateOnly(inputs.to);
      return [...priceBooks]
        .filter(b => b.Status === 'ACTIVE')
        .filter(b => exId == null || b.Id !== exId)
        .filter(b => !fromStr || !toStr || (b.EffectiveFrom <= toStr && b.EffectiveTo >= fromStr))
        .sort((a, b) => String(a.EffectiveFrom).localeCompare(String(b.EffectiveFrom)) || a.Id - b.Id)
        .map(b => ({ ...b, StartDate: b.EffectiveFrom, EndDate: b.EffectiveTo }));
    }
    if (/WHERE Status = 'ACTIVE'/i.test(text) && /ORDER BY/i.test(text)) {
      return [...priceBooks]
        .filter(b => b.Status === 'ACTIVE')
        .sort((a, b) => String(b.EffectiveTo || b.EffectiveFrom).localeCompare(String(a.EffectiveTo || a.EffectiveFrom)));
    }
    if (/Status IN \('DRAFT', 'APPROVED', 'ACTIVE'\)/i.test(text)) {
      const exId = inputs.exId != null ? Number(inputs.exId) : null;
      const fromStr = toIsoDateOnly(inputs.from);
      const toStr = toIsoDateOnly(inputs.to);
      return priceBooks
        .filter(b => ['DRAFT', 'APPROVED', 'ACTIVE'].includes(b.Status))
        .filter(b => exId == null || b.Id !== exId)
        .filter(b => !fromStr || !toStr || (b.EffectiveFrom <= toStr && b.EffectiveTo >= fromStr))
        .map(b => ({ ...b, StartDate: b.EffectiveFrom, EndDate: b.EffectiveTo }));
    }
    return priceBooks;
  }
  if (/UPDATE wf\.PriceBook\b/i.test(text)) {
    const targetId = inputs.id ?? inputs.oldId;
    const target = targetId ? priceBooks.find(b => b.Id === Number(targetId)) : null;
    if (target) {
      if ('s' in inputs && /SET SourceSetPriceIds/i.test(text)) target.SourceSetPriceIds = inputs.s;
      else if ('s' in inputs && /SET Status=@s/i.test(text)) target.Status = inputs.s;
      else if (/Status\s*=\s*'ARCHIVED'/i.test(text)) target.Status = 'ARCHIVED';
      if ('ef' in inputs && inputs.ef) target.EffectiveFrom = toIsoDateOnly(inputs.ef);
      if ('et' in inputs && inputs.et) target.EffectiveTo = toIsoDateOnly(inputs.et);
      if ('prevDay' in inputs && inputs.prevDay) target.EffectiveTo = toIsoDateOnly(inputs.prevDay);
      if ('em' in inputs && inputs.em) target.EffectiveMonth = inputs.em;
    }
    return { recordset: [], rowsAffected: [1] };
  }

  // Price Approval queries (edit-requests.js)
  if (/FROM wf\.PriceApproval\b/i.test(text)) {
    return [{
      Id: 801, SoId: 700, GoodId: '1094', GoodName: '12-4-40 เชิงผสม ตรารถเกษตร',
      QtyTon: 5, RequestedPrice: 14500, AnnouncedPrice: 17200,
      Status: 'PENDING', DocumentRevision: 1, RequestedBy: 99, SalesUserId: 99,
    }];
  }
  if (/FROM wf\.SalesOrder WITH \(UPDLOCK, HOLDLOCK\) WHERE Id = @soId/i.test(text)) {
    return [{ DocumentRevision: 1, Status: 'DRAFT', DeliveryDate: '2026-11-12', RebateDiscountAmt: 0 }];
  }
  if (/FROM wf\.SalesOrderLine/i.test(text)) {
    return [{
      GoodId: '1094', GoodCode: '7-12044000BB', GoodName: '12-4-40 เชิงผสม ตรารถเกษตร',
      QtyTon: 5, PricePerTon: 14500, IsGiveaway: 0,
    }];
  }

  // WinSpeed EMSetPriceHD / EMSetPriceDT queries
  if (/FROM dbo\.EMSetPriceHD/i.test(text)) {
    const sidMatch = text.match(/SetPriceID IN \(([^)]+)\)/i);
    if (sidMatch) {
      const idSet = new Set(sidMatch[1].split(',').map(x => Number(x.trim())));
      return mockWinSpeedSets.filter(s => idSet.has(Number(s.SetPriceID)));
    }
    if (inputs.from && inputs.to) {
      const fromStr = toIsoDateOnly(inputs.from);
      const toStr = toIsoDateOnly(inputs.to);
      return mockWinSpeedSets
        .filter(s => !s.CustID && s.BeginDate <= toStr && (s.EndDate || '2099-12-31') >= fromStr)
        .map(s => ({
          ...s,
          LineCount: mockWinSpeedLines.filter(l => l.SetPriceID === s.SetPriceID && Number(l.Price) > 0).length,
        }));
    }
    return mockWinSpeedSets.map(s => ({
      ...s,
      LineCount: mockWinSpeedLines.filter(l => l.SetPriceID === s.SetPriceID && Number(l.Price) > 0).length,
    }));
  }
  if (/FROM dbo\.EMSetPriceDT/i.test(text)) {
    if (/SELECT ListID FROM dbo\.EMSetPriceDT WITH \(UPDLOCK,HOLDLOCK\)/i.test(text)) {
      return mutableBookLines.filter(l => Number(l.WinSpeedSetPriceId) === Number(inputs.sid) && Number(l.WinSpeedListNo) === Number(inputs.list))
        .map(l => ({ ListID: Number(l.GoodId) }));
    }
    if (inputs.sid) {
      return mockWinSpeedLines.filter(l => l.SetPriceID === Number(inputs.sid) && Number(l.Price) > 0);
    }
    const sidMatch = text.match(/SetPriceID IN \(([^)]+)\)/i);
    if (sidMatch) {
      const idSet = new Set(sidMatch[1].split(',').map(x => Number(x.trim())));
      return mockWinSpeedLines.filter(l => idSet.has(Number(l.SetPriceID)) && Number(l.Price) > 0);
    }
    return [{ ListID: 1094, GoodPriceNet: 17200, CustID: null }];
  }

  // Signatory lookups for pricelist_sheet (fake fixture names only)
  if (/FROM wf\.OrgPosition\b/i.test(text) && /PositionName/i.test(text)) {
    return [
      { PositionCode: 'AMD-MKT', PositionName: 'ผู้ช่วยกรรมการผู้จัดการ ฝ่ายการตลาด' },
      { PositionCode: 'EXEC-SALE', PositionName: 'กรรมการบริหาร ฝ่ายขายและการตลาด' },
    ];
  }
  if (/FROM wf\.AppUser u WITH \(NOLOCK\)/i.test(text) && /PositionCode IN/i.test(text)) {
    return [
      { Id: 101, Username: 'fake_mkt', DisplayName: 'ผู้ลงนามทดสอบ ซ้าย', PositionCode: 'AMD-MKT' },
      { Id: 201, Username: 'fake_exec', DisplayName: 'ผู้อนุมัติทดสอบ ขวา', PositionCode: 'EXEC-SALE' },
    ];
  }

  // Misc mutations
  if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(text)) {
    return { recordset: [{ Id: 1 }], rowsAffected: [1] };
  }

  return [];
}, { activeUserIds: [1, 2, 10, 11, 12, 25, 99] });

// Ensure require('../db').getPool() works for WinSpeed SP sync in tests
db.stub.getPool = async () => db.tx;

const {
  capabilitiesFor,
  ACTIONS,
  MENUS,
  hasPermission,
} = require('../services/role-capabilities');
const {
  NEUTRAL_PRICE_THRESHOLD_CODE,
  evaluateSellingPriceFloor,
  assertPricesAboveCost,
  assertPriceBookLinesSellable,
} = require('../services/cost-authority');
const {
  listSelectablePeriods,
  assertContiguousWindow,
  buildSheetReport,
  buildSheetWorkbook,
  formatThaiBeDate,
} = require('../services/pricelist-report');

let app;
test.before(async () => {
  app = await h.startApp([
    ['/api/costbook', '../../routes/costbook'],
    ['/api/pricebook', '../../routes/pricebook'],
    ['/api/so', '../../routes/so'],
    ['/api/quotation', '../../routes/quotation'],
    ['/api/edit-requests', '../../routes/edit-requests'],
    ['/api/reports', '../../routes/reports'],
  ]);
});

test.after(async () => {
  await app.close();
});

// ── 1. Role Separation ────────────────────────────────────────────────────────
test('Role separation: SEPARATION has 0 caps; ACCOUNTING/MANAGER get pricing+cost without master.manage', () => {
  const sep = capabilitiesFor('SEPARATION');
  assert.deepEqual(sep, { menus: [], actions: [], features: [] });

  assert.ok(ACTIONS['master.manage'].includes('C_LEVEL') && ACTIONS['master.manage'].includes('ADMIN'));
  assert.ok(!ACTIONS['master.manage'].includes('ACCOUNTING'));
  assert.ok(!ACTIONS['master.manage'].includes('MANAGER'));

  const mgr = capabilitiesFor('MANAGER');
  assert.ok(mgr.actions.includes('pricing.view'));
  assert.ok(mgr.actions.includes('pricing.manage'));
  assert.ok(mgr.actions.includes('cost.view'));
  assert.ok(mgr.actions.includes('cost.manage'));
  assert.ok(!mgr.actions.includes('master.manage'));

  const acc = capabilitiesFor('ACCOUNTING');
  assert.ok(acc.actions.includes('cost.view'));
  assert.ok(acc.actions.includes('cost.manage'));
  assert.ok(!acc.actions.includes('master.manage'));

  const sales = capabilitiesFor('SALES');
  assert.ok(!sales.actions.includes('cost.view'));
  assert.ok(!sales.actions.includes('cost.manage'));
  assert.ok(!sales.actions.includes('pricing.manage'));
  assert.ok(hasPermission({ role: 'ADMIN' }, 'cost.manage'));
  assert.ok(!hasPermission({ role: 'SEPARATION' }, 'cost.view'));
  assert.ok(Array.isArray(MENUS.master) && MENUS.master.includes('ACCOUNTING'));
});

// ── 2. Confidential Cost Floor Service ────────────────────────────────────────
test('Cost authority: blocks prices below CostPrice, catches rebate dilution, never leaks cost', async () => {
  // Strictly below CostPrice (15,000) -> blocked
  const lowEval = await evaluateSellingPriceFloor({
    lines: [{ goodId: '1094', goodCode: '7-12044000BB', goodName: '12-4-40 เชิงผสม', qtyTon: 2, pricePerTon: 14999 }],
    asOfDate: '2026-11-10',
  });
  assert.equal(lowEval.blocked, true);
  assert.equal(lowEval.violations.length, 1);
  assert.equal('costPrice' in lowEval.violations[0], false);
  assertNoCostLeak(lowEval, 'lowEval');
  assert.ok(lowEval.message.includes('ไม่อยู่ในเกณฑ์ที่บริษัทกำหนด'));

  // Rebate deduction diluting effective unit price below CostPrice -> blocked!
  // 2 tons * 15,200 = 30,400; rebateDiscountAmt = 600 => effective 14,900/ton < 15,000!
  const rebateEval = await evaluateSellingPriceFloor({
    lines: [{ goodId: '1094', goodCode: '7-12044000BB', goodName: '12-4-40 เชิงผสม', qtyTon: 2, pricePerTon: 15200 }],
    asOfDate: '2026-11-10',
    rebateDiscountAmt: 600,
  });
  assert.equal(rebateEval.blocked, true);
  assertNoCostLeak(rebateEval, 'rebateEval');

  // Non-commercial lines (giveaway / coupon drawn) at 0 baht -> exempt
  const freeEval = await evaluateSellingPriceFloor({
    lines: [
      { goodId: '1094', qtyTon: 1, pricePerTon: 0, isGiveaway: true },
      { goodId: '1094', qtyTon: 2, pricePerTon: 0, isCouponDrawn: true },
    ],
    asOfDate: '2026-11-10',
  });
  assert.equal(freeEval.blocked, false);

  // Equal to CostPrice (15,000) -> allowed
  const eqEval = await evaluateSellingPriceFloor({
    lines: [{ goodId: '1094', qtyTon: 2, pricePerTon: 15000 }],
    asOfDate: '2026-11-10',
  });
  assert.equal(eqEval.blocked, false);

  // assertPricesAboveCost throws 422 PRICE_BELOW_MIN_THRESHOLD with no leak
  await assert.rejects(
    () => assertPricesAboveCost({ lines: [{ goodId: '1094', qtyTon: 1, pricePerTon: 14000 }], asOfDate: '2026-11-10' }),
    (err) => {
      assert.equal(err.status, 422);
      assert.equal(err.code, NEUTRAL_PRICE_THRESHOLD_CODE);
      assertNoCostLeak(err.message, 'assertPricesAboveCost.message');
      assertNoCostLeak(err.details, 'assertPricesAboveCost.details');
      return true;
    }
  );
});

test('Cost authority: assertPriceBookLinesSellable blocks SUSPENDED ("งดขาย") items', async () => {
  await assert.rejects(
    () => assertPriceBookLinesSellable({
      lines: [{ goodId: '3001', goodCode: '7-16080800BB', goodName: '16-8-8 เชิงผสม', qtyTon: 1, pricePerTon: 17000 }],
      asOfDate: '2026-11-10',
    }),
    (err) => {
      assert.equal(err.status, 400);
      assert.equal(err.code, 'GOOD_SUSPENDED_ON_PRICELIST');
      assert.ok(err.message.includes('งดขาย'));
      return true;
    }
  );
});

// ── 3. Costlist Route Security (Org-Position Based + ADMIN) ──────────────────
test('Costlist API: non-cost positions/roles get 403; ADMIN and allowed Costlist positions can inspect costbook', async () => {
  const salesList = await app.call('GET', '/api/costbook', { user: { sub: 10, role: 'SALES' } });
  assert.equal(salesList.status, 403);
  assert.equal(salesList.body.code, 'FORBIDDEN_COST_VIEW');

  const counterMap = await app.call('GET', '/api/costbook/active-map', { user: { sub: 11, role: 'COUNTER_SALES' } });
  assert.equal(counterMap.status, 403);

  const whCreate = await app.call('POST', '/api/costbook', { body: { name: 'x' }, user: { sub: 2, role: 'WAREHOUSE' } });
  assert.equal(whCreate.status, 403);

  // ACCOUNTING/MANAGER without an allowed Costlist Org Position are blocked 403
  const accNoPos = await app.call('GET', '/api/costbook', { user: { sub: 12, role: 'ACCOUNTING' } });
  assert.equal(accNoPos.status, 403);
  assert.equal(accNoPos.body.code, 'FORBIDDEN_COST_VIEW');

  const mgrNoPos = await app.call('GET', '/api/costbook/active-map', { user: { sub: 25, role: 'MANAGER' } });
  assert.equal(mgrNoPos.status, 403);

  // ADMIN always passes
  const adminList = await app.call('GET', '/api/costbook', { user: { sub: 1, role: 'ADMIN' } });
  assert.equal(adminList.status, 200);
  assert.equal(adminList.body.length, 1);

  const adminMap = await app.call('GET', '/api/costbook/active-map', { user: { sub: 1, role: 'ADMIN' } });
  assert.equal(adminMap.status, 200);
  assert.equal(adminMap.body.items['1094'], 15000);
});

// ── 4. Editable Pricelist + Two-Way WinSpeed Sync ─────────────────────────────
test('PriceBook: editing ACTIVE line below Cost returns 422 neutral; above Cost syncs to WinSpeed SPs', async () => {
  procCalls.length = 0;

  // Non-Maker / non-ADMIN role (ACCOUNTING) is blocked by governance guard (403)
  const forbiddenPatch = await app.call('PATCH', '/api/pricebook/3/lines/13', {
    body: { price: 17400, lineStatus: 'ACTIVE' },
    user: { sub: 12, role: 'ACCOUNTING' },
  });
  assert.equal(forbiddenPatch.status, 403);
  assert.equal(forbiddenPatch.body.code, 'FORBIDDEN_PRICING_MAKER');

  // Below CostPrice (14,900 < 15,000) -> 422 neutral without leaking "ราคาทุน" / 15000
  const lowPatch = await app.call('PATCH', '/api/pricebook/3/lines/13', {
    body: { price: 14900, lineStatus: 'ACTIVE' },
    user: { sub: 1, role: 'ADMIN' },
  });
  assert.equal(lowPatch.status, 422);
  assert.equal(lowPatch.body.code, NEUTRAL_PRICE_THRESHOLD_CODE);
  assertNoCostLeak(lowPatch.body, 'lowPatch');
  assert.equal(procCalls.length, 0);

  // Above CostPrice -> updates DB & runs WinSpeed sync SPs
  const okPatch = await app.call('PATCH', '/api/pricebook/3/lines/13', {
    body: { price: 17400, lineStatus: 'ACTIVE', note: 'ปรับราคาตลาด' },
    user: { sub: 1, role: 'ADMIN' },
  });
  assert.equal(okPatch.status, 200);
  assert.equal(okPatch.body.winSpeedSynced, true);
  assert.ok(procCalls.some(c => c.proc === 'wf.sp_PriceBookSyncHeaderDatesToWinSpeed'));
  assert.ok(procCalls.some(c => c.proc === 'wf.sp_PriceBookUpsertWinSpeedLine' && Number(c.inputs.GoodPriceNet) === 17400));

  // Switching ACTIVE line to SUSPENDED removes it from WinSpeed
  procCalls.length = 0;
  const suspPatch = await app.call('PATCH', '/api/pricebook/3/lines/14', {
    body: { lineStatus: 'SUSPENDED' },
    user: { sub: 1, role: 'ADMIN' },
  });
  assert.equal(suspPatch.status, 200);
  assert.ok(procCalls.some(c => c.proc === 'wf.sp_PriceBookDeleteWinSpeedLine' && Number(c.inputs.GoodID) === 2001));
  // Restore line 14 back to DISCONTINUING for downstream report test
  mutableBookLines.find(l => l.Id === 14).LineStatus = 'DISCONTINUING';
  mutableBookLines.find(l => l.Id === 14).Price = 13500;
});

test('PriceBook Special Price: blocks below Cost & syncs approved special price to WinSpeed', async () => {
  procCalls.length = 0;

  // Request below cost (14800 < 15000) -> 422 neutral
  const badReq = await app.call('POST', '/api/pricebook/3/special', {
    body: { custId: '1078', custName: 'ร้านทดสอบจำกัด', goodId: '1094', goodName: '12-4-40', requestedPrice: 14800 },
    user: { sub: 10, role: 'SALES' },
  });
  assert.equal(badReq.status, 422);
  assert.equal(badReq.body.code, NEUTRAL_PRICE_THRESHOLD_CODE);
  assertNoCostLeak(badReq.body, 'special-post');

  // Approve special price below cost -> 422 neutral
  const badApprove = await app.call('PATCH', '/api/pricebook/special/501', {
    body: { approvedPrice: 14900 },
    user: { sub: 25, role: 'MANAGER' },
  });
  assert.equal(badApprove.status, 422);
  assertNoCostLeak(badApprove.body, 'special-approve-low');

  // Approve valid special price (15,800 >= 15,000) -> 200 & syncs WinSpeed special SP
  const okApprove = await app.call('PATCH', '/api/pricebook/special/501', {
    body: { approvedPrice: 15800 },
    user: { sub: 25, role: 'MANAGER' },
  });
  assert.equal(okApprove.status, 200);
  assert.equal(okApprove.body.winSpeedSynced, true);
  assert.ok(procCalls.some(c => c.proc === 'wf.sp_PriceBookUpsertSpecialWinSpeedPrice' && Number(c.inputs.ApprovedPrice) === 15800));
});

// ── 5. Sales / Quotation / Edit Request Endpoints ─────────────────────────────
test('Sales price-indicator: returns boolean belowThreshold flags only with zero cost data', async () => {
  const ind = await app.call('POST', '/api/so/price-indicator', {
    body: {
      custId: '1078',
      deliveryDate: '2026-11-12',
      rebateDiscountAmt: 0,
      lines: [
        { key: 'row1', goodId: '1094', goodCode: '7-12044000BB', pricePerTon: 14500, qtyTon: 2 },
        { key: 'row2', goodId: '2001', goodCode: '1-46000000BB', pricePerTon: 13500, qtyTon: 1 },
      ],
    },
    user: { sub: 10, role: 'SALES' },
  });
  assert.equal(ind.status, 200);
  assert.equal(ind.body.belowThreshold, true);
  assert.equal(ind.body.lines.find(x => x.key === 'row1')?.belowThreshold, true);
  assert.equal(ind.body.lines.find(x => x.key === 'row2')?.belowThreshold, false);
  assertNoCostLeak(ind.body, 'price-indicator');
});

test('Quotation POST & PriceApproval approve: block SUSPENDED and below-cost neutrally', async () => {
  // Suspended ("งดขาย") item on quotation -> 400 GOOD_SUSPENDED_ON_PRICELIST
  const qSusp = await app.call('POST', '/api/quotation', {
    body: {
      custId: '1078',
      custName: 'ร้านทดสอบจำกัด',
      validDays: 7,
      lines: [{ goodId: '3001', goodCode: '7-16080800BB', goodName: '16-8-8 เชิงผสม', qtyTon: 2, pricePerTon: 17000 }],
    },
    user: { sub: 10, role: 'SALES' },
  });
  assert.equal(qSusp.status, 400);
  assert.equal(qSusp.body.code, 'GOOD_SUSPENDED_ON_PRICELIST');

  // Below-cost item on quotation -> 422 neutral
  const qLow = await app.call('POST', '/api/quotation', {
    body: {
      custId: '1078',
      custName: 'ร้านทดสอบจำกัด',
      validDays: 7,
      lines: [{ goodId: '1094', goodCode: '7-12044000BB', goodName: '12-4-40', qtyTon: 2, pricePerTon: 14500 }],
    },
    user: { sub: 10, role: 'SALES' },
  });
  assert.equal(qLow.status, 422);
  assert.equal(qLow.body.code, NEUTRAL_PRICE_THRESHOLD_CODE);
  assertNoCostLeak(qLow.body, 'quotation-low');

  // Approving a price-approval request that sits below Costlist -> 422 neutral
  const paLow = await app.call('PATCH', '/api/edit-requests/price-approvals/801/approve', {
    body: { note: 'ขออนุมัติพิเศษ' },
    user: { sub: 25, role: 'MANAGER' },
  });
  assert.equal(paLow.status, 422);
  assert.equal(paLow.body.code, NEUTRAL_PRICE_THRESHOLD_CODE);
  assertNoCostLeak(paLow.body, 'price-approval-approve');
});

// ── 6. Reports: -2..+2 Contiguous Window + Sheet Layout + XLSX Export ─────────
test('Reports: -2..+2 contiguous window validation, BE dd/mm/yyyy format, Sheet layout & XLSX', async (t) => {
  // The fixtures describe November 2026. Pin the report clock to their first
  // active period so this layout test does not change at midnight on Nov 16.
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-11T05:00:00.000Z') });
  assert.equal(formatThaiBeDate('2026-11-11'), '11/11/2569');
  assert.equal(formatThaiBeDate('2026-11-11T09:05:00+07:00', true), '11/11/2569 09:05');

  const periodsMeta = await listSelectablePeriods({ kind: 'pricelist', granularity: 'week' });
  assert.equal(periodsMeta.maxComparePeriods, 5);
  assert.ok(periodsMeta.periods.some(p => p.offset === 0 && p.isCurrent));
  assert.equal(periodsMeta.periods.length, 5);

  // Valid contiguous window [-1, 0, 1]
  const validWin = assertContiguousWindow(periodsMeta.periods, { offsets: [-1, 0, 1] });
  assert.deepEqual(validWin.map(p => p.offset), [-1, 0, 1]);

  // Gap [-1, 1] -> rejected 400 PERIOD_NOT_CONTIGUOUS
  assert.throws(
    () => assertContiguousWindow(periodsMeta.periods, { offsets: [-1, 1] }),
    (e) => e.status === 400 && e.code === 'PERIOD_NOT_CONTIGUOUS' && /ต่อเนื่อง/.test(e.message)
  );

  // Out-of-bounds [-3, -2, -1, 0] -> rejected 400 PERIOD_OUT_OF_RANGE
  assert.throws(
    () => assertContiguousWindow(periodsMeta.periods, { offsets: [-3, -2, -1, 0] }),
    (e) => e.status === 400 && e.code === 'PERIOD_OUT_OF_RANGE'
  );

  // Single-period mode accepts an older period explicitly via periodIds
  const olderReport = await buildSheetReport({
    kind: 'pricelist',
    mode: 'current',
    periodIds: '1',
    granularity: 'week',
  });
  assert.equal(olderReport.meta.selectedPeriods.length, 1);
  assert.equal(olderReport.meta.selectedPeriods[0].id, 1);

  // Build current pricelist_sheet report & verify markers + signatures + special prices + workbook
  const sheetReport = await buildSheetReport({
    kind: 'pricelist',
    mode: 'current',
    hideSuspended: false,
    granularity: 'week',
  });
  assert.equal(sheetReport.meta.kind, 'pricelist');
  assert.equal(sheetReport.meta.mode, 'current');
  const layout = sheetReport.meta.sheetLayout;
  const compoundSides = layout.compoundPairs.flatMap(p => [p.left, p.right]).filter(Boolean);
  const singleSides = layout.singlePairs.flatMap(p => [p.left, p.right]).filter(Boolean);
  assert.ok(compoundSides.some(x => x.goodName));
  assert.ok(singleSides.some(x => x.marker === '***'));
  assert.ok(compoundSides.some(x => x.marker === 'งดขาย'));
  assert.equal(layout.signatures.count, 2);
  assert.equal(layout.signatures.showPositionTitle, true);
  assert.equal(layout.signatures.leftName, 'ผู้ลงนามทดสอบ ซ้าย');
  assert.equal(layout.signatures.rightName, 'ผู้อนุมัติทดสอบ ขวา');
  assert.ok(layout.signatures.leftPositionName, 'Expected leftPositionName to be populated');
  assert.ok(layout.signatures.rightPositionName, 'Expected rightPositionName to be populated');
  assert.equal(layout.specialPrices.length, 1);

  const wb = buildSheetWorkbook({ reportData: sheetReport });
  assert.equal(wb.Sheets.Sheet1['!pageSetup'].orientation, 'portrait');
  const sheetRows = XLSX.utils.sheet_to_json(wb.Sheets.Sheet1, { header: 1 });
  const sheetText = JSON.stringify(sheetRows);
  assert.match(sheetText, /\( ผู้ลงนามทดสอบ ซ้าย \)/);
  assert.match(sheetText, /\( ผู้อนุมัติทดสอบ ขวา \)/);
  const nameRowIdx = sheetRows.findIndex(r => r.includes('( ผู้ลงนามทดสอบ ซ้าย )'));
  assert.ok(nameRowIdx >= 0, 'Expected signer name row in Excel sheet');
  assert.ok(sheetRows[nameRowIdx + 1]?.includes(layout.signatures.leftPositionName), 'Expected leftPositionName right below signer name');
  assert.ok(sheetRows[nameRowIdx + 1]?.includes(layout.signatures.rightPositionName), 'Expected rightPositionName right below signer name');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  assert.ok(Buffer.isBuffer(buf) && buf.length > 500);
  const parsed = XLSX.read(buf, { type: 'buffer' });
  assert.ok(parsed.SheetNames.includes('Sheet1'));

  // Monthly current pricelist_sheet report shows all lists in Nov 2026 (Id 3 & 4) + monthly average
  const monthlyCur = await buildSheetReport({
    kind: 'pricelist',
    mode: 'current',
    hideSuspended: false,
    granularity: 'month',
  });
  assert.equal(monthlyCur.columns.some(c => c.key === 'Delta'), false);
  assert.equal(monthlyCur.meta.sheetLayout.monthGroups.length, 1);
  assert.equal(monthlyCur.meta.sheetLayout.monthGroups[0].bookCount, 2);
  assert.equal(monthlyCur.meta.sheetLayout.monthGroups[0].columns.length, 3);
  const row1094 = monthlyCur.rows.find(r => r.GoodCode === '7-12044000BB');
  // Test 4 patched Book 3 line 13 to 17400; Book 4 line 16 is 17300 -> avg = 17350
  assert.equal(row1094.m_0_avg, 17350);
  const monthlyCurWb = buildSheetWorkbook({ reportData: monthlyCur });
  assert.equal(monthlyCurWb.Sheets.Sheet1['!pageSetup'].orientation, 'portrait');

  // Route RBAC: SALES gets 403 on costlist-periods and costlist_sheet
  const salesCostPeriods = await app.call('GET', '/api/reports/costlist-periods', { user: { sub: 10, role: 'SALES' } });
  assert.equal(salesCostPeriods.status, 403);

  const salesCostReport = await app.call('GET', '/api/reports/costlist_sheet?mode=current', { user: { sub: 10, role: 'SALES' } });
  assert.equal(salesCostReport.status, 403);

  // ACCOUNTING without an allowed Costlist position is blocked 403; ADMIN accesses costlist_sheet
  const accNoPosCostPeriods = await app.call('GET', '/api/reports/costlist-periods?granularity=month', { user: { sub: 12, role: 'ACCOUNTING' } });
  assert.equal(accNoPosCostPeriods.status, 403);

  const adminCostPeriods = await app.call('GET', '/api/reports/costlist-periods?granularity=month', { user: { sub: 1, role: 'ADMIN' } });
  assert.equal(adminCostPeriods.status, 200);

  const adminCostCompare = await app.call('GET', '/api/reports/costlist_sheet?mode=compare&granularity=month&offsets=0', { user: { sub: 1, role: 'ADMIN' } });
  assert.equal(adminCostCompare.status, 200);
  assert.equal(adminCostCompare.body.type, 'costlist_sheet');
  assert.equal(adminCostCompare.body.columns.some(c => c.key === 'Delta'), false);
  assert.ok(adminCostCompare.body.meta.sheetLayout.monthGroups.length >= 1);
  assert.ok(adminCostCompare.body.meta.sheetLayout.monthGroups[0].columns.some(c => c.isAverage));
});

// ── 7. Non-Overlapping Cycles (Future & Backdated) + WinSpeed Two-Way Auto-Sync ──
test('PriceBook: blocks overlapping date+product (409), allows non-overlapping future & backdated cycles, preserves existing ACTIVE, and auto-reconciles from WinSpeed', async () => {
  const { reconcileFromWinSpeed, invalidateReconcileCache, assertNoPriceOverlap } = require('../services/pricebook-winspeed-sync');
  const origBooks = priceBooks.map(b => ({ ...b }));
  const origLines = mutableBookLines.map(l => ({ ...l }));

  try {
    // 0. Non-Maker / non-ADMIN role (ACCOUNTING) is blocked on POST /api/pricebook (403)
    const forbiddenCreate = await app.call('POST', '/api/pricebook', {
      body: {
        name: 'สิทธิ์ไม่ผ่าน',
        effectiveFrom: '2026-11-10',
        effectiveTo: '2026-11-20',
        seedFromCurrent: true,
        status: 'DRAFT',
      },
      user: { sub: 12, role: 'ACCOUNTING' },
    });
    assert.equal(forbiddenCreate.status, 403);
    assert.equal(forbiddenCreate.body.code, 'FORBIDDEN_PRICING_MAKER');

    // 1. Overlapping existing wf.PriceBook (2026-11-10..2026-11-20 shares 2026-11-01..15 GoodId 1094) -> PRICE_PERIOD_OVERLAP
    await assert.rejects(
      assertNoPriceOverlap({ effectiveFrom: '2026-11-10', effectiveTo: '2026-11-20', goodIds: ['1094'] }),
      { code: 'PRICE_PERIOD_OVERLAP' }
    );

    // 2. Overlapping external WinSpeed general set starting >= newFrom (2027-02-06..2027-02-10 in dbo.EMSetPriceHD) -> 409 PRICE_PERIOD_OVERLAP
    mockWinSpeedSets = [
      { SetPriceID: 950, DocuNo: 'SPL7002-00001', DocuDate: '2027-02-06', BeginDate: '2027-02-06', EndDate: '2027-02-10', CustID: null, Remark1: 'WinSpeed External' },
    ];
    mockWinSpeedLines = [
      { SetPriceID: 950, ListNo: 1, GoodId: '1094', GoodCode: '7-12044000BB', GoodName: '12-4-40 เชิงผสม ตรารถเกษตร', GoodGroupId: 1001, GoodGroupName: 'ปุ๋ยสูตร', Unit: 'ตัน', Price: 17600, Remark: null },
    ];
    const overlapWs = await app.call('POST', '/api/pricebook', {
      body: {
        name: 'ทับซ้อน WinSpeed',
        effectiveFrom: '2027-02-05',
        effectiveTo: '2027-02-12',
        seedFromCurrent: true,
        status: 'ACTIVE',
      },
      user: { sub: 1, role: 'ADMIN' },
    });
    assert.equal(overlapWs.status, 409);
    assert.equal(overlapWs.body.code, 'PRICE_PERIOD_OVERLAP');
    assert.match(overlapWs.body.message, /SPL7002-00001/);

    // 3. Creating future non-overlapping ACTIVE cycle (2027-01-01..2027-01-15) auto-creates WinSpeed set & keeps existing ACTIVE (Id=3) intact
    procCalls.length = 0;
    const futureRes = await app.call('POST', '/api/pricebook', {
      body: {
        name: 'ราคาล่วงหน้า ม.ค. 2570',
        effectiveFrom: '2027-01-01',
        effectiveTo: '2027-01-15',
        seedFromCurrent: true,
        status: 'ACTIVE',
      },
      user: { sub: 1, role: 'ADMIN' },
    });
    assert.equal(futureRes.status, 200);
    assert.equal(futureRes.body.status, 'ACTIVE');
    assert.equal(futureRes.body.winSpeedSynced, true);
    assert.ok(procCalls.some(c => c.proc === 'wf.sp_PriceBookCreateWinSpeedSet'));
    assert.ok(procCalls.some(c => c.proc === 'wf.sp_PriceBookUpsertWinSpeedLine'));
    assert.equal(priceBooks.find(b => b.Id === 3).Status, 'ACTIVE', 'Existing ACTIVE PriceBook must stay ACTIVE when creating future cycle');

    // 4. Creating backdated non-overlapping ACTIVE cycle (2026-08-01..2026-08-31) succeeds & syncs to WinSpeed
    procCalls.length = 0;
    const backdatedRes = await app.call('POST', '/api/pricebook', {
      body: {
        name: 'ราคาย้อนหลัง ส.ค. 2569',
        effectiveFrom: '2026-08-01',
        effectiveTo: '2026-08-31',
        seedFromCurrent: true,
        status: 'ACTIVE',
      },
      user: { sub: 1, role: 'ADMIN' },
    });
    assert.equal(backdatedRes.status, 200);
    assert.equal(backdatedRes.body.status, 'ACTIVE');
    assert.equal(backdatedRes.body.winSpeedSynced, true);

    // 5. Activating non-overlapping Id=4 (2026-11-16..30, same month as Id=3) preserves Id=3 ACTIVE too
    const act4 = await app.call('POST', '/api/pricebook/4/activate', {
      body: {},
      user: { sub: 1, role: 'ADMIN' },
    });
    assert.equal(act4.status, 200);
    assert.equal(priceBooks.find(b => b.Id === 4).Status, 'ACTIVE');
    assert.equal(priceBooks.find(b => b.Id === 3).Status, 'ACTIVE');

    // 6. Auto-reconcile pulls updated price from WinSpeed (SetPriceID 503 -> Id=3 GoodId=1094 updated to 17950)
    mockWinSpeedSets = [
      { SetPriceID: 503, DocuNo: 'SPL6911-00005', DocuDate: '2026-11-01', BeginDate: '2026-11-01', EndDate: '2026-11-15', CustID: null, Remark1: 'Updated in WinSpeed' },
    ];
    mockWinSpeedLines = [
      { SetPriceID: 503, ListNo: 1, GoodId: '1094', GoodCode: '7-12044000BB', GoodName: '12-4-40 เชิงผสม ตรารถเกษตร', GoodGroupId: 1001, GoodGroupName: 'ปุ๋ยสูตร', Unit: 'ตัน', Price: 17950, Remark: null },
      { SetPriceID: 503, ListNo: 2, GoodId: '2001', GoodCode: '1-46000000BB', GoodName: '46-0-0 ยูเรีย', GoodGroupId: 1004, GoodGroupName: 'แม่ปุ๋ย', Unit: 'ตัน', Price: 13500, Remark: '*** ใกล้หมดสต็อก' },
    ];
    invalidateReconcileCache();
    const recRes = await reconcileFromWinSpeed({ force: true, bookId: 3 });
    assert.equal(recRes.changed, true);
    assert.equal(recRes.updatedBooks, 1);
    const updated1094 = mutableBookLines.find(l => l.PriceBookId === 3 && l.GoodId === '1094');
    assert.equal(Number(updated1094.Price), 17950);

    // 7. Decision A3: Mid-cycle ACTIVE publish (2026-11-10..2026-11-15) clamps prior ACTIVE Id=3 EffectiveTo to 2026-11-09
    const midCycleRes = await app.call('POST', '/api/pricebook', {
      body: {
        name: 'ราคากลางงวด พ.ย. 2569',
        effectiveFrom: '2026-11-10',
        effectiveTo: '2026-11-15',
        seedFromCurrent: true,
        status: 'ACTIVE',
      },
      user: { sub: 1, role: 'ADMIN' },
    });
    assert.equal(midCycleRes.status, 200);
    assert.equal(priceBooks.find(b => b.Id === 3).EffectiveTo, '2026-11-09');
  } finally {
    mockWinSpeedSets = [];
    mockWinSpeedLines = [];
    priceBooks.length = 0;
    priceBooks.push(...origBooks);
    mutableBookLines = origLines;
    invalidateReconcileCache();
  }
});
