'use strict';

const XLSX = require('xlsx');

const PROMO_REGION_ORDER = [
  'ภาคเหนือ',
  'ภาคกลาง',
  'ภาคตะวันออก',
  'ภาคอีสานบน',
  'ภาคอีสานกลาง',
  'ภาคอีสานล่าง',
  'ภาคใต้',
  'โรงงานน้ำตาล',
  'ปุ๋ยเทพ (1)',
  'ปุ๋ยเทพ (2)',
];

function sortRegions(allocations = []) {
  const rank = new Map(PROMO_REGION_ORDER.map((r, i) => [r, i]));
  return [...allocations]
    .sort((a, b) => {
      const ra = rank.has(a.Region) ? rank.get(a.Region) : Number.MAX_SAFE_INTEGER;
      const rb = rank.has(b.Region) ? rank.get(b.Region) : Number.MAX_SAFE_INTEGER;
      if (ra !== rb) return ra - rb;
      return String(a.Region || '').localeCompare(String(b.Region || ''));
    });
}

function n2(v) {
  const num = Number(v || 0);
  return Number.isFinite(num) ? Math.round(num * 100) / 100 : 0;
}

function workbook(plan) {
  const wb = XLSX.utils.book_new();
  const beYear = Number(plan.PeriodYear) < 2400 ? Number(plan.PeriodYear) + 543 : Number(plan.PeriodYear);
  const sortedAllocs = sortRegions(plan.allocations || []);
  const regions = sortedAllocs.map(a => String(a.Region));
  const pb = plan.document?.promoBreakdown || {
    bagSectionSubtitle: 'ขนาด 12x3x17',
    bagUnitPriceLabel: 'หน่วย (11-11.5/ใบ)',
    bagAmountByRegion: {},
    shirtUnitPriceLabel: 'หน่วย (37/ตัว)',
    shirtQtyByRegion: {},
    shirtAmountByRegion: {},
    bagItems: [],
    salesEvents: [],
    radioByRegion: {},
    otherByRegion: {},
    remark: '',
  };

  const sumRegions = fn => regions.reduce((s, r) => s + fn(r), 0);
  const bagQtyTotal = r => (pb.bagItems || []).reduce((s, it) => s + Number(it.qtyByRegion?.[r] || 0), 0);
  const eventTotal = r => (pb.salesEvents || []).filter(e => e.region === r).reduce((s, e) => s + n2(e.amount), 0);
  const colTotal = r => n2(
    n2(pb.bagAmountByRegion?.[r]) +
    n2(pb.shirtAmountByRegion?.[r]) +
    eventTotal(r) +
    n2(pb.radioByRegion?.[r]) +
    n2(pb.otherByRegion?.[r])
  );

  const rows = [
    [`ประมาณการงบค่าใช้จ่ายส่งเสริมการขายและโฆษณาประชาสัมพันธ์ ปี พ.ศ. ${beYear}`],
    [`อ้างอิงแผน #${plan.PlanId} · ${plan.Title || ''}`],
    [],
    ['รายการ', ...regions, 'รวม'],
    [`งบฯ ปี ${beYear}`, ...sortedAllocs.map(a => n2(a.Amount)), n2(sumRegions(r => Number(sortedAllocs.find(a => a.Region === r)?.Amount || 0)))],
    ['1. ส่งเสริมการขาย'],
    ['1.1 กระเป๋ากระสอบ'],
    [`   ${pb.bagSectionSubtitle || 'ขนาด 12x3x17'}`],
    ...(pb.bagItems || []).map(it => [
      `   ${it.label}`,
      ...regions.map(r => Number(it.qtyByRegion?.[r] || 0)),
      sumRegions(r => Number(it.qtyByRegion?.[r] || 0)),
    ]),
    [`   ${pb.bagUnitPriceLabel || 'หน่วย (11-11.5/ใบ)'}`, ...regions.map(r => bagQtyTotal(r)), sumRegions(r => bagQtyTotal(r))],
    ['   มูลค่า (บาท)', ...regions.map(r => n2(pb.bagAmountByRegion?.[r])), n2(sumRegions(r => n2(pb.bagAmountByRegion?.[r])))],
    ['1.2 เสื้อยืดแขนยาว'],
    [`   ${pb.shirtUnitPriceLabel || 'หน่วย (37/ตัว)'}`, ...regions.map(r => Number(pb.shirtQtyByRegion?.[r] || 0)), sumRegions(r => Number(pb.shirtQtyByRegion?.[r] || 0))],
    ['   มูลค่า (บาท)', ...regions.map(r => n2(pb.shirtAmountByRegion?.[r])), n2(sumRegions(r => n2(pb.shirtAmountByRegion?.[r])))],
    ['1.3 จัดงานขายฯ', ...regions.map(r => eventTotal(r)), n2(sumRegions(r => eventTotal(r)))],
  ];

  const eventsByRegion = new Map(regions.map(r => [r, (pb.salesEvents || []).filter(e => e.region === r)]));
  const maxEvents = Math.max(0, ...regions.map(r => eventsByRegion.get(r).length));
  for (let i = 0; i < maxEvents; i++) {
    rows.push([
      i === 0 ? '   รายชื่อลูกค้า (งานขาย)' : '',
      ...regions.map(r => {
        const ev = eventsByRegion.get(r)[i];
        return ev ? `${ev.custName}: ${n2(ev.amount).toLocaleString('en-US')}` : '';
      }),
      '',
    ]);
  }

  rows.push(
    ['2. โฆษณา/วิทยุ', ...regions.map(r => n2(pb.radioByRegion?.[r])), n2(sumRegions(r => n2(pb.radioByRegion?.[r])))],
    ['3. อื่นๆ', ...regions.map(r => n2(pb.otherByRegion?.[r])), n2(sumRegions(r => n2(pb.otherByRegion?.[r])))],
    ['รวม', ...regions.map(r => colTotal(r)), n2(sumRegions(r => colTotal(r)))],
    [
      'คงเหลือเทียบงบปี',
      ...sortedAllocs.map(a => n2(Number(a.Amount || 0) - colTotal(a.Region))),
      n2(sortedAllocs.reduce((s, a) => s + Number(a.Amount || 0), 0) - sumRegions(r => colTotal(r))),
    ],
    [],
    [`หมายเหตุ : ${pb.remark || '-'}`],
  );

  const sheet = XLSX.utils.aoa_to_sheet(rows);
  sheet['!cols'] = [{ wch: 34 }, ...regions.map(() => ({ wch: 16 })), { wch: 18 }];
  XLSX.utils.book_append_sheet(wb, sheet, `งบส่งเสริม_${beYear}`);
  return wb;
}

module.exports = { workbook };
