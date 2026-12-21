import { useMemo } from 'react';
import { Printer, X } from 'lucide-react';
import {
  beYear,
  computePromoBreakdownSummary,
  formatPromoUnitPriceLabel,
  formatReportNumber,
  formatThaiMoney,
  normalizePromoBreakdown,
  sortPromoAllocations,
  type PromoBreakdownConfig,
} from '../../utils/budgetPlan';
import { useDocumentIsoStamp } from '../../utils/isoStamp';

interface PromoBreakdownPrintModalProps {
  plan: any;
  allocations: { Region: string; Amount: number }[];
  breakdown?: PromoBreakdownConfig | null;
  onClose: () => void;
}

function escapeHtml(value: string): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const MAX_ROWS_PART1_PAGE = 24;
const MAX_ROWS_PART2_PAGE = 23;

function buildPrintableHtml(
  periodBe: number,
  regions: string[],
  pb: PromoBreakdownConfig,
  summary: ReturnType<typeof computePromoBreakdownSummary>,
  isoStampLabel?: string,
): string {
  const thRegions = regions
    .map(r => `<th class="col-num">${escapeHtml(r)}</th>`)
    .join('');

  const theadHtml = `
    <thead>
      <tr>
        <th class="col-label">รายการ</th>
        ${thRegions}
        <th class="col-num">รวม</th>
      </tr>
    </thead>`;

  const capRow = `
    <tr class="cap-row">
      <td class="col-label bold">งบฯ ปี ${periodBe}</td>
      ${regions.map(r => `<td class="col-num bold">${formatReportNumber(summary.byRegion[r]?.cap || 0, '-')}</td>`).join('')}
      <td class="col-num bold">${formatReportNumber(summary.grand.cap, '-')}</td>
    </tr>`;

  const bagItemRowHtml = pb.bagItems.length
    ? pb.bagItems.map(item => {
        const rowTotal = regions.reduce((s, r) => s + Number(item.qtyByRegion[r] || 0), 0);
        return `
          <tr class="item-row">
            <td class="col-label indent-2">${escapeHtml(item.label)}</td>
            ${regions.map(r => `<td class="col-num">${formatReportNumber(item.qtyByRegion[r] || 0, '-')}</td>`).join('')}
            <td class="col-num bold">${formatReportNumber(rowTotal, '-')}</td>
          </tr>`;
      })
    : [
        `<tr class="item-row"><td class="col-label indent-2 muted">ไม่มีรายการกระเป๋า</td>${regions.map(() => `<td class="col-num">-</td>`).join('')}<td class="col-num">-</td></tr>`,
      ];

  const bagSummaryRowsHtml = `
    <tr class="sum-row">
      <td class="col-label indent-2">${escapeHtml(formatPromoUnitPriceLabel(pb.bagUnitPrice, 'ใบ'))}</td>
      ${regions.map(r => `<td class="col-num">${formatReportNumber(summary.byRegion[r]?.bagQty || 0, '-')}</td>`).join('')}
      <td class="col-num">${formatReportNumber(summary.grand.bagQty, '-')}</td>
    </tr>
    <tr class="sum-row">
      <td class="col-label indent-2">มูลค่า (บาท)</td>
      ${regions.map(r => `<td class="col-num">${formatThaiMoney(summary.byRegion[r]?.bagAmount || 0)}</td>`).join('')}
      <td class="col-num">${formatThaiMoney(summary.grand.bagAmount)}</td>
    </tr>`;

  const eventsByRegion = new Map(regions.map(r => [r, pb.salesEvents.filter(e => e.region === r)]));
  const maxEvents = Math.max(0, ...regions.map(r => eventsByRegion.get(r)?.length || 0));
  const eventDetailRowsArr = Array.from({ length: maxEvents }, (_, idx) => {
    const cells = regions
      .map(r => {
        const ev = eventsByRegion.get(r)?.[idx];
        if (!ev) return `<td class="col-event"></td>`;
        return `<td class="col-event"><div class="ev-cell"><span class="ev-name">${escapeHtml(ev.custName)}</span><span class="ev-amt">${formatThaiMoney(ev.amount)}</span></div></td>`;
      })
      .join('');
    return `<tr class="event-row"><td class="col-label indent-2">${idx === 0 ? 'รายชื่อลูกค้า' : ''}</td>${cells}<td class="col-num"></td></tr>`;
  });

  // Build dynamic multi-page list:
  // Part 1: 1.1 กระเป๋ากระสอบ (may span multiple pages if many items)
  // Part 2: 1.2 เสื้อยืดแขนยาว + 1.3 จัดงานขายฯ (+ customer rows, may span multiple pages) + 2. + 3. + รวม + หมายเหตุ
  const pages: { bodyHtml: string; footerHtml?: string }[] = [];

  // --- Paginate Part 1 (Bags) ---
  let bagCursor = 0;
  let part1PageIdx = 0;
  while (bagCursor < bagItemRowHtml.length || part1PageIdx === 0) {
    const isFirstPart1 = part1PageIdx === 0;
    const prefixRows = isFirstPart1
      ? [
          capRow,
          `<tr class="sec-row"><td class="col-label" colspan="${regions.length + 2}">1. ส่งเสริมการขาย</td></tr>`,
          `<tr class="sec-row"><td class="col-label indent-1" colspan="${regions.length + 2}">1.1 กระเป๋ากระสอบ</td></tr>`,
          `<tr><td class="col-label indent-2 bold" colspan="${regions.length + 2}">${escapeHtml(pb.bagSectionSubtitle || 'ขนาด 12x3x17')}</td></tr>`,
        ]
      : [
          `<tr class="sec-row"><td class="col-label indent-1" colspan="${regions.length + 2}">1.1 กระเป๋ากระสอบ (ต่อ) — ${escapeHtml(pb.bagSectionSubtitle || 'ขนาด 12x3x17')}</td></tr>`,
        ];

    const availableSlots = Math.max(4, MAX_ROWS_PART1_PAGE - prefixRows.length);
    const remaining = bagItemRowHtml.length - bagCursor;
    // Leave room for 2 summary rows on the last bag page
    const canFinishOnThisPage = remaining <= availableSlots - 2;
    const take = canFinishOnThisPage ? remaining : Math.max(1, availableSlots);
    const chunk = bagItemRowHtml.slice(bagCursor, bagCursor + take);
    bagCursor += take;
    const isLastPart1 = bagCursor >= bagItemRowHtml.length && canFinishOnThisPage;

    pages.push({
      bodyHtml: prefixRows.join('') + chunk.join('') + (isLastPart1 ? bagSummaryRowsHtml : ''),
    });

    if (!isLastPart1 && bagCursor >= bagItemRowHtml.length) {
      // Bag items fit exact remaining slots without the 2 summary rows -> emit summary on next page
      pages.push({
        bodyHtml:
          `<tr class="sec-row"><td class="col-label indent-1" colspan="${regions.length + 2}">1.1 กระเป๋ากระสอบ (สรุปยอด)</td></tr>` +
          bagSummaryRowsHtml,
      });
      break;
    }
    if (isLastPart1) break;
    part1PageIdx++;
  }

  // --- Paginate Part 2 (1.2 Shirts, 1.3 Events, 2. Radio, 3. Other, Grand Total) ---
  const part2LeadRows = [
    `<tr class="sec-row"><td class="col-label indent-1" colspan="${regions.length + 2}">1.2 เสื้อยืดแขนยาว</td></tr>`,
    `<tr><td class="col-label indent-2">${escapeHtml(formatPromoUnitPriceLabel(pb.shirtUnitPrice, 'ตัว'))}</td>${regions.map(r => `<td class="col-num">${formatReportNumber(summary.byRegion[r]?.shirtQty || 0, '-')}</td>`).join('')}<td class="col-num bold">${formatReportNumber(summary.grand.shirtQty, '-')}</td></tr>`,
    `<tr class="sum-row"><td class="col-label indent-2">มูลค่า (บาท)</td>${regions.map(r => `<td class="col-num">${formatThaiMoney(summary.byRegion[r]?.shirtAmount || 0)}</td>`).join('')}<td class="col-num">${formatThaiMoney(summary.grand.shirtAmount)}</td></tr>`,
    `<tr class="sec-row sum-row"><td class="col-label indent-1">1.3 จัดงานขายฯ</td>${regions.map(r => `<td class="col-num">${formatThaiMoney(summary.byRegion[r]?.eventAmount || 0)}</td>`).join('')}<td class="col-num">${formatThaiMoney(summary.grand.eventAmount)}</td></tr>`,
  ];

  const part2TailRows = [
    `<tr class="sec-row"><td class="col-label">2. โฆษณา/วิทยุ</td>${regions.map(r => `<td class="col-num">${formatThaiMoney(summary.byRegion[r]?.radioAmount || 0)}</td>`).join('')}<td class="col-num">${formatThaiMoney(summary.grand.radioAmount)}</td></tr>`,
    `<tr class="sec-row"><td class="col-label">3. อื่นๆ</td>${regions.map(r => `<td class="col-num">${formatThaiMoney(summary.byRegion[r]?.otherAmount || 0)}</td>`).join('')}<td class="col-num">${formatThaiMoney(summary.grand.otherAmount)}</td></tr>`,
    `<tr class="grand-row"><td class="col-label">รวม</td>${regions.map(r => `<td class="col-num">${formatThaiMoney(summary.byRegion[r]?.total || 0)}</td>`).join('')}<td class="col-num">${formatThaiMoney(summary.grand.total)}</td></tr>`,
  ];

  const remarkFooterHtml = `
    <div class="remark-box">
      <strong>หมายเหตุ :</strong> ${escapeHtml(pb.remark || '-')}
    </div>`;

  let evCursor = 0;
  let part2PageIdx = 0;
  while (true) {
    const isFirstPart2 = part2PageIdx === 0;
    const prefix = isFirstPart2
      ? part2LeadRows
      : [
          `<tr class="sec-row sum-row"><td class="col-label indent-1" colspan="${regions.length + 2}">1.3 จัดงานขายฯ · รายชื่อลูกค้า (ต่อ)</td></tr>`,
        ];

    const available = Math.max(3, MAX_ROWS_PART2_PAGE - prefix.length);
    const remainingEv = eventDetailRowsArr.length - evCursor;
    // Tail rows (2., 3., รวม) take 3 rows + remark box (~2 rows equiv) = 5 slots
    const tailNeed = 5;
    const canFinishPart2 = remainingEv <= available - tailNeed;
    const takeEv = canFinishPart2 ? remainingEv : Math.max(1, available);
    const chunkEv = eventDetailRowsArr.slice(evCursor, evCursor + takeEv);
    evCursor += takeEv;

    if (canFinishPart2) {
      pages.push({
        bodyHtml: prefix.join('') + chunkEv.join('') + part2TailRows.join(''),
        footerHtml: remarkFooterHtml,
      });
      break;
    }

    pages.push({
      bodyHtml: prefix.join('') + chunkEv.join(''),
    });

    if (evCursor >= eventDetailRowsArr.length) {
      pages.push({
        bodyHtml: part2TailRows.join(''),
        footerHtml: remarkFooterHtml,
      });
      break;
    }
    part2PageIdx++;
  }

  const totalPages = pages.length;
  const pagesHtml = pages
    .map(
      (pg, idx) => `
      <section class="page">
        <div class="header-row">
          <div class="page-no"></div>
          <div class="doc-title">ประมาณการงบค่าใช้จ่ายส่งเสริมการขายและโฆษณาประชาสัมพันธ์ ปี ${periodBe}</div>
          <div class="page-no">หน้า ${idx + 1}/${totalPages}</div>
        </div>
        <table>
          ${theadHtml}
          <tbody>
            ${pg.bodyHtml}
          </tbody>
        </table>
        ${pg.footerHtml || ''}
        ${isoStampLabel ? `<div class="iso-stamp" data-testid="doc-iso-stamp">${escapeHtml(isoStampLabel)}</div>` : ''}
      </section>`,
    )
    .join('');

  return `<!DOCTYPE html>
<html lang="th">
<head>
<meta charset="utf-8" />
<title>ประมาณการงบค่าใช้จ่ายส่งเสริมการขายและโฆษณาประชาสัมพันธ์ ปี ${periodBe}</title>
<style>
  @page {
    size: A4 landscape;
    margin: 9mm 10mm 9mm 10mm;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    font-family: "TH Sarabun New", "Sarabun", "Tahoma", sans-serif;
    color: #111827;
    background: #ffffff;
    font-size: 11.5pt;
    line-height: 1.25;
  }
  .page {
    page-break-after: always;
    break-after: page;
  }
  .page:last-child {
    page-break-after: auto;
    break-after: auto;
  }
  .header-row {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    margin-bottom: 4px;
  }
  .doc-title {
    flex: 1;
    text-align: center;
    font-size: 15pt;
    font-weight: 700;
  }
  .page-no {
    font-size: 10.5pt;
    color: #374151;
    min-width: 64px;
    text-align: right;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    table-layout: fixed;
  }
  th, td {
    border-bottom: 1px solid #d1d5db;
    padding: 2px 5px;
    vertical-align: middle;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  thead th {
    border-top: 1.5px solid #111827;
    border-bottom: 1.5px solid #111827;
    font-weight: 700;
    text-align: center;
    background: #f8fafc;
    font-size: 10.5pt;
  }
  th.col-label, td.col-label {
    width: 185px;
    text-align: left;
  }
  th.col-num, td.col-num {
    text-align: right;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    font-size: 10.5pt;
  }
  .indent-1 { padding-left: 12px; }
  .indent-2 { padding-left: 22px; }
  .bold { font-weight: 700; }
  .muted { color: #9ca3af; }
  .cap-row td {
    border-bottom: 1.5px solid #111827;
    background: #eff6ff;
  }
  .sec-row td {
    font-weight: 700;
    background: #f9fafb;
  }
  .sum-row td {
    border-top: 1px solid #6b7280;
    border-bottom: 1px solid #6b7280;
    font-weight: 700;
  }
  .grand-row td {
    border-top: 1.5px solid #111827;
    border-bottom: 3px double #111827;
    font-weight: 700;
    font-size: 11.5pt;
    padding-top: 4px;
    padding-bottom: 4px;
  }
  .col-event {
    font-size: 9.5pt;
    padding: 1.5px 4px;
    vertical-align: top;
  }
  .ev-cell {
    display: flex;
    justify-content: space-between;
    gap: 4px;
  }
  .ev-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .ev-amt {
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    font-weight: 600;
  }
  .remark-box {
    margin-top: 8px;
    border-top: 1px solid #9ca3af;
    border-bottom: 1px solid #9ca3af;
    padding: 4px 6px;
    font-size: 10.5pt;
  }
  .iso-stamp {
    margin-top: 6px;
    text-align: right;
    font-size: 8.5pt;
    color: #4b5563;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
</style>
</head>
<body>
  ${pagesHtml}
</body>
</html>`;
}

