import { ShieldCheck } from 'lucide-react';
import { ApprovalPolicyPage } from '../policy/ApprovalPolicyPage';
import { useState } from 'react';
import { ResetRebateSetting } from './ResetRebateSetting';
import { useFeature } from '../../utils/capabilities';
import {
  Settings,
  RotateCcw,
  Tag,
  Truck,
  ClipboardList,
  FileSpreadsheet,
  Database,
  Calendar,
  ToggleLeft,
  History,
  KeyRound,
  SlidersHorizontal,
} from 'lucide-react';
import { SystemSettingsModal, type TabKey } from './SystemSettingsModal';
import { AdminReportTemplateModal } from './AdminReportTemplateModal';
import { AdminReportCatalogModal } from './AdminReportCatalogModal';
import { GlobalDataWindowSetting } from './GlobalDataWindowSetting';
import { SystemDatabaseSetting } from './SystemDatabaseSetting';
import { MenuSwitchesSetting } from './MenuSwitchesSetting';
import { ApiKeysManager } from './ApiKeysManager';
import { useAuthStore } from '../../store/auth-store';
import { canDo, hasFeature } from '../../utils/capabilities';
import { confirmLeaveEditors } from '../../utils/unsaved-changes';

export type SettingsTabKey = 'sales-credit' | 'ops-logistics' | 'budget' | 'reports' | 'system';
type SystemSubTabKey = 'data-window' | 'database' | 'menus' | 'api-keys' | 'history';

const TABS: { key: SettingsTabKey; name: string; Icon: any; reqAction: 'settings.manage' | 'reports.manage' }[] = [
  { key: 'sales-credit', name: 'ขาย · ราคา · เครดิต', Icon: Tag, reqAction: 'settings.manage' },
  { key: 'ops-logistics', name: 'คลัง · ขนส่ง · ตั๋วคุม', Icon: Truck, reqAction: 'settings.manage' },
  { key: 'budget', name: 'งบประมาณ (Budget Plan)', Icon: ClipboardList, reqAction: 'settings.manage' },
  { key: 'reports', name: 'รายงาน & แม่แบบเอกสาร', Icon: FileSpreadsheet, reqAction: 'reports.manage' },
  { key: 'system', name: 'ระบบ · ฐานข้อมูล · ประวัติ', Icon: Database, reqAction: 'settings.manage' },
];

const SYSTEM_SUB_TABS: { key: SystemSubTabKey; label: string; Icon: any }[] = [
  { key: 'data-window', label: 'วันเริ่มข้อมูล / Go-Live', Icon: Calendar },
  { key: 'database', label: 'ฐานข้อมูล & การเชื่อมต่อ', Icon: Database },
  { key: 'menus', label: 'เปิด/ปิดเมนูและรายงาน', Icon: ToggleLeft },
  { key: 'history', label: 'ประวัติ Version นโยบาย', Icon: History },
];

