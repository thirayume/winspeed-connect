import { ticketMenuAccess } from './utils/ticketNavigation';
import { useState, useEffect, useCallback, lazy, Suspense } from 'react';
import { confirmLeaveEditors } from './utils/unsaved-changes';
import { AlertTriangle, Boxes, ShoppingCart, Warehouse, ChevronLeft, ChevronRight, Bell, LogOut, Users, LayoutDashboard, Coins, FileCheck, Gift, FileText, LayoutGrid, Database, Clock, ClipboardList, Stamp, BarChart3, ShieldCheck, Activity, Menu, ChevronDown, Settings, Wallet, Truck, Unlock } from 'lucide-react';

import { useErpStore } from './store/erp-store';
import { useAuthStore } from './store/auth-store';
import { useCompanyStore } from './store/company-store';
import {
  getMe, listAccessAsCandidates, listUnlockRequests, listPendingGiveaways,
  fetchEditRequests, fetchPriceApprovals, fetchTripApprovals, fetchPendingRebateBookingPricing,
  fetchApprovalCounts, fetchWeeklyIncidentAlert, fetchMyIncidentActionItems, setTripPickupDate,
  startAccessAs, stopAccessAs,
  type WeeklyIncidentAlertStatus, type MyIncidentActionItem,
} from './services/api';
import { ThaiDatePicker } from './components/ui/ThaiDatePicker';
import { bangkokDate } from './utils/date';
import type { AdminUser, UserRole } from './types';
import LoginPage from './pages/LoginPage';
import ForcePasswordChange from './components/auth/ForcePasswordChange';
import { DatabaseSwitcher } from './components/common/DatabaseSwitcher';
import {OrganizationScopeSelector} from './components/common/OrganizationScopeSelector';
import {useOrgScopeStore} from './store/org-scope-store';
import { useAppStore } from './store/app-store';
import { GlobalLoader } from './components/common/GlobalLoader';
import { MobileDrawer } from './components/common/MobileDrawer';
import type { NavItem, NavGroup } from './components/common/MobileDrawer';
import { UnlockReviewModal } from './components/papertrail/UnlockReviewModal';
import { fetchNativeCreditRequests } from './components/papertrail/NativeCreditRequests';
import { canDo, hasFeature } from './utils/capabilities';
import { canViewRebateAmounts, hasAnyRole, isManagerOrAbove } from './utils/permissions';
import { appAlert } from './components/ui/AppAlert';
import { useSocketEvents } from './hooks/useSocket';
import packageJson from '../package.json';

export type PortalKey = 'budget-plan' | 'app-settings' | 'roles' | 'incidents' | 'dashboard' | 'sales' | 'trip-board' | 'voucher' | 'edit-requests' | 'quotation' | 'store' | 'stock' | 'papertrail' | 'rebate' | 'rebate-plan' | 'control-ticket' | 'accounting' | 'recon' | 'giveaway' | 'aging' | 'reports' | 'scale-reports' | 'policy' | 'ops' | 'admin' | 'org' | 'approvers' | 'master' | 'profile' | 'beneficiaries';

const SalesPortal = lazy(() => import('./components/sales/SalesPortal').then(m => ({ default: m.SalesPortal })));
const StorePortal = lazy(() => import('./components/store/StorePortal').then(m => ({ default: m.StorePortal })));
const DashboardPage = lazy(() => import('./components/dashboard/DashboardPage').then(m => ({ default: m.DashboardPage })));
const RebatePage = lazy(() => import('./components/rebate/RebatePage').then(m => ({ default: m.RebatePage })));
// ── ปิด lazy import 03/09/2569 — หน้าเหล่านี้ถูกตัด/ซ่อนออกจากเมนูแล้ว ──
// ปิดที่นี่ด้วยเพื่อไม่ให้ vite สร้าง chunk ที่ไม่มีใครเรียก
// ไฟล์ทั้งหมดยังอยู่ครบ · เปิดกลับได้ด้วยการเอาคอมเมนต์ออกทั้งบรรทัดนี้และในเมนู/render
const ControlTicketPage = lazy(() => import('./components/master/ControlTicketPage').then(m => ({ default: m.ControlTicketPage })));
const ReportsPage = lazy(() => import('./components/reports/ReportsPage').then(m => ({ default: m.ReportsPage })));
// const IncentiveReport = lazy(() => import('./components/reports/IncentiveReport').then(m => ({ default: m.IncentiveReport })));
const BudgetPlanPage = lazy(() => import('./components/reports/BudgetPlanPage').then(m => ({ default: m.BudgetPlanPage })));
const AccountingPage = lazy(() => import('./components/accounting/AccountingPage').then(m => ({ default: m.AccountingPage })));
const GiveawayPage = lazy(() => import('./components/giveaway/GiveawayPage').then(m => ({ default: m.GiveawayPage })));
const QuotationPage = lazy(() => import('./components/quotation/QuotationPage').then(m => ({ default: m.QuotationPage })));
const PaperTrailPage = lazy(() => import('./components/papertrail/PaperTrailPage').then(m => ({ default: m.PaperTrailPage })));
const AppSettingsPage = lazy(() => import('./components/admin/AppSettingsPage').then(m => ({default:m.AppSettingsPage})));
const UsersAccessConsole = lazy(() => import('./components/admin/UsersAccessConsole').then(m => ({ default: m.UsersAccessConsole })));
const RoleManagementPage = lazy(() => import('./components/admin/RoleManagementPage').then(m => ({default:m.RoleManagementPage})));
const AdminUsersPage = lazy(() => import('./components/admin/AdminUsersPage').then(m => ({ default: m.AdminUsersPage })));
const OrgAssignmentPage = lazy(() => import('./components/admin/OrgAssignmentPage').then(m => ({ default: m.OrgAssignmentPage })));
const BeneficiaryAdminPage = lazy(() => import('./components/admin/BeneficiaryAdminPage'));
const ProfilePage = lazy(() => import('./components/profile/ProfilePage'));
const MasterDataPortal = lazy(() => import('./components/master/MasterDataPortal').then(m => ({ default: m.MasterDataPortal })));
const AgingPage = lazy(() => import('./components/aging/AgingPage').then(m => ({ default: m.AgingPage })));

const IncidentsPage = lazy(() => import('./components/ops/IncidentsPage').then(m => ({ default: m.IncidentsPage })));
const ReconciliationPage = lazy(() => import('./components/recon/ReconciliationPage').then(m => ({ default: m.ReconciliationPage })));
const OpsStatusPage = lazy(() => import('./components/ops/OpsStatusPage').then(m => ({ default: m.OpsStatusPage })));
const OperationalStockPage = lazy(() => import('./components/governance/OperationalStockPage').then(m => ({ default: m.OperationalStockPage })));

const STOCK_ROLES: UserRole[] = ['C_LEVEL', 'ADMIN', 'MANAGER', 'WAREHOUSE'];

