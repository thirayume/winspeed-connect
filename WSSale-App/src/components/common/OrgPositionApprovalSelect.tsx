import React, { useEffect, useMemo } from 'react';

export interface OrgPositionOption {
  PositionCode: string;
  PositionName: string;
  ReportsTo?: string | null;
  OrgUnit?: string | null;
  Tier?: number | null;
  DefaultRole?: string | null;
  CanApprove?: boolean | number;
  holders?: Array<{ id: number; username: string; displayName: string }>;
}

/**
 * Walk down the `ReportsTo` hierarchy from `primaryCode` (BFS, cycle-safe)
 * and return occupied descendant positions sorted by nearest Tier then code.
 */
export function findOccupiedDescendantPositions(
  primaryCode: string,
  positions: OrgPositionOption[],
): OrgPositionOption[] {
  const rootCode = String(primaryCode || '').trim();
  if (!rootCode || !positions.length) return [];

  const childrenByParent = new Map<string, OrgPositionOption[]>();
  for (const pos of positions) {
    const parent = String(pos.ReportsTo || '').trim();
    if (!parent) continue;
    if (!childrenByParent.has(parent)) childrenByParent.set(parent, []);
    childrenByParent.get(parent)!.push(pos);
  }
  for (const list of childrenByParent.values()) {
    list.sort((a, b) => {
      const tierA = typeof a.Tier === 'number' ? a.Tier : 999;
      const tierB = typeof b.Tier === 'number' ? b.Tier : 999;
      if (tierA !== tierB) return tierA - tierB;
      return String(a.PositionCode).localeCompare(String(b.PositionCode));
    });
  }

  const visited = new Set<string>([rootCode]);
  const queue: OrgPositionOption[] = [...(childrenByParent.get(rootCode) || [])];
  const occupied: OrgPositionOption[] = [];

  while (queue.length > 0) {
    const pos = queue.shift()!;
    const code = String(pos.PositionCode || '').trim();
    if (!code || visited.has(code)) continue;
    visited.add(code);

    if ((pos.holders?.length || 0) > 0) {
      occupied.push(pos);
    }

    for (const child of childrenByParent.get(code) || []) {
      const childCode = String(child.PositionCode || '').trim();
      if (childCode && !visited.has(childCode)) queue.push(child);
    }
  }

  return occupied;
}

export interface OrgPositionApprovalSelectProps {
  label: string;
  value: string;
  onChange: (positionCode: string) => void;
  fallbackValue: string;
  onFallbackChange: (positionCode: string) => void;
  positions: OrgPositionOption[];
  previewLabel?: string;
  vacantHint?: string;
  disabled?: boolean;
}

/**
 * Reusable position selector for approval/signatory rules bound to Org Chart.
 * Automatically surfaces only occupied next-line positions whenever the selected
 * primary position is vacant (`holders.length === 0`) and auto-picks the nearest
 * occupied descendant position.
 */
