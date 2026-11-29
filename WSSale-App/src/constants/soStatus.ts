import type { SOStatus } from '../types';

export const SO_STATUS_ORDER: SOStatus[] = [
  'DRAFT',
  'PENDING_APPROVAL',
  'CONFIRMED',
  'PICKING',
  'LOADED',
  'SHIPPED',
  'IMPORTED',
  'CANCELLED',
];

export const SO_STATUS_META: Record<SOStatus, {
  label: string;
  color: string;
  bg: string;
  badgeClass: string;
}> = {
  DRAFT: {
    label: 'ร่าง · ยังไม่มีเอกสาร',
    color: '#6B7280',
    bg: '#F3F4F6',
    badgeClass: 'bg-gray-100 text-gray-600 border-gray-200',
  },
  PENDING_APPROVAL: {
    label: '103 · รออนุมัติ AI',
    color: '#EA580C',
    bg: '#FFF7ED',
    badgeClass: 'bg-orange-50 text-orange-700 border-orange-200',
  },
  CONFIRMED: {
    label: 'รอรับสินค้า (103 + AI)',
    color: '#0C447C',
    bg: '#EFF6FF',
    badgeClass: 'bg-blue-50 text-blue-700 border-blue-200',
  },
  PICKING: {
    label: 'กำลังรับสินค้า (104 + 202 ออกแล้ว)',
    color: '#D97706',
    bg: '#FFFBEB',
    badgeClass: 'bg-amber-50 text-amber-700 border-amber-200',
  },
  LOADED: {
    label: 'โหลดสินค้า · รอชั่งออก',
    color: '#7C3AED',
    bg: '#F5F3FF',
    badgeClass: 'bg-violet-50 text-violet-700 border-violet-200',
  },
  SHIPPED: {
    label: 'ชั่งออก / ตัดตั๋ว (116)',
    color: '#0D9488',
    bg: '#F0FDFA',
    badgeClass: 'bg-teal-50 text-teal-700 border-teal-200',
  },
  IMPORTED: {
    label: '107 Post Invoice แล้ว · ปิดงานขาย',
    color: '#059669',
    bg: '#ECFDF5',
    badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  },
  CANCELLED: {
    label: 'ยกเลิก',
    color: '#EF4444',
    bg: '#FEF2F2',
    badgeClass: 'bg-red-50 text-red-600 border-red-200',
  },
};

/** Keep the operational state distinct from the native document-stage badge. */
export const displayStatus = (o?: { status?: SOStatus | string | null; awaitingAi?: boolean | null } | null): SOStatus => {
  const raw = o?.status;
  if (!raw) return 'DRAFT';
  return raw as SOStatus;
};

export const soStatusLabel = (status?: string | null) =>
  status && status in SO_STATUS_META ? SO_STATUS_META[status as SOStatus].label : (status || '-');

export const soStatusMeta = (status?: string | null) =>
  status && status in SO_STATUS_META ? SO_STATUS_META[status as SOStatus] : null;