export function PromoBreakdownPrintModal({
  plan,
  allocations,
  breakdown,
  onClose,
}: PromoBreakdownPrintModalProps) {
  const isoStampLabel = useDocumentIsoStamp('budget-promo-breakdown');
  const periodBe = beYear(Number(plan?.PeriodYear || 2569));
  const sortedAllocs = useMemo(
    () =>
      sortPromoAllocations(allocations || []).map(a => ({
        region: String(a.Region || ''),
        amount: Number(a.Amount || 0),
      })),
    [allocations],
  );
  const regions = useMemo(() => sortedAllocs.map(a => a.region), [sortedAllocs]);
  const pb = useMemo(
    () => normalizePromoBreakdown(breakdown ?? plan?.document?.promoBreakdown, regions),
    [breakdown, plan?.document?.promoBreakdown, regions],
  );
  const summary = useMemo(
    () => computePromoBreakdownSummary(pb, sortedAllocs),
    [pb, sortedAllocs],
  );
  const printableHtml = useMemo(
    () => buildPrintableHtml(periodBe, regions, pb, summary, isoStampLabel),
    [periodBe, regions, pb, summary, isoStampLabel],
  );

  const handlePrint = () => {
    const iframe = document.createElement('iframe');
    iframe.style.position = 'fixed';
    iframe.style.right = '0';
    iframe.style.bottom = '0';
    iframe.style.width = '0';
    iframe.style.height = '0';
    iframe.style.border = '0';
    document.body.appendChild(iframe);
    const doc = iframe.contentDocument || iframe.contentWindow?.document;
    if (!doc || !iframe.contentWindow) {
      iframe.remove();
      return;
    }
    doc.open();
    doc.write(printableHtml);
    doc.close();
    setTimeout(() => {
      iframe.contentWindow?.focus();
      iframe.contentWindow?.print();
      setTimeout(() => iframe.remove(), 1200);
    }, 250);
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-6xl h-[92vh] flex flex-col overflow-hidden">
        <div className="px-5 py-3 border-b flex items-center justify-between bg-slate-50">
          <div>
            <h3 className="font-bold text-base text-[#0C447C]">
              ตัวอย่างรายงาน (แนวนอน A4 หลายหน้าอัตโนมัติ) · ประมาณการงบส่งเสริมการขาย ปี {periodBe}
            </h3>
            <p className="text-xs text-slate-500">
              แบ่งหน้าอัตโนมัติ: ส่วน 1.1 กระเป๋ากระสอบ ตามด้วย 1.2 เสื้อยืดแขนยาว, 1.3 จัดงานขาย (รายลูกค้า), 2. โฆษณา/วิทยุ, 3. อื่นๆ และหมายเหตุ
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handlePrint}
              className="px-4 py-2 rounded-lg bg-[#0C447C] text-white text-sm font-semibold flex items-center gap-1.5 hover:opacity-95"
            >
              <Printer size={16} /> สั่งพิมพ์ / บันทึก PDF
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-2 rounded-lg text-slate-500 hover:bg-slate-200"
              aria-label="ปิดหน้าต่าง"
            >
              <X size={18} />
            </button>
          </div>
        </div>
        <div className="flex-1 bg-slate-200 p-4 overflow-hidden">
          <iframe
            title="ตัวอย่างรายงานงบส่งเสริมการขาย"
            srcDoc={printableHtml}
            className="w-full h-full bg-white rounded-lg shadow border"
          />
        </div>
      </div>
    </div>
  );
}
