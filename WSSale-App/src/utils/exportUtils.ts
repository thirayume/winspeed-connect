/**
 * exportUtils.ts — Global CSV & Excel Export Utility with Thai UTF-8 Support
 */
import { appAlert } from '../components/ui/AppAlert';

export interface ExportFormulaContext<T = any> {
  rowNumber: number;
  colLetter: (key: string) => string;
  row: T;
}

export interface ExportColumn<T = any> {
  key: keyof T | string;
  label: string;
  formatter?: (value: any, row: T) => string | number;
  aggregation?: 'sum' | 'average';
  totalFormula?: (ctx: {
    firstRowNum: number;
    lastRowNum: number;
    totalRowNum: number;
    colLetter: (key: string) => string;
  }) => string | null;
  formula?: (ctx: ExportFormulaContext<T>) => string | null;
  numFormat?: string;
}

function getBangkokBeFilenameDate(): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Bangkok',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date()).split('-');
  if (parts.length !== 3) return '';
  const beYear = Number(parts[0]) + 543;
  return `${parts[2]}-${parts[1]}-${beYear}`;
}

export function colIndexToLetter(idx: number): string {
  let n = idx;
  let out = '';
  while (n >= 0) {
    out = String.fromCharCode((n % 26) + 65) + out;
    n = Math.floor(n / 26) - 1;
  }
  return out;
}

/**
 * Encodes text into UTF-8 BOM CSV blob to ensure Thai characters display properly in Excel.
 */
export function exportToCsv<T = any>(
  filename: string,
  columns: ExportColumn<T>[],
  rows: T[]
) {
  if (!rows || !rows.length) {
    void appAlert('ไม่มีข้อมูลสำหรับส่งออก', 'info');
    return;
  }

  // Header row
  const header = columns.map(c => `"${String(c.label).replace(/"/g, '""')}"`).join(',');

  // Data rows
  const dataRows = rows.map(row => {
    return columns
      .map(c => {
        let val = (row as any)[c.key];
        if (c.formatter) {
          val = c.formatter(val, row);
        } else if (val === null || val === undefined) {
          val = '';
        }
        const strVal = String(val).replace(/"/g, '""');
        return `"${strVal}"`;
      })
      .join(',');
  });

  const csvContent = '\uFEFF' + [header, ...dataRows].join('\r\n');
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });

  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.setAttribute('href', url);
  const bkkBeDate = getBangkokBeFilenameDate();
  const safeFilename = filename.endsWith('.csv') ? filename : `${filename}_${bkkBeDate}.csv`;
  link.setAttribute('download', safeFilename);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

/**
 * Formats table rows into an HTML-based .xls spreadsheet file with landscape layout
 * and live Excel formulas (SUM / row formulas) so spreadsheets can be extended immediately.
 */
