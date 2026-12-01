import type { AdminUser, EMCust, EMGood } from '../types';

export function isActiveUserOption(
  u: (Omit<Partial<AdminUser>, 'IsActive'> & {
    IsActive?: boolean | number;
    RoleCode?: string | null;
    RoleCodes?: string[];
    Roles?: string[];
  }) | null | undefined,
): boolean {
  if (!u) return false;
  if (u.IsActive === false || u.IsActive === 0) return false;
  const isSep = (r: unknown) => String(r ?? '').trim().toUpperCase() === 'SEPARATION';
  if (isSep(u.Role) || isSep(u.RoleCode)) return false;
  if (Array.isArray(u.RoleCodes) && u.RoleCodes.some(isSep)) return false;
  if (Array.isArray(u.Roles) && u.Roles.some(isSep)) return false;
  return true;
}

export function isActiveCustomerOption(c: Partial<EMCust> | null | undefined): boolean {
  if (!String(c?.CustName ?? '').trim()) return false;
  const flag = String(c?.Inactive ?? 'A').trim().toUpperCase();
  if (flag === 'I' || flag === 'Y' || flag === '1') return false;
  if (String(c?.CustName).includes('ไม่ใช้') || String(c?.CustName).includes('ยกเลิก')) return false;
  return true;
}

export function isActiveGoodOption(g: Partial<EMGood> | null | undefined): boolean {
  if (!String(g?.GoodName ?? '').trim()) return false;
  const flag = String(g?.Inactive ?? 'A').trim().toUpperCase();
  if (flag !== '' && flag !== 'A') return false;
  if (String(g?.GoodName).includes('ไม่ใช้') || String(g?.GoodName).includes('ยกเลิก')) return false;
  return true;
}
