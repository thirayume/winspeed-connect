const test=require('node:test'),assert=require('node:assert/strict');
const XLSX=require('xlsx');
const h=require('./helpers/route-harness.cjs');h.installDbStub(()=>[]);
const {buildSheetReport,buildSheetWorkbook,listSelectablePeriods,assertContiguousWindow}=require('../services/pricelist-report');
const books=[{Id:1,Name:'current',Status:'ACTIVE',EffectiveMonth:'2026-11',EffectiveFrom:'2026-11-09',EffectiveTo:'2026-11-30'}];
const native=[{SetPriceID:10,DocuNo:'QA-A',EffectiveFrom:'2026-11-01',EffectiveTo:'2026-11-01'},{SetPriceID:11,DocuNo:'QA-B',EffectiveFrom:'2026-11-02',EffectiveTo:'2026-11-02'},{SetPriceID:12,DocuNo:'QA-C',EffectiveFrom:'2026-11-02',EffectiveTo:'2026-11-02'},{SetPriceID:20,DocuNo:'QA-current',EffectiveFrom:'2026-11-09',EffectiveTo:'2026-11-30'}];
const lines=[{Id:1,GoodId:'2',GoodCode:'B',GoodName:'same name',GoodGroupId:1001,GoodGroupName:'compound',Price:200,CostPrice:100,LineStatus:'ACTIVE'},{Id:2,GoodId:'10',GoodCode:'A',GoodName:'same name',GoodGroupId:1001,GoodGroupName:'compound',Price:300,CostPrice:150,LineStatus:'ACTIVE'},{Id:3,GoodId:'3',GoodCode:'C',GoodName:'suspended',GoodGroupId:1001,GoodGroupName:'compound',Price:0,CostPrice:100,LineStatus:'SUSPENDED'}];
function query(text,inputs={}){assert.doesNotMatch(text,/\b(INSERT|UPDATE|DELETE|MERGE)\b/i);if(text.includes('FROM dbo.EMSetPriceHD'))return {recordset:native};if(/FROM wf\.(PriceBook|CostBook) WITH/.test(text))return {recordset:books.map(x=>({...x}))};if(text.includes('FROM dbo.EMSetPriceDT dt'))return {recordset:[10,11,12].flatMap(SetPriceID=>lines.filter(x=>(SetPriceID===11 ? x.GoodId==='2' : SetPriceID===12 ? x.GoodId!=='2' : true)).map(x=>({...x,SetPriceID,Price:Number(SetPriceID)*100+Number(x.GoodId),LineStatus:'ACTIVE'})))};if(text.includes('FROM wf.PriceBookLine l JOIN'))return {recordset:lines.filter(x=>x.LineStatus==='SUSPENDED')};if(text.includes('FROM wf.PriceBookLine l')||text.includes('FROM wf.CostBookLine l'))return {recordset:lines.map(x=>({...x,BookId:1}))};return {recordset:[]};}
function clock(t){t.mock.timers.enable({apis:['Date'],now:new Date('2026-11-24T05:00:00Z')});}
test('native history supplies two preceding periods, grouping split native documents without writes',async t=>{clock(t);const p=await listSelectablePeriods({queryFn:query});assert.equal(p.maxComparePeriods,5);assert.deepEqual(p.periods.map(x=>x.offset),[-2,-1,0]);assert.deepEqual(p.periods[1].nativeSetIds,[11,12]);const r=await buildSheetReport({mode:'compare',offsets:'-2,-1,0',queryFn:query});assert.equal(r.meta.mode,'compare');assert.equal(r.columns.some(c=>c.key==='Delta'),false);assert.equal(r.columns.filter(c=>c.periodKey).length,3);assert.equal(r.rows.length,2);assert.deepEqual(r.rows.map(x=>x.GoodCode),['A','B']);assert.equal(r.rows.find(x=>x.GoodCode==='B').p_0,1002);assert.equal(r.rows.find(x=>x.GoodCode==='B').p_2,200);const wb=buildSheetWorkbook({reportData:r});assert.equal(wb.SheetNames[0],'Comparison');assert.equal(wb.Sheets.Comparison['!pageSetup'].orientation,'landscape');});
test('both reports filter sales suspension, support group/code/id/name ordering and identical export data',async t=>{clock(t);for(const kind of ['pricelist','costlist']){const a=await buildSheetReport({kind,queryFn:query,sortBy:'group-id'});assert.deepEqual(a.rows.map(x=>x.GoodCode),['B','A']);const b=await buildSheetReport({kind,queryFn:query,sortBy:'group-code',sortDirection:'desc',hideSuspended:'false'});assert.deepEqual(b.rows.map(x=>x.GoodCode),['C','B','A']);const c=await buildSheetReport({kind,queryFn:query,search:'B',groupId:'1001'});assert.equal(c.rows.length,1);assert.equal(c.rows[0].GoodCode,'B');assert.equal((await buildSheetReport({kind,queryFn:query,groupId:'1004'})).rows.length,0);}});
test('one cost period stays in comparison mode and discloses insufficient history without duplicating meta.notes',async t=>{clock(t);const r=await buildSheetReport({kind:'costlist',mode:'compare',queryFn:query});assert.equal(r.meta.mode,'compare');assert.match(r.meta.comparisonNotice,/รอบเดียว/);assert.equal(r.meta.notes,undefined);assert.equal(r.columns.filter(c=>c.periodKey).length,1);});

