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
import {
  buildKanitFontFaceCss,
  ECO_BW_PALETTE,
  escapeHtml,
  insertThaiWbrHtml,
  KANIT_FONT_FAMILY,
} from '../../utils/printTypography';

interface PromoBreakdownPrintModalProps {
  plan: any;
  allocations: { Region: string; Amount: number }[];
  breakdown?: PromoBreakdownConfig | null;
  onClose: () => void;
}

const MAX_REGIONS_PER_BAND = 8;

function cssString(value: string): string {
  return JSON.stringify(String(value ?? '').replace(/[\r\n]+/g, ' '));
}

function chunkArray<T>(arr: T[], size: number): T[][] {
  if (arr.length === 0) return [[]];
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    out.push(arr.slice(i, i + size));
  }
  return out;
}

function buildPrintableHtml(
  periodBe: number,
  regions: string[],
  pb: PromoBreakdownConfig,
  summary: ReturnType<typeof computePromoBreakdownSummary>,
  isoStampLabel: string | undefined,
  origin: string,
): string {
  // Uniform 10pt Kanit normal across standard and wide banded tables
  const fontPt = 10;
  const regionBands = chunkArray(regions, MAX_REGIONS_PER_BAND);
  const bandCount = regionBands.length;
  const eventsByRegion = new Map(regions.map(r => [r, pb.salesEvents.filter(e => e.region === r)]));

  const bandsHtml = regionBands
    .map((bandRegions, bandIdx) => {
      const bandLabel = bandCount > 1 ? ` (ชุดคอลัมน์ ${bandIdx + 1}/${bandCount})` : '';
      const spanAll = bandRegions.length + 2;
      const maxEvents = Math.max(0, ...bandRegions.map(r => eventsByRegion.get(r)?.length || 0));

      const labelWidthPct = bandRegions.length >= 7 ? 20 : 22;
      const totalWidthPct = bandRegions.length >= 7 ? 10 : 12;
      const eachRegionPct =
        bandRegions.length > 0
          ? ((100 - labelWidthPct - totalWidthPct) / bandRegions.length).toFixed(2)
          : '0';

      const colgroupHtml = `
        <colgroup>
          <col style="width: ${labelWidthPct}%;" />
          ${bandRegions.map(() => `<col style="width: ${eachRegionPct}%;" />`).join('')}
          <col style="width: ${totalWidthPct}%;" />
        </colgroup>`;

      const thRegions = bandRegions
        .map(r => `<th class="col-num wrap">${insertThaiWbrHtml(r)}</th>`)
        .join('');

      const capRow = `
        <tr class="cap-row">
          <td class="col-label bold">งบฯ ปี ${periodBe}</td>
          ${bandRegions.map(r => `<td class="col-num bold">${formatReportNumber(summary.byRegion[r]?.cap || 0, '-')}</td>`).join('')}
          <td class="col-num bold">${formatReportNumber(summary.grand.cap, '-')}</td>
        </tr>`;

      const bagItemRowsHtml = pb.bagItems.length
        ? pb.bagItems
            .map(item => {
              const rowTotal = regions.reduce((s, r) => s + Number(item.qtyByRegion[r] || 0), 0);
              return `
                <tr class="item-row">
                  <td class="col-label indent-2 wrap">${insertThaiWbrHtml(item.label)}</td>
                  ${bandRegions.map(r => `<td class="col-num">${formatReportNumber(item.qtyByRegion[r] || 0, '-')}</td>`).join('')}
                  <td class="col-num bold">${formatReportNumber(rowTotal, '-')}</td>
                </tr>`;
            })
            .join('')
        : `<tr class="item-row"><td class="col-label indent-2 muted">ไม่มีรายการกระเป๋า</td>${bandRegions.map(() => `<td class="col-num">-</td>`).join('')}<td class="col-num">-</td></tr>`;

      const bagSummaryRowsHtml = `
        <tr class="sum-row">
          <td class="col-label indent-2 wrap">${insertThaiWbrHtml(formatPromoUnitPriceLabel(pb.bagUnitPrice, 'ใบ'))}</td>
          ${bandRegions.map(r => `<td class="col-num">${formatReportNumber(summary.byRegion[r]?.bagQty || 0, '-')}</td>`).join('')}
          <td class="col-num">${formatReportNumber(summary.grand.bagQty, '-')}</td>
        </tr>
        <tr class="sum-row">
          <td class="col-label indent-2">มูลค่า (บาท)</td>
          ${bandRegions.map(r => `<td class="col-num">${formatThaiMoney(summary.byRegion[r]?.bagAmount || 0)}</td>`).join('')}
          <td class="col-num">${formatThaiMoney(summary.grand.bagAmount)}</td>
        </tr>`;

      const shirtRowsHtml = `
        <tr class="sec-row"><td class="col-label indent-1" colspan="${spanAll}">1.2 เสื้อยืดแขนยาว</td></tr>
        <tr class="item-row">
          <td class="col-label indent-2 wrap">${insertThaiWbrHtml(formatPromoUnitPriceLabel(pb.shirtUnitPrice, 'ตัว'))}</td>
          ${bandRegions.map(r => `<td class="col-num">${formatReportNumber(summary.byRegion[r]?.shirtQty || 0, '-')}</td>`).join('')}
          <td class="col-num bold">${formatReportNumber(summary.grand.shirtQty, '-')}</td>
        </tr>
        <tr class="sum-row">
          <td class="col-label indent-2">มูลค่า (บาท)</td>
          ${bandRegions.map(r => `<td class="col-num">${formatThaiMoney(summary.byRegion[r]?.shirtAmount || 0)}</td>`).join('')}
          <td class="col-num">${formatThaiMoney(summary.grand.shirtAmount)}</td>
        </tr>`;

      const eventRowsHtml = Array.from({ length: maxEvents }, (_, idx) => {
        const cells = bandRegions
          .map(r => {
            const ev = eventsByRegion.get(r)?.[idx];
            if (!ev) return `<td class="col-event"></td>`;
            return `<td class="col-event"><div class="ev-cell"><span class="ev-name">${insertThaiWbrHtml(ev.custName)}</span><span class="ev-amt">${formatThaiMoney(ev.amount)}</span></div></td>`;
          })
          .join('');
        return `<tr class="event-row"><td class="col-label indent-2">${idx === 0 ? 'รายชื่อลูกค้า' : ''}</td>${cells}<td class="col-num"></td></tr>`;
      }).join('');

      const tailRowsHtml = `
        <tr class="sec-row"><td class="col-label">2. โฆษณา/วิทยุ</td>${bandRegions.map(r => `<td class="col-num">${formatThaiMoney(summary.byRegion[r]?.radioAmount || 0)}</td>`).join('')}<td class="col-num">${formatThaiMoney(summary.grand.radioAmount)}</td></tr>
        <tr class="sec-row"><td class="col-label">3. อื่นๆ</td>${bandRegions.map(r => `<td class="col-num">${formatThaiMoney(summary.byRegion[r]?.otherAmount || 0)}</td>`).join('')}<td class="col-num">${formatThaiMoney(summary.grand.otherAmount)}</td></tr>
        <tr class="grand-row"><td class="col-label">รวม</td>${bandRegions.map(r => `<td class="col-num">${formatThaiMoney(summary.byRegion[r]?.total || 0)}</td>`).join('')}<td class="col-num">${formatThaiMoney(summary.grand.total)}</td></tr>`;

      return `
        <section class="band${bandIdx > 0 ? ' band-break' : ''}">
          <div class="header-row">
            <div class="doc-title">ประมาณการงบค่าใช้จ่ายส่งเสริมการขายและโฆษณาประชาสัมพันธ์ ปี ${periodBe}${escapeHtml(bandLabel)}</div>
          </div>
          <table>
            ${colgroupHtml}
            <thead>
              <tr>
                <th class="col-label">รายการ</th>
                ${thRegions}
                <th class="col-num">รวม</th>
              </tr>
            </thead>
            <tbody>
              ${capRow}
              <tr class="sec-row"><td class="col-label" colspan="${spanAll}">1. ส่งเสริมการขาย</td></tr>
              <tr class="sec-row"><td class="col-label indent-1" colspan="${spanAll}">1.1 กระเป๋ากระสอบ</td></tr>
              <tr class="sub-sec-row"><td class="col-label indent-2 bold wrap" colspan="${spanAll}">${insertThaiWbrHtml(pb.bagSectionSubtitle || 'ขนาด 12x3x17')}</td></tr>
              ${bagItemRowsHtml}
              ${bagSummaryRowsHtml}
              ${shirtRowsHtml}
              <tr class="sec-row sum-row"><td class="col-label indent-1">1.3 จัดงานขายฯ</td>${bandRegions.map(r => `<td class="col-num">${formatThaiMoney(summary.byRegion[r]?.eventAmount || 0)}</td>`).join('')}<td class="col-num">${formatThaiMoney(summary.grand.eventAmount)}</td></tr>
              ${eventRowsHtml}
            </tbody>
            <tfoot>
              ${tailRowsHtml}
            </tfoot>
          </table>
          <div class="remark-box">
            <strong>หมายเหตุ :</strong> ${insertThaiWbrHtml(pb.remark || '-')}
          </div>
          ${isoStampLabel ? `<div class="iso-stamp" data-testid="doc-iso-stamp">${escapeHtml(isoStampLabel)}</div>` : ''}
        </section>`;
    })
    .join('');

  const bottomLeft = `ประมาณการงบค่าใช้จ่ายส่งเสริมการขายและโฆษณาประชาสัมพันธ์ ปี ${periodBe}`;
  const bottomRightPrefix = isoStampLabel ? `${isoStampLabel}  ·  หน้า ` : 'หน้า ';

  return `<!DOCTYPE html>
<html lang="th">
<head>
<meta charset="utf-8" />
<title>ประมาณการงบค่าใช้จ่ายส่งเสริมการขายและโฆษณาประชาสัมพันธ์ ปี ${periodBe}</title>
<style>
  ${buildKanitFontFaceCss(origin)}
  @page {
    size: A4 landscape;
    margin: 6mm 6mm 11mm 6mm;
    @bottom-left {
      content: ${cssString(bottomLeft)};
      font-family: ${KANIT_FONT_FAMILY};
      font-size: 8.5pt;
      color: ${ECO_BW_PALETTE.textSecondary};
    }
    @bottom-right {
      content: ${cssString(bottomRightPrefix)} counter(page) " / " counter(pages);
      font-family: ${KANIT_FONT_FAMILY};
      font-size: 8.5pt;
      color: ${ECO_BW_PALETTE.textSecondary};
    }
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    font-family: ${KANIT_FONT_FAMILY};
    font-weight: 400;
    color: ${ECO_BW_PALETTE.textPrimary};
    background: #ffffff;
    font-size: ${fontPt}pt;
    line-height: 1.28;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  .band-break {
    break-before: page;
    page-break-before: always;
  }
  .header-row {
    display: flex;
    justify-content: center;
    align-items: baseline;
    margin-bottom: 6px;
    padding-bottom: 3px;
    border-bottom: 2px solid ${ECO_BW_PALETTE.borderStrong};
  }
  .doc-title {
    text-align: center;
    font-size: 13pt;
    font-weight: 700;
    color: ${ECO_BW_PALETTE.textPrimary};
  }
  table {
    width: 100%;
    border-collapse: collapse;
    table-layout: fixed;
    font-size: ${fontPt}pt;
  }
  thead {
    display: table-header-group;
  }
  tfoot {
    display: table-row-group;
  }
  tbody tr, tfoot tr {
    break-inside: avoid;
    page-break-inside: avoid;
  }
  tr.sec-row, tr.sub-sec-row {
    break-after: avoid;
    page-break-after: avoid;
  }
  th, td {
    border: 1px solid ${ECO_BW_PALETTE.border};
    padding: 2.5px 5px;
    vertical-align: top;
  }
  thead th {
    border-top: 1.5px solid ${ECO_BW_PALETTE.borderStrong};
    border-bottom: 1.5px solid ${ECO_BW_PALETTE.borderStrong};
    font-weight: 700;
    text-align: center;
    background: ${ECO_BW_PALETTE.primaryHeaderBg};
    color: ${ECO_BW_PALETTE.textPrimary};
    font-size: ${fontPt}pt;
  }
  th.col-label, td.col-label {
    text-align: left;
  }
  th.col-num, td.col-num {
    text-align: right;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    font-size: ${fontPt}pt;
  }
  .wrap {
    word-break: normal;
    overflow-wrap: break-word;
    line-break: strict;
    white-space: normal;
  }
  .indent-1 { padding-left: 12px; }
  .indent-2 { padding-left: 22px; }
  .bold { font-weight: 700; }
  .muted { color: ${ECO_BW_PALETTE.textSecondary}; font-style: italic; }
  .cap-row td {
    border-bottom: 1.5px solid ${ECO_BW_PALETTE.borderStrong};
    background: ${ECO_BW_PALETTE.highlightBg};
  }
  .sec-row td {
    font-weight: 700;
    background: ${ECO_BW_PALETTE.subHeaderBg};
  }
  .sum-row td {
    border-top: 1px solid ${ECO_BW_PALETTE.border};
    border-bottom: 1px solid ${ECO_BW_PALETTE.border};
    background: ${ECO_BW_PALETTE.subtotalBg};
    font-weight: 700;
  }
  .grand-row td {
    border-top: 1.5px solid ${ECO_BW_PALETTE.borderStrong};
    border-bottom: 3px double ${ECO_BW_PALETTE.borderStrong};
    background: ${ECO_BW_PALETTE.grandTotalBg};
    color: ${ECO_BW_PALETTE.textPrimary};
    font-weight: 700;
    font-size: ${fontPt}pt;
    padding-top: 4px;
    padding-bottom: 4px;
  }
  .col-event {
    font-size: ${fontPt}pt;
    padding: 2px 4px;
    vertical-align: top;
  }
  .ev-cell {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: baseline;
    gap: 1px 4px;
  }
  .ev-name {
    min-width: 0;
    word-break: normal;
    overflow-wrap: break-word;
    line-break: strict;
  }
  .ev-amt {
    margin-left: auto;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    font-weight: 600;
  }
  .remark-box {
    margin-top: 8px;
    border-top: 1px solid ${ECO_BW_PALETTE.border};
    border-bottom: 1px solid ${ECO_BW_PALETTE.border};
    padding: 5px 6px;
    font-size: ${fontPt}pt;
    word-break: normal;
    overflow-wrap: break-word;
    line-break: strict;
    break-inside: avoid;
    page-break-inside: avoid;
  }
  .iso-stamp {
    margin-top: 6px;
    text-align: right;
    font-size: 8.5pt;
    color: ${ECO_BW_PALETTE.textSecondary};
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    break-inside: avoid;
    page-break-inside: avoid;
  }
  @media print {
    .iso-stamp {
      display: none;
    }
  }
</style>
</head>
<body>
  ${bandsHtml}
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
    () =>
      buildPrintableHtml(
        periodBe,
        regions,
        pb,
        summary,
        isoStampLabel,
        typeof window !== 'undefined' ? window.location.origin : '',
      ),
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
    const win = iframe.contentWindow;
    if (!doc || !win) {
      iframe.remove();
      return;
    }
    doc.open();
    doc.write(printableHtml);
    doc.close();

    let printed = false;
    const triggerPrint = () => {
      if (printed) return;
      printed = true;
      win.focus();
      win.print();
      window.setTimeout(() => iframe.remove(), 1500);
    };

    const ready = win.document.fonts?.ready;
    if (ready && typeof ready.then === 'function') {
      Promise.resolve(ready).finally(() => window.setTimeout(triggerPrint, 60));
      window.setTimeout(triggerPrint, 1800);
    } else {
      window.setTimeout(triggerPrint, 300);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-6xl h-[92vh] flex flex-col overflow-hidden">
        <div className="px-5 py-3 border-b flex items-center justify-between bg-slate-50">
          <div>
            <h3 className="font-bold text-base text-slate-900">
              ตัวอย่างรายงาน (แนวนอน A4 ขาว-ดำประหยัดหมึก) · ประมาณการงบส่งเสริมการขาย ปี {periodBe}
            </h3>
            <p className="text-xs text-slate-600">
              ไหลต่อเนื่องเต็มหน้าอัตโนมัติพร้อมหัวตารางซ้ำทุกหน้า และแบ่งชุดคอลัมน์เมื่อจำนวนเขตมาก
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handlePrint}
              className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-900 text-white text-sm font-semibold flex items-center gap-1.5"
            >
              <Printer size={16} /> สั่งพิมพ์ / บันทึก PDF
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-2 rounded-lg text-slate-600 hover:bg-slate-200"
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
