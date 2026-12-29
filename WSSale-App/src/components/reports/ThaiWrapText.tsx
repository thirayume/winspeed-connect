import { Fragment } from 'react';
import { segmentThaiWords, shouldInsertWbrBetween } from '../../utils/printTypography';

export interface ThaiWrapTextProps {
  text: string | number | null | undefined;
  className?: string;
}

export function ThaiWrapText({ text, className }: ThaiWrapTextProps) {
  if (text === null || text === undefined || text === '') {
    return null;
  }

  const raw = String(text);
  const chunks = segmentThaiWords(raw);
  const content = chunks.map((chunk, idx) => (
    <Fragment key={idx}>
      {idx > 0 && shouldInsertWbrBetween(chunks[idx - 1], chunk) ? <wbr /> : null}
      {chunk}
    </Fragment>
  ));

  if (className) {
    return <span className={className}>{content}</span>;
  }
  return <>{content}</>;
}