function escapeHtml(v: unknown): string {
  return String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function exportToExcel<T = any>(
  filename: string,
  sheetName: string,
  columns: ExportColumn<T>[],
  rows: T[]
) {
  if (!rows || !rows.length) {
    void appAlert('ไม่มีข้อมูลสำหรับส่งออก', 'info');
    return;
  }

  const colKeyToLetter = new Map<string, string>();
  columns.forEach((c, idx) => {
    colKeyToLetter.set(String(c.key), colIndexToLetter(idx));
  });
  const colLetterLookup = (key: string) => colKeyToLetter.get(key) || 'A';

  let tableHtml = `
    <html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel" xmlns="http://www.w3.org/TR/REC-html40">
    <head>
      <meta charset="utf-8" />
      <!--[if gte mso 9]>
      <xml>
        <x:ExcelWorkbook>
          <x:ExcelWorksheets>
            <x:ExcelWorksheet>
              <x:Name>${escapeHtml(sheetName.replace(/[/\\?*:[\]]/g, ' '))}</x:Name>
              <x:WorksheetOptions>
                <x:DisplayGridlines/>
                <x:PageSetup>
                  <x:Layout x:Orientation="Landscape"/>
                </x:PageSetup>
              </x:WorksheetOptions>
            </x:ExcelWorksheet>
          </x:ExcelWorksheets>
        </x:ExcelWorkbook>
      </xml>
      <![endif]-->
      <style>
        th { background-color: #0C447C; color: #ffffff; font-weight: bold; text-align: center; }
        td, th { border: 0.5pt solid #cccccc; padding: 5px; font-family: Tahoma, sans-serif; font-size: 11pt; }
        .num { text-align: right; mso-number-format: "#,##0.00"; }
        .int { text-align: right; mso-number-format: "#,##0"; }
        .text { mso-number-format: "@"; }
        .tot { background-color: #eff6ff; font-weight: bold; }
      </style>
    </head>
    <body>
      <table>
        <thead>
          <tr>
            ${columns.map(c => `<th>${escapeHtml(c.label)}</th>`).join('')}
          </tr>
        </thead>
        <tbody>
  `;

  rows.forEach((row, rowIdx) => {
    const rowNumber = rowIdx + 2; // Excel row 1 is header
    tableHtml += '<tr>';
    columns.forEach(c => {
      let val = (row as any)[c.key];
      if (c.formatter) {
        val = c.formatter(val, row);
      } else if (val === null || val === undefined) {
        val = '';
      }
      const isNum = typeof val === 'number' && Number.isFinite(val);
      const cellClass = isNum ? (c.numFormat === '#,##0' ? 'int' : 'num') : 'text';
      const rawFormula = c.formula
        ? c.formula({ rowNumber, colLetter: colLetterLookup, row })
        : null;
      const cleanFormula = rawFormula ? rawFormula.replace(/^=/, '') : null;
      const styleAttr = c.numFormat ? ` style="mso-number-format:'${escapeHtml(c.numFormat)}'"` : '';
      if (cleanFormula && isNum) {
        tableHtml += `<td class="${cellClass}"${styleAttr} x:num="${val}" x:fmla="=${escapeHtml(cleanFormula)}">${val}</td>`;
      } else if (cleanFormula) {
        tableHtml += `<td class="num"${styleAttr} x:fmla="=${escapeHtml(cleanFormula)}">${escapeHtml(val)}</td>`;
      } else if (isNum) {
        tableHtml += `<td class="${cellClass}"${styleAttr} x:num="${val}">${val}</td>`;
      } else {
        // the file is HTML: a name with & or < broke the row (and markup in a value was rendered)
        tableHtml += `<td class="${cellClass}">${escapeHtml(val)}</td>`;
      }
    });
    tableHtml += '</tr>';
  });

  const hasAgg = columns.some(c => c.aggregation === 'sum' || c.aggregation === 'average' || Boolean(c.totalFormula));
  if (hasAgg && rows.length > 0) {
    const firstRowNum = 2;
    const lastRowNum = rows.length + 1;
    const totalRowNum = rows.length + 2;
    tableHtml += '<tr class="tot">';
    columns.forEach((c, idx) => {
      const letter = colIndexToLetter(idx);
      const customTotalFmla = c.totalFormula
        ? c.totalFormula({ firstRowNum, lastRowNum, totalRowNum, colLetter: colLetterLookup })
        : null;
      if (idx === 0 && !c.aggregation && !customTotalFmla) {
        tableHtml += `<td class="text tot">รวมทั้งสิ้น</td>`;
      } else if (customTotalFmla) {
        const cleanTotFmla = customTotalFmla.replace(/^=/, '');
        const cellClass = c.numFormat === '#,##0' ? 'int tot' : 'num tot';
        const styleAttr = c.numFormat ? ` style="mso-number-format:'${escapeHtml(c.numFormat)}'"` : '';
        tableHtml += `<td class="${cellClass}"${styleAttr} x:fmla="=${escapeHtml(cleanTotFmla)}"></td>`;
      } else if (c.aggregation === 'sum' || c.aggregation === 'average') {
        const values = rows
          .map(row => {
            let val = (row as any)[c.key];
            if (c.formatter) val = c.formatter(val, row);
            return Number(val);
          })
          .filter(n => Number.isFinite(n));
        const aggVal = c.aggregation === 'average'
          ? (values.length > 0 ? values.reduce((a, b) => a + b, 0) / values.length : 0)
          : values.reduce((a, b) => a + b, 0);
        const rounded = Math.round(aggVal * 10000) / 10000;
        const fnName = c.aggregation === 'average' ? 'AVERAGE' : 'SUM';
        const cellClass = c.numFormat === '#,##0' ? 'int tot' : 'num tot';
        const styleAttr = c.numFormat ? ` style="mso-number-format:'${escapeHtml(c.numFormat)}'"` : '';
        tableHtml += `<td class="${cellClass}"${styleAttr} x:num="${rounded}" x:fmla="=${fnName}(${letter}${firstRowNum}:${letter}${lastRowNum})">${rounded}</td>`;
      } else {
        tableHtml += `<td class="text tot"></td>`;
      }
    });
    tableHtml += '</tr>';
  }

  tableHtml += `
        </tbody>
      </table>
    </body>
    </html>
  `;

  const blob = new Blob(['\uFEFF' + tableHtml], { type: 'application/vnd.ms-excel;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  const bkkBeDate = getBangkokBeFilenameDate();
  const safeFilename = filename.endsWith('.xls') ? filename : `${filename}_${bkkBeDate}.xls`;
  link.download = safeFilename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}