test('full history is selectable in single-period mode and compare enforces max 5 contiguous periods',async t=>{
  clock(t);
  const longBooks=[1,2,3,4,5,6,7].map(i=>({Id:100+i,Name:`Book ${i}`,Status:i===7?'ACTIVE':'ARCHIVED',EffectiveMonth:`2026-0${i}`,EffectiveFrom:`2026-0${i}-01`,EffectiveTo:`2026-0${i}-28`}));
  const withSigners=(text,inputs={})=>{
    if(/FROM wf\.PriceBook WITH/.test(text))return {recordset:longBooks.map(x=>({...x}))};
    if(/FROM dbo\.EMSetPriceHD/.test(text))return {recordset:[]};
    if(/FROM wf\.PriceBookLine l/.test(text))return {recordset:lines.map(x=>({...x,BookId:101,Price:1000}))};
    if(/FROM wf\.AppUser/.test(text))return {recordset:[
      {Id:1,Username:'fake_left',DisplayName:'ผู้ทดสอบ ซ้าย',PositionCode:'AMD-MKT'},
      {Id:2,Username:'fake_right',DisplayName:'ผู้ทดสอบ ขวา',PositionCode:'EXEC-SALE'},
    ]};
    if(/FROM wf\.OrgPosition/.test(text))return {recordset:[
      {PositionCode:'AMD-MKT',PositionName:'ผู้ช่วยกรรมการผู้จัดการ ฝ่ายการตลาด'},
      {PositionCode:'EXEC-SALE',PositionName:'กรรมการบริหาร ฝ่ายขายและการตลาด'},
    ]};
    return query(text,inputs);
  };

  const p=await listSelectablePeriods({queryFn:withSigners});
  assert.equal(p.periods.length,7);
  assert.equal(p.maxComparePeriods,5);
  assert.deepEqual(p.periods.map(x=>x.offset),[-6,-5,-4,-3,-2,-1,0]);

  // Single-period mode can pick oldest period (-6 / id 101) directly
  const oldSingle=await buildSheetReport({mode:'current',periodIds:'101',queryFn:withSigners});
  assert.equal(oldSingle.meta.selectedPeriods.length,1);
  assert.equal(oldSingle.meta.selectedPeriods[0].id,101);
  assert.equal(oldSingle.meta.selectedPeriods[0].offset,-6);
  assert.equal(oldSingle.meta.sheetLayout.signatures.showPositionTitle,true);
  assert.equal(oldSingle.meta.sheetLayout.signatures.leftName,'ผู้ทดสอบ ซ้าย');
  assert.equal(oldSingle.meta.sheetLayout.signatures.rightName,'ผู้ทดสอบ ขวา');

  // Excel output contains 2 signatory names with position title underneath (no company name)
  const wb=buildSheetWorkbook({reportData:oldSingle});
  const sheetRows=XLSX.utils.sheet_to_json(wb.Sheets.Sheet1,{header:1});
  const sheetText=JSON.stringify(sheetRows);
  assert.match(sheetText,/\( ผู้ทดสอบ ซ้าย \)/);
  assert.match(sheetText,/\( ผู้ทดสอบ ขวา \)/);
  assert.match(sheetText,/ผู้ช่วยกรรมการผู้จัดการ ฝ่ายการตลาด/);
  assert.match(sheetText,/กรรมการบริหาร ฝ่ายขายและการตลาด/);
  assert.match(sheetText,/วันที่ ____\/____\/____/);
  const sigRowIdx=sheetRows.findIndex(r=>Array.isArray(r)&&r.includes('( ผู้ทดสอบ ซ้าย )'));
  assert.ok(sigRowIdx>=0,'signature name row present');
  assert.equal(sheetRows[sigRowIdx+1]?.includes('ผู้ช่วยกรรมการผู้จัดการ ฝ่ายการตลาด'),true);
  assert.equal(sheetRows[sigRowIdx+1]?.includes('กรรมการบริหาร ฝ่ายขายและการตลาด'),true);
  assert.equal(sheetRows[sigRowIdx+2]?.includes('วันที่ ____/____/____'),true);

  // 5 contiguous older periods allowed
  const win5=assertContiguousWindow(p.periods,{offsets:'-6,-5,-4,-3,-2'});
  assert.deepEqual(win5.map(x=>x.offset),[-6,-5,-4,-3,-2]);

  // 6 contiguous periods -> 400 PERIOD_WINDOW_TOO_WIDE
  assert.throws(
    ()=>assertContiguousWindow(p.periods,{offsets:'-5,-4,-3,-2,-1,0'}),
    e=>e.status===400&&e.code==='PERIOD_WINDOW_TOO_WIDE'&&/5 รอบ/.test(e.message)
  );

  // Gap -> 400 PERIOD_NOT_CONTIGUOUS
  assert.throws(
    ()=>assertContiguousWindow(p.periods,{offsets:'-4,-2'}),
    e=>e.status===400&&e.code==='PERIOD_NOT_CONTIGUOUS'&&/ต่อเนื่อง/.test(e.message)
  );

  // Unknown offset -> 400 PERIOD_OUT_OF_RANGE
  assert.throws(
    ()=>assertContiguousWindow(p.periods,{offsets:'-99'}),
    e=>e.status===400&&e.code==='PERIOD_OUT_OF_RANGE'
  );
});

