import { Fragment } from 'react';
import {
  ECO_BW_PALETTE,
  KANIT_FONT_FAMILY,
  formatSignatoryNameLine,
  splitProtectedSignatoryTitle,
  type PrintSignatoryItem,
} from '../../utils/printTypography';
import { ThaiWrapText } from './ThaiWrapText';

export interface ReportSignatoryBoxesProps {
  items: PrintSignatoryItem[];
  fontPt?: number;
  className?: string;
  maxWidthCss?: string;
}

function ProtectedTitle({ text }: { text: string }) {
  const parts = splitProtectedSignatoryTitle(text);
  return (
    <>
      {parts.map((part, idx) =>
        part.isProtected ? (
          <span key={idx} style={{ whiteSpace: 'nowrap' }}>
            {part.text}
          </span>
        ) : (
          <Fragment key={idx}>
            <ThaiWrapText text={part.text} />
          </Fragment>
        ),
      )}
    </>
  );
}

/**
 * Shared Eco B&W bordered signatory boxes (1–4 signers) matching the approved Pricelist style.
 * Displays holder name in parentheses + position title underneath + optional date. Never renders company name.
 */
export function ReportSignatoryBoxes({
  items,
  fontPt = 9.5,
  className,
  maxWidthCss,
}: ReportSignatoryBoxesProps) {
  if (!Array.isArray(items) || items.length === 0) return null;

  const visibleItems = items.slice(0, 4);
  const cols = Math.min(4, Math.max(1, visibleItems.length));
  const headingPt = Math.max(8.5, fontPt - 0.5);
  const metaPt = Math.max(8.5, fontPt - 0.5);

  return (
    <div
      className={className ? `wf-sig-grid ${className}` : 'wf-sig-grid'}
      data-count={cols}
      style={{
        display: 'grid',
        gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
        gap: cols === 4 ? '10px' : '14px',
        width: '100%',
        maxWidth: maxWidthCss ?? (cols === 1 ? '340px' : undefined),
        margin: '0 auto',
        fontFamily: KANIT_FONT_FAMILY,
        boxSizing: 'border-box',
        breakInside: 'avoid',
        pageBreakInside: 'avoid',
      }}
    >
      {visibleItems.map((item, idx) => {
        const heading = String(item.heading || '').trim();
        const title = String(item.title || '').trim();
        const showHeading = Boolean(heading && heading !== title);
        const showDate = item.showDate !== false;

        return (
          <div
            key={idx}
            className="wf-sig-box"
            style={{
              border: `1px solid ${ECO_BW_PALETTE.borderStrong}`,
              background: '#ffffff',
              padding: '8px 10px 7px',
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'space-between',
              minHeight: '76px',
              textAlign: 'center',
              boxSizing: 'border-box',
              breakInside: 'avoid',
              pageBreakInside: 'avoid',
            }}
          >
            {showHeading ? (
              <div
                className="wf-sig-heading"
                style={{
                  fontSize: `${headingPt}pt`,
                  fontWeight: 600,
                  color: ECO_BW_PALETTE.textSecondary,
                  lineHeight: 1.25,
                  marginBottom: '2px',
                }}
              >
                <ProtectedTitle text={heading} />
              </div>
            ) : null}

            <div
              className="wf-sig-line"
              style={{
                borderBottom: `1px dotted ${ECO_BW_PALETTE.border}`,
                minHeight: '22px',
                width: '100%',
              }}
            />

            <div
              className="wf-sig-name"
              style={{
                marginTop: '4px',
                fontSize: `${fontPt}pt`,
                fontWeight: 700,
                color: ECO_BW_PALETTE.textPrimary,
                lineHeight: 1.3,
              }}
            >
              {formatSignatoryNameLine(item.name)}
            </div>

            {title ? (
              <div
                className="wf-sig-title"
                style={{
                  marginTop: '1px',
                  fontSize: `${metaPt}pt`,
                  fontWeight: 400,
                  color: ECO_BW_PALETTE.textSecondary,
                  lineHeight: 1.28,
                  textWrap: 'balance',
                  wordBreak: 'normal',
                  overflowWrap: 'break-word',
                }}
              >
                <ProtectedTitle text={title} />
              </div>
            ) : null}

            {showDate ? (
              <div
                className="wf-sig-date"
                style={{
                  marginTop: '2px',
                  fontSize: `${metaPt}pt`,
                  fontWeight: 400,
                  color: ECO_BW_PALETTE.textSecondary,
                  lineHeight: 1.25,
                  whiteSpace: 'nowrap',
                }}
              >
                วันที่ ____/____/____
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