export const OrgPositionApprovalSelect: React.FC<OrgPositionApprovalSelectProps> = ({
  label,
  value,
  onChange,
  fallbackValue,
  onFallbackChange,
  positions,
  previewLabel = 'ผู้ใช้งานจริง',
  vacantHint = 'ตำแหน่งหลักว่าง (0 คน) — ระบบเลือกตำแหน่งลำดับถัดไปที่ไม่ว่างให้โดยอัตโนมัติ',
  disabled = false,
}) => {
  const primaryPos = useMemo(
    () => positions.find(p => p.PositionCode === value) || null,
    [positions, value],
  );
  const isPrimaryVacant = Boolean(primaryPos) && (primaryPos?.holders?.length || 0) === 0;

  const descendantOccupied = useMemo(
    () => (isPrimaryVacant ? findOccupiedDescendantPositions(value, positions) : []),
    [isPrimaryVacant, value, positions],
  );

  const otherOccupied = useMemo(() => {
    if (!isPrimaryVacant) return [];
    const descCodes = new Set(descendantOccupied.map(p => p.PositionCode));
    return positions.filter(
      p => p.PositionCode !== value && (p.holders?.length || 0) > 0 && !descCodes.has(p.PositionCode),
    );
  }, [isPrimaryVacant, value, positions, descendantOccupied]);

  const allOccupiedOptions = useMemo(
    () => [...descendantOccupied, ...otherOccupied],
    [descendantOccupied, otherOccupied],
  );

  const occupiedCodeSet = useMemo(
    () => new Set(allOccupiedOptions.map(p => p.PositionCode)),
    [allOccupiedOptions],
  );

  const effectiveFallbackCode = useMemo(() => {
    if (!isPrimaryVacant) return '';
    if (fallbackValue && occupiedCodeSet.has(fallbackValue)) return fallbackValue;
    return allOccupiedOptions[0]?.PositionCode || '';
  }, [isPrimaryVacant, fallbackValue, occupiedCodeSet, allOccupiedOptions]);

  // Keep state synchronized when primary position is vacant and no valid occupied fallback is set.
  useEffect(() => {
    if (!positions.length || !isPrimaryVacant) return;
    if (effectiveFallbackCode && effectiveFallbackCode !== fallbackValue) {
      onFallbackChange(effectiveFallbackCode);
    }
  }, [positions.length, isPrimaryVacant, effectiveFallbackCode, fallbackValue, onFallbackChange]);

  const handlePrimarySelectChange = (nextCode: string) => {
    onChange(nextCode);
    const nextPos = positions.find(p => p.PositionCode === nextCode) || null;
    if (!nextPos || (nextPos.holders?.length || 0) > 0) {
      if (fallbackValue) onFallbackChange('');
      return;
    }
    const nextDesc = findOccupiedDescendantPositions(nextCode, positions);
    const nextOthers = positions.filter(
      p => p.PositionCode !== nextCode && (p.holders?.length || 0) > 0 && !nextDesc.some(d => d.PositionCode === p.PositionCode),
    );
    const validNext = new Set([...nextDesc, ...nextOthers].map(p => p.PositionCode));
    if (!fallbackValue || !validNext.has(fallbackValue)) {
      onFallbackChange(nextDesc[0]?.PositionCode || nextOthers[0]?.PositionCode || '');
    }
  };

  const effectiveFallbackPos = useMemo(
    () => allOccupiedOptions.find(p => p.PositionCode === effectiveFallbackCode) || null,
    [allOccupiedOptions, effectiveFallbackCode],
  );

  const primaryHolderNames = (primaryPos?.holders || []).map(h => h.displayName || h.username).join(', ');
  const fallbackHolderNames = (effectiveFallbackPos?.holders || []).map(h => h.displayName || h.username).join(', ');

  return (
    <div className="space-y-1.5">
      <div>
        <label className="block text-[11px] font-bold text-slate-600 mb-1">
          {label} {isPrimaryVacant ? '(ตำแหน่งหลัก)' : ''}
        </label>
        <select
          value={value}
          onChange={e => handlePrimarySelectChange(e.target.value)}
          disabled={disabled}
          className={`w-full rounded-xl border bg-white px-3 py-2 text-xs font-semibold text-slate-800 outline-none focus:border-blue-500 ${
            isPrimaryVacant ? 'border-amber-300' : 'border-slate-200'
          }`}
        >
          {positions.map(p => (
            <option key={p.PositionCode} value={p.PositionCode}>
              {`T${p.Tier ?? '-'} · ${p.PositionName} (${p.PositionCode})${(p.holders?.length || 0) === 0 ? ' [ตำแหน่งว่าง]' : ''}`}
            </option>
          ))}
        </select>
      </div>

      {isPrimaryVacant && (
        <div className="rounded-xl border border-amber-200 bg-amber-50/70 p-2 space-y-1">
          <div className="text-[10px] font-semibold text-amber-800">{vacantHint}</div>
          <label className="block text-[11px] font-bold text-slate-700">
            ตำแหน่งลำดับถัดมาแทน (ไม่ว่าง)
          </label>
          {allOccupiedOptions.length > 0 ? (
            <select
              value={effectiveFallbackCode}
              onChange={e => onFallbackChange(e.target.value)}
              disabled={disabled}
              className="w-full rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 outline-none focus:border-blue-500"
            >
              {descendantOccupied.length > 0 && (
                <optgroup label="ตำแหน่งลำดับถัดไปในสายงาน">
                  {descendantOccupied.map(p => (
                    <option key={p.PositionCode} value={p.PositionCode}>
                      {`T${p.Tier ?? '-'} · ${p.PositionName} (${p.PositionCode}) — ${(p.holders || []).map(h => h.displayName || h.username).join(', ')}`}
                    </option>
                  ))}
                </optgroup>
              )}
              {otherOccupied.length > 0 && (
                <optgroup label="ตำแหน่งอื่นที่มีผู้ครองตำแหน่ง">
                  {otherOccupied.map(p => (
                    <option key={p.PositionCode} value={p.PositionCode}>
                      {`T${p.Tier ?? '-'} · ${p.PositionName} (${p.PositionCode}) — ${(p.holders || []).map(h => h.displayName || h.username).join(', ')}`}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
          ) : (
            <div className="text-[10px] font-semibold text-rose-700">
              ยังไม่มีผู้ครองตำแหน่งที่ใช้งานได้ในโครงสร้างองค์กร
            </div>
          )}
        </div>
      )}

      {isPrimaryVacant ? (
        <div className="text-[10px] text-slate-500 leading-snug">
          {effectiveFallbackPos ? (
            <>
              {previewLabel}:{' '}
              <span className="font-bold text-blue-800">
                {fallbackHolderNames} ({effectiveFallbackPos.PositionName} แทน{primaryPos?.PositionName})
              </span>
            </>
          ) : (
            <span className="text-rose-600 font-semibold">ยังไม่มีผู้ครองตำแหน่งหลักและตำแหน่งสำรอง</span>
          )}
        </div>
      ) : (
        <div className="text-[10px] text-slate-500 leading-snug">
          {primaryHolderNames ? (
            <>
              ผู้ครองตำแหน่งปัจจุบัน: <span className="font-bold text-slate-700">{primaryHolderNames}</span>
            </>
          ) : (
            <span className="text-amber-700 font-semibold">ตำแหน่งนี้ยังว่าง</span>
          )}
        </div>
      )}
    </div>
  );
};
