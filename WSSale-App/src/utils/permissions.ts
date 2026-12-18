import type { AppUser, UserRole } from '../types';

export type RoleBearingUser =
  | AppUser
  | UserRole
  | { role?: string | null; roles?: readonly string[] | null }
  | null
  | undefined;

const REBATE_ALL_ROLES: readonly UserRole[] = ['ADMIN', 'C_LEVEL', 'MANAGER', 'ACCOUNTING', 'APPROVER'];
const REBATE_OWN_ROLES: readonly UserRole[] = [];
const MANAGER_OR_ABOVE_ROLES: readonly UserRole[] = ['MANAGER', 'C_LEVEL', 'ADMIN'];

export function getUserRoles(userOrRole?: RoleBearingUser): string[] {
  if (!userOrRole) return [];
  if (typeof userOrRole === 'string') {
    const trimmed = userOrRole.trim();
    return trimmed ? [trimmed] : [];
  }
  const set = new Set<string>();
  if (Array.isArray(userOrRole.roles)) {
    for (const r of userOrRole.roles) {
      const trimmed = String(r || '').trim();
      if (trimmed) set.add(trimmed);
    }
  }
  const primary = String(userOrRole.role || '').trim();
  if (primary) set.add(primary);
  return Array.from(set);
}

export function hasAnyRole(userOrRole: RoleBearingUser, allowedRoles: readonly string[]): boolean {
  const roles = getUserRoles(userOrRole);
  if (roles.length === 0 || roles.includes('SEPARATION')) return false;
  return roles.some(r => allowedRoles.includes(r));
}

// Strict Approval Center RBAC: ONLY MANAGER, C_LEVEL, or ADMIN (NEVER ACCOUNTING or standalone APPROVER).
export function isManagerOrAbove(userOrRole?: RoleBearingUser): boolean {
  return hasAnyRole(userOrRole, MANAGER_OR_ABOVE_ROLES);
}

export function canViewRebateAmounts(userOrRole?: RoleBearingUser) {
  return hasAnyRole(userOrRole, [...REBATE_ALL_ROLES, ...REBATE_OWN_ROLES]);
}

// The company rebate total on the dashboard: the roles GET /api/rebate/summary accepts.
export function canViewRebateSummary(userOrRole?: RoleBearingUser) {
  return hasAnyRole(userOrRole, ['ACCOUNTING', 'ADMIN', 'MANAGER', 'C_LEVEL']);
}

export function canManageDocHeaderSettings(userOrRole?: RoleBearingUser) {
  return hasAnyRole(userOrRole, ['ADMIN', 'C_LEVEL', 'MANAGER', 'ACCOUNTING']);
}
