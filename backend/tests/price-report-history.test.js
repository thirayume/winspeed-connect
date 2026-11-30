const test=require('node:test'),assert=require('node:assert/strict');
const h=require('./helpers/route-harness.cjs');h.installDbStub(()=>[]);
const {buildSheetReport,buildSheetWorkbook,listSelectablePeriods}=require('../services/pricelist-report');
const books=[{Id:1,Name:'current',Status:'ACTIVE',EffectiveMonth:'2026-11',EffectiveFrom:'2026-11-09',EffectiveTo:'2026-11-30'}];
const native=[{SetPriceID:10,DocuNo:'QA-A',EffectiveFrom:'2026-11-01',EffectiveTo:'2026-11-01'},{SetPriceID:11,DocuNo:'QA-B',EffectiveFrom:'2026-11-02',EffectiveTo:'2026-11-02'},{SetPriceID:12,DocuNo:'QA-C',EffectiveFrom:'2026-11-02',EffectiveTo:'2026-11-02'},{SetPriceID:20,DocuNo:'QA-current',EffectiveFrom:'2026-11-09',EffectiveTo:'2026-11-30'}];
const lines=[{Id:1,GoodId:'2',GoodCode:'B',GoodName:'same name',GoodGroupId:1001,GoodGroupName:'compound',Price:200,CostPrice:100,LineStatus:'ACTIVE'},{Id:2,GoodId:'10',GoodCode:'A',GoodName:'same name',GoodGroupId:1001,GoodGroupName:'compound',Price:300,CostPrice:150,LineStatus:'ACTIVE'},{Id:3,GoodId:'3',GoodCode:'C',GoodName:'suspended',GoodGroupId:1001,GoodGroupName:'compound',Price:0,CostPrice:100,LineStatus:'SUSPENDED'}];
function query(text,inputs={}){assert.doesNotMatch(text,/\b(INSERT|UPDATE|DELETE|MERGE)\b/i);if(text.includes('FROM dbo.EMSetPriceHD'))return {recordset:native};if(/FROM wf\.(PriceBook|CostBook) WITH/.test(text))return {recordset:books.map(x=>({...x}))};if(text.includes('FROM dbo.EMSetPriceDT dt'))return {recordset:[10,11,12].flatMap(SetPriceID=>lines.filter(x=>(SetPriceID===11 ? x.GoodId==='2' : SetPriceID===12 ? x.GoodId!=='2' : true)).map(x=>({...x,SetPriceID,Price:Number(SetPriceID)*100+Number(x.GoodId),LineStatus:'ACTIVE'})))};if(text.includes('FROM wf.PriceBookLine l JOIN'))return {recordset:lines.filter(x=>x.LineStatus==='SUSPENDED')};if(text.includes('FROM wf.PriceBookLine l')||text.includes('FROM wf.CostBookLine l'))return {recordset:lines.map(x=>({...x,BookId:1}))};return {recordset:[]};}
function clock(t){t.mock.timers.enable({apis:['Date'],now:new Date('2026-11-24T05:00:00Z')});}
test('native history supplies two preceding periods, grouping split native documents without writes',async t=>{clock(t);const p=await listSelectablePeriods({queryFn:query});assert.deepEqual(p.periods.map(x=>x.offset),[-2,-1,0]);assert.deepEqual(p.periods[1].nativeSetIds,[11,12]);const r=await buildSheetReport({mode:'compare',offsets:'-2,-1,0',queryFn:query});assert.equal(r.meta.mode,'compare');assert.equal(r.columns.some(c=>c.key==='Delta'),false);assert.equal(r.columns.filter(c=>c.periodKey).length,3);assert.equal(r.rows.length,2);assert.deepEqual(r.rows.map(x=>x.GoodCode),['A','B']);assert.equal(r.rows.find(x=>x.GoodCode==='B').p_0,1002);assert.equal(r.rows.find(x=>x.GoodCode==='B').p_2,200);const wb=buildSheetWorkbook({reportData:r});assert.equal(wb.SheetNames[0],'Comparison');assert.equal(wb.Sheets.Comparison['!pageSetup'].orientation,'landscape');});
test('both reports filter sales suspension, support group/code/id/name ordering and identical export data',async t=>{clock(t);for(const kind of ['pricelist','costlist']){const a=await buildSheetReport({kind,queryFn:query,sortBy:'group-id'});assert.deepEqual(a.rows.map(x=>x.GoodCode),['B','A']);const b=await buildSheetReport({kind,queryFn:query,sortBy:'group-code',sortDirection:'desc',hideSuspended:'false'});assert.deepEqual(b.rows.map(x=>x.GoodCode),['C','B','A']);const c=await buildSheetReport({kind,queryFn:query,search:'B',groupId:'1001'});assert.equal(c.rows.length,1);assert.equal(c.rows[0].GoodCode,'B');assert.equal((await buildSheetReport({kind,queryFn:query,groupId:'1004'})).rows.length,0);}});
test('one cost period stays in comparison mode and explicitly discloses insufficient history',async t=>{clock(t);const r=await buildSheetReport({kind:'costlist',mode:'compare',queryFn:query});assert.equal(r.meta.mode,'compare');assert.match(r.meta.comparisonNotice,/รอบเดียว/);assert.equal(r.columns.filter(c=>c.periodKey).length,1);});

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
