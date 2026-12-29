import { useMemo, useState } from 'react';
import { FileText, Printer, X } from 'lucide-react';
import { buildAnnualBudgetMemoModel, type AnnualBudgetMemoModel } from '../../utils/annualBudgetMemo';
import { downloadAnnualBudgetDocx } from '../../utils/annualBudgetDocx';
import { getDocHeaderConfig } from '../../utils/docHeaderSettings';
import { useDocumentIsoStamp } from '../../utils/isoStamp';
import {
  buildKanitFontFaceCss,
  buildSignatoryBoxesHtml,
  ECO_BW_PALETTE,
  escapeHtml,
  insertThaiWbrHtml,
  KANIT_FONT_FAMILY,
  SIGNATORY_BOXES_CSS,
  type PrintSignatoryItem,
} from '../../utils/printTypography';
import { ReportSignatoryBoxes } from './ReportSignatoryBoxes';
import { ThaiWrapText } from './ThaiWrapText';

interface AnnualBudgetMemoModalProps {
  plan: any;
  onClose: () => void;
}

function extractSignerName(nameLine: string): string {
  const inner = String(nameLine ?? '')
    .replace(/^\(\s*/, '')
    .replace(/\s*\)$/, '')
    .trim();
  if (!inner || /^[.\s…_]+$/.test(inner)) return '';
  return inner;
}

function buildSignatoryItems(model: AnnualBudgetMemoModel): PrintSignatoryItem[] {
  return [model.signers.requester, model.signers.approver, model.signers.acknowledger].map(s => ({
    heading: s.heading,
    name: extractSignerName(s.nameLine),
    title: s.titleLine,
    showDate: true,
  }));
}

function formatMemoHtml(value: string): string {
  return insertThaiWbrHtml(value)
    .replace(/ฝ่าย<wbr>การ<wbr>ตลาด/g, 'ฝ่ายการตลาด')
    .replace(/การ<wbr>ตลาด/g, 'การตลาด')
    .replace(/ฝ่าย<wbr>ขาย<wbr>และ<wbr>การตลาด/g, 'ฝ่ายขายและการตลาด')
    .replace(/ขาย<wbr>และ<wbr>การตลาด/g, 'ขายและการตลาด')
    .replace(/และ<wbr>การตลาด/g, 'และการตลาด')
    .replace(/(?:<wbr>|\s+)\*\*\*/g, '&nbsp;***');
}

function normalizeMemoPreviewText(value: string): string {
  return String(value ?? '').replace(/\s+\*\*\*/g, '\u00A0***');
}

function cssString(value: string): string {
  return JSON.stringify(String(value ?? '').replace(/[\r\n]+/g, ' '));
}