test('ambiguous native prices are rejected rather than silently choosing the last document',async t=>{clock(t);const duplicated=(text,inputs)=>{const result=query(text,inputs);if(text.includes('FROM dbo.EMSetPriceDT dt'))result.recordset.push({...result.recordset[0],Price:999});return result;};await assert.rejects(buildSheetReport({mode:'compare',queryFn:duplicated}),e=>e.code==='AMBIGUOUS_NATIVE_PRICE'&&e.status===409);});

test('product codes sort as identifiers while product IDs sort numerically',async t=>{clock(t);const coded=(text,inputs)=>{const r=query(text,inputs);if(text.includes('FROM wf.PriceBookLine l'))r.recordset=r.recordset.map(x=>({...x,GoodCode:x.GoodId==='2'?'7-1308353':'7-10033000'}));return r;};assert.deepEqual((await buildSheetReport({queryFn:coded})).rows.map(x=>x.GoodCode),['7-10033000','7-1308353']);assert.deepEqual((await buildSheetReport({queryFn:coded,sortBy:'group-id'})).rows.map(x=>x.GoodCode),['7-1308353','7-10033000']);});

test('monthly native comparison chooses the latest dated set, independently of surrogate IDs',async t=>{clock(t);const monthly=(text,inputs)=>text.includes('FROM dbo.EMSetPriceHD')?{recordset:[...native,{SetPriceID:100,DocuNo:'QA-OLD',EffectiveFrom:'2026-10-05',EffectiveTo:'2026-10-18'},{SetPriceID:101,DocuNo:'QA-NEW',EffectiveFrom:'2026-10-19',EffectiveTo:'2026-10-31'}]}:query(text,inputs);const periods=await listSelectablePeriods({granularity:'month',queryFn:monthly});assert.equal(periods.periods.find(p=>p.key==='2026-10').effectiveFrom,'2026-10-19');assert.equal(periods.periods.find(p=>p.key==='2026-10').id,-101);assert.equal(periods.periods.find(p=>p.key==='2026-11').books.length,3);});

test('monthly current and compare modes expose all books in month plus monthly average without Delta',async t=>{
  clock(t);
  const monthly=(text,inputs)=>text.includes('FROM dbo.EMSetPriceHD')
    ?{recordset:[...native,{SetPriceID:100,DocuNo:'QA-OLD',EffectiveFrom:'2026-10-05',EffectiveTo:'2026-10-18'}]}
    :query(text,inputs);

  // Current monthly (Nov 2026 has 3 lists -> 3 list cols + 1 average col = 4 columns)
  const cur=await buildSheetReport({mode:'current',granularity:'month',hideSuspended:false,queryFn:monthly});
  assert.equal(cur.meta.granularity,'month');
  assert.equal(cur.meta.mode,'current');
  assert.equal(cur.columns.some(c=>c.key==='Delta'),false);
  assert.equal(cur.meta.sheetLayout.monthGroups.length,1);
  assert.equal(cur.meta.sheetLayout.monthGroups[0].bookCount,3);
  assert.equal(cur.meta.sheetLayout.monthGroups[0].columns.length,4);
  const rowA=cur.rows.find(x=>x.GoodCode==='A');
  const rowB=cur.rows.find(x=>x.GoodCode==='B');
  const rowC=cur.rows.find(x=>x.GoodCode==='C');
  assert.equal(rowA.m_0_avg,840);
  assert.equal(rowB.m_0_avg,768);
  assert.equal(rowC.m_0_avg,1103); // ignores SUSPENDED 3rd list
  const curWb=buildSheetWorkbook({reportData:cur});
  assert.equal(curWb.SheetNames[0],'Sheet1');
  assert.equal(curWb.Sheets.Sheet1['!pageSetup'].orientation,'portrait');

  // Compare monthly (Oct 2026 [1 list + avg] and Nov 2026 [3 lists + avg])
  const cmp=await buildSheetReport({mode:'compare',granularity:'month',offsets:'-1,0',queryFn:monthly});
  assert.equal(cmp.meta.mode,'compare');
  assert.equal(cmp.columns.some(c=>c.key==='Delta'),false);
  assert.equal(cmp.meta.sheetLayout.monthGroups.length,2);
  assert.equal(cmp.meta.sheetLayout.monthGroups[0].columns.length,2);
  assert.equal(cmp.meta.sheetLayout.monthGroups[1].columns.length,4);
  const cmpWb=buildSheetWorkbook({reportData:cmp});
  assert.equal(cmpWb.SheetNames[0],'Comparison');
  assert.equal(cmpWb.Sheets.Comparison['!pageSetup'].orientation,'landscape');
});