// ── Grouped Navigation (aligned to role capabilities) ──────────────────────────────────────
const NAV_GROUPS: NavGroup[] = [
  {
    groupLabel: 'ภาพรวม',
    icon: LayoutDashboard,
    color: 'text-blue-600',
    items: [
      { key: 'dashboard',  label: 'Dashboard',  sub: 'ภาพรวมระบบ · แจ้งเตือน', icon: LayoutDashboard },
      { key: 'papertrail', label: 'Paper Trail', sub: 'Kanban · คิววันนัดรับ',   icon: LayoutGrid },
    ],
  },
  {
    groupLabel: 'งานขาย & โปรโมชัน',
    icon: ShoppingCart,
    color: 'text-indigo-600',
    items: [
      { key: 'sales',      label: 'ขาย',         sub: 'POS · สั่งขายปุ๋ย',     icon: ShoppingCart, roles: ['SALES', 'COUNTER_SALES', 'MANAGER', 'C_LEVEL', 'ADMIN'] },
      { key: 'quotation',  label: 'เสนอราคา',    sub: 'ใบเสนอราคา (102) → บิล',      icon: FileText, roles: ['C_LEVEL', 'ADMIN', 'MANAGER', 'SALES', 'COUNTER_SALES'] },
      { key: 'control-ticket', label: 'ชุดตั๋วคุม', sub: 'พร้อมใช้ · เตือนอายุ · ตามสังกัด', icon: Stamp, roles: ['C_LEVEL', 'ADMIN', 'ACCOUNTING', 'WAREHOUSE', 'SALES'] },
      { key: 'rebate',     label: 'รีเบท (App)', sub: 'Rebate Pool FIFO · แปลงตั๋ว · คำขอเคลม', icon: Coins, roles: ['C_LEVEL', 'ADMIN', 'MANAGER', 'ACCOUNTING', 'APPROVER', 'SALES', 'COUNTER_SALES'] },
      { key: 'giveaway',   label: 'ของแถม',      sub: 'งบของแถมรายภาค · เบิก', icon: Gift, roles: ['C_LEVEL', 'ADMIN', 'MANAGER', 'APPROVER', 'ACCOUNTING', 'SALES'] },
      { key: 'budget-plan',label:'Budget Plan',sub:'งบส่งเสริมการขายรายปี · แตกยอด · ตัดคุมงบ',icon:ClipboardList,roles:['SALES','COUNTER_SALES','ACCOUNTING','MANAGER','C_LEVEL','ADMIN'] },
    ],
  },
  {
    groupLabel: 'คลัง / ขนส่ง / ชั่ง',
    icon: Warehouse,
    color: 'text-orange-600',
    items: [
      { key: 'store',      label: 'คลัง / รับสินค้า', sub: 'คิวนัดรับ · โหลดสินค้า · สถานะชั่งรถ', icon: Warehouse, badge: true, roles: ['C_LEVEL', 'ADMIN', 'MANAGER', 'ACCOUNTING', 'WAREHOUSE', 'WEIGHBRIDGE', 'COUNTER_SALES', 'SALES'] },
      { key: 'stock', label: 'สต๊อกปฏิบัติการ', sub: 'ยอดคงเหลือ · พร้อมจ่าย', icon: Boxes, roles: STOCK_ROLES },
      { key: 'aging',      label: 'บิลค้างส่ง',   sub: 'ติดตามจัดส่ง · อายุบิล', icon: Clock, roles: ['C_LEVEL', 'ADMIN', 'ACCOUNTING', 'WAREHOUSE', 'SALES'] },
    ],
  },
  {
    groupLabel: 'บัญชี & ตรวจสอบ',
    icon: Wallet,
    color: 'text-emerald-600',
    items: [
      { key: 'accounting', label: 'บัญชี',       sub: 'Sync WINSpeed · อนุมัติ CN', icon: FileCheck, roles: ['C_LEVEL', 'ACCOUNTING', 'ADMIN', 'MANAGER'] },
      { key: 'recon',      label: 'กระทบยอด',    sub: 'ตรวจบิล ↔ ชั่ง ↔ บัญชี', icon: ShieldCheck, roles: ['C_LEVEL', 'ACCOUNTING', 'ADMIN', 'MANAGER'] },
      { key: 'incidents',  label: 'เหตุการณ์ผิดกฎ', sub: 'งานที่ไม่เป็นไปตามขั้นตอน · ผู้เกี่ยวข้อง', icon: AlertTriangle, roles: ['C_LEVEL', 'ADMIN', 'MANAGER', 'ACCOUNTING', 'WAREHOUSE'] },
      { key: 'reports',    label: 'รายงาน',      sub: 'ศูนย์รายงาน · Export', icon: BarChart3, roles: ['C_LEVEL', 'ADMIN', 'ACCOUNTING', 'APPROVER', 'MANAGER', 'SALES'] },
    ],
  },
  {
    groupLabel: 'ข้อมูลหลัก & ราคา',
    icon: Database,
    color: 'text-purple-600',
    items: [
      { key: 'master',     label: 'ข้อมูลหลัก',  sub: 'สินค้า · ลูกค้า · ต้นทุน & ราคาขาย', icon: Database, roles: ['C_LEVEL', 'ADMIN', 'MANAGER', 'ACCOUNTING'] },
    ],
  },
  {
    groupLabel: 'ผู้ดูแลระบบ & ตั้งค่า',
    icon: Settings,
    color: 'text-slate-600',
    items: [
      { key: 'admin',      label: 'ผู้ใช้งานและสิทธิ์', sub: 'จัดการผู้ใช้งาน · บทบาท · ผังองค์กร · ผู้อนุมัติ', icon: Users, roles: ['ADMIN', 'C_LEVEL', 'MANAGER', 'ACCOUNTING'] },
      { key: 'app-settings', label: 'App Settings', sub: 'นโยบายระบบ · แม่แบบรายงาน', icon: Settings, roles: ['ADMIN', 'C_LEVEL', 'MANAGER', 'ACCOUNTING'] },
      { key: 'ops',        label: 'สถานะระบบ',   sub: 'Health · Watchdog · Alert', icon: Activity, roles: ['C_LEVEL', 'ADMIN', 'MANAGER'] },
    ],
  },
];

// Flatten for lookups
const ALL_NAV: NavItem[] = NAV_GROUPS.flatMap(g => g.items);

// Mobile bottom tab bar: the first 4 of these the role may open, + "More". The list is longer than 4 so that a role
// without the warehouse or document board still gets useful tabs instead of pages it has no menu for on a computer.
const MOBILE_TABS: (NavItem & { isMobileOnly?: boolean })[] = [
  { key: 'dashboard',  label: 'Dashboard',  sub: '',  icon: LayoutDashboard },
  { key: 'papertrail', label: 'เอกสาร',      sub: '',  icon: LayoutGrid },
  { key: 'sales',      label: 'ขาย',         sub: '',  icon: ShoppingCart },
  { key: 'store',      label: 'คลัง',        sub: '',  icon: Warehouse, badge: true },
  { key: 'rebate',     label: 'รีเบท',        sub: '',  icon: Coins },
  { key: 'reports',    label: 'รายงาน',      sub: '',  icon: BarChart3 },
];

const ACCESS_AS_ROLES: UserRole[] = ['ADMIN', 'MANAGER', 'ACCOUNTING', 'APPROVER', 'COUNTER_SALES'];

function PageFallback() {
  return (
    <div className="h-full w-full flex items-center justify-center text-sm text-muted-foreground">
      <div className="flex items-center gap-2 rounded-xl border border-border bg-white px-4 py-3 shadow-sm">
        <div className="h-4 w-4 animate-spin rounded-full border-2 border-[#0C447C] border-t-transparent" />
        <span>กำลังโหลดหน้า...</span>
      </div>
    </div>
  );
}