function buildPrintableA4Html(model: AnnualBudgetMemoModel, origin: string): string {
  const logoSrc =
    model.logoUrl && model.logoUrl.startsWith('data:') ? model.logoUrl : `${origin}/wf-logo.png`;
  const signatoryItems = buildSignatoryItems(model);

  const itemsHtml = model.items
    .map(item => {
      const bulletsHtml = item.bullets?.length
        ? `<ul class="bullets">${item.bullets.map(b => `<li>${formatMemoHtml(b.line)}</li>`).join('')}</ul>`
        : '';
      return `<li class="memo-item">
        <span class="item-no">${item.no}.</span>
        <div class="item-body">
          <div>${formatMemoHtml(item.text)}</div>
          ${bulletsHtml}
        </div>
      </li>`;
    })
    .join('');

  const bottomRightPrefix = model.isoStampLabel ? `${model.isoStampLabel}  ·  หน้า ` : 'หน้า ';

  return `<!DOCTYPE html>
<html lang="th">
<head>
<meta charset="utf-8" />
<title>ขออนุมัติงบประมาณประจำปี พ.ศ. ${model.planYearBE}</title>
<style>
  ${buildKanitFontFaceCss(origin)}
  ${SIGNATORY_BOXES_CSS}
  @page {
    size: A4 portrait;
    margin: 10mm 12mm 14mm 12mm;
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
    font-size: 10pt;
    line-height: 1.42;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  .page {
    min-height: calc(297mm - 10mm - 14mm - 1.5mm);
    display: flex;
    flex-direction: column;
  }
  .memo-body {
    flex: 1 0 auto;
  }
  .memo-bottom {
    margin-top: auto;
    padding-top: 10px;
    break-inside: avoid;
    page-break-inside: avoid;
  }
  .letterhead {
    display: flex;
    align-items: center;
    gap: 14px;
    margin-bottom: 14px;
  }
  .letterhead img {
    width: 72px;
    height: auto;
    object-fit: contain;
    filter: grayscale(100%);
  }
  .letterhead-titles {
    flex: 1;
    min-width: 0;
  }
  .company-th {
    font-size: 13.5pt;
    font-weight: 700;
    line-height: 1.2;
    color: ${ECO_BW_PALETTE.textPrimary};
    border-bottom: 1.5px solid ${ECO_BW_PALETTE.borderStrong};
    padding-bottom: 2px;
    margin-bottom: 3px;
    word-break: normal;
    overflow-wrap: break-word;
    line-break: strict;
  }
  .company-en {
    font-size: 10pt;
    letter-spacing: 0.03em;
    color: ${ECO_BW_PALETTE.textSecondary};
  }
  .opening {
    text-indent: 14mm;
    margin: 12px 0 10px 0;
    word-break: normal;
    overflow-wrap: break-word;
    line-break: strict;
    text-wrap: pretty;
  }
  .memo-list {
    list-style: none;
    margin: 0;
    padding: 0 0 0 8mm;
  }
  .memo-item {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    margin-bottom: 5px;
    break-inside: avoid;
    page-break-inside: avoid;
  }
  .item-no {
    min-width: 20px;
  }
  .item-body {
    flex: 1;
    min-width: 0;
    word-break: normal;
    overflow-wrap: break-word;
    line-break: strict;
    text-wrap: pretty;
  }
  .bullets {
    margin: 3px 0 6px 18px;
    padding: 0;
    list-style-type: disc;
  }
  .bullets li {
    margin: 2px 0;
  }
  .footer {
    border-top: 1px solid ${ECO_BW_PALETTE.borderLight};
    padding-top: 6px;
    margin-top: 10px;
    text-align: center;
    font-size: 8.5pt;
    line-height: 1.35;
    color: ${ECO_BW_PALETTE.textSecondary};
    break-inside: avoid;
    page-break-inside: avoid;
  }
  .iso-stamp {
    margin-top: 4px;
    text-align: right;
    font-size: 8.5pt;
    color: ${ECO_BW_PALETTE.textSecondary};
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  @media print {
    .iso-stamp {
      display: none;
    }
  }
</style>
</head>
<body>
  <div class="page">
    <div class="memo-body">
      <header class="letterhead">
        <img src="${escapeHtml(logoSrc)}" alt="${escapeHtml(model.companyNameEn)}" />
        <div class="letterhead-titles">
          <div class="company-th">${formatMemoHtml(model.companyNameTh)}</div>
          <div class="company-en">${escapeHtml(model.companyNameEn)}</div>
        </div>
      </header>
      <p class="opening">${formatMemoHtml(model.openingParagraph)}</p>
      <ol class="memo-list">${itemsHtml}</ol>
    </div>
    <div class="memo-bottom">
      <div class="wf-sig-pin-bottom">
        ${buildSignatoryBoxesHtml(signatoryItems)}
      </div>
      <footer class="footer">
        <div>${formatMemoHtml(model.footerLineTh)}</div>
        <div>${escapeHtml(model.footerLineEn)}</div>
        ${model.isoStampLabel ? `<div class="iso-stamp" data-testid="doc-iso-stamp">${escapeHtml(model.isoStampLabel)}</div>` : ''}
      </footer>
    </div>
  </div>
</body>
</html>`;
}

