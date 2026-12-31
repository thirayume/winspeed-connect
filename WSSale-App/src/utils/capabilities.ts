import { useCallback } from 'react';
import { useAuthStore } from '../store/auth-store';

// R12 item 3: the backend role-capability map (backend/services/role-capabilities.js) is the
// source of truth and arrives on the user as capabilities.actions. This copy is only the
// fallback for a session stored before the backend sent capabilities.
const FALLBACK_ACTIONS: Record<string, string[]> = {
  'so.create': ['SALES', 'COUNTER_SALES', 'MANAGER', 'C_LEVEL', 'ADMIN'],
  'so.edit': ['SALES', 'COUNTER_SALES', 'MANAGER', 'C_LEVEL', 'ADMIN'],
  'so.cancel': ['SALES', 'COUNTER_SALES', 'MANAGER', 'C_LEVEL', 'ADMIN'],
  'so.verify': ['COUNTER_SALES', 'MANAGER', 'C_LEVEL', 'ADMIN'],
  'so.confirm': ['SALES', 'COUNTER_SALES', 'MANAGER', 'C_LEVEL', 'ADMIN'],
  'so.giveaway-fertilizer': ['SALES', 'COUNTER_SALES', 'WAREHOUSE', 'WEIGHBRIDGE', 'ACCOUNTING', 'APPROVER', 'MANAGER', 'C_LEVEL', 'ADMIN'],
  'credit.approve-native': ['MANAGER', 'C_LEVEL', 'ADMIN'],
  'trip.view': ['SALES', 'COUNTER_SALES', 'WAREHOUSE', 'ACCOUNTING', 'MANAGER', 'C_LEVEL', 'ADMIN'],
  'quotation.create': ['SALES', 'COUNTER_SALES', 'MANAGER', 'C_LEVEL', 'ADMIN'],
  'quotation.manage': ['SALES', 'COUNTER_SALES', 'MANAGER', 'C_LEVEL', 'ADMIN'],
  'edit-request.create': ['SALES', 'COUNTER_SALES', 'MANAGER', 'C_LEVEL', 'ADMIN'],
  'coupon.settle': ['ACCOUNTING', 'MANAGER', 'C_LEVEL', 'ADMIN'],
  'coupon.manual116': ['WAREHOUSE', 'ACCOUNTING', 'MANAGER', 'C_LEVEL', 'ADMIN'],
  'invoice.post-native': ['ACCOUNTING'],
  'native.print-104': ['WAREHOUSE', 'WEIGHBRIDGE', 'COUNTER_SALES', 'ACCOUNTING', 'MANAGER', 'C_LEVEL', 'ADMIN'],
  'native.print-116': ['WAREHOUSE', 'WEIGHBRIDGE', 'COUNTER_SALES', 'ACCOUNTING', 'MANAGER', 'C_LEVEL', 'ADMIN'],
  'native.print-107': ['COUNTER_SALES', 'ACCOUNTING', 'MANAGER', 'C_LEVEL', 'ADMIN'],
  'giveaway.borrow': ['SALES', 'COUNTER_SALES', 'APPROVER', 'MANAGER', 'C_LEVEL', 'ADMIN'],
  'giveaway.budget': ['MANAGER', 'ADMIN'],
  'giveaway.issue-native-703': ['WAREHOUSE', 'COUNTER_SALES', 'ACCOUNTING', 'MANAGER', 'C_LEVEL', 'ADMIN'],
  'rebate.approve-over-limit': ['MANAGER', 'C_LEVEL', 'ADMIN'],
  'rebate.conversion.request': ['SALES'],
  'rebate.conversion.approve': ['MANAGER', 'C_LEVEL'],
  'rebate.convert': ['ACCOUNTING', 'ADMIN'],
  'rebate.evidence.verify': ['ADMIN'],
  'users.manage': ['ACCOUNTING', 'MANAGER', 'ADMIN'],
  'api-keys.manage': ['ADMIN'],
  'access-as': ['ADMIN', 'C_LEVEL', 'MANAGER', 'ACCOUNTING', 'APPROVER', 'COUNTER_SALES'],
};

export function canDo(user: { role?: string; roles?: string[]; capabilities?: { actions: string[] } } | null | undefined, action: string): boolean {
  if (!user) return false;
  const roles = user.roles || [user.role || ''];
  if (roles.includes('SEPARATION')) return false;
  if (['so.create-native-delivery', 'so.control-ticket'].includes(action) &&
      !roles.some(role => ['COUNTER_SALES', 'APPROVER', 'ACCOUNTING', 'MANAGER', 'C_LEVEL', 'ADMIN'].includes(role))) return false;
  if (action === 'coupon.manual116' && !roles.some(role => ['COUNTER_SALES','APPROVER','WAREHOUSE','ACCOUNTING','MANAGER','C_LEVEL','ADMIN'].includes(role))) return false;
  if (user.capabilities?.actions) return user.capabilities.actions.includes(action);
  return roles.some(r => (FALLBACK_ACTIONS[action] || []).includes(r));
}

/** A server feature switch, e.g. 'rebate-pool-103'. Off unless the backend says it is on. */
export function hasFeature(user: { capabilities?: { features?: string[] } } | null | undefined, feature: string): boolean {
  return Boolean(user?.capabilities?.features?.includes(feature));
}

/** const featureOn = useFeature(); if (featureOn('rebate-pool-103')) ... */
export function useFeature() {
  const user = useAuthStore(s => s.user);
  return useCallback((feature: string) => hasFeature(user, feature), [user]);
}

/** const can = useCan(); if (can('quotation.create')) ... */
export function useCan() {
  const user = useAuthStore(s => s.user);
  return useCallback((action: string) => canDo(user, action), [user]);
}
