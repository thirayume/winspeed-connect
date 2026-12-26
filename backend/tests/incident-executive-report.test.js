'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const XLSX = require('xlsx');
const { INCIDENT_TYPES } = require('../services/rule-incidents');
const {
  classifyAuditCategory,
  runIncidentExecutiveReport,
  buildIncidentExecutiveWorkbook,
} = require('../services/incident-executive-report');

test('classifyAuditCategory separates operational, completed history, false positive, and cutover tags', () => {
  assert.equal(classifyAuditCategory('[FALSE_POSITIVE] mixed coupon'), 'FALSE_POSITIVE');
  assert.equal(classifyAuditCategory('[CUTOVER_LEGACY] dec 2-9'), 'CUTOVER_LEGACY');
  assert.equal(classifyAuditCategory('[COMPLETED_HISTORY] shipped'), 'COMPLETED_HISTORY');
  assert.equal(classifyAuditCategory('manual ack note'), 'OPERATIONAL');
  assert.equal(classifyAuditCategory(null), 'OPERATIONAL');
});

test('runIncidentExecutiveReport maps all INCIDENT_TYPES to Thai labels, computes KPIs, excludes noise, and builds 3-sheet Excel', async () => {
  const sampleRows = [
    {
      Id: 1, IncidentType: 'SHIP_BEFORE_AI', Severity: 'HIGH', SOID: 101, DocuNo: 'I69-001',
      Detail: 'รถชั่งออกก่อน AI', OccurredAt: '2026-12-20T03:00:00Z', Status: 'OPEN',
      AckAt: null, AckNote: null, AckByName: null,
      CustName: 'ลูกค้า A', EmpID: 10, EmpCode: 'EMP-00010', SalesName: 'เซลล์ A',
      RegionCode: '01', RegionName: 'ภาคเหนือ', SourceVisible: 1,
    },
    {
      Id: 2, IncidentType: 'SCALE_TONS_MISMATCH', Severity: 'WARN', SOID: 102, DocuNo: 'I69-002',
      Detail: 'mixed coupon', OccurredAt: '2026-12-19T05:00:00Z', Status: 'ACK',
      AckAt: '2026-12-22T05:00:00Z', AckNote: '[FALSE_POSITIVE] แก้ไขแล้ว', AckByName: 'Admin',
      CustName: 'ลูกค้า B', EmpID: 10, EmpCode: 'EMP-00010', SalesName: 'เซลล์ A',
      RegionCode: '01', RegionName: 'ภาคเหนือ', SourceVisible: 1,
    },
    {
      Id: 3, IncidentType: 'NATIVE_116_UNMAPPED_OPERATOR', Severity: 'WARN', SOID: null, DocuNo: '690001',
      Detail: 'cutover', OccurredAt: '2026-12-05T02:00:00Z', Status: 'ACK',
      AckAt: '2026-12-22T06:00:00Z', AckNote: '[CUTOVER_LEGACY] ช่วงเปลี่ยนผ่าน', AckByName: 'Admin',
      CustName: null, EmpID: null, EmpCode: null, SalesName: null,
      RegionCode: '', RegionName: '', SourceVisible: 1,
    },
    {
      Id: 4, IncidentType: 'BOOKING_SHORT_LEAD_TIME', Severity: 'WARN', SOID: 103, DocuNo: 'I69-003',
      Detail: '5 นาที', OccurredAt: '2026-12-21T02:00:00Z', Status: 'ACK',
      AckAt: '2026-12-21T08:00:00Z', AckNote: '[COMPLETED_HISTORY] ปิดงานแล้ว', AckByName: 'Manager',
      CustName: 'ลูกค้า C', EmpID: 20, EmpCode: 'EMP-00020', SalesName: 'เซลล์ B',
      RegionCode: '02', RegionName: 'ภาคกลาง', SourceVisible: 1,
    },
  ];

  const deps = {
    queryFn: async (text, inputs) => {
      assert.match(text, /i\.OccurredAt >= @globalStartUtc/);
      assert.ok(inputs.globalStartUtc);
      return { recordset: sampleRows };
    },
    readGlobalDataWindow: async () => ({
      businessDate: '2026-01-01',
      utcInstant: new Date('2025-12-31T17:00:00.000Z'),
    }),
    now: new Date('2026-12-22T10:00:00Z'),
  };

  const full = await runIncidentExecutiveReport({ allDates: 'true', groupBy: 'salesperson' }, deps);
  const kpis = full.meta.executiveSummary.kpis;
  assert.equal(kpis.total, 4);
  assert.equal(kpis.open, 1);
  assert.equal(kpis.ack, 3);
  assert.equal(kpis.highOpen, 1);
  assert.equal(kpis.netOperationalTotal, 2);
  assert.equal(kpis.noiseTotal, 2);
  assert.equal(kpis.falsePositiveCount, 1);
  assert.equal(kpis.cutoverCount, 1);
  assert.equal(kpis.ackRatePct, 75);
  assert.equal(full.meta.executiveSummary.filterOptions.incidentTypes.length, Object.keys(INCIDENT_TYPES).length);

  // Every row carries Thai label (never raw enum unless unknown)
  for (const r of full.rows) {
    assert.equal(r.TypeLabel, INCIDENT_TYPES[r.IncidentType].label);
    assert.notEqual(r.TypeLabel, r.IncidentType);
  }

  // With excludeNoise=true
  const netOnly = await runIncidentExecutiveReport({ allDates: 'true', excludeNoise: 'true' }, deps);
  assert.equal(netOnly.rows.length, 2);
  assert.equal(netOnly.meta.executiveSummary.kpis.noiseTotal, 2);
  assert.equal(netOnly.meta.executiveSummary.kpis.excludedNoiseActive, true);

  // 4-sheet Excel workbook with live SUM formulas
  const wb = buildIncidentExecutiveWorkbook(full, { companyNameTh: 'บริษัท ทดสอบ' }, { code: 'FM-TEST-01', revision: '00', effectiveDate: '2026-12-22' });
  assert.deepEqual(wb.SheetNames, ['สรุปผู้บริหาร', 'สรุปตามกลุ่มที่เลือก', 'รายการละเอียดทั้งหมด', 'จัดอันดับพนักงานขาย']);
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  assert.ok(buf.length > 1000);
  const ws1 = wb.Sheets['สรุปผู้บริหาร'];
  const hasSumFormula = Object.values(ws1).some(c => c && typeof c === 'object' && typeof c.f === 'string' && c.f.startsWith('SUM('));
  assert.equal(hasSumFormula, true, 'Sheet 1 must contain live SUM formulas');
});