export function AnnualBudgetMemoModal({ plan, onClose }: AnnualBudgetMemoModalProps) {
  const isoStampLabel = useDocumentIsoStamp('budget-plan-approval');
  const [downloadingDocx, setDownloadingDocx] = useState(false);
  const [docxError, setDocxError] = useState('');
  const headerConfig = useMemo(() => getDocHeaderConfig('BUDGET_PLAN'), []);
  const model = useMemo(
    () => buildAnnualBudgetMemoModel(plan, headerConfig, { isoStampLabel }),
    [plan, headerConfig, isoStampLabel],
  );
  const signatoryItems = useMemo(() => buildSignatoryItems(model), [model]);

  const handlePrintA4 = () => {
    const iframe = document.createElement('iframe');
    iframe.style.position = 'fixed';
    iframe.style.right = '0';
    iframe.style.bottom = '0';
    iframe.style.width = '0';
    iframe.style.height = '0';
    iframe.style.border = '0';
    document.body.appendChild(iframe);

    const doc = iframe.contentWindow?.document;
    const win = iframe.contentWindow;
    if (!doc || !win) {
      document.body.removeChild(iframe);
      return;
    }
    doc.open();
    doc.write(
      buildPrintableA4Html(model, typeof window !== 'undefined' ? window.location.origin : ''),
    );
    doc.close();

    let printed = false;
    const triggerPrint = () => {
      if (printed) return;
      printed = true;
      win.focus();
      win.print();
      window.setTimeout(() => {
        if (document.body.contains(iframe)) {
          document.body.removeChild(iframe);
        }
      }, 1500);
    };

    const ready = win.document.fonts?.ready;
    if (ready && typeof ready.then === 'function') {
      Promise.resolve(ready).finally(() => window.setTimeout(triggerPrint, 60));
      window.setTimeout(triggerPrint, 1800);
    } else {
      window.setTimeout(triggerPrint, 300);
    }
  };

  const handleExportDocx = async () => {
    if (downloadingDocx) return;
    setDownloadingDocx(true);
    setDocxError('');
    try {
      await downloadAnnualBudgetDocx(plan, headerConfig, { isoStampLabel });
    } catch (e) {
      setDocxError((e as Error).message || 'ไม่สามารถสร้างไฟล์ Word (.docx) ได้');
    } finally {
      setDownloadingDocx(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-[1px] flex flex-col p-3 sm:p-5 print:hidden"
      onMouseDown={e => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 max-w-5xl w-full mx-auto flex flex-col max-h-full overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b bg-slate-50">
          <div>
            <h3 className="font-bold text-slate-900 text-base">
              แบบพิมพ์บันทึกขออนุมัติงบประมาณประจำปี พ.ศ. {model.planYearBE}
            </h3>
            <p className="text-xs text-slate-600">
              แสดงตัวอย่างหน้า A4 ขาว-ดำประหยัดหมึกตามแบบมาตรฐานบริษัท · สามารถ Export เป็น MS Word (.docx) เพื่อแก้ไขข้อความเพิ่มเติมได้
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={downloadingDocx}
              onClick={handleExportDocx}
              className="border border-slate-300 bg-white text-slate-800 hover:bg-slate-100 rounded-lg px-3 py-1.5 text-sm font-semibold flex items-center gap-1.5 disabled:opacity-60"
            >
              <FileText size={16} />
              {downloadingDocx ? 'กำลังสร้าง .docx...' : 'Export MS Word (.docx)'}
            </button>
            <button
              type="button"
              onClick={handlePrintA4}
              className="bg-slate-800 hover:bg-slate-900 text-white rounded-lg px-3 py-1.5 text-sm font-semibold flex items-center gap-1.5"
            >
              <Printer size={16} />
              พิมพ์เอกสาร (A4)
            </button>
            <button
              type="button"
              aria-label="ปิดตัวอย่างเอกสาร"
              onClick={onClose}
              className="p-1.5 rounded-lg text-slate-600 hover:bg-slate-200 hover:text-slate-900"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        {docxError && (
          <div className="px-4 py-2 bg-slate-100 text-slate-900 text-xs font-semibold border-b border-slate-300">
            {docxError}
          </div>
        )}

        <div className="flex-1 overflow-y-auto bg-slate-200/70 p-4 sm:p-8">
          <div
            className="bg-white mx-auto shadow-lg border border-slate-300 flex flex-col"
            style={{
              width: 'min(100%, 210mm)',
              minHeight: '297mm',
              padding: '10mm 12mm 14mm 12mm',
              fontFamily: KANIT_FONT_FAMILY,
              fontWeight: 400,
              fontSize: '10pt',
              lineHeight: 1.42,
              color: ECO_BW_PALETTE.textPrimary,
            }}
          >
            <div style={{ flex: '1 0 auto' }}>
              <div className="flex items-center gap-3.5 mb-3.5">
                <img
                  src={model.logoUrl || '/wf-logo.png'}
                  onError={e => {
                    const img = e.currentTarget;
                    if (!img.src.endsWith('/wf-logo.png')) img.src = '/wf-logo.png';
                  }}
                  alt={model.companyNameEn}
                  className="w-[72px] h-auto object-contain shrink-0 grayscale"
                  style={{ filter: 'grayscale(100%)' }}
                />
                <div className="flex-1 min-w-0">
                  <div
                    className="font-bold pb-0.5 mb-0.5 report-thai-wrap"
                    style={{
                      fontSize: '13.5pt',
                      lineHeight: 1.2,
                      color: ECO_BW_PALETTE.textPrimary,
                      borderBottom: `1.5px solid ${ECO_BW_PALETTE.borderStrong}`,
                    }}
                  >
                    <ThaiWrapText text={model.companyNameTh} />
                  </div>
                  <div
                    style={{
                      fontSize: '10pt',
                      letterSpacing: '0.03em',
                      color: ECO_BW_PALETTE.textSecondary,
                    }}
                  >
                    {model.companyNameEn}
                  </div>
                </div>
              </div>

              <p
                className="report-thai-wrap"
                style={{ textIndent: '14mm', margin: '12px 0 10px 0', textWrap: 'pretty' }}
              >
                <ThaiWrapText text={normalizeMemoPreviewText(model.openingParagraph)} />
              </p>

              <ol className="list-none m-0" style={{ paddingLeft: '8mm' }}>
                {model.items.map(item => (
                  <li key={item.key} className="flex items-start gap-2 mb-1.5">
                    <span className="shrink-0" style={{ minWidth: '20px' }}>
                      {item.no}.
                    </span>
                    <div className="flex-1 min-w-0 report-thai-wrap" style={{ textWrap: 'pretty' }}>
                      <div>
                        <ThaiWrapText text={normalizeMemoPreviewText(item.text)} />
                      </div>
                      {item.bullets && item.bullets.length > 0 && (
                        <ul className="list-disc pl-5 mt-1 mb-1.5 space-y-0.5">
                          {item.bullets.map(b => (
                            <li key={b.region}>
                              <ThaiWrapText text={normalizeMemoPreviewText(b.line)} />
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  </li>
                ))}
              </ol>
            </div>

            <div className="mt-auto pt-3">
              <div className="wf-sig-pin-bottom">
                <ReportSignatoryBoxes items={signatoryItems} />
              </div>
              <div
                className="pt-1.5 mt-2.5 text-center leading-snug"
                style={{
                  borderTop: `1px solid ${ECO_BW_PALETTE.borderLight}`,
                  fontSize: '8.5pt',
                  color: ECO_BW_PALETTE.textSecondary,
                }}
              >
                <div>
                  <ThaiWrapText text={model.footerLineTh} />
                </div>
                <div>{model.footerLineEn}</div>
                {model.isoStampLabel && (
                  <div
                    data-testid="doc-iso-stamp"
                    className="mt-1 text-right font-mono"
                    style={{ fontSize: '8.5pt', color: ECO_BW_PALETTE.textSecondary }}
                  >
                    {model.isoStampLabel}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
