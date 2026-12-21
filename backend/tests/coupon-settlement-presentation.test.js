'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const h=require('./helpers/route-harness.cjs');
const db=h.installDbStub(()=>[]);
const {presentSettlement}=require('../services/coupon-settlement-presentation');
const window=require('../services/data-window').boundaries('2026-01-01');
const result={settledCount:2,processedCoupons:1,
  settlements:[{reservationId:11,redemptionId:1,redemptionDocuNo:'OLD',matchedQty:1,carrierDocuNo:'SECRET'},
    {reservationId:12,redemptionId:2,redemptionDocuNo:'CURRENT',matchedQty:2,carrierDocuNo:'SECRET'}],
  ambiguous:[{redemptionId:3,redemptionDocuNo:'UNKNOWN',reason:'AMBIGUOUS'}],
  unmatched:[{redemptionId:2,couponId:42,couponNo:'D-TEST',docuNo:'CURRENT',docuDate:'2026-01-01',goodQty:1,reason:'NO_CANDIDATE',
    candidateReservations:[{id:12,carrierSoId:'10',carrierDocuNo:'OLD-SOURCE',confirmDate:'2025-01-01',plate:'secret',reservedQty:2,remainingReservedQty:1}]}]};
test('settlement response hides old or undated cuts while preserving full accounting counts',async()=>{
  let query;
  const output=await presentSettlement(result,window,async(text,inputs)=>{query={text,inputs};return {recordset:[{RedemtionID:2}]};});
  assert.equal(output.settledCount,2);assert.equal(output.settlements.length,1);assert.equal(output.settlements[0].redemptionDocuNo,'CURRENT');
  assert.equal(output.ambiguous.length,0);assert.equal(output.unmatched.length,1);
  assert.equal(output.unmatched[0].couponId,42);assert.equal(output.unmatched[0].couponNo,'D-TEST');
  assert.deepEqual(output.unmatched[0].candidateReservations,[{id:12,reservedQty:2,remainingReservedQty:1}]);
  assert.doesNotMatch(JSON.stringify(output),/OLD-SOURCE|SECRET|UNKNOWN/);
  assert.match(query.text,/DocuDate>=@start/);assert.equal(query.inputs.start.value,'2026-01-01');
});
test('SQL failure omits all document details but reports previously committed counts',async()=>{
  const output=await presentSettlement(result,window,async()=>{throw Error('DB_DOWN');});
  assert.equal(output.settledCount,2);assert.deepEqual(output.settlements,[]);assert.deepEqual(output.unmatched,[]);assert.ok(output.note);
  assert.doesNotMatch(JSON.stringify(output),/CURRENT|OLD|SECRET|UNKNOWN/);
});
test('review queue exposes the current cut number and quantity expected by the screen',async()=>{
  const output=await presentSettlement({ambiguous:[{redemptionId:4,redemptionDocuNo:'TEST',cutQty:0.3,reason:'CUT_EXCEEDS_RESERVATION'}]},window,async()=>({recordset:[{RedemtionID:4}]}));
  assert.deepEqual(output.ambiguous,[{redemptionId:4,redemptionDocuNo:'TEST',cutQty:0.3,docuNo:'TEST',qty:0.3,reason:'CUT_EXCEEDS_RESERVATION'}]);
});
test('in-window candidates expose carrier metadata on unmatched and ambiguous while pre-window carriers remain redacted',async()=>{
  const mixed={
    settledCount:0,
    settlements:[],
    ambiguous:[{
      redemptionId:2,couponId:42,couponNo:'C6908592',redemptionDocuNo:'6907002',docuDate:'2026-12-15',cutQty:10,reason:'AUTHORITATIVE_LINK_REQUIRED',
      candidateReservations:[
        {id:'38',carrierSoId:'292044',carrierDocuNo:'I69-05734',confirmDate:'2026-12-15',createdAt:'2026-12-15T01:56:00Z',plate:'อด70-7220/7221',beneficiaryName:'สหกรณ์ ทดสอบ',reservedQty:10,remainingReservedQty:10},
        {id:'9',carrierSoId:'100',carrierDocuNo:'OLD-SOURCE',confirmDate:'2025-11-01',createdAt:'2025-11-01T00:00:00Z',plate:'SECRET-OLD',beneficiaryName:'ลับ',reservedQty:5,remainingReservedQty:5},
      ],
    }],
    unmatched:[{
      redemptionId:2,couponId:42,couponNo:'C6908592',docuNo:'6907002',docuDate:'2026-12-15',goodQty:10,receiver:'',plate:'อด70-7220/7221',reason:'AUTHORITATIVE_LINK_REQUIRED',
      candidateReservations:[
        {id:'38',carrierSoId:'292044',carrierDocuNo:'I69-05734',confirmDate:'2026-12-15',createdAt:'2026-12-15T01:56:00Z',plate:'อด70-7220/7221',beneficiaryName:'สหกรณ์ ทดสอบ',reservedQty:10,remainingReservedQty:10},
        {id:'9',carrierSoId:'100',carrierDocuNo:'OLD-SOURCE',confirmDate:'2025-11-01',createdAt:'2025-11-01T00:00:00Z',plate:'SECRET-OLD',beneficiaryName:'ลับ',reservedQty:5,remainingReservedQty:5},
      ],
    }],
  };
  const output=await presentSettlement(mixed,window,async()=>({recordset:[{RedemtionID:2}]}));
  assert.equal(output.ambiguous.length,1);
  assert.equal(output.ambiguous[0].couponId,42);
  assert.equal(output.ambiguous[0].couponNo,'C6908592');
  assert.equal(output.ambiguous[0].docuDate,'2026-12-15');
  assert.deepEqual(output.ambiguous[0].candidateReservations[0],{
    id:'38',reservedQty:10,remainingReservedQty:10,
    carrierSoId:'292044',carrierDocuNo:'I69-05734',plate:'อด70-7220/7221',beneficiaryName:'สหกรณ์ ทดสอบ',createdAt:'2026-12-15T01:56:00Z',
  });
  assert.deepEqual(output.ambiguous[0].candidateReservations[1],{id:'9',reservedQty:5,remainingReservedQty:5});
  assert.deepEqual(output.unmatched[0].candidateReservations[0],{
    id:'38',reservedQty:10,remainingReservedQty:10,
    carrierSoId:'292044',carrierDocuNo:'I69-05734',plate:'อด70-7220/7221',beneficiaryName:'สหกรณ์ ทดสอบ',createdAt:'2026-12-15T01:56:00Z',
  });
  assert.deepEqual(output.unmatched[0].candidateReservations[1],{id:'9',reservedQty:5,remainingReservedQty:5});
  assert.doesNotMatch(JSON.stringify(output),/OLD-SOURCE|SECRET-OLD/);
});