function App() {
  const isAuthenticated = useAuthStore(s => s.isAuthenticated);
  const user = useAuthStore(s => s.user);
  const logout = useAuthStore(s => s.logout);
  const sessionRevision = useAuthStore(s => s.sessionRevision);
  const [bootstrapError, setBootstrapError] = useState('');
  const [bootstrapRetry, setBootstrapRetry] = useState(0);

  useEffect(() => {
    if (!isAuthenticated) return;
    let disposed = false;
    setBootstrapError('');
    getMe().then(u => {
      const session = useAuthStore.getState();
      if (!disposed && session.isAuthenticated && session.sessionRevision === sessionRevision) {
        session.hydrateUser(u);
      }
    }).catch(() => {
      if (!disposed) setBootstrapError('เชื่อมต่อระบบไม่ได้ชั่วคราว กรุณาลองอีกครั้ง');
    });
    return () => { disposed = true; };
  }, [isAuthenticated, sessionRevision, bootstrapRetry]);

  useEffect(() => {
    const onAuthExpired = () => logout();
    window.addEventListener('wssale:auth-expired', onAuthExpired);
    return () => window.removeEventListener('wssale:auth-expired', onAuthExpired);
  }, [logout]);

  if (!isAuthenticated) return <LoginPage />;
  // isAuthenticated is already true here; the extra conjunct blocked narrowing of `user`
  if (!user) {
    return (
      <div className="h-screen w-screen flex items-center justify-center bg-[#F1EFE8]">
        {bootstrapError ? <button onClick={() => setBootstrapRetry(v => v + 1)}>{bootstrapError} · ลองใหม่</button>
          : <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-[#0C447C]" />}
      </div>
    );
  }

  // บัญชีที่ยังใช้รหัสตั้งต้นต้องเปลี่ยนก่อน จึงเข้าหน้าอื่นของแอปไม่ได้เลย
  // (เซิร์ฟเวอร์ส่งธงนี้มาเฉพาะเมื่อเปิด ENFORCE_PASSWORD_CHANGE — บนเครื่องนักพัฒนาจะไม่ขึ้น)
  if (user.mustChangePassword) return <ForcePasswordChange />;

  return <AppShell key={`${user.id}:${user.actorId || user.id}`} user={user}
    logout={async () => { if (await confirmLeaveEditors()) logout(); }} />;
}

function AppShell({ user, logout }: { user: NonNullable<ReturnType<typeof useAuthStore.getState>['user']>; logout: () => void }) {
  const orgBranch=useOrgScopeStore(s=>s.branch);
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(true);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({
    'ภาพรวม': true,
    'งานขาย & โปรโมชัน': true,
    'คลัง / ขนส่ง / ชั่ง': true,
    'บัญชี & ตรวจสอบ': true,
    'ข้อมูลหลัก & ราคา': true,
    'ผู้ดูแลระบบ & ตั้งค่า': true,
  });
  const [isMobileDrawerOpen, setIsMobileDrawerOpen] = useState(false);
  const [showUnlockReview, setShowUnlockReview] = useState(false);
  const [showAccessAs, setShowAccessAs] = useState(false);
  const [accessAsUsers, setAccessAsUsers] = useState<AdminUser[]>([]);
  const [accessAsLoading, setAccessAsLoading] = useState(false);
  const [accessAsSearch, setAccessAsSearch] = useState('');
  const activePortal = useAppStore(s => s.activePortal);
  const navigate = useAppStore(s => s.navigate);
  const companyInfo = useCompanyStore(s => s.companyInfo);
  const fetchCompanyInfo = useCompanyStore(s => s.fetchCompanyInfo);

  useEffect(() => {
    fetchCompanyInfo();
  }, [fetchCompanyInfo]);
  const setUnlockRequests = useErpStore(s => s.setUnlockRequests);
  const setPendingGiveaways = useErpStore(s => s.setPendingGiveaways);
  const [approvalTotal, setApprovalTotal] = useState(0);
  const [weeklyAlert, setWeeklyAlert] = useState<WeeklyIncidentAlertStatus | null>(null);
  const [myActionItems, setMyActionItems] = useState<MyIncidentActionItem[]>([]);
  const [bellPickupDates, setBellPickupDates] = useState<Record<number, string>>({});
  const [savingBellTripId, setSavingBellTripId] = useState<number | null>(null);
  const [showIncidentBell, setShowIncidentBell] = useState(false);
  const pendingApprovals = approvalTotal;
  const role = user?.role;
  const actorRole = user?.actorRole || role;
  const canSeeIncidentBell = hasAnyRole(user, ['ADMIN', 'MANAGER', 'ACCOUNTING', 'COUNTER_SALES', 'C_LEVEL']);
  const canSeeMyActionItems = hasAnyRole(user, ['SALES', 'COUNTER_SALES', 'MANAGER', 'ADMIN', 'C_LEVEL']);
  const canApproveStrict = isManagerOrAbove(user);
  const canReviewUnlocks = hasAnyRole(user, ['APPROVER', 'ADMIN', 'MANAGER', 'ACCOUNTING', 'C_LEVEL']);
  // Strict RBAC (Migration 322): giveaways, price, trip, credit queues are MANAGER / C_LEVEL / ADMIN only
  const canApproveGiveaways = canApproveStrict;
  const canViewEditApprovals = hasAnyRole(user, ['SALES', 'COUNTER_SALES', 'WAREHOUSE', 'WEIGHBRIDGE', 'APPROVER', 'ACCOUNTING', 'MANAGER', 'C_LEVEL', 'ADMIN']);
  const canApprovePriceAndTrip = canApproveStrict;
  const canApproveNativeCredit = canApproveStrict && canDo(user, 'credit.approve-native');
  const canViewPendingRebatePricing = canApproveStrict && canDo(user, 'rebate.approve-over-limit') && canViewRebateAmounts(user);
  const operationalNativeV3 = hasFeature(user, 'native-documents-v3');
  const canOpenApprovalCenter = canReviewUnlocks || canApproveGiveaways || canViewEditApprovals || canApproveNativeCredit || canViewPendingRebatePricing;
  const canUseAccessAs = Boolean(actorRole && ACCESS_AS_ROLES.includes(actorRole));

  useEffect(() => {
    const activeGroup = NAV_GROUPS.find(g => g.items.some(n => n.key === activePortal));
    if (activeGroup && !expandedGroups[activeGroup.groupLabel]) {
      setExpandedGroups(prev => ({ ...prev, [activeGroup.groupLabel]: true }));
    }
  }, [activePortal, expandedGroups]);

  const refreshApprovalCounts = useCallback(async () => {
    if (!canOpenApprovalCenter) {
      setUnlockRequests([]);
      setPendingGiveaways([]);
      setApprovalTotal(0);
      return;
    }
    try {
      // Single lightweight silent endpoint (eliminates 7-API broadcast storm & GlobalLoader flash)
      const counts = await fetchApprovalCounts();
      setApprovalTotal(Number(counts?.total || 0));
      return;
    } catch (err) {
      // Graceful fallback ONLY if backend does not yet expose GET /api/approvals/counts (HTTP 404)
      const status = (err as { status?: number })?.status;
      if (status !== 404) {
        console.error('Fetch approval counts failed', err);
        return;
      }
    }
    try {
      const [unlocks, giveaways, editReqs, priceReqs, tripReqs, creditReqs, rebatePriceReqs] = await Promise.allSettled([
        canReviewUnlocks ? listUnlockRequests('PENDING', true) : Promise.resolve([]),
        canApproveGiveaways ? listPendingGiveaways(true) : Promise.resolve([]),
        canViewEditApprovals ? fetchEditRequests({ status: 'PENDING' }) : Promise.resolve({ data: [] }),
        canApprovePriceAndTrip ? fetchPriceApprovals({ status: 'PENDING' }) : Promise.resolve({ data: [] }),
        canApprovePriceAndTrip ? fetchTripApprovals({ status: 'PENDING' }) : Promise.resolve({ data: [] }),
        canApproveNativeCredit ? fetchNativeCreditRequests(operationalNativeV3, true) : Promise.resolve([]),
        canViewPendingRebatePricing ? fetchPendingRebateBookingPricing() : Promise.resolve({ enabled: false, data: [] }),
      ]);
      const uList = unlocks.status === 'fulfilled' ? unlocks.value : [];
      const gList = giveaways.status === 'fulfilled' ? giveaways.value : [];
      setUnlockRequests(uList);
      setPendingGiveaways(gList);
      const eCnt = editReqs.status === 'fulfilled' ? (editReqs.value.data?.length || 0) : 0;
      const pCnt = priceReqs.status === 'fulfilled' ? (priceReqs.value.data?.length || 0) : 0;
      const tCnt = tripReqs.status === 'fulfilled' ? (tripReqs.value.data?.length || 0) : 0;
      const rbCnt = rebatePriceReqs.status === 'fulfilled' ? (rebatePriceReqs.value.data?.length || 0) : 0;
      const cCnt = creditReqs.status === 'fulfilled' ? creditReqs.value.length : 0;
      setApprovalTotal(uList.length + gList.length + eCnt + pCnt + tCnt + rbCnt + cCnt);
    } catch (e) { console.error('Fetch approvals failed', e); }
  }, [canOpenApprovalCenter, canReviewUnlocks, canApproveGiveaways, canViewEditApprovals, canApprovePriceAndTrip, canApproveNativeCredit, canViewPendingRebatePricing, operationalNativeV3, setUnlockRequests, setPendingGiveaways]);

  useEffect(() => {
    void refreshApprovalCounts();
  }, [refreshApprovalCounts, orgBranch]);

  const refreshWeeklyAlert = useCallback(async () => {
    if (!canSeeIncidentBell) { setWeeklyAlert(null); return; }
    try {
      const st = await fetchWeeklyIncidentAlert();
      setWeeklyAlert(st);
    } catch { /* silent fail */ }
  }, [canSeeIncidentBell]);

  const refreshMyActionItems = useCallback(async () => {
    if (!canSeeMyActionItems) { setMyActionItems([]); return; }
    try {
      const res = await fetchMyIncidentActionItems();
      setMyActionItems(Array.isArray(res?.items) ? res.items : []);
    } catch { /* silent fail */ }
  }, [canSeeMyActionItems]);

  useEffect(() => {
    void refreshWeeklyAlert();
  }, [refreshWeeklyAlert, orgBranch]);

  useEffect(() => {
    void refreshMyActionItems();
  }, [refreshMyActionItems, orgBranch]);

  useSocketEvents(
    ['incident_weekly_alert', 'incident_updated'],
    refreshWeeklyAlert,
    { minJitterMs: 1000, maxJitterMs: 3000 },
  );

  useSocketEvents(
    ['incident_updated', 'trip_updated'],
    refreshMyActionItems,
    { minJitterMs: 1000, maxJitterMs: 3000 },
  );

  const handleSaveBellPickupDate = async (item: MyIncidentActionItem) => {
    const selectedDate = (bellPickupDates[item.tripId] || '').slice(0, 10);
    if (!selectedDate) {
      await appAlert(`กรุณาเลือกวันนัดรับสินค้าสำหรับเที่ยว ${item.tripCode || `#${item.tripId}`}`, 'warning');
      return;
    }
    setSavingBellTripId(item.tripId);
    try {
      const res = await setTripPickupDate(item.tripId, selectedDate);
      setBellPickupDates(prev => {
        const next = { ...prev };
        delete next[item.tripId];
        return next;
      });
      await Promise.all([refreshWeeklyAlert(), refreshMyActionItems()]);
      const suffix = res.resolvedIncidentCount > 0 ? ` (ปิดแจ้งเตือน ${res.resolvedIncidentCount} รายการ)` : '';
      await appAlert(`กำหนดวันนัดรับเรียบร้อย — ปิดแจ้งเตือนทันก่อนเข้าชั่งแล้ว${suffix}`, 'success');
    } catch (e) {
      await appAlert((e as Error).message || 'บันทึกวันนัดรับสินค้าไม่สำเร็จ', 'error');
    } finally {
      setSavingBellTripId(null);
    }
  };

  useSocketEvents(
    ['so_updated', 'edit_request', 'price_approval', 'trip_multi_cust_approval'],
    refreshApprovalCounts,
    { minJitterMs: 1500, maxJitterMs: 4000 },
  );

  useEffect(() => {
    if (activePortal === 'edit-requests') {
      setShowUnlockReview(true);
      navigate('dashboard');
    } else if (activePortal === 'policy') {
      navigate('app-settings');
    }
  }, [activePortal, navigate]);

  useEffect(() => {
    if (!showAccessAs || !canUseAccessAs) return;
    setAccessAsLoading(true);
    listAccessAsCandidates()
      .then(setAccessAsUsers)
      .catch(e => console.error('Access As users failed', e))
      .finally(() => setAccessAsLoading(false));
  }, [showAccessAs, canUseAccessAs]);

  const filteredAccessAsUsers = accessAsUsers.filter(u => {
    const term = accessAsSearch.trim().toLowerCase();
    if (!term) return true;
    return [u.DisplayName, u.Username, u.Role, u.EmpCode, u.EmpName]
      .filter(Boolean)
      .some(v => String(v).toLowerCase().includes(term));
  });

  const switchAccessAs = async (targetId: number) => {
    if (!(await confirmLeaveEditors())) return;
    setAccessAsLoading(true);
    try {
      const session = await startAccessAs(targetId);
      useAuthStore.getState().login(session.accessToken ?? null, session.user, session.sessionExpiresAt);
      setShowAccessAs(false);
      setAccessAsSearch('');
    } catch (e) {
      await appAlert((e as Error).message || 'Access As failed', 'error');
    } finally {
      setAccessAsLoading(false);
    }
  };

  const stopAccessAsSession = async () => {
    if (!(await confirmLeaveEditors())) return;
    setAccessAsLoading(true);
    try {
      const session = await stopAccessAs();
      useAuthStore.getState().login(session.accessToken ?? null, session.user, session.sessionExpiresAt);
      setShowAccessAs(false);
      setAccessAsSearch('');
    } catch (e) {
      await appAlert((e as Error).message || 'Stop Access As failed', 'error');
    } finally {
      setAccessAsLoading(false);
    }
  };

  // R12 item 3: the backend role-capability map decides; static roles are the fallback for an old stored session
  const capMenus = user?.capabilities?.menus;
  const capActions = user?.capabilities?.actions;
  const hasMasterGeneral = capActions ? capActions.includes('master.manage') : ['C_LEVEL', 'ADMIN'].includes(role || '');
  const canAccessCost = capActions
    ? (capActions.includes('cost.view') || capActions.includes('cost.manage'))
    : role === 'ADMIN';
  const hasPricingOrCost = capActions
    ? ['pricing.view', 'pricing.manage', 'cost.view', 'cost.manage'].some(a => capActions.includes(a))
    : ['C_LEVEL', 'ADMIN', 'MANAGER', 'ACCOUNTING'].includes(role || '');
  const canAccessReports = capMenus
    ? capMenus.includes('reports')
    : ['C_LEVEL', 'ADMIN', 'ACCOUNTING', 'APPROVER', 'MANAGER', 'SALES'].includes(role || '');
  const hasSettingsManage = capActions ? capActions.includes('settings.manage') : role === 'ADMIN';
  const hasReportsManage = capActions ? capActions.includes('reports.manage') : ['ACCOUNTING', 'MANAGER', 'C_LEVEL', 'ADMIN'].includes(role || '');
  const hasPolicyManage = capActions ? capActions.includes('policy.manage') : ['MANAGER', 'C_LEVEL', 'ADMIN'].includes(role || '');
  const ticketMenus=ticketMenuAccess(capMenus,role);
  const getVisibleItems = (items: NavItem[]) =>
    items.filter(n => {
      if (n.key === 'control-ticket') return ticketMenus.control || ticketMenus.hierarchy;
      if (n.key === 'app-settings' && (user?.isImpersonating || (!hasSettingsManage && !hasReportsManage && !hasPolicyManage))) return false;
      return capMenus ? capMenus.includes(n.key) : (!n.roles || (role && n.roles.includes(role)));
    });
  const displayNavLabel = (n: NavItem) => {
    if (n.key === 'master') {
      if (!hasMasterGeneral && hasPricingOrCost) {
        return canAccessCost
          ? { label: 'ต้นทุน & ราคาขาย', sub: 'Pricelist · Costlist · WinSpeed' }
          : { label: 'ราคาขาย (Pricelist)', sub: 'Pricelist · WinSpeed' };
      }
      if (!canAccessCost) {
        return { label: n.label, sub: 'สินค้า · ลูกค้า · ราคาขาย (Pricelist)' };
      }
    }
    if (n.key === 'app-settings' && !hasSettingsManage && hasReportsManage) {
      return { label: 'แม่แบบรายงาน', sub: 'หัวกระดาษ · เทมเพลตเอกสาร' };
    }
    // ADMIN still sees a menu switched off in App Settings, marked so it is not mistaken for a live one
    if (user?.capabilities?.disabledMenus?.includes(n.key)) return { label: n.label, sub: 'ปิดอยู่สำหรับผู้ใช้อื่น' };
    return { label: n.label, sub: n.sub };
  };
  const current = ALL_NAV.find(n => n.key === (activePortal==='voucher'?'control-ticket':activePortal==='rebate-plan'?'budget-plan':activePortal));
  const currentText = current ? displayNavLabel(current) : null;
  const portalLabel = currentText ? `${currentText.label} — ${currentText.sub}` : '';
  const toggleGroup = (groupLabel: string) => {
    setExpandedGroups(prev => ({ ...prev, [groupLabel]: !prev[groupLabel] }));
  };
  const navBtnClass = (active: boolean, collapsed: boolean) =>
    `relative w-full flex items-center gap-3 rounded-lg px-2.5 py-2.5 text-sm transition-all ${
      active ? 'bg-accent text-accent-foreground shadow-sm' : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground'
    } ${collapsed ? 'justify-center' : ''}`;
  const isGroupActive = (group: NavGroup) => group.items.some(n => n.key === activePortal);

  return (
    <div className="flex h-screen w-full bg-background text-foreground overflow-hidden">
      <aside className={`hidden shrink-0 flex-col border-r border-border bg-sidebar md:flex transition-all duration-300 ${isSidebarCollapsed ? 'w-16' : 'w-60'}`}>
        <div className={`flex h-14 items-center border-b border-border transition-all ${isSidebarCollapsed ? 'justify-center' : 'gap-2.5 px-5'}`}>
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg overflow-hidden">
            <img src="/wf-logo.png" alt="WorldFert" className="h-7 w-auto object-contain" />
          </div>
          {!isSidebarCollapsed && (
            <div className="flex flex-col leading-tight animate-in fade-in duration-300">
              <span className="text-sm font-semibold flex items-center gap-1.5">
                WF-SaleApp
                <span className="text-[9px] bg-blue-100 text-blue-800 px-1 rounded font-bold">v{packageJson.version}</span>
              </span>
              <span className="text-[11px] text-muted-foreground">{companyInfo.compNameEng || 'WORLD FERT CO., LTD.'}</span>
            </div>
          )}
        </div>

        <nav className="flex-1 p-2 overflow-y-auto custom-scrollbar">
          {NAV_GROUPS.map((group, gi) => {
            const visibleItems = getVisibleItems(group.items);
            if (visibleItems.length === 0) return null;
            const isExpanded = expandedGroups[group.groupLabel] ?? false;
            const groupActive = isGroupActive(group);
            return (
              <div key={group.groupLabel}>
                {gi > 0 && <div className={`nav-group-divider ${isSidebarCollapsed ? 'mx-auto w-8 my-2' : ''}`} />}
                <button
                  onClick={() => toggleGroup(group.groupLabel)}
                  className={`w-full flex items-center cursor-pointer transition-colors ${
                    isSidebarCollapsed 
                      ? 'justify-center p-2 mb-1 rounded-lg hover:bg-accent/60 relative' 
                      : 'nav-group-label justify-between hover:text-foreground'
                  } ${groupActive && isSidebarCollapsed ? 'bg-accent/40' : ''} ${groupActive && !isSidebarCollapsed ? group.color : 'text-muted-foreground'}`}
                  title={`กลุ่ม${group.groupLabel}`}
                  aria-label={`หมวด ${group.groupLabel}`}
                >
                  {isSidebarCollapsed ? (
                    <>
                      {group.icon && <group.icon size={18} className={group.color} />}
                      <ChevronDown 
                        size={10} 
                        className={`absolute right-1 bottom-1 text-muted-foreground transition-transform duration-200 ${isExpanded ? '' : '-rotate-90'}`} 
                        />
                    </>
                  ) : (
                    <>
                      <div className={`flex items-center gap-2 ${group.color}`}>
                        {group.icon && <group.icon size={14} />}
                        <span>{group.groupLabel}</span>
                      </div>
                      <ChevronDown size={12} className={`transition-transform duration-200 ${isExpanded ? '' : '-rotate-90'}`} />
                    </>
                  )}
                </button>
                <div
                  className={`nav-group-items space-y-0.5 ${isExpanded ? 'expanded' : 'collapsed'}`}
                  style={isExpanded ? { maxHeight: `${visibleItems.length * 80}px` } : undefined}
                >
                  {visibleItems.map(n => {
                    const Icon = n.icon;
                    const navText = displayNavLabel(n);
                    return (
                      <button key={n.key} onClick={() => {
                        if (n.key === 'approvals') {
                          setShowUnlockReview(true);
                          return;
                        }
                        navigate(n.key as PortalKey);
                      }}
                        title={navText.label} className={navBtnClass(activePortal === n.key, isSidebarCollapsed)}>
                        <Icon className={`shrink-0 ${isSidebarCollapsed ? 'h-5 w-5' : 'h-4 w-4'} ${activePortal === n.key ? '' : (group.color || '')}`} />
                        {!isSidebarCollapsed && (
                          <div className="flex flex-col text-left animate-in fade-in slide-in-from-left-2 duration-300">
                            <span className="font-medium">{navText.label}</span>
                            <span className="text-[11px] text-muted-foreground">{navText.sub}</span>
                          </div>
                        )}
                        {n.badge && pendingApprovals > 0 && (
                          <span className={`absolute bg-amber-500 rounded-full flex items-center justify-center text-[9px] font-bold text-white ${
                            isSidebarCollapsed ? 'top-1.5 right-1.5 h-3.5 w-3.5' : 'top-3 right-3 h-4 w-4'}`}>
                            {pendingApprovals}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </nav>

        <div className="p-2 border-t border-border space-y-1">
          {!isSidebarCollapsed && user && (
            <div className="px-3 py-2 mx-1 mb-2 bg-gray-50 border border-gray-100 rounded-lg flex flex-col">
              <span className="text-xs font-bold text-gray-800">{user.displayName}</span>
              <span className="text-[10px] font-semibold text-[#0C447C] mt-0.5">Role: {user.role}</span>
              {user.isImpersonating && (
                <span className="text-[10px] text-amber-700 mt-0.5">By: {user.actorDisplayName}</span>
              )}
            </div>
          )}
          <button onClick={logout} title="ออกจากระบบ"
            className={`w-full flex items-center gap-2 rounded-lg px-2.5 py-2 text-xs text-muted-foreground hover:bg-red-50 hover:text-red-600 transition-colors ${isSidebarCollapsed ? 'justify-center' : ''}`}>
            <LogOut className="h-4 w-4 shrink-0" />
            {!isSidebarCollapsed && <span>ออกจากระบบ</span>}
          </button>
          <button onClick={() => setIsSidebarCollapsed(!isSidebarCollapsed)}
            className="w-full flex h-8 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground transition-colors">
            {isSidebarCollapsed ? <ChevronRight className="h-4 w-4" /> : <ChevronLeft className="h-4 w-4" />}
          </button>
        </div>
      </aside>

      <div className="flex flex-1 flex-col pb-16 md:pb-0 min-w-0">
        <header className="glass-header sticky top-0 z-30 flex h-14 items-center justify-between border-b border-border px-4 md:px-6">
          <div className="flex items-center gap-2.5 md:hidden">
            <img src="/wf-logo.png" alt="WF" className="h-6 w-auto object-contain" />
            <span className="text-sm font-semibold">WF-SaleApp</span>
          </div>
          <div className="hidden text-sm text-muted-foreground md:block">{portalLabel}</div>
          <div className="flex items-center gap-3">
            <DatabaseSwitcher />
            <OrganizationScopeSelector />
            <div className="relative">
              {(() => {
                const canOpenBellPopover = canSeeIncidentBell || myActionItems.length > 0;
                const hasTier1Badge = canSeeIncidentBell && weeklyAlert && (
                  weeklyAlert.triggered || weeklyAlert.totalHighOpenCount > 0 || weeklyAlert.totalOpenCount > 0
                );
                const tier1BadgeCount = weeklyAlert
                  ? (weeklyAlert.triggered
                    ? weeklyAlert.weeklyNetCount
                    : (weeklyAlert.totalHighOpenCount > 0 ? weeklyAlert.totalHighOpenCount : weeklyAlert.totalOpenCount))
                  : 0;
                return (
                  <>
                    <button
                      className="relative rounded-lg p-2 text-muted-foreground hover:bg-accent transition-colors"
                      onClick={() => {
                        if (canOpenBellPopover) setShowIncidentBell(v => !v);
                        else navigate('store');
                      }}
                      title={canOpenBellPopover ? 'แจ้งเตือนเหตุการณ์ผิดกฎ / กำหนดวันนัดรับ' : 'แจ้งเตือน'}
                    >
                      <Bell className="h-5 w-5" />
                      {hasTier1Badge ? (
                        <span className={`absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[9px] font-bold text-white ${
                          weeklyAlert?.triggered ? 'bg-destructive' : 'bg-amber-600'
                        }`}>
                          {tier1BadgeCount}
                        </span>
                      ) : myActionItems.length > 0 ? (
                        <span className="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-500 px-1 text-[9px] font-bold text-white">
                          {myActionItems.length}
                        </span>
                      ) : null}
                    </button>
                    {canOpenBellPopover && showIncidentBell && (
                      <div className="absolute right-0 mt-2 w-80 sm:w-96 max-h-[80vh] overflow-y-auto rounded-2xl border border-gray-200 bg-white shadow-xl z-50 p-4 space-y-3 text-xs">
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <div className="font-black text-gray-900 text-sm">
                              {canSeeIncidentBell ? 'รอตรวจรับรองโดยคน (Tier 1)' : 'แจ้งเตือนกำหนดวันนัดรับ'}
                            </div>
                            {canSeeIncidentBell && (
                              <div className="text-[11px] text-gray-500">
                                {weeklyAlert ? `สัปดาห์ ${weeklyAlert.weekKey} (เริ่ม ${weeklyAlert.weekStartBkkDate})` : 'กำลังโหลด...'}
                              </div>
                            )}
                          </div>
                          <button
                            type="button"
                            onClick={() => setShowIncidentBell(false)}
                            className="text-gray-400 hover:text-gray-700 font-bold px-1"
                            aria-label="ปิด"
                          >✕</button>
                        </div>

                        {canSeeIncidentBell && weeklyAlert && (
                          <div className="space-y-2.5">
                            <div className={`rounded-xl p-2.5 border ${
                              weeklyAlert.triggered
                                ? 'bg-rose-50 border-rose-200 text-rose-900'
                                : 'bg-green-50 border-green-200 text-green-900'
                            }`}>
                              {weeklyAlert.triggered ? (
                                <div className="font-bold">⚠️ เกินเกณฑ์รายสัปดาห์: {weeklyAlert.weeklyNetCount} / {weeklyAlert.threshold} เคส</div>
                              ) : (
                                <div className="font-bold">✓ อยู่ในเกณฑ์ปกติ: {weeklyAlert.weeklyNetCount} / {weeklyAlert.threshold} เคส</div>
                              )}
                              <div className="text-[11px] mt-0.5 opacity-90">
                                รอตรวจสัปดาห์นี้ {weeklyAlert.weeklyOpenCount} เคส · HIGH {weeklyAlert.weeklyHighCount} เคส
                              </div>
                            </div>
                            <div className="flex items-center justify-between rounded-lg bg-slate-50 border border-slate-200 px-3 py-2">
                              <span className="text-gray-600">ค้างสะสมทั้งระบบ</span>
                              <span className="font-bold text-gray-900 tabular-nums">
                                {weeklyAlert.totalOpenCount} เคส
                                {weeklyAlert.totalHighOpenCount > 0 && (
                                  <span className="ml-1.5 text-rose-700">(HIGH {weeklyAlert.totalHighOpenCount})</span>
                                )}
                              </span>
                            </div>
                            <div className="rounded-lg bg-slate-50/70 border border-slate-100 px-2.5 py-1.5 text-[11px] text-slate-600 text-center tabular-nums">
                              ตรวจอัตโนมัติ {weeklyAlert.autoVerifiedWeeklyCount ?? 0} · แก้นัดรับทัน {weeklyAlert.resolvedBeforeWeighWeeklyCount ?? 0} · สถิติ {weeklyAlert.statOnlyWeeklyCount ?? 0}
                            </div>
                            {weeklyAlert.topTypes.length > 0 && (
                              <div className="space-y-1">
                                <div className="font-bold text-gray-600 text-[11px]">Top 3 สัปดาห์นี้</div>
                                {weeklyAlert.topTypes.map(t => (
                                  <div key={t.type} className="flex items-center justify-between gap-2 text-[11px]">
                                    <span className="truncate text-gray-700" title={t.label}>{t.label}</span>
                                    <span className="shrink-0 font-bold text-[#0C447C] tabular-nums">{t.count} (ค้าง {t.openCount})</span>
                                  </div>
                                ))}
                              </div>
                            )}
                            <div className="grid grid-cols-2 gap-2 pt-1">
                              <button
                                type="button"
                                onClick={() => { setShowIncidentBell(false); navigate('incidents'); }}
                                className="px-2.5 py-2 rounded-lg bg-[#0C447C] hover:bg-[#093561] text-white font-bold text-[11px]"
                              >
                                หน้าเหตุการณ์ผิดกฎ
                              </button>
                              <button
                                type="button"
                                onClick={() => { setShowIncidentBell(false); navigate('reports', { reportKey: 'rule-incidents' }); }}
                                className="px-2.5 py-2 rounded-lg border border-[#0C447C] text-[#0C447C] hover:bg-blue-50 font-bold text-[11px]"
                              >
                                รายงานผู้บริหาร
                              </button>
                            </div>
                          </div>
                        )}

                        {myActionItems.length > 0 && (
                          <div className={`space-y-2 ${canSeeIncidentBell && weeklyAlert ? 'pt-3 border-t border-gray-200' : ''}`}>
                            <div className="font-black text-amber-900 text-xs flex items-center gap-1.5">
                              <AlertTriangle size={13} className="text-amber-600 shrink-0" />
                              ต้องกำหนดวันนัดรับสินค้า ({myActionItems.length} เที่ยว)
                            </div>
                            <div className="space-y-2">
                              {myActionItems.slice(0, 5).map(item => (
                                <div key={item.tripId} className="rounded-xl border border-amber-200 bg-amber-50/70 p-2.5 space-y-1.5">
                                  <div className="flex items-center justify-between gap-2 text-[11px]">
                                    <span className="font-mono font-black text-[#0C447C]">{item.tripCode || `#${item.tripId}`}</span>
                                    <span className="text-gray-600 truncate">{item.truckPlate || 'ไม่ระบุทะเบียน'}</span>
                                  </div>
                                  {item.docuNos?.length > 0 && (
                                    <div className="text-[10px] text-gray-600 truncate" title={item.docuNos.join(', ')}>
                                      {item.docuNos.slice(0, 3).join(', ')}{item.docuNos.length > 3 ? ` +${item.docuNos.length - 3}` : ''}
                                    </div>
                                  )}
                                  <div className="flex items-center gap-1.5">
                                    <div className="flex-1 min-w-0">
                                      <ThaiDatePicker
                                        value={bellPickupDates[item.tripId] || ''}
                                        onChange={val => setBellPickupDates(prev => ({ ...prev, [item.tripId]: val }))}
                                        min={bangkokDate()}
                                        placeholder="เลือกวันนัดรับ"
                                        disabled={savingBellTripId === item.tripId}
                                        ariaLabel={`วันนัดรับสินค้าเที่ยว ${item.tripCode}`}
                                        className="h-7 w-full rounded-lg border border-amber-300 bg-white px-2 text-[11px] font-bold text-gray-800"
                                      />
                                    </div>
                                    <button
                                      type="button"
                                      disabled={savingBellTripId === item.tripId || !bellPickupDates[item.tripId]}
                                      onClick={() => { void handleSaveBellPickupDate(item); }}
                                      className="h-7 px-2.5 rounded-lg bg-[#0C447C] hover:bg-[#093561] text-white text-[11px] font-bold disabled:opacity-50 shrink-0"
                                    >
                                      {savingBellTripId === item.tripId ? '...' : 'บันทึก'}
                                    </button>
                                  </div>
                                </div>
                              ))}
                              {myActionItems.length > 5 && (
                                <button
                                  type="button"
                                  onClick={() => { setShowIncidentBell(false); navigate('sales'); }}
                                  className="w-full py-1.5 rounded-lg border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-900 font-bold text-[11px]"
                                >
                                  + อีก {myActionItems.length - 5} เที่ยว (ดูในหน้าขาย)
                                </button>
                              )}
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </>
                );
              })()}
            </div>
            {canOpenApprovalCenter && (
              <button className="relative rounded-lg p-2 text-muted-foreground hover:bg-amber-50 hover:text-amber-700 transition-colors" onClick={() => setShowUnlockReview(true)} title="ศูนย์รวมการอนุมัติ (Approval Center)">
                <Unlock className="h-5 w-5" />
                {pendingApprovals > 0 && (
                  <span className="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-destructive px-1 text-[9px] font-bold text-white">
                    {pendingApprovals}
                  </span>
                )}
              </button>
            )}
            {canUseAccessAs && (
              <div className="relative">
                <button
                  className={`relative rounded-lg p-2 transition-colors ${
                    user?.isImpersonating
                      ? 'bg-amber-50 text-amber-700 hover:bg-amber-100'
                      : 'text-muted-foreground hover:bg-accent hover:text-foreground'
                  }`}
                  onClick={() => setShowAccessAs(v => !v)}
                  title="Access As"
                >
                  <Users className="h-5 w-5" />
                  {user?.isImpersonating && (
                    <span className="absolute -top-0.5 -right-0.5 h-2.5 w-2.5 rounded-full bg-amber-500 ring-2 ring-white" />
                  )}
                </button>
                {showAccessAs && (
                  <div className="absolute right-0 mt-2 w-80 rounded-xl border border-border bg-white p-3 shadow-xl z-50">
                    <div className="mb-2 flex items-start justify-between gap-2">
                      <div>
                        <div className="text-sm font-bold text-gray-900">Access As</div>
                        <div className="text-[11px] text-muted-foreground">
                          ตัวจริง: {user?.actorDisplayName || user?.displayName} ({actorRole})
                        </div>
                      </div>
                      <button className="text-xs text-muted-foreground hover:text-foreground" onClick={() => setShowAccessAs(false)}>ปิด</button>
                    </div>

                    {user?.isImpersonating && (
                      <div className="mb-3 rounded-lg border border-amber-200 bg-amber-50 p-2">
                        <div className="text-xs font-semibold text-amber-900">กำลังทำงานแทน {user.displayName}</div>
                        <button
                          onClick={stopAccessAsSession}
                          disabled={accessAsLoading}
                          className="mt-2 w-full rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-700 disabled:opacity-50"
                        >
                          กลับเป็น {user.actorDisplayName || 'ตัวจริง'}
                        </button>
                      </div>
                    )}

                    <input
                      value={accessAsSearch}
                      onChange={e => setAccessAsSearch(e.target.value)}
                      placeholder="ค้นหาชื่อ / username / role"
                      className="mb-2 w-full rounded-lg border border-border px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-[#0C447C]/20"
                    />

                    <div className="max-h-72 overflow-y-auto custom-scrollbar space-y-1">
                      {accessAsLoading ? (
                        <div className="py-5 text-center text-xs text-muted-foreground">กำลังโหลด...</div>
                      ) : filteredAccessAsUsers.length === 0 ? (
                        <div className="py-5 text-center text-xs text-muted-foreground">ไม่มีผู้ใช้ที่สามารถ Access As ได้</div>
                      ) : filteredAccessAsUsers.map(u => (
                        <button
                          key={u.Id}
                          onClick={() => switchAccessAs(u.Id)}
                          className="w-full rounded-lg px-3 py-2 text-left hover:bg-accent transition-colors"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-sm font-semibold text-gray-900">{u.DisplayName}</span>
                            <span className="rounded bg-gray-100 px-2 py-0.5 text-[10px] font-bold text-gray-600">{u.Role}</span>
                          </div>
                          <div className="mt-0.5 text-[11px] text-muted-foreground">
                            {u.Username}{u.EmpName ? ` · ${u.EmpName}` : ''}
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
            <div className="hidden items-center gap-2 sm:flex">
              <div className="h-8 w-8 rounded-full flex items-center justify-center text-white text-xs font-bold shadow-sm" style={{ background: '#0C447C' }}>
                {user?.displayName?.charAt(0) ?? '?'}
              </div>
              <div className="text-xs leading-tight">
                <div className="font-medium">{user?.displayName}</div>
                <div className="text-muted-foreground">
                  {user?.isImpersonating ? `Access as ${user.role}` : user?.role}
                </div>
              </div>
            </div>
          </div>
        </header>

        {/* Main Content */}
        <main key={orgBranch} className="flex-1 overflow-hidden min-w-0 max-w-full flex flex-col">
          {/* แถบเตือนรหัสผ่านถูกถอดออก — ผู้ใช้ที่ต้องเปลี่ยนรหัสไม่ได้เข้ามาถึงหน้านี้แล้ว
              เพราะถูกพาไปหน้าบังคับเปลี่ยนรหัส (components/auth/ForcePasswordChange.tsx) ตั้งแต่ล็อกอิน */}
          <Suspense fallback={<PageFallback />}>
            {activePortal === 'sales' ? (
              <SalesPortal />
            ) : (
              <div className="h-full w-full overflow-auto custom-scrollbar">
                {activePortal === 'dashboard'  && <DashboardPage />}
                {activePortal === 'trip-board' && <StorePortal initialTab="SCHEDULED" />}
                {activePortal === 'quotation'  && <QuotationPage />}
                {activePortal === 'store'      && <StorePortal />}
                {activePortal === 'papertrail' && <PaperTrailPage />}
                {activePortal === 'rebate'     && <RebatePage />}
                {(activePortal === 'control-ticket'||activePortal==='voucher') && (ticketMenus.control||ticketMenus.hierarchy) && <ControlTicketPage key={activePortal} warningsOnly={!ticketMenus.control} allowHierarchy={ticketMenus.hierarchy} initialHierarchy={activePortal==='voucher'}/>}
                {activePortal === 'reports'    && canAccessReports && <ReportsPage />}
                {activePortal === 'scale-reports' && <StorePortal initialTab="WEIGHING" />}
                {/* ปิดไว้ 03/09/2569 — IncentiveReport */}
                {(activePortal === 'budget-plan'||activePortal==='rebate-plan') && (capMenus?capMenus.includes('budget-plan'):['SALES','COUNTER_SALES','ACCOUNTING','MANAGER','C_LEVEL','ADMIN'].includes(role||'')) && <BudgetPlanPage />}
                {activePortal === 'accounting' && <AccountingPage />}
                {activePortal === 'recon'      && <ReconciliationPage />}
                {activePortal === 'incidents'  && <IncidentsPage />}

                {activePortal === 'stock'      && !!role && STOCK_ROLES.includes(role) && <OperationalStockPage />}
                {activePortal === 'ops'        && <OpsStatusPage />}
                {activePortal === 'giveaway'   && <GiveawayPage />}
                {activePortal === 'aging'      && <AgingPage />}
                {activePortal === 'profile'    && <ProfilePage />}
                {activePortal === 'app-settings' && (hasSettingsManage || hasReportsManage || hasPolicyManage) && !user?.isImpersonating && <AppSettingsPage />}
                {(activePortal === 'admin' || activePortal === 'roles' || activePortal === 'org' || activePortal === 'approvers') &&
                  (
                    user?.capabilities?.actions.includes('users.manage') ||
                    user?.capabilities?.actions.includes('roles.manage') ||
                    ['ADMIN', 'C_LEVEL', 'MANAGER', 'ACCOUNTING'].includes(role || '')
                  ) &&
                  !user?.isImpersonating && <UsersAccessConsole initialPortal={activePortal} />}
                {activePortal === 'beneficiaries' && ['ADMIN', 'MANAGER', 'C_LEVEL', 'ACCOUNTING'].includes(role || '') && <BeneficiaryAdminPage />}
                {activePortal === 'master'     && (capMenus ? capMenus.includes('master') : (hasMasterGeneral || hasPricingOrCost)) && <MasterDataPortal />}
              </div>
            )}
          </Suspense>
        </main>
      </div>

      {/* Mobile Bottom Tab Bar — 4 fixed + "More" */}
      <nav className="fixed bottom-0 left-0 right-0 z-40 flex border-t border-border bg-background safe-bottom md:hidden h-[60px] items-center px-1">
        {getVisibleItems(MOBILE_TABS).slice(0, 4).map(n => {
          const Icon = n.icon;
          const isSales = n.key === 'sales';
          const isActive = activePortal === n.key;
          
          if (isSales) {
            return (
              <div key={n.key} className="relative flex flex-1 justify-center">
                <button 
                  onClick={() => { navigate(n.key as PortalKey); setIsMobileDrawerOpen(false); }}
                  className="absolute -top-6 flex flex-col items-center justify-center w-14 h-14 rounded-full shadow-lg transition-transform active:scale-95"
                  style={{ background: '#0C447C', color: 'white' }}
                >
                  <Icon className="h-6 w-6 mb-0.5" />
                  <span className="text-[9px] font-bold leading-none">{n.label}</span>
                </button>
              </div>
            );
          }

          return (
            <button key={n.key} onClick={() => {
              if (n.key === 'approvals') {
                setShowUnlockReview(true);
                setIsMobileDrawerOpen(false);
                return;
              }
              navigate(n.key as PortalKey);
              setIsMobileDrawerOpen(false);
            }}
              className={`relative flex flex-1 flex-col items-center gap-0.5 py-2.5 text-[10px] font-medium transition-colors ${
                isActive ? 'text-foreground' : 'text-muted-foreground'}`}>
              <Icon className="h-5 w-5" />
              {n.label}
              {n.badge && pendingApprovals > 0 && (
                <span className="absolute top-1 right-1/4 flex h-4 min-w-4 items-center justify-center rounded-full bg-destructive px-1 text-[9px] font-bold text-white">
                  {pendingApprovals}
                </span>
              )}
            </button>
          );
        })}
        {/* "More" tab */}
        <button
          onClick={() => setIsMobileDrawerOpen(true)}
          className={`relative flex flex-1 flex-col items-center gap-0.5 py-2.5 text-[10px] font-medium transition-colors ${
            isMobileDrawerOpen || !getVisibleItems(MOBILE_TABS).slice(0, 4).some(t => t.key === activePortal) ? 'text-foreground' : 'text-muted-foreground'
          }`}
        >
          <Menu className="h-5 w-5" />
          เพิ่มเติม
        </button>
      </nav>

      {/* Mobile Navigation Drawer */}
      <MobileDrawer
        isOpen={isMobileDrawerOpen}
        onClose={() => setIsMobileDrawerOpen(false)}
        groups={NAV_GROUPS}
        activePortal={activePortal}
        userRole={role}
        capMenus={capMenus}
        pendingUnlocks={pendingApprovals}
        resolveLabel={displayNavLabel}
        onNavigate={(key) => {
          if (key === 'approvals') {
            setShowUnlockReview(true);
            return;
          }
          navigate(key as PortalKey);
        }}
      />

      {showUnlockReview && (
        <UnlockReviewModal
          onClose={() => setShowUnlockReview(false)}
          onDone={() => {
            void refreshApprovalCounts();
          }}
        />
      )}

      <GlobalLoader />
    </div>
  );
}

export default App;