export function AppSettingsPage() {
  const authUser = useAuthStore(s => s.user);
  const canManageSettings = canDo(authUser, 'settings.manage');
  const canManageReports = canDo(authUser, 'reports.manage');
  const canManageApiKeys = canDo(authUser, 'api-keys.manage') && hasFeature(authUser, 'external-api-v1');
  const systemSubTabs = canManageApiKeys
    ? [
        ...SYSTEM_SUB_TABS.slice(0, 3),
        { key: 'api-keys' as SystemSubTabKey, label: 'API Keys ภายนอก', Icon: KeyRound },
        ...SYSTEM_SUB_TABS.slice(3),
      ]
    : SYSTEM_SUB_TABS;

  const [activeTab, setActiveTab] = useState<string>(() => (canManageSettings ? 'sales-credit' : 'reports'));
  const [systemSubTab, setSystemSubTab] = useState<SystemSubTabKey>('data-window');
  const [reportsSubTab, setReportsSubTab] = useState<'templates' | 'catalog-access'>('templates');
  const isAdmin = authUser?.role === 'ADMIN' || (Array.isArray(authUser?.roles) && authUser.roles.includes('ADMIN'));
  const [revision, setRevision] = useState<number | undefined>(undefined);

  const canManagePolicy = canDo(authUser, 'policy.manage');
  const allTabs: { key: string; name: string; Icon: any; reqAction: 'settings.manage' | 'reports.manage' | 'policy.manage' }[] = [
    ...TABS.slice(0, 3),
    { key: 'approval-policy', name: 'นโยบายการอนุมัติ', Icon: ShieldCheck, reqAction: 'policy.manage' },
    ...TABS.slice(3),
  ];
  const tabs = allTabs.filter(t =>
    t.reqAction === 'settings.manage'
      ? canManageSettings
      : t.reqAction === 'policy.manage'
        ? canManagePolicy
        : canManageReports
  );
  const shownTab = tabs.some(t => t.key === activeTab) ? activeTab : tabs[0]?.key || 'reports';

  const showPolicyModal =
    shownTab === 'sales-credit' ||
    shownTab === 'ops-logistics' ||
    shownTab === 'budget' ||
    (shownTab === 'system' && systemSubTab === 'history');

  const policyActiveTab: TabKey =
    shownTab === 'system' && systemSubTab === 'history'
      ? 'history'
      : shownTab === 'ops-logistics' || shownTab === 'budget' || shownTab === 'sales-credit'
        ? shownTab
        : 'sales-credit';

  const isReportOnlyMode = !canManageSettings && !canManagePolicy && canManageReports;
  const rebatePoolOn = useFeature()('rebate-pool-103');
  const [rebateResetOpen, setRebateResetOpen] = useState(false);
  const showRebateReset = rebatePoolOn && canManageSettings && rebateResetOpen;

  return (
    <div className="h-full flex flex-col bg-[#F1EFE8] overflow-hidden">
      {/* Top Header Bar */}
      <div className="px-4 py-3 sm:px-6 sm:py-4 border-b border-gray-200 bg-white shadow-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3 shrink-0">
        <div>
          <h1 className="text-xl sm:text-2xl font-black flex items-center gap-2 leading-tight" style={{ color: '#0C447C' }}>
            <Settings className="w-5 h-5 sm:w-6 sm:h-6 shrink-0" />{' '}
            {isReportOnlyMode ? 'แม่แบบ & หัวกระดาษรายงาน' : 'App Settings · ตั้งค่าแอปพลิเคชัน'}
          </h1>
          <p className="text-xs sm:text-sm text-gray-500 mt-1">
            {isReportOnlyMode
              ? 'จัดการหัวกระดาษ แม่แบบรายงาน และกำหนดค่าเอกสารตามสิทธิ์บัญชี / ผู้บริหาร'
              : 'รวมศูนย์นโยบายระบบเป็น 5 หมวดหลักตามสิทธิ์การใช้งาน พร้อมระบบ Versioning & Change Audit'}
          </p>
        </div>
        <div className="flex items-center gap-2.5">
          {canManageSettings && revision !== undefined && (
            <span className="text-xs font-mono font-bold px-2.5 py-1 bg-blue-50 text-[#0C447C] border border-blue-200 rounded-lg">
              Revision #{revision}
            </span>
          )}
        </div>
      </div>

      {/* Consolidated 5-Tab Navigation */}
      <nav
        role="tablist"
        aria-label="หัวข้อการตั้งค่า"
        className="bg-white border-b border-gray-200 px-4 sm:px-6 flex flex-wrap gap-2 sm:gap-5 shrink-0"
      >
        {tabs.map(({ key, name, Icon }) => (
          <button
            key={key}
            role="tab"
            aria-selected={!showRebateReset && shownTab === key}
            aria-controls={'tabpanel-' + key}
            id={'tab-' + key}
            onClick={async () => {
              if ((!showRebateReset && key === shownTab) || (await confirmLeaveEditors())) {
                setRebateResetOpen(false);
                setActiveTab(key);
              }
            }}
            className={`py-3 px-1 text-xs sm:text-sm font-semibold border-b-2 flex items-center gap-2 transition-colors whitespace-nowrap ${
              !showRebateReset && shownTab === key
                ? 'border-[#0C447C] text-[#0C447C] font-bold'
                : 'border-transparent text-gray-500 hover:text-gray-800'
            }`}
          >
            <Icon size={16} />
            <span>{name}</span>
          </button>
        ))}
        {rebatePoolOn && canManageSettings && (
          <button
            role="tab"
            aria-selected={showRebateReset}
            aria-controls="tabpanel-rebate-reset"
            id="tab-rebate-reset"
            onClick={async () => {
              if (showRebateReset || (await confirmLeaveEditors())) {
                if (shownTab === 'system') setActiveTab('sales-credit');
                setRebateResetOpen(true);
              }
            }}
            className={`py-3 px-1 text-xs sm:text-sm font-semibold border-b-2 flex items-center gap-2 transition-colors whitespace-nowrap ${
              showRebateReset
                ? 'border-[#0C447C] text-[#0C447C] font-bold'
                : 'border-transparent text-gray-500 hover:text-gray-800'
            }`}
          >
            <RotateCcw size={16} />
            <span>เริ่มยอด Rebate ใหม่</span>
          </button>
        )}
      </nav>

      {/* Main Content Area */}
      <main className="flex-1 min-h-0 overflow-y-auto p-4 sm:p-6 space-y-4">
        {shownTab === 'system' && canManageSettings && (
          <div className="flex flex-wrap items-center gap-2 bg-white border border-gray-200 rounded-2xl p-2 shadow-2xs">
            {systemSubTabs.map(({ key, label, Icon }) => {
              const active = systemSubTab === key;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={async () => {
                    if (key === systemSubTab || (await confirmLeaveEditors())) setSystemSubTab(key);
                  }}
                  className={`px-3.5 py-2 rounded-xl text-xs sm:text-sm font-semibold flex items-center gap-2 transition-colors ${
                    active
                      ? 'bg-[#0C447C] text-white shadow-xs'
                      : 'text-gray-600 hover:bg-slate-100 hover:text-gray-900'
                  }`}
                >
                  <Icon size={15} />
                  <span>{label}</span>
                </button>
              );
            })}
          </div>
        )}

        {/* Policy Tabs (sales-credit, ops-logistics, budget) + system -> history */}
        {canManageSettings && (
          <div
            role="tabpanel"
            id={'tabpanel-' + shownTab}
            aria-labelledby={'tab-' + shownTab}
            hidden={!showPolicyModal || showRebateReset}
            className="w-full"
          >
            <SystemSettingsModal
              isOpen={true}
              embedded={true}
              activeTab={policyActiveTab}
              onRevisionLoaded={setRevision}
              onClose={() => {}}
            />
          </div>
        )}

        {shownTab === 'system' && canManageSettings && systemSubTab === 'data-window' && (
          <div role="tabpanel" id="tabpanel-system-data-window" aria-labelledby="tab-system">
            <GlobalDataWindowSetting />
          </div>
        )}
        {shownTab === 'system' && canManageSettings && systemSubTab === 'database' && (
          <div role="tabpanel" id="tabpanel-system-database" aria-labelledby="tab-system">
            <SystemDatabaseSetting />
          </div>
        )}
        {shownTab === 'system' && canManageSettings && systemSubTab === 'menus' && (
          <div role="tabpanel" id="tabpanel-system-menus" aria-labelledby="tab-system">
            <MenuSwitchesSetting />
          </div>
        )}
        {shownTab === 'system' && canManageApiKeys && systemSubTab === 'api-keys' && (
          <div role="tabpanel" id="tabpanel-system-api-keys" aria-labelledby="tab-system">
            <ApiKeysManager />
          </div>
        )}

        {/* Reports Template & Header Management Tab */}
        {canManageReports && (
          <div
            role="tabpanel"
            id="tabpanel-reports"
            aria-labelledby="tab-reports"
            hidden={shownTab !== 'reports' || showRebateReset}
            className="w-full space-y-4"
          >
            {isAdmin && (
              <div className="flex flex-wrap items-center gap-2 bg-white border border-gray-200 rounded-2xl p-2 shadow-2xs">
                <button
                  type="button"
                  onClick={async () => {
                    if (reportsSubTab === 'templates' || (await confirmLeaveEditors())) setReportsSubTab('templates');
                  }}
                  className={`px-3.5 py-2 rounded-xl text-xs sm:text-sm font-semibold flex items-center gap-2 transition-colors ${
                    reportsSubTab === 'templates'
                      ? 'bg-[#0C447C] text-white shadow-xs'
                      : 'text-gray-600 hover:bg-slate-100 hover:text-gray-900'
                  }`}
                >
                  <FileSpreadsheet size={15} />
                  <span>หัวกระดาษ &amp; แม่แบบเอกสาร</span>
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    if (reportsSubTab === 'catalog-access' || (await confirmLeaveEditors())) setReportsSubTab('catalog-access');
                  }}
                  className={`px-3.5 py-2 rounded-xl text-xs sm:text-sm font-semibold flex items-center gap-2 transition-colors ${
                    reportsSubTab === 'catalog-access'
                      ? 'bg-[#0C447C] text-white shadow-xs'
                      : 'text-gray-600 hover:bg-slate-100 hover:text-gray-900'
                  }`}
                >
                  <SlidersHorizontal size={15} />
                  <span>สิทธิ์ &amp; แค็ตตาล็อกรายงาน</span>
                </button>
              </div>
            )}

            {(!isAdmin || reportsSubTab === 'templates') ? (
              <AdminReportTemplateModal isOpen={true} embedded={true} onClose={() => {}} />
            ) : (
              <AdminReportCatalogModal isOpen={true} embedded={true} onClose={() => {}} onCatalogUpdated={() => {}} />
            )}
          </div>
        )}
        {canManagePolicy && shownTab === 'approval-policy' && !showRebateReset && (
          <div
            role="tabpanel"
            id="tabpanel-approval-policy"
            aria-labelledby="tab-approval-policy"
            className="w-full"
          >
            <ApprovalPolicyPage embedded={true} />
          </div>
        )}
        {showRebateReset && (
          <div role="tabpanel" id="tabpanel-rebate-reset" aria-labelledby="tab-rebate-reset">
            <ResetRebateSetting />
          </div>
        )}
      </main>
    </div>
  );
}
