export function normalizePlateText(value: string): string {
  return String(value || '').replace(/[\s-]+/g, '').toUpperCase();
}

export function filterTruckPlates(plates: string[], query: string): string[] {
  if (!Array.isArray(plates) || plates.length === 0) return [];
  const raw = String(query || '').trim();
  if (!raw) return plates;
  const rawLower = raw.toLowerCase();
  const normQuery = normalizePlateText(raw);
  return plates.filter(plate => {
    const p = String(plate || '');
    if (p.toLowerCase().includes(rawLower)) return true;
    return normQuery.length > 0 && normalizePlateText(p).includes(normQuery);
  });
}
