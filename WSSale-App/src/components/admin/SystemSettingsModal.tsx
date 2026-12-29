import { useState, useEffect } from 'react';
import {
  Settings,
  Save,
  X,
  Scale,
  AlertCircle,
  CheckCircle2,
  Calendar,
  ShieldAlert,
  Percent,
  Truck,
  History,
  Ticket,
  CreditCard,
  ClipboardList,
  Tag,
  UserCheck,
  Lock,
} from 'lucide-react';
import {
  req,
  fetchSystemSettings,
  updateSystemSettings,
  fetchEditReasons,
  listUsers,
  fetchCostlistAccess,
  saveCostlistAccess,
  type CostlistPositionDirectoryItem,
} from '../../services/api';
import { useAuthStore } from '../../store/auth-store';
import type { AdminUser } from '../../types';
import { ThaiDateTimePicker } from '../ui/ThaiDateTimePicker';
import { ThaiMoneyInput } from '../ui/ThaiMoneyInput';
import { ThaiNumberInput } from '../ui/ThaiNumberInput';
import { OrgPositionApprovalSelect } from '../common/OrgPositionApprovalSelect';
import { ANNUAL_BUDGET_SECTION_DEFS, formatThaiMoney, type BudgetOrgDirectory } from '../../utils/budgetPlan';
import { formatThaiDate } from '../../utils/date';
import { isActiveUserOption } from '../../utils/activeRecords';

export interface SystemSettingsModalProps {
  isOpen: boolean;
  embedded?: boolean;
  activeTab?: TabKey;
  onRevisionLoaded?: (rev: number | undefined) => void;
  onClose?: () => void;
}

export type TabKey = 'sales-credit' | 'ops-logistics' | 'budget' | 'history';

const DEFAULT_REASON_OPTIONS = [
  { code: 'POLICY_ADJUSTMENT', label: 'ปรับปรุงตามนโยบายบริษัท' },
  { code: 'BUSINESS_RULE_CHANGE', label: 'เปลี่ยนเกณฑ์เงื่อนไขการค้า' },
  { code: 'SEASONAL_UPDATE', label: 'ปรับเปลี่ยนตามฤดูกาลผลิต/จัดส่ง' },
  { code: 'SCALE_RECALIBRATION', label: 'ปรับเกณฑ์เครื่องชั่งหลังสอบเทียบ' },
  { code: 'OTHER', label: 'อื่น ๆ (ระบุรายละเอียดเพิ่มเติม)' },
];

function parseStrictInt(val: string, fallback: number): number {
  const n = parseInt(val, 10);
  return Number.isFinite(n) ? n : fallback;
}

function parseStrictFloat(val: string, fallback: number): number {
  const n = parseFloat(val);
  return Number.isFinite(n) ? n : fallback;
}

export function SystemSettingsModal({
  isOpen,
  onClose = () => {},
  embedded = false,
  activeTab: controlledTab,
  onRevisionLoaded,
}: SystemSettingsModalProps) {
  const [internalTab, setInternalTab] = useState<TabKey>('sales-credit');
  const activeTab = controlledTab || internalTab;
  const setActiveTab = (t: TabKey) => setInternalTab(t);

  // Policy Settings States
  const [pickupDueDefaultDays, setPickupDueDefaultDays] = useState<string>('7');
  const [pickupDueOptions, setPickupDueOptions] = useState<string>('7,15,30,45');
  const [pickupStrictMode, setPickupStrictMode] = useState<boolean>(false);
  const [pickupLeadTimeDays, setPickupLeadTimeDays] = useState<string>('1');
  const [bookingMinLeadMinutes, setBookingMinLeadMinutes] = useState<string>('15');
  const [incidentWeeklyThreshold, setIncidentWeeklyThreshold] = useState<string>('30');
  const [incidentAutoVerifyEnabled, setIncidentAutoVerifyEnabled] = useState<boolean>(true);
  const [incidentWeeklyLineEnabled, setIncidentWeeklyLineEnabled] = useState<boolean>(true);
  const [autoAiOnDraftPromoteEnabled, setAutoAiOnDraftPromoteEnabled] = useState<boolean>(true);

  const [ticketLifeDays, setTicketLifeDays] = useState<string>('180');
  const [ticketAlertDays, setTicketAlertDays] = useState<string>('30');
  const [shipDatePolicy, setShipDatePolicy] = useState<string>('1');

  const [customerRatio, setCustomerRatio] = useState<string>('100');
  const [companyRatio, setCompanyRatio] = useState<string>('0');

  const [tripCapacityTon, setTripCapacityTon] = useState<string>('50');
  const [tripMultiCustMin, setTripMultiCustMin] = useState<string>('2');
  const [tripTolerancePct, setTripTolerancePct] = useState<string>('5');
  const [standardBagKg, setStandardBagKg] = useState<string>('50.0');
  const [minPct, setMinPct] = useState<string>('-2.0');
  const [maxPct, setMaxPct] = useState<string>('5.0');

  const [settleWindowDays, setSettleWindowDays] = useState<string>('3');
  const [goLiveCutoff, setGoLiveCutoff] = useState<string>('2026-01-01');
  const [borrowMaxPct, setBorrowMaxPct] = useState<string>('100');
  const [icStrictEffectiveDate, setIcStrictEffectiveDate] = useState<string>('');
  // owner 2026-10-09: price colour threshold, legacy-document cut-off, rebate-claim accounting year
  const [discountStandard, setDiscountStandard] = useState<string>('200');
  const [discountMax, setDiscountMax] = useState<string>('300');
  const [priceStep, setPriceStep] = useState<string>('100');
  const [defaultRebatePricingMode, setDefaultRebatePricingMode] = useState<'POOL' | 'CASH'>('POOL');
  const [legacyCutoff, setLegacyCutoff] = useState<string>('2026-01-01');
  const [maePuiMaxValidDays, setMaePuiMaxValidDays] = useState<string>('3');

  // POS Tab Labels & Bag Giveaway Tab (Migration 322)
  const [posGiveawayTabLabel, setPosGiveawayTabLabel] = useState<string>('ของแถม');
  const [posBagTabEnabled, setPosBagTabEnabled] = useState<boolean>(true);
  const [posBagTabLabel, setPosBagTabLabel] = useState<string>('กระสอบ (แถม)');

  // Executive Escalation Authority (Migration 322)
  const [execApproverPositions, setExecApproverPositions] = useState<string>('EXEC-SALE,EXEC');
  const [creditManagerMaxOverLimitAmt, setCreditManagerMaxOverLimitAmt] = useState<string>('0');
  const [tripManagerMaxCustomers, setTripManagerMaxCustomers] = useState<string>('0');

  // Credit Limit & AR Aging Strict Mode Policy
  const [creditLimitStrict, setCreditLimitStrict] = useState<boolean>(false);
  const [creditAgingStrict, setCreditAgingStrict] = useState<boolean>(false);
  const [creditAgingDefaultDays, setCreditAgingDefaultDays] = useState<string>('60');
  const [creditAgingMaxDays, setCreditAgingMaxDays] = useState<string>('120');
  const [creditAgingAlertPopup, setCreditAgingAlertPopup] = useState<boolean>(true);

  // Budget Plan Policy
  const [budgetInspectorMonthlyLimit, setBudgetInspectorMonthlyLimit] = useState<string>('30000.00');
  const [budgetLocalPoliceDefault, setBudgetLocalPoliceDefault] = useState<string>('10000.00');
  const [budgetSignerRequester, setBudgetSignerRequester] = useState<string>('');
  const [budgetSignerApprover, setBudgetSignerApprover] = useState<string>('');
  const [budgetSignerAcknowledger, setBudgetSignerAcknowledger] = useState<string>('');
  const [budgetSignerRequesterPos, setBudgetSignerRequesterPos] = useState<string>('AMD-MKT');
  const [budgetSignerRequesterFallbackPos, setBudgetSignerRequesterFallbackPos] = useState<string>('');
  const [budgetSignerApproverPos, setBudgetSignerApproverPos] = useState<string>('EXEC-SALE');
  const [budgetSignerApproverFallbackPos, setBudgetSignerApproverFallbackPos] = useState<string>('');
  const [budgetSignerAcknowledgerPos, setBudgetSignerAcknowledgerPos] = useState<string>('EXEC');
  const [budgetSignerAcknowledgerFallbackPos, setBudgetSignerAcknowledgerFallbackPos] = useState<string>('EXEC-FIN-HR');
  const [budgetSupervisors, setBudgetSupervisors] = useState<Record<string, string>>({});
  const [budgetOrgDirectory, setBudgetOrgDirectory] = useState<BudgetOrgDirectory | null>(null);

  // Pricing & Cost Governance Policy
  const [pricingMakerPos, setPricingMakerPos] = useState<string>('EXEC-SALE');
  const [pricingMakerAssistantUserId, setPricingMakerAssistantUserId] = useState<string>('');
  const [pricingApproverPos, setPricingApproverPos] = useState<string>('EXEC-PUR');
  const [pricingApproverAssistantUserId, setPricingApproverAssistantUserId] = useState<string>('');
  const [nativeAiApproverPos, setNativeAiApproverPos] = useState<string>('EXEC-SALE');
  const [allActiveUsers, setAllActiveUsers] = useState<AdminUser[]>([]);

  // Costlist Org-Position Access Policy (wf.PositionAccessPolicy)
  const authUser = useAuthStore(s => s.user);
  const isAdmin = authUser?.role === 'ADMIN' || (Array.isArray(authUser?.roles) && authUser.roles.includes('ADMIN'));
  const [costlistPositions, setCostlistPositions] = useState<CostlistPositionDirectoryItem[]>([]);
  const [costlistAllowed, setCostlistAllowed] = useState<string[]>([]);
  const [costlistSavedAllowed, setCostlistSavedAllowed] = useState<string[]>([]);
  const [costlistLoading, setCostlistLoading] = useState<boolean>(false);
  const [costlistSaving, setCostlistSaving] = useState<boolean>(false);
  const [costlistFeedback, setCostlistFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Concurrency & Original Settings Tracking
  const [loadedRevision, setLoadedRevision] = useState<number | undefined>(undefined);
  const [originalSettings, setOriginalSettings] = useState<Record<string, any>>({});

  // Reason & History States
  const [reasonOptions, setReasonOptions] = useState<{ code: string; label: string }[]>(DEFAULT_REASON_OPTIONS);
  const [reasonCode, setReasonCode] = useState<string>('');
  const [reasonText, setReasonText] = useState<string>('');
  const [effectiveFrom, setEffectiveFrom] = useState<string>('');
  const [policyVersions, setPolicyVersions] = useState<any[]>([]);
  const [policySnapshots, setPolicySnapshots] = useState<any[]>([]);

  const [loading, setLoading] = useState<boolean>(false);
  const [saving, setSaving] = useState<boolean>(false);
  const [successMsg, setSuccessMsg] = useState<string>('');
  const [errorMsg, setErrorMsg] = useState<string>('');

  useEffect(() => {
    if (isOpen) {
      setLoading(true);
      setErrorMsg('');
      setSuccessMsg('');
      setReasonCode('');
      setReasonText('');
      setEffectiveFrom('');

      // Fetch dynamic active reasons from Master
      fetchEditReasons('POLICY')
        .then(res => {
          if (res?.data && res.data.length > 0) {
            setReasonOptions(res.data.map(r => ({ code: r.reasonCode, label: r.reasonText || r.reasonCode })));
          }
        })
        .catch(() => {});

      req<BudgetOrgDirectory>('/budget/org-directory', { silent: true })
        .then(dir => setBudgetOrgDirectory(dir))
        .catch(() => {});

      listUsers({ activeOnly: true })
        .then(users => setAllActiveUsers((users || []).filter(isActiveUserOption)))
        .catch(() => setAllActiveUsers([]));

      if (isAdmin) {
        setCostlistLoading(true);
        setCostlistFeedback(null);
        fetchCostlistAccess()
          .then(res => {
            const allowed = Array.isArray(res.allowedPositions) ? res.allowedPositions : [];
            setCostlistPositions(Array.isArray(res.allPositions) ? res.allPositions : []);
            setCostlistAllowed(allowed);
            setCostlistSavedAllowed(allowed);
          })
          .catch(() => {
            setCostlistPositions([]);
          })
          .finally(() => setCostlistLoading(false));
      }

      fetchSystemSettings()
        .then(res => {
          if (res.raw || res.settings) {
            const raw = res.raw || {};
            const set = res.settings || {};
            const combined = { ...raw, ...set };
            setOriginalSettings(combined);

            setPickupDueDefaultDays(String(raw.PICKUP_DUE_DEFAULT_DAYS ?? set.PICKUP_DUE_DEFAULT_DAYS ?? '7'));
            setPickupDueOptions(String(raw.PICKUP_DUE_OPTIONS ?? set.PICKUP_DUE_OPTIONS ?? '7,15,30,45'));
            setPickupStrictMode(String(raw.PICKUP_STRICT_MODE ?? set.PICKUP_STRICT_MODE) === 'true');
            setPickupLeadTimeDays(String(raw.PICKUP_LEAD_TIME_DAYS ?? set.PICKUP_LEAD_TIME_DAYS ?? '1'));
            setBookingMinLeadMinutes(String(raw.BOOKING_MIN_LEAD_TIME_MINUTES ?? set.BOOKING_MIN_LEAD_TIME_MINUTES ?? '15'));
            setIncidentWeeklyThreshold(String(raw.INCIDENT_WEEKLY_ALERT_THRESHOLD ?? set.INCIDENT_WEEKLY_ALERT_THRESHOLD ?? '30'));
            setIncidentAutoVerifyEnabled(String(raw.INCIDENT_AUTO_VERIFY_ENABLED ?? set.INCIDENT_AUTO_VERIFY_ENABLED ?? 'true') !== 'false');
            setIncidentWeeklyLineEnabled(String(raw.INCIDENT_WEEKLY_ALERT_LINE_ENABLED ?? set.INCIDENT_WEEKLY_ALERT_LINE_ENABLED ?? 'true') !== 'false');
            setAutoAiOnDraftPromoteEnabled(String(raw.AUTO_AI_ON_DRAFT_PROMOTE_ENABLED ?? set.AUTO_AI_ON_DRAFT_PROMOTE_ENABLED ?? 'true') !== 'false');

            setTicketLifeDays(String(raw.TICKET_EXPIRY_DEFAULT_DAYS ?? set.TICKET_EXPIRY_DEFAULT_DAYS ?? '180'));
            setTicketAlertDays(String(raw.CONTROL_TICKET_ALERT_DAYS ?? set.CONTROL_TICKET_ALERT_DAYS ?? '30'));
            setShipDatePolicy(String(raw.NATIVE_116_SHIPDATE_POLICY ?? set.NATIVE_116_SHIPDATE_POLICY ?? '1'));

            setCustomerRatio(String(raw.CUSTOMER_RATIO ?? set.CUSTOMER_RATIO ?? '100'));
            setCompanyRatio(String(raw.COMPANY_RATIO ?? set.COMPANY_RATIO ?? '0'));

            setTripCapacityTon(String(raw.TRIP_CAPACITY_TON ?? set.TRIP_CAPACITY_TON ?? '50'));
            setTripMultiCustMin(String(raw.TRIP_MULTI_CUST_APPROVAL_MIN_CUSTOMERS ?? set.TRIP_MULTI_CUST_APPROVAL_MIN_CUSTOMERS ?? '2'));
            setTripTolerancePct(String(raw.TRIP_OVERLOAD_TOLERANCE_PCT ?? set.TRIP_OVERLOAD_TOLERANCE_PCT ?? '5'));
            setStandardBagKg(String(raw.STANDARD_BAG_WEIGHT_KG ?? set.standardBagKg ?? '50.0'));
            setMinPct(String(raw.WEIGHT_TOLERANCE_MIN_PCT ?? set.minPct ?? '-2.0'));
            setMaxPct(String(raw.WEIGHT_TOLERANCE_MAX_PCT ?? set.maxPct ?? '2.0'));

            setSettleWindowDays(String(raw.COUPON_SETTLEMENT_WINDOW_DAYS ?? set.COUPON_SETTLEMENT_WINDOW_DAYS ?? '3'));
            setGoLiveCutoff(String(raw.GLOBAL_DATA_START_DATE ?? set.GLOBAL_DATA_START_DATE ?? raw.COUPON_GOLIVE_CUTOFF_DATE ?? set.COUPON_GOLIVE_CUTOFF_DATE ?? '2026-01-01'));
            setBorrowMaxPct(String(raw.GIVEAWAY_BORROW_MAX_PCT ?? set.GIVEAWAY_BORROW_MAX_PCT ?? '100'));
            setIcStrictEffectiveDate(String(raw.GIVEAWAY_IC_STRICT_EFFECTIVE_DATE ?? set.GIVEAWAY_IC_STRICT_EFFECTIVE_DATE ?? ''));
            setDiscountStandard(String(raw.REBATE_STANDARD_LIMIT_PER_TON ?? set.REBATE_STANDARD_LIMIT_PER_TON ?? '200'));
            setDiscountMax(String(raw.REBATE_MAX_LIMIT_PER_TON ?? set.REBATE_MAX_LIMIT_PER_TON ?? '300'));
            setPriceStep(String(raw.PRICE_STEP_PER_TON ?? set.PRICE_STEP_PER_TON ?? '100'));
            const rawRebateMode = String(raw.REBATE_DEFAULT_PRICING_MODE ?? set.REBATE_DEFAULT_PRICING_MODE ?? 'POOL').toUpperCase();
            setDefaultRebatePricingMode(rawRebateMode === 'CASH' ? 'CASH' : 'POOL');
            setLegacyCutoff(String(raw.GLOBAL_DATA_START_DATE ?? set.GLOBAL_DATA_START_DATE ?? raw.LEGACY_DOC_CUTOFF_DATE ?? set.LEGACY_DOC_CUTOFF_DATE ?? '2026-01-01'));
            setMaePuiMaxValidDays(String(raw.QUOTATION_MAE_PUI_MAX_VALID_DAYS ?? set.QUOTATION_MAE_PUI_MAX_VALID_DAYS ?? '3'));

            setPosGiveawayTabLabel(String(raw.POS_GIVEAWAY_TAB_LABEL ?? set.POS_GIVEAWAY_TAB_LABEL ?? 'ของแถม'));
            setPosBagTabEnabled(String(raw.POS_BAG_TAB_ENABLED ?? set.POS_BAG_TAB_ENABLED ?? 'true') !== 'false');
            setPosBagTabLabel(String(raw.POS_BAG_TAB_LABEL ?? set.POS_BAG_TAB_LABEL ?? 'กระสอบ (แถม)'));
            setExecApproverPositions(String(raw.EXECUTIVE_APPROVER_POSITIONS ?? set.EXECUTIVE_APPROVER_POSITIONS ?? 'EXEC-SALE,EXEC'));
            setCreditManagerMaxOverLimitAmt(String(raw.CREDIT_MANAGER_MAX_OVER_LIMIT_AMT ?? set.CREDIT_MANAGER_MAX_OVER_LIMIT_AMT ?? '0'));
            setTripManagerMaxCustomers(String(raw.TRIP_MANAGER_MAX_CUSTOMERS ?? set.TRIP_MANAGER_MAX_CUSTOMERS ?? '0'));

            setCreditLimitStrict(String(raw.CREDIT_LIMIT_STRICT_MODE ?? set.CREDIT_LIMIT_STRICT_MODE) === 'true');
            setCreditAgingStrict(String(raw.CREDIT_AGING_STRICT_MODE ?? set.CREDIT_AGING_STRICT_MODE) === 'true');
            setCreditAgingDefaultDays(String(raw.CREDIT_AGING_DEFAULT_DAYS ?? set.CREDIT_AGING_DEFAULT_DAYS ?? '60'));
            setCreditAgingMaxDays(String(raw.CREDIT_AGING_MAX_DAYS ?? set.CREDIT_AGING_MAX_DAYS ?? '120'));
            setCreditAgingAlertPopup(String(raw.CREDIT_AGING_ALERT_POPUP ?? set.CREDIT_AGING_ALERT_POPUP ?? 'true') !== 'false');

            setBudgetInspectorMonthlyLimit(Number(raw.BUDGET_INSPECTOR_MONTHLY_LIMIT ?? set.BUDGET_INSPECTOR_MONTHLY_LIMIT ?? 30000).toFixed(2));
            setBudgetLocalPoliceDefault(Number(raw.BUDGET_LOCAL_POLICE_DEFAULT ?? set.BUDGET_LOCAL_POLICE_DEFAULT ?? 10000).toFixed(2));
            setBudgetSignerRequester(String(raw.BUDGET_DEFAULT_SIGNER_REQUESTER ?? set.BUDGET_DEFAULT_SIGNER_REQUESTER ?? ''));
            setBudgetSignerApprover(String(raw.BUDGET_DEFAULT_SIGNER_APPROVER ?? set.BUDGET_DEFAULT_SIGNER_APPROVER ?? ''));
            setBudgetSignerAcknowledger(String(raw.BUDGET_DEFAULT_SIGNER_ACKNOWLEDGER ?? set.BUDGET_DEFAULT_SIGNER_ACKNOWLEDGER ?? ''));
            setBudgetSignerRequesterPos(String(raw.BUDGET_SIGNER_REQUESTER_POSITION ?? set.BUDGET_SIGNER_REQUESTER_POSITION ?? 'AMD-MKT'));
            setBudgetSignerRequesterFallbackPos(String(raw.BUDGET_SIGNER_REQUESTER_FALLBACK_POSITION ?? set.BUDGET_SIGNER_REQUESTER_FALLBACK_POSITION ?? ''));
            setBudgetSignerApproverPos(String(raw.BUDGET_SIGNER_APPROVER_POSITION ?? set.BUDGET_SIGNER_APPROVER_POSITION ?? 'EXEC-SALE'));
            setBudgetSignerApproverFallbackPos(String(raw.BUDGET_SIGNER_APPROVER_FALLBACK_POSITION ?? set.BUDGET_SIGNER_APPROVER_FALLBACK_POSITION ?? ''));
            setBudgetSignerAcknowledgerPos(String(raw.BUDGET_SIGNER_ACKNOWLEDGER_POSITION ?? set.BUDGET_SIGNER_ACKNOWLEDGER_POSITION ?? 'EXEC'));
            setBudgetSignerAcknowledgerFallbackPos(String(raw.BUDGET_SIGNER_ACKNOWLEDGER_FALLBACK_POSITION ?? set.BUDGET_SIGNER_ACKNOWLEDGER_FALLBACK_POSITION ?? 'EXEC-FIN-HR'));
            setPricingMakerPos(String(raw.PRICING_MAKER_POSITION ?? set.PRICING_MAKER_POSITION ?? 'EXEC-SALE'));
            setPricingMakerAssistantUserId(String(raw.PRICING_MAKER_ASSISTANT_USER_ID ?? set.PRICING_MAKER_ASSISTANT_USER_ID ?? ''));
            setPricingApproverPos(String(raw.PRICING_APPROVER_POSITION ?? set.PRICING_APPROVER_POSITION ?? 'EXEC-PUR'));
            setPricingApproverAssistantUserId(String(raw.PRICING_APPROVER_ASSISTANT_USER_ID ?? set.PRICING_APPROVER_ASSISTANT_USER_ID ?? ''));
            setNativeAiApproverPos(String(raw.NATIVE_AI_APPROVER_POSITION ?? set.NATIVE_AI_APPROVER_POSITION ?? 'EXEC-SALE'));
            try {
              const supJson = JSON.parse(String(raw.BUDGET_SECTION_SUPERVISORS_JSON ?? set.BUDGET_SECTION_SUPERVISORS_JSON ?? '{}'));
              setBudgetSupervisors(supJson && typeof supJson === 'object' && !Array.isArray(supJson) ? supJson : {});
            } catch {
              setBudgetSupervisors({});
            }
          }
          if (res.currentRevision !== undefined) {
            setLoadedRevision(res.currentRevision);
            onRevisionLoaded?.(res.currentRevision);
          }
          if (res.snapshots) {
            setPolicySnapshots(res.snapshots);
          }
          if (res.versions) {
            setPolicyVersions(res.versions);
          }
        })
        .catch(err => setErrorMsg(err.message || 'โหลดการตั้งค่าระบบไม่สำเร็จ'))
        .finally(() => setLoading(false));
    }
  }, [isOpen]);

  if (!isOpen) return null;

  async function handleSave() {
    setSaving(true);
    setErrorMsg('');
    setSuccessMsg('');

    try {
      // 1. Validate Reason Code & Detail
      if (!reasonCode) {
        throw new Error('กรุณาเลือกรหัสเหตุผลในการปรับปรุงนโยบาย');
      }
      if (reasonCode === 'OTHER' && (!reasonText.trim() || reasonText.trim().length < 5)) {
        throw new Error('กรณีเลือกเหตุผล "อื่น ๆ" ต้องระบุรายละเอียดเพิ่มเติมอย่างน้อย 5 ตัวอักษร');
      }

      // 2. Validation for Rebate
      const cRatio = parseStrictFloat(customerRatio, 100);
      const wRatio = parseStrictFloat(companyRatio, 0);
      if (cRatio < 0 || wRatio < 0 || Math.abs(cRatio + wRatio - 100) > 0.001) {
        throw new Error('สัดส่วนรีเบทลูกค้า และ บริษัท รวมกันต้องเท่ากับ 100%');
      }

      // 3. Validation for Weights
      const minP = parseStrictFloat(minPct, -2.0);
      const maxP = parseStrictFloat(maxPct, 2.0);
      const bag = parseStrictFloat(standardBagKg, 50.0);
      if (minP > 0 || maxP < 0 || maxP < minP) {
        throw new Error('กรุณาระบุช่วง Error Tolerance % ที่ถูกต้อง (Min ต้องไม่ติดลบ และ Max ต้องมากกว่า Min)');
      }
      if (bag <= 0) {
        throw new Error('กรุณาระบุน้ำหนักกระสอบปุ๋ยมาตรฐานที่ถูกต้อง (> 0 กก.)');
      }

      // 4. Validation for Pickup Due & Lead Time
      const dueDays = parseStrictInt(pickupDueDefaultDays, 7);
      if (dueDays < 1) {
        throw new Error('จำนวนวันกำหนดรับสินค้าค่าเริ่มต้นต้องไม่น้อยกว่า 1 วัน');
      }
      const leadTime = parseStrictInt(pickupLeadTimeDays, 0);
      if (leadTime < 0) {
        throw new Error('Lead Time การนัดหมายรถต้องไม่ติดลบ');
      }
      const minLeadMin = parseStrictInt(bookingMinLeadMinutes, 15);
      if (minLeadMin < 0 || minLeadMin > 240) {
        throw new Error('ระยะเวลาขั้นต่ำก่อนรถลงทะเบียนชั่งต้องอยู่ระหว่าง 0 ถึง 240 นาที');
      }
      const incWeeklyThr = parseStrictInt(incidentWeeklyThreshold, 30);
      if (incWeeklyThr < 1 || incWeeklyThr > 1000) {
        throw new Error('เกณฑ์แจ้งเตือนเหตุการณ์ผิดกฎรายสัปดาห์ต้องอยู่ระหว่าง 1 ถึง 1,000 เคส');
      }
      const lifeDays = parseStrictInt(ticketLifeDays, 180);
      if (lifeDays < 1 || lifeDays > 3650) {
        throw new Error('อายุมาตรฐานตั๋วปุ๋ยต้องอยู่ระหว่าง 1 ถึง 3,650 วัน');
      }
      const alertDays = parseStrictInt(ticketAlertDays, 30);
      if (alertDays < 0 || alertDays > 365) {
        throw new Error('วันแจ้งเตือนตั๋วคุมหมดอายุต้องอยู่ระหว่าง 0 ถึง 365 วัน');
      }
      const windowDays = parseStrictInt(settleWindowDays, 3);
      if (windowDays < 0 || windowDays > 60) {
        throw new Error('ช่วงวันย้อนหลังของการตัดตั๋วต้องอยู่ระหว่าง 0 ถึง 60 วัน');
      }
      const borrowPct = parseStrictInt(borrowMaxPct, 100);
      if (borrowPct < 0 || borrowPct > 100) {
        throw new Error('เพดานการยืมของแถมต้องอยู่ระหว่าง 0 ถึง 100%');
      }
      // Owner, 18 and 21 Nov 2026: prices move in whole steps (App Setting PRICE_STEP_PER_TON), so the limits do too.
      const stdDiscount = parseStrictInt(discountStandard, 200);
      const maxDiscount = parseStrictInt(discountMax, 300);
      const step = parseStrictInt(priceStep, 100);
      if (step < 1 || step > 1000) throw new Error('step ราคาต้องอยู่ระหว่าง 1 ถึง 1,000 บาท/ตัน');
      if (stdDiscount < 0 || maxDiscount < 0) throw new Error('เกณฑ์ลดราคาต้องไม่ติดลบ');
      if (stdDiscount % step !== 0 || maxDiscount % step !== 0) throw new Error(`เกณฑ์ลดราคาต้องเป็นจำนวนเท่าของ step ราคา ${step} บาท/ตัน`);
      if (stdDiscount > maxDiscount) throw new Error('ลดได้โดยไม่ต้องขออนุมัติ ต้องไม่มากกว่าเพดานลดราคา');
      if (stdDiscount > 1000 || maxDiscount > 1500) throw new Error('ลดได้โดยไม่ต้องขออนุมัติไม่เกิน 1,000 และเพดานลดราคาไม่เกิน 1,500 บาท/ตัน');
      const maePuiDays = parseStrictInt(maePuiMaxValidDays, 3);
      if (maePuiDays < 1 || maePuiDays > 90) {
        throw new Error('จำนวนวันยืนราคาสูงสุดของใบเสนอราคากลุ่มแม่ปุ๋ยต้องอยู่ระหว่าง 1 ถึง 90 วัน');
      }
      const cleanGiveawayTabLabel = posGiveawayTabLabel.trim() || 'ของแถม';
      const cleanBagTabLabel = posBagTabLabel.trim() || 'กระสอบ (แถม)';
      const cleanExecPositions = execApproverPositions
        .split(',')
        .map(s => s.trim().toUpperCase())
        .filter(Boolean)
        .join(',');
      if (!cleanExecPositions) {
        throw new Error('กรุณาระบุรหัสตำแหน่งผู้บริหารอนุมัติขั้นสูงอย่างน้อย 1 ตำแหน่ง (เช่น EXEC-SALE,EXEC)');
      }
      const creditMgrMaxOver = parseStrictFloat(creditManagerMaxOverLimitAmt, 0);
      if (creditMgrMaxOver < 0) {
        throw new Error('เพดานยอดเกินวงเงินเครดิตที่ ผจก. อนุมัติได้ต้องไม่ติดลบ');
      }
      const tripMgrMaxCust = parseStrictInt(tripManagerMaxCustomers, 0);
      if (tripMgrMaxCust < 0) {
        throw new Error('เพดานจำนวนลูกค้าต่อทริปที่ ผจก. อนุมัติได้ต้องไม่ติดลบ');
      }
      const multiCustMin = parseStrictInt(tripMultiCustMin, 2);
      if (multiCustMin < 2 || multiCustMin > 50) {
        throw new Error('จำนวนลูกค้าขั้นต่ำต่อ Sale Trip ที่ต้องขออนุมัติต้องอยู่ระหว่าง 2 ถึง 50 ราย');
      }
      const overloadPct = parseStrictFloat(tripTolerancePct, 0);
      if (overloadPct < 0) {
        throw new Error('Overload Tolerance % ต้องไม่ติดลบ');
      }
      const stdAging = parseStrictInt(creditAgingDefaultDays, 60);
      if (stdAging < 0 || stdAging > 730) {
        throw new Error('ค่ามาตรฐาน Aging ต้องอยู่ระหว่าง 0 ถึง 730 วัน (0 = ขายเงินสด)');
      }
      const maxAging = parseStrictInt(creditAgingMaxDays, 120);
      if (maxAging < 0 || maxAging > 730) {
        throw new Error('เกณฑ์ Aging สูงสุดตามนโยบายต้องอยู่ระหว่าง 0 ถึง 730 วัน');
      }
      if (stdAging > maxAging) {
        throw new Error(`ค่ามาตรฐาน Aging (${stdAging} วัน) ต้องไม่มากกว่าเกณฑ์สูงสุดตามนโยบาย (${maxAging} วัน)`);
      }

      const inspectorLimit = parseStrictFloat(budgetInspectorMonthlyLimit, 30000);
      if (inspectorLimit < 0) {
        throw new Error('วงเงินลิมิตงานรับรองสารวัตรประจำเขตต้องไม่ติดลบ');
      }
      const policeDefault = parseStrictFloat(budgetLocalPoliceDefault, 10000);
      if (policeDefault < 0) {
        throw new Error('ตัวเลขตั้งต้นเงินดูแลตำรวจในท้องที่ต้องไม่ติดลบ');
      }
      const cleanedSupervisors = Object.fromEntries(
        Object.entries(budgetSupervisors)
          .map(([k, v]) => [k, String(v || '').trim()])
          .filter(([, v]) => v.length > 0)
      );

      // Candidate updates preserving explicit 0 values (date cutoffs are unified in วันเริ่มข้อมูล / Go-Live tab)
      const candidateUpdates: Record<string, any> = {
        PICKUP_DUE_DEFAULT_DAYS: dueDays,
        PICKUP_DUE_OPTIONS: pickupDueOptions.trim(),
        PICKUP_STRICT_MODE: pickupStrictMode ? 'true' : 'false',
        PICKUP_LEAD_TIME_DAYS: leadTime,
        BOOKING_MIN_LEAD_TIME_MINUTES: minLeadMin,
        INCIDENT_WEEKLY_ALERT_THRESHOLD: incWeeklyThr,
        INCIDENT_AUTO_VERIFY_ENABLED: incidentAutoVerifyEnabled ? 'true' : 'false',
        INCIDENT_WEEKLY_ALERT_LINE_ENABLED: incidentWeeklyLineEnabled ? 'true' : 'false',
        AUTO_AI_ON_DRAFT_PROMOTE_ENABLED: autoAiOnDraftPromoteEnabled ? 'true' : 'false',
        TICKET_EXPIRY_DEFAULT_DAYS: lifeDays,
        CONTROL_TICKET_ALERT_DAYS: alertDays,
        NATIVE_116_SHIPDATE_POLICY: parseStrictInt(shipDatePolicy, 1),
        CUSTOMER_RATIO: cRatio,
        COMPANY_RATIO: wRatio,
        TRIP_CAPACITY_TON: parseStrictFloat(tripCapacityTon, 50),
        TRIP_OVERLOAD_TOLERANCE_PCT: overloadPct,
        STANDARD_BAG_WEIGHT_KG: bag,
        WEIGHT_TOLERANCE_MIN_PCT: minP,
        WEIGHT_TOLERANCE_MAX_PCT: maxP,
        COUPON_SETTLEMENT_WINDOW_DAYS: windowDays,
        GIVEAWAY_BORROW_MAX_PCT: borrowPct,
        REBATE_STANDARD_LIMIT_PER_TON: stdDiscount,
        REBATE_MAX_LIMIT_PER_TON: maxDiscount,
        PRICE_STEP_PER_TON: step,
        REBATE_DEFAULT_PRICING_MODE: defaultRebatePricingMode,
        QUOTATION_MAE_PUI_MAX_VALID_DAYS: maePuiDays,
        POS_GIVEAWAY_TAB_LABEL: cleanGiveawayTabLabel,
        POS_BAG_TAB_ENABLED: posBagTabEnabled ? 'true' : 'false',
        POS_BAG_TAB_LABEL: cleanBagTabLabel,
        EXECUTIVE_APPROVER_POSITIONS: cleanExecPositions,
        CREDIT_MANAGER_MAX_OVER_LIMIT_AMT: creditMgrMaxOver,
        TRIP_MANAGER_MAX_CUSTOMERS: tripMgrMaxCust,
        TRIP_MULTI_CUST_APPROVAL_MIN_CUSTOMERS: multiCustMin,
        CREDIT_LIMIT_STRICT_MODE: creditLimitStrict ? 'true' : 'false',
        CREDIT_AGING_STRICT_MODE: creditAgingStrict ? 'true' : 'false',
        CREDIT_AGING_DEFAULT_DAYS: stdAging,
        CREDIT_AGING_MAX_DAYS: maxAging,
        CREDIT_AGING_ALERT_POPUP: creditAgingAlertPopup ? 'true' : 'false',
        BUDGET_INSPECTOR_MONTHLY_LIMIT: inspectorLimit.toFixed(2),
        BUDGET_LOCAL_POLICE_DEFAULT: policeDefault.toFixed(2),
        BUDGET_DEFAULT_SIGNER_REQUESTER: budgetSignerRequester.trim(),
        BUDGET_DEFAULT_SIGNER_APPROVER: budgetSignerApprover.trim(),
        BUDGET_DEFAULT_SIGNER_ACKNOWLEDGER: budgetSignerAcknowledger.trim(),
        BUDGET_SIGNER_REQUESTER_POSITION: budgetSignerRequesterPos.trim() || 'AMD-MKT',
        BUDGET_SIGNER_REQUESTER_FALLBACK_POSITION: budgetSignerRequesterFallbackPos.trim(),
        BUDGET_SIGNER_APPROVER_POSITION: budgetSignerApproverPos.trim() || 'EXEC-SALE',
        BUDGET_SIGNER_APPROVER_FALLBACK_POSITION: budgetSignerApproverFallbackPos.trim(),
        BUDGET_SIGNER_ACKNOWLEDGER_POSITION: budgetSignerAcknowledgerPos.trim() || 'EXEC',
        BUDGET_SIGNER_ACKNOWLEDGER_FALLBACK_POSITION: budgetSignerAcknowledgerFallbackPos.trim(),
        BUDGET_SECTION_SUPERVISORS_JSON: JSON.stringify(cleanedSupervisors),
        PRICING_MAKER_POSITION: pricingMakerPos.trim() || 'EXEC-SALE',
        PRICING_MAKER_ASSISTANT_USER_ID: pricingMakerAssistantUserId.trim(),
        PRICING_APPROVER_POSITION: pricingApproverPos.trim() || 'EXEC-PUR',
        PRICING_APPROVER_ASSISTANT_USER_ID: pricingApproverAssistantUserId.trim(),
        NATIVE_AI_APPROVER_POSITION: nativeAiApproverPos.trim() || 'EXEC-SALE',
      };

      // Only submit dirty (modified) keys
      const dirtyUpdates: Record<string, any> = {};
      for (const [k, v] of Object.entries(candidateUpdates)) {
        const orig = originalSettings[k];
        if (orig === undefined || String(orig) !== String(v)) {
          dirtyUpdates[k] = v;
        }
      }

      if (Object.keys(dirtyUpdates).length === 0) {
        throw new Error('ไม่มีการเปลี่ยนแปลงการตั้งค่าที่ต้องบันทึก');
      }

      const selectedReason = reasonOptions.find(r => r.code === reasonCode);
      const fullReasonText = reasonText.trim()
        ? `${selectedReason?.label || reasonCode}: ${reasonText.trim()}`
        : selectedReason?.label || reasonCode;

      const res = await updateSystemSettings({
        updates: dirtyUpdates,
        expectedRevision: loadedRevision,
        reasonCode,
        reasonText: fullReasonText,
        effectiveFrom: effectiveFrom
          ? new Date(/(?:Z|[+-]\d{2}:\d{2})$/.test(effectiveFrom) ? effectiveFrom : `${effectiveFrom}+07:00`).toISOString()
          : undefined,
      });

      if (res.currentRevision !== undefined) {
        setLoadedRevision(res.currentRevision);
        onRevisionLoaded?.(res.currentRevision);
      }
      if (res.snapshots) {
        setPolicySnapshots(res.snapshots);
      }
      if (res.versions) {
        setPolicyVersions(res.versions);
      }
      setOriginalSettings(prev => ({ ...prev, ...dirtyUpdates }));

      setSuccessMsg(`บันทึกการตั้งค่านโยบายสำเร็จ (${res.updatedCount || Object.keys(dirtyUpdates).length} รายการที่เปลี่ยนแปลง)`);
      setTimeout(() => {
        setSuccessMsg('');
        onClose();
      }, 1400);
    } catch (e: any) {
      setErrorMsg(e.message || 'บันทึกการตั้งค่าไม่สำเร็จ');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className={embedded ? "w-full" : "fixed inset-0 z-[70] flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"}>
      <div className={embedded ? "bg-white rounded-2xl border border-slate-200 shadow-xs w-full overflow-hidden p-5 sm:p-7 space-y-5" : "bg-white rounded-2xl w-full max-w-2xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]"}>
        {/* Modal Header (Standalone only) */}
        {!embedded && (
          <div className="p-4 border-b border-gray-100 flex items-center justify-between bg-[#0C447C] text-white">
            <div className="flex items-center gap-2.5">
              <div className="p-1.5 bg-white/10 rounded-lg">
                <Settings size={20} className="text-white" />
              </div>
              <div>
                <h3 className="font-bold text-sm sm:text-base flex items-center gap-2">
                  ตั้งค่านโยบายระบบ (System Policy Management)
                  {loadedRevision !== undefined && (
                    <span className="text-[10px] font-mono px-2 py-0.5 bg-white/20 rounded-full font-normal">
                      Revision #{loadedRevision}
                    </span>
                  )}
                </h3>
                <p className="text-[11px] text-blue-200">
                  ควบคุมพารามิเตอร์หลักตามสิทธิ์ ADMIN พร้อมระบบ Versioning & Change Audit
                </p>
              </div>
            </div>
            <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-white/20 text-white/80 hover:text-white transition">
              <X size={18} />
            </button>
          </div>
        )}

        {/* Tab Navigation (Standalone modal only) */}
        {!embedded && (
          <div className="flex border-b border-gray-200 bg-gray-50/80 px-4 text-xs font-semibold overflow-x-auto gap-1">
            <button
              onClick={() => setActiveTab('sales-credit')}
              className={`py-3 px-3 flex items-center gap-1.5 border-b-2 transition whitespace-nowrap ${
                activeTab === 'sales-credit'
                  ? 'border-[#0C447C] text-[#0C447C] font-bold bg-white'
                  : 'border-transparent text-gray-500 hover:text-gray-800'
              }`}
            >
              <Tag size={15} /> ขาย · ราคา · เครดิต
            </button>

            <button
              onClick={() => setActiveTab('ops-logistics')}
              className={`py-3 px-3 flex items-center gap-1.5 border-b-2 transition whitespace-nowrap ${
                activeTab === 'ops-logistics'
                  ? 'border-[#0C447C] text-[#0C447C] font-bold bg-white'
                  : 'border-transparent text-gray-500 hover:text-gray-800'
              }`}
            >
              <Truck size={15} /> คลัง · ขนส่ง · ตั๋วคุม
            </button>

            <button
              onClick={() => setActiveTab('budget')}
              className={`py-3 px-3 flex items-center gap-1.5 border-b-2 transition whitespace-nowrap ${
                activeTab === 'budget'
                  ? 'border-[#0C447C] text-[#0C447C] font-bold bg-white'
                  : 'border-transparent text-gray-500 hover:text-gray-800'
              }`}
            >
              <ClipboardList size={15} /> งบประมาณ (Budget Plan)
            </button>

            <button
              onClick={() => setActiveTab('history')}
              className={`py-3 px-3 flex items-center gap-1.5 border-b-2 transition whitespace-nowrap ${
                activeTab === 'history'
                  ? 'border-[#0C447C] text-[#0C447C] font-bold bg-white'
                  : 'border-transparent text-gray-500 hover:text-gray-800'
              }`}
            >
              <History size={15} /> ประวัติ Version
            </button>
          </div>
        )}

        {/* Modal / Page Body */}
        <div className={embedded ? "space-y-4" : "p-6 space-y-4 flex-1 overflow-y-auto"}>
          {loading ? (
            <div className="py-12 text-center text-sm text-gray-500">⏳ กำลังโหลดนโยบายระบบ...</div>
          ) : (
            <>
              {successMsg && (
                <div className="bg-green-50 border border-green-200 text-green-800 p-3 rounded-xl text-xs font-semibold flex items-center gap-2">
                  <CheckCircle2 size={16} /> {successMsg}
                </div>
              )}

              {errorMsg && (
                <div className="bg-red-50 border border-red-200 text-red-800 p-3 rounded-xl text-xs font-semibold flex items-center gap-2">
                  <AlertCircle size={16} /> {errorMsg}
                </div>
              )}

              {/* TAB 1: ขาย · ราคา · เครดิต · รีเบท */}
              {activeTab === 'sales-credit' && (
                <div className="space-y-4 text-xs">
                  {/* Card 1: ราคาขาย & ใบเสนอราคา */}
                  <div className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 space-y-4 shadow-2xs">
                    <div className="bg-blue-50 border border-blue-200 rounded-xl p-3 text-blue-900 flex items-start gap-2">
                      <Tag size={16} className="text-[#0C447C] shrink-0 mt-0.5" />
                      <div>
                        <div className="font-bold text-[#0C447C] mb-0.5">ราคาขาย · สีราคาในหน้าเปิดบิล · ใบเสนอราคาแม่ปุ๋ย</div>
                        พนักงานขายเห็นเพียงสีของราคา ไม่เห็นยอดรีเบท
                      </div>
                    </div>

                    <div>
                      <label className="block font-bold text-gray-700 mb-1">step การเพิ่มหรือลดราคา (บาท/ตัน)</label>
                      <ThaiNumberInput decimals={0} min={1} max={1000} value={priceStep} onChange={setPriceStep}
                        className="w-full sm:w-1/2 p-2.5 rounded-xl border border-gray-300 font-bold text-gray-800 text-right tabular-nums focus:border-[#0C447C] outline-none" />
                      <p className="text-[11px] text-gray-500 mt-1">ราคาขึ้นหรือลงจากราคาประกาศได้ทีละค่านี้ ราคาที่ไม่ลง step บันทึกบิลไม่ได้ · เกณฑ์ลดราคาสองค่าด้านล่างต้องเป็นจำนวนเท่าของค่านี้ · ค่าเริ่มต้น 100</p>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      <div>
                        <label className="block font-bold text-gray-700 mb-1">ลดราคาได้โดยไม่ต้องขออนุมัติ (บาท/ตัน)</label>
                        <ThaiNumberInput decimals={0} min={0} value={discountStandard} onChange={setDiscountStandard}
                          className="w-full p-2.5 rounded-xl border border-gray-300 font-bold text-gray-800 text-right tabular-nums focus:border-[#0C447C] outline-none" />
                        <p className="text-[11px] text-gray-500 mt-1">ต่ำกว่าราคาประกาศไม่เกินค่านี้ บันทึกบิลได้ทันที (สีฟ้า) · ค่าเริ่มต้น 200</p>
                      </div>
                      <div>
                        <label className="block font-bold text-gray-700 mb-1">เพดานลดราคา ระดับผู้จัดการอนุมัติ (บาท/ตัน)</label>
                        <ThaiNumberInput decimals={0} min={0} value={discountMax} onChange={setDiscountMax}
                          className="w-full p-2.5 rounded-xl border border-gray-300 font-bold text-gray-800 text-right tabular-nums focus:border-[#0C447C] outline-none" />
                        <p className="text-[11px] text-gray-500 mt-1">
                          เกินค่าแรกแต่ไม่เกินค่านี้ → รออนุมัติ ผจก. (สีเหลือง) · เกินค่านี้ขึ้นไป (แต่ไม่ต่ำกว่าราคาทุน Costlist รายวัน) → รออนุมัติผู้บริหาร EXEC-SALE+ (สีส้ม) · ต่ำกว่าราคาทุนบันทึกไม่ได้ (สีแดง) · ค่าเริ่มต้น 300
                        </p>
                      </div>
                    </div>

                    {/* POS Tab Labels & Bag Giveaway Tab */}
                    <div className="rounded-xl border border-teal-200 bg-teal-50/40 p-3.5 space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <div className="font-bold text-teal-950">ตั้งชื่อแท็บสินค้าในหน้าเปิดบิล (POS Tabs)</div>
                          <div className="text-[11px] text-teal-800">
                            ปรับชื่อแท็บของแถมและเปิด/ปิดแท็บกระสอบแถม (กลุ่มสินค้า 1000 · ไม่หักโควต้าของแถมรายภาค)
                          </div>
                        </div>
                        <label className="inline-flex items-center gap-2 rounded-lg border border-teal-300 bg-white px-2.5 py-1.5 font-bold text-teal-900 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={posBagTabEnabled}
                            onChange={e => setPosBagTabEnabled(e.target.checked)}
                            className="h-4 w-4 rounded border-teal-300 text-teal-700 focus:ring-teal-600"
                          />
                          <span>เปิดแท็บกระสอบแถม</span>
                        </label>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label className="block text-[11px] font-bold text-gray-700 mb-1">
                            ชื่อแท็บของแถม — <span className="font-normal text-gray-500">POS_GIVEAWAY_TAB_LABEL</span>
                          </label>
                          <input
                            type="text"
                            value={posGiveawayTabLabel}
                            onChange={e => setPosGiveawayTabLabel(e.target.value)}
                            placeholder="ของแถม"
                            className="w-full p-2 rounded-xl border border-teal-300 bg-white font-semibold text-gray-800 focus:border-[#0C447C] outline-none"
                          />
                        </div>
                        <div>
                          <label className="block text-[11px] font-bold text-gray-700 mb-1">
                            ชื่อแท็บกระสอบ (แถม) — <span className="font-normal text-gray-500">POS_BAG_TAB_LABEL</span>
                          </label>
                          <input
                            type="text"
                            value={posBagTabLabel}
                            onChange={e => setPosBagTabLabel(e.target.value)}
                            disabled={!posBagTabEnabled}
                            placeholder="กระสอบ (แถม)"
                            className="w-full p-2 rounded-xl border border-teal-300 bg-white font-semibold text-gray-800 focus:border-[#0C447C] outline-none disabled:bg-gray-100 disabled:text-gray-400"
                          />
                        </div>
                      </div>
                    </div>

                    <div className="rounded-xl border border-emerald-200 bg-emerald-50/50 p-3 space-y-1.5">
                      <label className="block font-bold text-emerald-950">
                        รูปแบบรีเบท / ส่วนลดเริ่มต้นของบิลขาย — <span className="font-normal text-emerald-800">REBATE_DEFAULT_PRICING_MODE</span>
                      </label>
                      <select
                        value={defaultRebatePricingMode}
                        onChange={e => setDefaultRebatePricingMode(e.target.value === 'CASH' ? 'CASH' : 'POOL')}
                        className="w-full sm:w-72 p-2.5 rounded-xl border border-emerald-300 bg-white font-bold text-gray-800 focus:border-[#0C447C] outline-none"
                      >
                        <option value="POOL">สะสมรีเบท (ค่าเริ่มต้น)</option>
                        <option value="CASH">ส่วนลดเงินสด</option>
                      </select>
                      <p className="text-[11px] text-emerald-900">
                        กำหนดเป็นค่าเริ่มต้นอัตโนมัติในทุกรายการสินค้าเมื่อเปิดบิลใหม่ (กรณีขายเท่าราคาประกาศ ยอดรีเบทจะเป็น 0 บาทโดยอัตโนมัติ)
                      </p>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      <div>
                        <label className="block font-bold text-gray-700 mb-1">ซ่อนใบสั่งจอง WinSpeed ที่ลงวันที่ก่อน</label>
                        <div className="w-full p-2.5 rounded-xl border border-blue-200 bg-blue-50/60 font-bold text-[#0C447C] flex items-center justify-between gap-2">
                          <span>{formatThaiDate(legacyCutoff)}</span>
                          <span className="text-[11px] font-semibold bg-white border border-blue-200 px-2 py-0.5 rounded-full">
                            ผูกกับ &quot;วันเริ่มข้อมูล / Go-Live&quot;
                          </span>
                        </div>
                        <p className="text-[11px] text-gray-500 mt-1">ตั้งค่ากลางที่แท็บ &quot;ระบบ · ฐานข้อมูล · ประวัติ&quot; · ตั๋วคุมที่ยังมียอดค้างแสดงเสมอ</p>
                      </div>

                      <div className="rounded-xl border border-amber-200 bg-amber-50/60 p-3 space-y-1.5">
                        <label className="block font-bold text-amber-900">
                          วันยืนราคาสูงสุดสำหรับกลุ่ม &quot;แม่ปุ๋ย&quot; (วัน) — <span className="font-normal text-amber-700">QUOTATION_MAE_PUI_MAX_VALID_DAYS</span>
                        </label>
                        <input
                          type="number"
                          min="1"
                          max="90"
                          value={maePuiMaxValidDays}
                          onChange={e => setMaePuiMaxValidDays(e.target.value)}
                          className="w-full sm:w-44 p-2 rounded-xl border border-amber-300 bg-white font-bold text-gray-800 focus:border-[#0C447C] outline-none"
                        />
                        <p className="text-[11px] text-amber-900">
                          ค่าเริ่มต้น <span className="font-bold">3 วัน</span> — ใช้ทั้งตอนสร้างใหม่และตอนขอขยายเวลาต่อครั้ง
                        </p>
                      </div>
                    </div>
                  </div>

                  {/* Card 2: เครดิต & Aging */}
                  <div className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 space-y-4 shadow-2xs">
                    <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 text-amber-900 flex items-start gap-2">
                      <CreditCard size={16} className="text-amber-700 shrink-0 mt-0.5" />
                      <div>
                        <div className="font-bold text-amber-800 mb-0.5">นโยบายวงเงินเครดิต และอายุหนี้ (Credit Limit &amp; Aging)</div>
                        กำหนดค่ามาตรฐาน, เกณฑ์ Aging สูงสุดตามนโยบาย, และรูปแบบการแจ้งเตือน/บล็อกในหน้าขาย
                      </div>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      <div className="rounded-xl border border-gray-200 p-4 space-y-2 bg-white">
                        <label className="block font-bold text-gray-800">
                          ค่ามาตรฐาน Aging (วัน) — <span className="font-normal text-gray-500">CREDIT_AGING_DEFAULT_DAYS</span>
                        </label>
                        <input
                          type="number"
                          min="0"
                          max="730"
                          value={creditAgingDefaultDays}
                          onChange={e => setCreditAgingDefaultDays(e.target.value)}
                          className="w-full p-2.5 rounded-xl border border-gray-300 font-bold text-gray-800 focus:border-[#0C447C] outline-none"
                        />
                        <p className="text-[11px] text-gray-500 leading-relaxed">
                          ค่าเริ่มต้น <span className="font-bold text-gray-700">60 วัน</span> — ใช้กับลูกค้าที่ไม่ได้กำหนดวันเครดิต (NULL / เว้นว่าง) · หากตั้งเป็น <span className="font-bold text-emerald-700">0</span> จะถือเป็นขายเงินสด
                        </p>
                      </div>

                      <div className="rounded-xl border border-rose-200 p-4 space-y-2 bg-rose-50/40">
                        <label className="block font-bold text-rose-900">
                          เกณฑ์ Aging สูงสุดตามนโยบาย (วัน) — <span className="font-normal text-rose-700">CREDIT_AGING_MAX_DAYS</span>
                        </label>
                        <input
                          type="number"
                          min="0"
                          max="730"
                          value={creditAgingMaxDays}
                          onChange={e => setCreditAgingMaxDays(e.target.value)}
                          className="w-full p-2.5 rounded-xl border border-rose-300 bg-white font-bold text-rose-900 focus:border-rose-600 outline-none"
                        />
                        <p className="text-[11px] text-rose-800 leading-relaxed">
                          ค่าเริ่มต้น <span className="font-bold">120 วัน</span> — หากกำหนดให้ลูกค้าเกินค่านี้ ระบบจะแจ้งเตือนทันที และหน้าขายจะขึ้นเตือนวิกฤติสีแดงเมื่อหนี้เกินเกณฑ์นี้
                        </p>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                      <div className="rounded-xl border border-gray-200 p-4 space-y-2 bg-white">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-bold text-gray-800">กฎเข้มงวดวงเงิน (Credit Strict)</span>
                          <input
                            type="checkbox"
                            checked={creditLimitStrict}
                            onChange={e => setCreditLimitStrict(e.target.checked)}
                            className="h-4 w-4 rounded border-gray-300 text-[#0C447C] focus:ring-[#0C447C]"
                          />
                        </div>
                        <p className="text-[11px] text-gray-500">
                          {creditLimitStrict
                            ? '🔴 บล็อกการเปิดบิลขายทันที หากยอดสั่งซื้อทำให้เกินวงเงินเครดิต'
                            : '🟡 แจ้งเตือนเมื่อเปิดบิล แต่ยังอนุญาตให้บันทึกและเก็บ Log เหตุการณ์ผิดปกติ'}
                        </p>
                      </div>

                      <div className="rounded-xl border border-gray-200 p-4 space-y-2 bg-white">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-bold text-gray-800">กฎเข้มงวด Aging (Aging Strict)</span>
                          <input
                            type="checkbox"
                            checked={creditAgingStrict}
                            onChange={e => setCreditAgingStrict(e.target.checked)}
                            className="h-4 w-4 rounded border-gray-300 text-[#0C447C] focus:ring-[#0C447C]"
                          />
                        </div>
                        <p className="text-[11px] text-gray-500">
                          {creditAgingStrict
                            ? '🔴 บล็อกการเปิดบิลขายทันที หากมีหนี้ค้างชำระเกินจำนวนวัน Aging'
                            : '🟡 แจ้งเตือนเมื่อเปิดบิล แต่ยังอนุญาตให้บันทึกและเก็บ Log เหตุการณ์ผิดปกติ'}
                        </p>
                      </div>

                      <div className="rounded-xl border border-blue-200 p-4 space-y-2 bg-blue-50/40">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-bold text-blue-900">Popup ยืนยันในหน้าขาย</span>
                          <input
                            type="checkbox"
                            checked={creditAgingAlertPopup}
                            onChange={e => setCreditAgingAlertPopup(e.target.checked)}
                            className="h-4 w-4 rounded border-gray-300 text-[#0C447C] focus:ring-[#0C447C]"
                          />
                        </div>
                        <p className="text-[11px] text-blue-900/80">
                          {creditAgingAlertPopup
                            ? '🔔 เปิดหน้าต่างยืนยันก่อนบันทึกบิล หากลูกค้าเกินวงเงินหรือ Aging'
                            : '💬 แสดงเฉพาะแบนเนอร์เตือนและป้ายเตือนในหน้าขาย'}
                        </p>
                      </div>
                    </div>

                    <div className="rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2 text-[11px] text-slate-700 flex flex-wrap gap-x-5 gap-y-1">
                      <span><span className="font-bold text-emerald-700">0 วัน</span> = ขายเงินสด (ไม่มีเครดิต)</span>
                      <span><span className="font-bold text-blue-800">เว้นว่าง / NULL</span> = ใช้ค่ามาตรฐาน ({creditAgingDefaultDays || 60} วัน)</span>
                      <span><span className="font-bold text-rose-700">&gt; {creditAgingMaxDays || 120} วัน</span> = เกินเพดานนโยบาย</span>
                    </div>
                  </div>

                  {/* Card 2.5: เพดานอำนาจอนุมัติระดับผู้บริหาร (Executive Escalation) */}
                  <div className="rounded-2xl border border-orange-200 bg-white p-4 sm:p-5 space-y-4 shadow-2xs">
                    <div className="bg-orange-50 border border-orange-200 rounded-xl p-3 text-orange-950 flex items-start gap-2">
                      <ShieldAlert size={16} className="text-orange-700 shrink-0 mt-0.5" />
                      <div>
                        <div className="font-bold text-orange-900 mb-0.5">เพดานอำนาจอนุมัติระดับผู้บริหาร (Executive Escalation Authority)</div>
                        กำหนดตำแหน่งผู้บริหารที่มีสิทธิ์อนุมัติเคสเกินเพดานผู้จัดการ (ส่วนลด &gt; {discountMax || 300} บ./ตัน แต่ไม่ต่ำกว่าราคาทุน Costlist, เกินวงเงินเครดิต, และทริปหลายลูกค้า) · ผู้ดูแลระบบ (ADMIN) และผู้บริหารระดับสูง (C_LEVEL) มีสิทธิ์อนุมัติได้เสมอ
                      </div>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                      <div>
                        <label className="block font-bold text-gray-800 mb-1">
                          ตำแหน่งผู้บริหารอนุมัติขั้นสูง — <span className="font-normal text-gray-500">EXECUTIVE_APPROVER_POSITIONS</span>
                        </label>
                        <input
                          type="text"
                          value={execApproverPositions}
                          onChange={e => setExecApproverPositions(e.target.value)}
                          placeholder="EXEC-SALE,EXEC"
                          className="w-full p-2.5 rounded-xl border border-orange-300 bg-white font-bold text-gray-800 focus:border-[#0C447C] outline-none"
                        />
                        <p className="text-[11px] text-gray-500 mt-1">
                          รหัสตำแหน่งในผังองค์กร คั่นด้วยจุลภาค (เช่น <code className="font-mono">EXEC-SALE,EXEC</code>)
                        </p>
                      </div>

                      <div>
                        <label className="block font-bold text-gray-800 mb-1">
                          เพดานเกินวงเงินเครดิตที่ ผจก. อนุมัติได้ (บาท) — <span className="font-normal text-gray-500">CREDIT_MANAGER_MAX_OVER_LIMIT_AMT</span>
                        </label>
                        <ThaiNumberInput
                          decimals={0}
                          min={0}
                          value={creditManagerMaxOverLimitAmt}
                          onChange={setCreditManagerMaxOverLimitAmt}
                          className="w-full p-2.5 rounded-xl border border-gray-300 font-bold text-gray-800 text-right tabular-nums focus:border-[#0C447C] outline-none"
                        />
                        <p className="text-[11px] text-gray-500 mt-1">
                          ตั้งเป็น <span className="font-bold">0</span> = ผจก. อนุมัติได้ทุกรายการ · หาก &gt; 0 และยอดเกินวงเงินเกินค่านี้ จะส่งให้ผู้บริหารอนุมัติ
                        </p>
                      </div>

                      <div>
                        <label className="block font-bold text-gray-800 mb-1">
                          เพดานจำนวนลูกค้า/ทริปที่ ผจก. อนุมัติได้ (ราย) — <span className="font-normal text-gray-500">TRIP_MANAGER_MAX_CUSTOMERS</span>
                        </label>
                        <ThaiNumberInput
                          decimals={0}
                          min={0}
                          value={tripManagerMaxCustomers}
                          onChange={setTripManagerMaxCustomers}
                          className="w-full p-2.5 rounded-xl border border-gray-300 font-bold text-gray-800 text-right tabular-nums focus:border-[#0C447C] outline-none"
                        />
                        <p className="text-[11px] text-gray-500 mt-1">
                          ตั้งเป็น <span className="font-bold">0</span> = ผจก. อนุมัติได้ทุกรายการ · หาก &gt; 0 และจำนวนลูกค้าในทริปเกินค่านี้ จะส่งให้ผู้บริหารอนุมัติ
                        </p>
                      </div>
                    </div>
                  </div>

                  {/* Card 3: สัดส่วนรีเบท */}
                  <div className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 space-y-4 shadow-2xs">
                    <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-3 text-emerald-900 flex items-start gap-2">
                      <Percent size={16} className="text-emerald-700 shrink-0 mt-0.5" />
                      <div>
                        <div className="font-bold text-emerald-800 mb-0.5">นโยบายสัดส่วนเงินรีเบท (Rebate Split Ratio Policy)</div>
                        ค่าเริ่มต้นตามนโยบายบริษัทคือ ลูกค้า 100% / บริษัท 0% (รวมกันต้องได้ 100% เสมอ) · ยอดคงเหลือจากปีก่อนยังใช้เคลียร์ได้ตามปกติ
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      <div>
                        <label className="block font-bold text-gray-700 mb-1">
                          สัดส่วนเงินคืนลูกค้า (Customer Ratio %)
                        </label>
                        <div className="relative">
                          <input
                            type="number"
                            step="1"
                            min="0"
                            max="100"
                            value={customerRatio}
                            onChange={e => {
                              const val = e.target.value;
                              setCustomerRatio(val);
                              const n = parseFloat(val);
                              if (!isNaN(n) && n >= 0 && n <= 100) {
                                setCompanyRatio(String(100 - n));
                              }
                            }}
                            className="w-full p-2.5 pr-8 rounded-xl border border-gray-300 font-bold text-gray-800 focus:border-[#0C447C] outline-none"
                          />
                          <span className="absolute right-3 top-2.5 font-bold text-gray-400">%</span>
                        </div>
                        <p className="text-[11px] text-gray-500 mt-1">ค่าเริ่มต้น 100%</p>
                      </div>

                      <div>
                        <label className="block font-bold text-gray-700 mb-1">
                          สัดส่วนคงไว้ให้บริษัท (Company Ratio %)
                        </label>
                        <div className="relative">
                          <input
                            type="number"
                            step="1"
                            min="0"
                            max="100"
                            value={companyRatio}
                            onChange={e => {
                              const val = e.target.value;
                              setCompanyRatio(val);
                              const n = parseFloat(val);
                              if (!isNaN(n) && n >= 0 && n <= 100) {
                                setCustomerRatio(String(100 - n));
                              }
                            }}
                            className="w-full p-2.5 pr-8 rounded-xl border border-gray-300 font-bold text-gray-800 focus:border-[#0C447C] outline-none"
                          />
                          <span className="absolute right-3 top-2.5 font-bold text-gray-400">%</span>
                        </div>
                        <p className="text-[11px] text-gray-500 mt-1">ค่าเริ่มต้น 0%</p>
                      </div>
                    </div>
                  </div>

                  {/* Card 4: ผู้มีอำนาจกำหนดและอนุมัติ Pricelist & Costlist */}
                  <div className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 space-y-4 shadow-2xs">
                    <div className="bg-indigo-50 border border-indigo-200 rounded-xl p-3 text-indigo-950 flex items-start gap-2">
                      <UserCheck size={16} className="text-indigo-700 shrink-0 mt-0.5" />
                      <div>
                        <div className="font-bold text-indigo-900 mb-0.5">ผู้มีอำนาจกำหนดและอนุมัติ Pricelist / Costlist (ตามตำแหน่ง)</div>
                        กำหนดตำแหน่งหลักในผังองค์กร (ระดับผู้บริหาร) และผู้ช่วยได้ฝ่ายละ 1 ท่าน · เมื่อสร้างรอบใหม่จะต้องบันทึกเป็นฉบับร่าง ส่งขออนุมัติ และให้ผู้อนุมัติประกาศใช้ (ADMIN ดำเนินการแทนได้พร้อมบันทึก Audit)
                      </div>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      {/* Maker */}
                      <div className="rounded-xl border border-blue-200 bg-blue-50/30 p-3.5 space-y-2.5">
                        <div className="font-bold text-[#0C447C]">1. ผู้กำหนด Pricelist / Costlist (จัดทำ &amp; ส่งขออนุมัติ)</div>
                        <div>
                          <label className="block text-[11px] font-semibold text-gray-600 mb-1">
                            ตำแหน่งหลักตามผังองค์กร — <span className="font-normal">PRICING_MAKER_POSITION</span>
                          </label>
                          <select
                            aria-label="ตำแหน่งผู้กำหนด Pricelist และ Costlist"
                            value={pricingMakerPos}
                            onChange={e => setPricingMakerPos(e.target.value)}
                            className="w-full p-2 rounded-xl border border-gray-300 bg-white font-semibold text-gray-800 focus:border-[#0C447C] outline-none"
                          >
                            {(budgetOrgDirectory?.positions || []).map(p => (
                              <option key={p.PositionCode} value={p.PositionCode}>
                                {p.PositionName} ({p.PositionCode})
                              </option>
                            ))}
                            {!(budgetOrgDirectory?.positions || []).some(p => p.PositionCode === pricingMakerPos) && (
                              <option value={pricingMakerPos}>{pricingMakerPos}</option>
                            )}
                          </select>
                          {(() => {
                            const pos = (budgetOrgDirectory?.positions || []).find(p => p.PositionCode === pricingMakerPos);
                            const holders = pos?.holders || [];
                            return (
                              <div className="text-[11px] text-blue-900 mt-1">
                                ผู้ครองตำแหน่งปัจจุบัน:{' '}
                                <span className="font-bold">
                                  {holders.length > 0 ? holders.map(h => `${h.displayName} (@${h.username})`).join(', ') : 'ยังไม่มีผู้ครองตำแหน่ง'}
                                </span>
                              </div>
                            );
                          })()}
                        </div>
                        <div>
                          <label className="block text-[11px] font-semibold text-gray-600 mb-1">
                            ผู้ช่วยผู้กำหนดราคา (แต่งตั้งได้ 1 ท่าน · ไม่บังคับ)
                          </label>
                          <select
                            aria-label="ผู้ช่วยผู้กำหนด Pricelist และ Costlist"
                            value={pricingMakerAssistantUserId}
                            onChange={e => setPricingMakerAssistantUserId(e.target.value)}
                            className="w-full p-2 rounded-xl border border-gray-300 bg-white text-gray-800 focus:border-[#0C447C] outline-none"
                          >
                            <option value="">-- ไม่แต่งตั้งผู้ช่วย --</option>
                            {allActiveUsers.map(u => (
                              <option key={u.Id} value={String(u.Id)}>
                                {u.DisplayName} (@{u.Username}{u.PositionName ? ` · ${u.PositionName}` : ''})
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>

                      {/* Approver */}
                      <div className="rounded-xl border border-emerald-200 bg-emerald-50/30 p-3.5 space-y-2.5">
                        <div className="font-bold text-emerald-900">2. ผู้อนุมัติและประกาศใช้ Pricelist / Costlist</div>
                        <div>
                          <label className="block text-[11px] font-semibold text-gray-600 mb-1">
                            ตำแหน่งหลักตามผังองค์กร — <span className="font-normal">PRICING_APPROVER_POSITION</span>
                          </label>
                          <select
                            aria-label="ตำแหน่งผู้อนุมัติ Pricelist และ Costlist"
                            value={pricingApproverPos}
                            onChange={e => setPricingApproverPos(e.target.value)}
                            className="w-full p-2 rounded-xl border border-gray-300 bg-white font-semibold text-gray-800 focus:border-[#0C447C] outline-none"
                          >
                            {(budgetOrgDirectory?.positions || []).map(p => (
                              <option key={p.PositionCode} value={p.PositionCode}>
                                {p.PositionName} ({p.PositionCode})
                              </option>
                            ))}
                            {!(budgetOrgDirectory?.positions || []).some(p => p.PositionCode === pricingApproverPos) && (
                              <option value={pricingApproverPos}>{pricingApproverPos}</option>
                            )}
                          </select>
                          {(() => {
                            const pos = (budgetOrgDirectory?.positions || []).find(p => p.PositionCode === pricingApproverPos);
                            const holders = pos?.holders || [];
                            return (
                              <div className="text-[11px] text-emerald-900 mt-1">
                                ผู้ครองตำแหน่งปัจจุบัน:{' '}
                                <span className="font-bold">
                                  {holders.length > 0 ? holders.map(h => `${h.displayName} (@${h.username})`).join(', ') : 'ยังไม่มีผู้ครองตำแหน่ง'}
                                </span>
                              </div>
                            );
                          })()}
                        </div>
                        <div>
                          <label className="block text-[11px] font-semibold text-gray-600 mb-1">
                            ผู้ช่วยผู้อนุมัติ (แต่งตั้งได้ 1 ท่าน · ไม่บังคับ)
                          </label>
                          <select
                            aria-label="ผู้ช่วยผู้อนุมัติ Pricelist และ Costlist"
                            value={pricingApproverAssistantUserId}
                            onChange={e => setPricingApproverAssistantUserId(e.target.value)}
                            className="w-full p-2 rounded-xl border border-gray-300 bg-white text-gray-800 focus:border-[#0C447C] outline-none"
                          >
                            <option value="">-- ไม่แต่งตั้งผู้ช่วย --</option>
                            {allActiveUsers.map(u => (
                              <option key={u.Id} value={String(u.Id)}>
                                {u.DisplayName} (@{u.Username}{u.PositionName ? ` · ${u.PositionName}` : ''})
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>
                    </div>

                    {/* Costlist Allowed Org Positions (wf.PositionAccessPolicy) */}
                    {isAdmin && (
                      <div className="pt-4 border-t border-slate-200 space-y-3">
                        <div className="bg-rose-50 border border-rose-200 rounded-xl p-3 text-rose-950 flex items-start gap-2">
                          <Lock size={16} className="text-rose-700 shrink-0 mt-0.5" />
                          <div className="text-xs leading-relaxed">
                            <div className="font-bold text-rose-900 mb-0.5">
                              ตำแหน่งที่มีสิทธิ์เข้าถึงตารางราคาทุน (Costlist)
                            </div>
                            <div>
                              <strong>ADMIN เข้าถึงได้ทุกหน้า/ทุกรายงานเสมอ</strong> · การเลือกตำแหน่งด้านล่างมีผลทันทีกับ{' '}
                              <strong>หน้า Costlist, คอลัมน์ราคาทุนใน Pricelist, รายงาน Costlist และ API <code>/api/costbook/*</code></strong>
                            </div>
                          </div>
                        </div>

                        {costlistFeedback && (
                          <div
                            className={`rounded-xl px-3 py-2 text-xs font-semibold flex items-center gap-2 border ${
                              costlistFeedback.type === 'ok'
                                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                                : 'bg-red-50 border-red-200 text-red-700'
                            }`}
                          >
                            {costlistFeedback.type === 'ok' ? <CheckCircle2 size={14} /> : <AlertCircle size={14} />}
                            <span>{costlistFeedback.text}</span>
                          </div>
                        )}

                        {costlistLoading ? (
                          <div className="text-xs text-gray-400 py-4 text-center">กำลังโหลดรายชื่อตำแหน่งในผังองค์กร...</div>
                        ) : costlistPositions.length === 0 ? (
                          <div className="text-xs text-gray-500 py-3 px-3 rounded-xl bg-gray-50 border border-gray-200">
                            ยังไม่มีข้อมูลตำแหน่งในผังองค์กร หรือระบบยังไม่พร้อม
                          </div>
                        ) : (
                          (() => {
                            const grouped = new Map<string, CostlistPositionDirectoryItem[]>();
                            for (const pos of costlistPositions) {
                              const tierLabel = pos.tier != null ? `ระดับ ${pos.tier}` : 'ไม่ระบุระดับ';
                              const unitLabel = pos.orgUnit ? ` · ${pos.orgUnit}` : '';
                              const groupKey = `${tierLabel}${unitLabel}`;
                              if (!grouped.has(groupKey)) grouped.set(groupKey, []);
                              grouped.get(groupKey)!.push(pos);
                            }
                            const isCostlistDirty =
                              JSON.stringify([...costlistAllowed].sort()) !== JSON.stringify([...costlistSavedAllowed].sort());

                            const togglePosition = (code: string) => {
                              setCostlistFeedback(null);
                              setCostlistAllowed(prev =>
                                prev.includes(code) ? prev.filter(c => c !== code) : [...prev, code]
                              );
                            };

                            const handleSaveCostlistPositions = async () => {
                              if (costlistSaving) return;
                              if (costlistAllowed.length === 0) {
                                setCostlistFeedback({ type: 'err', text: 'กรุณาเลือกอย่างน้อย 1 ตำแหน่งที่มีสิทธิ์เข้าถึง Costlist' });
                                return;
                              }
                              setCostlistSaving(true);
                              setCostlistFeedback(null);
                              try {
                                const res = await saveCostlistAccess(costlistAllowed);
                                const saved = Array.isArray(res.allowedPositions) ? res.allowedPositions : costlistAllowed;
                                setCostlistAllowed(saved);
                                setCostlistSavedAllowed(saved);
                                setCostlistFeedback({
                                  type: 'ok',
                                  text: `บันทึกสิทธิ์ตำแหน่ง Costlist เรียบร้อยแล้ว (${saved.length} ตำแหน่ง)`,
                                });
                              } catch (err: unknown) {
                                setCostlistFeedback({
                                  type: 'err',
                                  text: (err as Error)?.message || 'บันทึกสิทธิ์ตำแหน่ง Costlist ไม่สำเร็จ',
                                });
                              } finally {
                                setCostlistSaving(false);
                              }
                            };

                            return (
                              <div className="space-y-3">
                                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                                  <span className="text-gray-600">
                                    เลือกแล้ว <strong className="text-rose-800">{costlistAllowed.length}</strong> จาก {costlistPositions.length} ตำแหน่ง
                                  </span>
                                  <div className="flex items-center gap-2">
                                    {isCostlistDirty && (
                                      <button
                                        type="button"
                                        disabled={costlistSaving}
                                        onClick={() => {
                                          setCostlistAllowed(costlistSavedAllowed);
                                          setCostlistFeedback(null);
                                        }}
                                        className="px-2.5 py-1.5 rounded-lg border border-gray-200 bg-white text-gray-600 hover:bg-gray-50 font-semibold"
                                      >
                                        คืนค่าที่บันทึกไว้
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      disabled={costlistSaving || !isCostlistDirty}
                                      onClick={handleSaveCostlistPositions}
                                      className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-rose-700 hover:bg-rose-800 text-white font-bold disabled:opacity-40 transition-colors cursor-pointer disabled:cursor-not-allowed"
                                    >
                                      <Save size={14} />
                                      <span>{costlistSaving ? 'กำลังบันทึก...' : 'บันทึกสิทธิ์ตำแหน่ง Costlist'}</span>
                                    </button>
                                  </div>
                                </div>

                                <div className="space-y-2.5 max-h-72 overflow-y-auto pr-1">
                                  {Array.from(grouped.entries()).map(([groupLabel, list]) => (
                                    <div key={groupLabel} className="rounded-xl border border-slate-200 bg-slate-50/50 p-2.5">
                                      <div className="text-[11px] font-bold text-slate-600 mb-2">{groupLabel}</div>
                                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                                        {list.map(pos => {
                                          const checked = costlistAllowed.includes(pos.positionCode);
                                          const usersCount = pos.activeUserCount ?? 0;
                                          return (
                                            <label
                                              key={pos.positionCode}
                                              className={`flex items-start gap-2 rounded-lg border px-2.5 py-2 text-xs cursor-pointer transition-colors ${
                                                checked
                                                  ? 'bg-rose-50 border-rose-300 text-rose-950'
                                                  : 'bg-white border-slate-200 text-gray-700 hover:bg-slate-50'
                                              }`}
                                            >
                                              <input
                                                type="checkbox"
                                                checked={checked}
                                                disabled={costlistSaving}
                                                onChange={() => togglePosition(pos.positionCode)}
                                                className="mt-0.5 accent-rose-700 rounded"
                                              />
                                              <div className="min-w-0 flex-1">
                                                <div className="font-semibold leading-tight truncate">{pos.positionName}</div>
                                                <div className="flex items-center gap-1.5 text-[10px] text-gray-500 mt-0.5">
                                                  <span className="font-mono">{pos.positionCode}</span>
                                                  <span>·</span>
                                                  <span className={usersCount > 0 ? 'text-emerald-700 font-semibold' : 'text-gray-400'}>
                                                    {usersCount > 0 ? `${usersCount} คน` : 'ว่าง'}
                                                  </span>
                                                </div>
                                              </div>
                                            </label>
                                          );
                                        })}
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              </div>
                            );
                          })()
                        )}
                      </div>
                    )}
                  </div>

                  {/* Card 5: ผู้ลงนามอนุมัติเอกสารใบสั่งจอง (AI / 119) */}
                  <div className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 space-y-3 shadow-2xs">
                    <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 text-amber-950 flex items-start gap-2">
                      <ShieldAlert size={16} className="text-amber-700 shrink-0 mt-0.5" />
                      <div>
                        <div className="font-bold text-amber-900 mb-0.5">ผู้ลงนามอนุมัติเอกสารใบสั่งจอง (AI / 119) ใน WinSpeed</div>
                        ระบบจะลงชื่อผู้ดำรงตำแหน่งนี้ในช่อง <code className="font-mono text-[11px]">dbo.SOHD.Appvid</code> สำหรับเอกสารอนุมัติ AI ทุกใบ (ส่วนผู้กดทำรายการจริงยังคงถูกบันทึกใน Audit Trail) และจะบล็อกการออก AI ทันทีหากตำแหน่งว่าง ซ้ำซ้อน หรือยังไม่ผูก EmpID
                      </div>
                    </div>

                    <div className="max-w-lg">
                      <label className="block text-[11px] font-semibold text-gray-600 mb-1">
                        ตำแหน่งหลักตามผังองค์กร — <span className="font-normal">NATIVE_AI_APPROVER_POSITION</span>
                      </label>
                      <select
                        aria-label="ตำแหน่งผู้ลงนามอนุมัติเอกสาร AI"
                        value={nativeAiApproverPos}
                        onChange={e => setNativeAiApproverPos(e.target.value)}
                        className="w-full p-2 rounded-xl border border-gray-300 bg-white font-semibold text-gray-800 focus:border-[#0C447C] outline-none"
                      >
                        {(budgetOrgDirectory?.positions || []).map(p => (
                          <option key={p.PositionCode} value={p.PositionCode}>
                            {p.PositionName} ({p.PositionCode})
                          </option>
                        ))}
                        {!(budgetOrgDirectory?.positions || []).some(p => p.PositionCode === nativeAiApproverPos) && (
                          <option value={nativeAiApproverPos}>{nativeAiApproverPos}</option>
                        )}
                      </select>
                      {(() => {
                        const pos = (budgetOrgDirectory?.positions || []).find(p => p.PositionCode === nativeAiApproverPos);
                        const holders = pos?.holders || [];
                        const missingEmp = holders.some(h => !h.empId);
                        const failClosed = holders.length !== 1 || missingEmp;
                        return (
                          <div className="mt-2 space-y-1.5">
                            <div className="text-[11px] text-slate-700">
                              ผู้ลงนามที่จะใช้บนเอกสาร AI:{' '}
                              <span className="font-bold">
                                {holders.length > 0
                                  ? holders.map(h => `${h.displayName} (@${h.username}${h.empCode ? ` · ${h.empCode}` : ' · ยังไม่ผูก EmpID'})`).join(', ')
                                  : 'ยังไม่มีผู้ครองตำแหน่ง'}
                              </span>
                            </div>
                            {failClosed && (
                              <div className="flex items-center gap-1.5 rounded-lg border border-red-200 bg-red-50 px-2.5 py-1.5 text-[11px] font-semibold text-red-700">
                                <AlertCircle size={13} className="shrink-0" />
                                {holders.length === 0
                                  ? 'คำเตือน Fail-Closed: ตำแหน่งนี้ยังไม่มีผู้ดำรงตำแหน่ง การออก AI จะถูกระงับจนกว่าจะตั้งค่าครบถ้วน'
                                  : holders.length > 1
                                    ? 'คำเตือน Fail-Closed: พบผู้ดำรงตำแหน่งมากกว่า 1 คน การออก AI จะถูกระงับเพื่อป้องกันการลงนามซ้ำซ้อน'
                                    : 'คำเตือน Fail-Closed: ผู้ดำรงตำแหน่งยังไม่มีรหัสพนักงาน WinSpeed (EmpID)'}
                              </div>
                            )}
                          </div>
                        );
                      })()}
                    </div>
                  </div>
                </div>
              )}

              {/* TAB 2: คลัง · ขนส่ง · ตั๋วคุม · ของแถม */}
              {activeTab === 'ops-logistics' && (
                <div className="space-y-4 text-xs">
                  {/* Card 1: กำหนดรับสินค้า */}
                  <div className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 space-y-4 shadow-2xs">
                    <div className="bg-blue-50 border border-blue-200 rounded-xl p-3 text-blue-900 flex items-start gap-2">
                      <Calendar size={16} className="text-[#0C447C] shrink-0 mt-0.5" />
                      <div>
                        <div className="font-bold text-[#0C447C] mb-0.5">นโยบายกำหนดวันรับสินค้า (Pickup Due Policy)</div>
                        กำหนดวันรับสินค้าค่าเริ่มต้นนับจากบิล Confirmation พร้อม Lead time ขั้นต่ำสำหรับการนัดหมายรถ
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                      <div>
                        <label className="block font-bold text-gray-700 mb-1">
                          จำนวนวันกำหนดรับค่าเริ่มต้น (วัน)
                        </label>
                        <input
                          type="number"
                          min="1"
                          max="365"
                          value={pickupDueDefaultDays}
                          onChange={e => setPickupDueDefaultDays(e.target.value)}
                          className="w-full p-2.5 rounded-xl border border-gray-300 font-bold text-gray-800 focus:border-[#0C447C] outline-none"
                        />
                        <p className="text-[11px] text-gray-500 mt-1">ค่าเริ่มต้นคือ 7 วันหลังยืนยันใบสั่งขาย</p>
                      </div>

                      <div>
                        <label className="block font-bold text-gray-700 mb-1">
                          Lead Time นัดหมายรถล่วงหน้า (วัน)
                        </label>
                        <input
                          type="number"
                          min="0"
                          max="60"
                          value={pickupLeadTimeDays}
                          onChange={e => setPickupLeadTimeDays(e.target.value)}
                          className="w-full p-2.5 rounded-xl border border-gray-300 font-bold text-gray-800 focus:border-[#0C447C] outline-none"
                        />
                        <p className="text-[11px] text-gray-500 mt-1">ค่าเริ่มต้น 1 วันสำหรับการจัดคิวโรงงาน</p>
                      </div>

                      <div>
                        <label className="block font-bold text-gray-700 mb-1">
                          ระยะเวลาขั้นต่ำก่อนรถลงทะเบียนชั่ง (นาที)
                        </label>
                        <input
                          type="number"
                          min="0"
                          max="240"
                          value={bookingMinLeadMinutes}
                          onChange={e => setBookingMinLeadMinutes(e.target.value)}
                          className="w-full p-2.5 rounded-xl border border-gray-300 font-bold text-gray-800 focus:border-[#0C447C] outline-none"
                        />
                        <p className="text-[11px] text-gray-500 mt-1">ตรวจจับเหตุการณ์เปิดบิลกระชั้นชิดหน้าด่าน (0 = ปิด, ค่าเริ่มต้น 15 นาที)</p>
                      </div>

                      <div>
                        <label className="block font-bold text-gray-700 mb-1">
                          เกณฑ์แจ้งเตือนเหตุการณ์ผิดกฎรายสัปดาห์ (เคส)
                        </label>
                        <input
                          type="number"
                          min="1"
                          max="1000"
                          value={incidentWeeklyThreshold}
                          onChange={e => setIncidentWeeklyThreshold(e.target.value)}
                          className="w-full p-2.5 rounded-xl border border-gray-300 font-bold text-gray-800 focus:border-[#0C447C] outline-none"
                        />
                        <p className="text-[11px] text-gray-500 mt-1">แจ้งเตือน ADMIN / MANAGER / ACCOUNTING / COUNTER_SALES เมื่อเกินเกณฑ์ (ค่าเริ่มต้น 30)</p>
                      </div>

                      <div className="sm:col-span-2 flex flex-wrap gap-4 pt-1">
                        <label className="inline-flex items-center gap-2 text-xs font-bold text-gray-700 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={incidentAutoVerifyEnabled}
                            onChange={e => setIncidentAutoVerifyEnabled(e.target.checked)}
                          />
                          เปิดระบบ Auto-Verify ปิดเหตุการณ์ผิดกฎอัตโนมัติ (เมื่อ WinSpeed 116/107/AI จบสมบูรณ์)
                        </label>
                        <label className="inline-flex items-center gap-2 text-xs font-bold text-gray-700 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={incidentWeeklyLineEnabled}
                            onChange={e => setIncidentWeeklyLineEnabled(e.target.checked)}
                          />
                          ส่งแจ้งเตือน LINE OA เมื่อเหตุการณ์ผิดกฎรายสัปดาห์เกินเกณฑ์
                        </label>
                        <label className="inline-flex items-center gap-2 text-xs font-bold text-gray-700 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={autoAiOnDraftPromoteEnabled}
                            onChange={e => setAutoAiOnDraftPromoteEnabled(e.target.checked)}
                          />
                          ออกใบอนุมัติ AI อัตโนมัติเมื่อยืนยันใบสั่งจองร่างใน Sale-App (AUTO_AI_ON_DRAFT_PROMOTE_ENABLED)
                        </label>
                      </div>

                      <div>
                        <label className="block font-bold text-gray-700 mb-1">
                          ปุ่มตัวเลือกกำหนดรับ (วัน)
                        </label>
                        <input
                          type="text"
                          value={pickupDueOptions}
                          onChange={e => setPickupDueOptions(e.target.value)}
                          className="w-full p-2.5 rounded-xl border border-gray-300 font-mono text-gray-800 focus:border-[#0C447C] outline-none"
                          placeholder="7,15,30,45"
                        />
                        <p className="text-[11px] text-gray-500 mt-1">คั่นด้วยจุลภาค เช่น 7,15,30,45</p>
                      </div>
                    </div>

                    <div className="p-3.5 bg-gray-50 border border-gray-200 rounded-xl flex items-center justify-between">
                      <div>
                        <div className="font-bold text-gray-800">โหมดเข้มงวดวันกำหนดรับ (Pickup Strict Mode)</div>
                        <div className="text-[11px] text-gray-500">
                          {pickupStrictMode
                            ? 'เปิดใช้งาน: บล็อกไม่ให้ออกตั๋ว/โหลดสินค้าหากเกินกำหนดรับ'
                            : 'ปิดใช้งาน (ค่าเริ่มต้น): อนุญาตให้ดำเนินการต่อพร้อมแจ้งเตือนผู้ใช้งาน'}
                        </div>
                      </div>
                      <label className="relative inline-flex items-center cursor-pointer">
                        <input
                          type="checkbox"
                          checked={pickupStrictMode}
                          onChange={e => setPickupStrictMode(e.target.checked)}
                          className="sr-only peer"
                        />
                        <div className="w-11 h-6 bg-gray-200 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-[#0C447C]"></div>
                      </label>
                    </div>
                  </div>

                  {/* Card 2: เที่ยวรถขนส่ง & เครื่องชั่ง */}
                  <div className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 space-y-4 shadow-2xs">
                    <div className="bg-blue-50 border border-blue-200 rounded-xl p-3 text-blue-900 flex items-start gap-2">
                      <Scale size={16} className="text-[#0C447C] shrink-0 mt-0.5" />
                      <div>
                        <div className="font-bold text-[#0C447C] mb-0.5">เที่ยวรถขนส่ง · เกณฑ์หลายลูกค้า · สอบเทียบเครื่องชั่ง</div>
                        กำหนดพิกัดความจุต่อเที่ยว เกณฑ์น้ำหนักเกิน และช่วง Tolerance ส่วนต่างน้ำหนักเครื่องชั่ง
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                      <div>
                        <label className="block font-bold text-gray-700 mb-1">
                          พิกัดบรรทุกมาตรฐานต่อเที่ยว (ตัน)
                        </label>
                        <ThaiNumberInput
                          decimals={0}
                          min={0}
                          value={tripCapacityTon}
                          onChange={setTripCapacityTon}
                          className="w-full p-2.5 rounded-xl border border-gray-300 font-bold text-gray-800 text-right tabular-nums focus:border-[#0C447C] outline-none"
                        />
                        <p className="text-[11px] text-gray-500 mt-1">ค่าเริ่มต้น 50 ตัน</p>
                      </div>

                      <div>
                        <label className="block font-bold text-gray-700 mb-1">
                          Overload Tolerance สูงสุด (%)
                        </label>
                        <div className="relative">
                          <input
                            type="number"
                            step="0.5"
                            value={tripTolerancePct}
                            onChange={e => setTripTolerancePct(e.target.value)}
                            className="w-full p-2.5 pr-8 rounded-xl border border-gray-300 font-bold text-gray-800 focus:border-[#0C447C] outline-none"
                          />
                          <span className="absolute right-3 top-2.5 font-bold text-gray-400">%</span>
                        </div>
                        <p className="text-[11px] text-gray-500 mt-1">ค่าเริ่มต้น 5%</p>
                      </div>

                      <div>
                        <label className="block font-bold text-gray-700 mb-1">
                          น้ำหนักกระสอบมาตรฐาน (กก.)
                        </label>
                        <ThaiNumberInput
                          decimals={1}
                          min={0}
                          value={standardBagKg}
                          onChange={setStandardBagKg}
                          className="w-full p-2.5 rounded-xl border border-gray-300 font-bold text-gray-800 text-right tabular-nums focus:border-[#0C447C] outline-none"
                        />
                        <p className="text-[11px] text-gray-500 mt-1">1 ตัน = 20 กระสอบ (50.0 กก.)</p>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                      <div>
                        <label className="block font-bold text-gray-700 mb-1">Min Scale Tolerance (%)</label>
                        <div className="relative">
                          <input
                            type="number"
                            step="0.1"
                            value={minPct}
                            onChange={e => setMinPct(e.target.value)}
                            className="w-full p-2.5 pr-8 rounded-xl border border-gray-300 font-bold text-gray-800 focus:border-[#0C447C] outline-none"
                          />
                          <span className="absolute right-3 top-2.5 font-bold text-gray-400">%</span>
                        </div>
                        <p className="text-[10px] text-gray-400 mt-1">ค่าเริ่มต้น +2.0%</p>
                      </div>

                      <div>
                        <label className="block font-bold text-gray-700 mb-1">Max Scale Tolerance (%)</label>
                        <div className="relative">
                          <input
                            type="number"
                            step="0.1"
                            value={maxPct}
                            onChange={e => setMaxPct(e.target.value)}
                            className="w-full p-2.5 pr-8 rounded-xl border border-gray-300 font-bold text-gray-800 focus:border-[#0C447C] outline-none"
                          />
                          <span className="absolute right-3 top-2.5 font-bold text-gray-400">%</span>
                        </div>
                        <p className="text-[10px] text-gray-400 mt-1">ค่าเริ่มต้น +5.0%</p>
                      </div>

                      <div>
                        <label className="block font-bold text-gray-700 mb-1">
                          ลูกค้าหลายรายต่อ 1 Sale Trip ที่ต้องขออนุมัติ (ราย)
                        </label>
                        <input
                          type="number"
                          min="2"
                          max="50"
                          step="1"
                          value={tripMultiCustMin}
                          onChange={e => setTripMultiCustMin(e.target.value)}
                          className="w-full p-2.5 rounded-xl border border-gray-300 font-bold text-gray-800 focus:border-[#0C447C] outline-none"
                        />
                        <p className="text-[10px] text-gray-400 mt-1">ค่าเริ่มต้น 2 รายขึ้นไป</p>
                      </div>
                    </div>
                  </div>

                  {/* Card 3: ตั๋วคุม · การตัดตั๋ว · ของแถม */}
                  <div className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 space-y-4 shadow-2xs">
                    <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 text-amber-900 flex items-start gap-2">
                      <Ticket size={16} className="text-amber-700 shrink-0 mt-0.5" />
                      <div>
                        <div className="font-bold text-amber-800 mb-0.5">ตั๋วคุม · การจับคู่ใบตัดตั๋ว 116 · โควต้าของแถม</div>
                        เงื่อนไขแจ้งเตือนตั๋วคุมหมดอายุ ช่วงวันจับคู่ใบตัดตั๋ว และการยืม/ติดลบของแถม
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                      <div>
                        <label htmlFor="ticket-life-days" className="block font-bold text-gray-700 mb-1">
                          อายุมาตรฐานตั๋วปุ๋ย (วัน)
                        </label>
                        <input
                          id="ticket-life-days"
                          type="number"
                          min="1"
                          max="3650"
                          value={ticketLifeDays}
                          onChange={e => setTicketLifeDays(e.target.value)}
                          className="w-full p-2.5 rounded-xl border border-gray-300 font-bold text-gray-800 focus:border-[#0C447C] outline-none"
                        />
                        <p className="text-[11px] text-gray-500 mt-1">นับจากวันที่ใบสั่งขาย 104 (ปัจจุบัน {ticketLifeDays || '180'} วัน · ปรับเปลี่ยนได้ตลอดเวลา)</p>
                      </div>

                      <div>
                        <label htmlFor="ticket-alert-days" className="block font-bold text-gray-700 mb-1">
                          แจ้งเตือนล่วงหน้าก่อนตั๋วคุมหมดอายุ (วัน)
                        </label>
                        <input
                          id="ticket-alert-days"
                          type="number"
                          min="0"
                          max="365"
                          value={ticketAlertDays}
                          onChange={e => setTicketAlertDays(e.target.value)}
                          className="w-full p-2.5 rounded-xl border border-gray-300 font-bold text-gray-800 focus:border-[#0C447C] outline-none"
                        />
                        <p className="text-[11px] text-gray-500 mt-1">อายุมาตรฐาน {ticketLifeDays || '180'} วัน · หมดอายุแล้วยังใช้ได้พร้อมแจ้งเตือนและบันทึกเหตุการณ์ผิดกฎ</p>
                      </div>

                      <div>
                        <label htmlFor="ship-date-policy" className="block font-bold text-gray-700 mb-1">
                          ตัดตั๋ว 116 หลังวันส่งของ (ShipDate) ของใบสั่งขาย
                        </label>
                        <select id="ship-date-policy" value={shipDatePolicy} onChange={e => setShipDatePolicy(e.target.value)}
                          className="w-full p-2.5 rounded-xl border border-gray-300 font-bold text-gray-800 focus:border-[#0C447C] outline-none">
                          <option value="0">ไม่ตรวจ</option>
                          <option value="1">ให้ตัดได้ แต่เตือนและบันทึกเหตุการณ์ผิดกฎ (แนะนำ)</option>
                          <option value="2">ไม่ให้ตัด</option>
                        </select>
                        <p className="text-[11px] text-gray-500 mt-1">กรณีรถมารับหลังวันส่งของ</p>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 border-t border-gray-100 pt-3">
                      <div>
                        <label className="block font-bold text-gray-700 mb-1">ช่วงวันย้อนหลังตัดตั๋ว (วัน)</label>
                        <input
                          type="number"
                          min="0"
                          max="60"
                          value={settleWindowDays}
                          onChange={e => setSettleWindowDays(e.target.value)}
                          className="w-full p-2.5 rounded-xl border border-gray-300 font-bold text-gray-800 focus:border-[#0C447C] outline-none"
                        />
                        <p className="text-[11px] text-gray-500 mt-1">ก่อนวันสร้างรายการจอง (ค่าเริ่มต้น 3 วัน)</p>
                      </div>

                      <div>
                        <label className="block font-bold text-gray-700 mb-1">วันเริ่มใช้งานระบบ (Go-Live)</label>
                        <div className="w-full p-2.5 rounded-xl border border-blue-200 bg-blue-50/60 font-bold text-[#0C447C] flex items-center justify-between gap-2">
                          <span>{formatThaiDate(goLiveCutoff)}</span>
                          <span className="text-[10px] font-semibold bg-white border border-blue-200 px-1.5 py-0.5 rounded-full">
                            ค่ากลางระบบ
                          </span>
                        </div>
                        <p className="text-[11px] text-gray-500 mt-1">ตั้งค่าที่แท็บ &quot;ระบบ · ฐานข้อมูล · ประวัติ&quot;</p>
                      </div>

                      <div>
                        <label className="block font-bold text-gray-700 mb-1">ยืมของแถมได้สูงสุด (%)</label>
                        <input
                          type="number"
                          min="0"
                          max="100"
                          value={borrowMaxPct}
                          onChange={e => setBorrowMaxPct(e.target.value)}
                          className="w-full p-2.5 rounded-xl border border-gray-300 font-bold text-gray-800 focus:border-[#0C447C] outline-none"
                        />
                        <p className="text-[11px] text-gray-500 mt-1">ของโควต้าคงเหลือผู้ให้ยืม (ค่าเริ่มต้น 100%)</p>
                      </div>
                    </div>

                    <div className="bg-slate-50 border border-slate-300 rounded-xl p-3.5 space-y-2.5">
                      <div className="flex items-start gap-3">
                        <div className="mt-0.5 p-1.5 rounded-lg bg-red-100 text-red-700 shrink-0">
                          <Lock size={15} />
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-bold text-gray-800 text-xs sm:text-sm">
                              อนุญาตให้โควต้าของแถมติดลบได้ก่อน (GIVEAWAY_ALLOW_NEGATIVE_QUOTA)
                            </span>
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-red-100 text-red-800 border border-red-200">
                              <Lock size={10} /> ปิดถาวรตามนโยบาย (ห้ามเบิกติดลบ)
                            </span>
                          </div>
                          <p className="text-xs text-gray-600 mt-1">
                            ระบบบังคับตรวจ 2 ชั้นอย่างเคร่งครัด: (1) สต็อคกลางสุทธิ (WinSpeed − APP รอตัด − Draft ค้าง) ต้องเพียงพอ และ (2) โควต้าคงเหลือสุทธิของผู้เบิกต้องเพียงพอ หากไม่พอต้องขอยืมโควต้าก่อนเท่านั้น
                          </p>
                        </div>
                      </div>
                      {icStrictEffectiveDate && (
                        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-200 text-xs">
                          <span className="font-semibold text-gray-700">
                            วันเริ่มบังคับคิวพัก IC เกินโควต้า (GIVEAWAY_IC_STRICT_EFFECTIVE_DATE)
                          </span>
                          <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-lg bg-blue-50 text-[#0C447C] border border-blue-200 font-bold">
                            <Calendar size={12} /> {formatThaiDate(icStrictEffectiveDate)}
                          </span>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {/* TAB: งบประมาณ (Budget Plan) */}
              {activeTab === 'budget' && (
                <div className="space-y-4 text-xs">
                  <div className="bg-blue-50 border border-blue-200 rounded-xl p-3 text-blue-900 flex items-start gap-2">
                    <ClipboardList size={16} className="text-[#0C447C] shrink-0 mt-0.5" />
                    <div>
                      <div className="font-bold text-[#0C447C] mb-0.5">ตั้งค่านโยบายงบประมาณประจำปี (Budget Plan Policy)</div>
                      กำหนดลิมิตรายเดือนงานรับรองดูแลสารวัตรประจำเขต, ยอดตั้งต้นเงินดูแลตำรวจในท้องที่, ชื่อผู้ลงนามเริ่มต้น 3 ท่าน และชื่อผู้กำกับดูแลรายหมวด
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label className="block font-bold text-gray-700 mb-1">
                        ลิมิตงานรับรองดูแลสารวัตรประจำเขตต่างๆ (บาท/เดือน)
                      </label>
                      <ThaiMoneyInput
                        ariaLabel="ลิมิตงานรับรองดูแลสารวัตรประจำเขต"
                        value={budgetInspectorMonthlyLimit}
                        onChange={setBudgetInspectorMonthlyLimit}
                        className="font-bold text-[#0C447C]"
                      />
                      <p className="text-[11px] text-gray-500 mt-1">
                        ค่าเริ่มต้น 30,000.00 บาท/เดือน (คำนวณ 12 เดือน = {formatThaiMoney(Number(budgetInspectorMonthlyLimit || 0) * 12)} บาท/ปี)
                      </p>
                    </div>

                    <div>
                      <label className="block font-bold text-gray-700 mb-1">
                        ตัวเลขตั้งต้นเงินดูแลตำรวจในท้องที่ ** (บาท/ปี)
                      </label>
                      <ThaiMoneyInput
                        ariaLabel="ตัวเลขตั้งต้นเงินดูแลตำรวจในท้องที่"
                        value={budgetLocalPoliceDefault}
                        onChange={setBudgetLocalPoliceDefault}
                        className="font-bold text-[#0C447C]"
                      />
                      <p className="text-[11px] text-gray-500 mt-1">
                        ค่าตั้งต้นเมื่อสร้างแผนงบประมาณรายปี (สามารถปรับเปลี่ยนได้ในหน้าแผนงบประมาณแต่ละปี)
                      </p>
                    </div>
                  </div>

                  <div className="border-t border-gray-100 pt-3 space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="font-bold text-gray-800">ตำแหน่งผู้ลงนามในเอกสารตั้งงบประมาณ (3 ท่าน · ผูกตามตำแหน่งในผังองค์กร)</div>
                      <span className="text-[11px] text-gray-500">รูปแบบหัว/ท้ายลายเซ็นรายงานตั้งค่าเพิ่มเติมได้ที่แท็บ "แม่แบบ &amp; หัวกระดาษรายงาน"</span>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-start">
                      <OrgPositionApprovalSelect
                        label="1. ผู้ขอพิจารณาอนุมัติ (ตำแหน่ง)"
                        value={budgetSignerRequesterPos}
                        onChange={setBudgetSignerRequesterPos}
                        fallbackValue={budgetSignerRequesterFallbackPos}
                        onFallbackChange={setBudgetSignerRequesterFallbackPos}
                        positions={budgetOrgDirectory?.positions || []}
                        previewLabel="ผู้ขอฯ ที่ใช้งานจริง"
                      />
                      <OrgPositionApprovalSelect
                        label="2. ผู้อนุมัติ (ตำแหน่ง)"
                        value={budgetSignerApproverPos}
                        onChange={setBudgetSignerApproverPos}
                        fallbackValue={budgetSignerApproverFallbackPos}
                        onFallbackChange={setBudgetSignerApproverFallbackPos}
                        positions={budgetOrgDirectory?.positions || []}
                        previewLabel="ผู้อนุมัติที่ใช้งานจริง"
                      />
                      <OrgPositionApprovalSelect
                        label="3. รับทราบ (ตำแหน่ง)"
                        value={budgetSignerAcknowledgerPos}
                        onChange={setBudgetSignerAcknowledgerPos}
                        fallbackValue={budgetSignerAcknowledgerFallbackPos}
                        onFallbackChange={setBudgetSignerAcknowledgerFallbackPos}
                        positions={budgetOrgDirectory?.positions || []}
                        previewLabel="ผู้รับทราบที่ใช้งานจริง"
                      />
                    </div>
                  </div>

                  <div className="border-t border-gray-100 pt-3 space-y-2.5">
                    <div className="font-bold text-gray-800">ผู้กำกับดูแลค่าเริ่มต้นแต่ละหมวดงบประมาณ (หมวด 2–8 · เลือกจากผู้ใช้งาน Tier 1–3)</div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      {ANNUAL_BUDGET_SECTION_DEFS.filter(s => s.key !== 'promo_gifts').map(sec => {
                        const rawVal = budgetSupervisors[sec.key] || '';
                        const parts = rawVal ? rawVal.split('/').map(v => v.trim()).filter(Boolean) : [];
                        const first = parts[0] || '';
                        const second = parts[1] || '';
                        const mgrs = budgetOrgDirectory?.managers || [];
                        return (
                          <div key={sec.key} className="space-y-1">
                            <label className="block font-semibold text-gray-700">
                              {sec.sectionNo}. {sec.title}
                            </label>
                            <div className="grid grid-cols-2 gap-1.5">
                              <select
                                aria-label={`ผู้กำกับดูแลเริ่มต้นหมวด ${sec.sectionNo}`}
                                value={first}
                                onChange={e => {
                                  const joined = [e.target.value, second].filter(Boolean).join(' / ');
                                  setBudgetSupervisors(prev => ({ ...prev, [sec.key]: joined }));
                                }}
                                className="w-full p-2 rounded-lg border border-gray-300 bg-white text-gray-800 focus:border-[#0C447C] outline-none"
                              >
                                <option value="">-- เลือกผู้กำกับดูแล 1 --</option>
                                {first && !mgrs.some(m => m.DisplayName === first) && <option value={first}>{first}</option>}
                                {mgrs.map(m => (
                                  <option key={m.Id} value={m.DisplayName}>
                                    {m.DisplayName} (@{m.Username} · {m.PositionName})
                                  </option>
                                ))}
                              </select>
                              <select
                                aria-label={`ผู้กำกับดูแลร่วมเริ่มต้นหมวด ${sec.sectionNo}`}
                                value={second}
                                onChange={e => {
                                  const joined = [first, e.target.value].filter(Boolean).join(' / ');
                                  setBudgetSupervisors(prev => ({ ...prev, [sec.key]: joined }));
                                }}
                                className="w-full p-2 rounded-lg border border-gray-300 bg-white text-gray-800 focus:border-[#0C447C] outline-none"
                              >
                                <option value="">-- ผู้กำกับดูแลร่วม (ถ้ามี) --</option>
                                {second && !mgrs.some(m => m.DisplayName === second) && <option value={second}>{second}</option>}
                                {mgrs.map(m => (
                                  <option key={m.Id} value={m.DisplayName}>
                                    {m.DisplayName} (@{m.Username} · {m.PositionName})
                                  </option>
                                ))}
                              </select>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>
              )}

              {/* TAB 5: ประวัติ Version */}
              {activeTab === 'history' && (
                <div className="space-y-3 text-xs">
                  <div className="flex items-center justify-between">
                    <h4 className="font-bold text-gray-800 flex items-center gap-1.5">
                      <History size={16} className="text-[#0C447C]" /> ประวัตินโยบายล่าสุด (Policy Versions)
                    </h4>
                    <span className="text-[11px] text-gray-500">บันทึกอัตโนมัติลง wf.PolicyVersion & wf.PolicySnapshot</span>
                  </div>

                  {policySnapshots.length > 0 && (
                    <div className="mb-3">
                      <div className="text-[11px] font-bold text-[#0C447C] mb-1.5 flex items-center gap-1">
                        Coherent Policy Snapshots (Revision #{loadedRevision || 1})
                      </div>
                      <div className="border border-blue-100 bg-blue-50/40 rounded-xl overflow-hidden mb-3">
                        <table className="w-full text-left text-[11px]">
                          <thead className="bg-blue-100/60 text-blue-900 font-bold border-b border-blue-200">
                            <tr>
                              <th className="p-2">Policy Name</th>
                              <th className="p-2 text-center">Revision</th>
                              <th className="p-2">Effective From</th>
                              <th className="p-2">Updated By</th>
                              <th className="p-2">Reason</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-blue-100/50">
                            {policySnapshots.map((s, idx) => (
                              <tr key={idx} className="hover:bg-blue-50/80">
                                <td className="p-2 font-bold text-gray-800">{s.PolicyName}</td>
                                <td className="p-2 text-center font-bold text-[#0C447C]">Rev #{s.RevisionNumber}</td>
                                <td className="p-2 text-gray-600 font-mono text-[10px]">{s.EffectiveFrom ? formatThaiDate(s.EffectiveFrom, true) : '-'}</td>
                                <td className="p-2 text-gray-600">{s.CreatedBy}</td>
                                <td className="p-2 text-gray-500 truncate max-w-[140px]">{s.ReasonText || s.ReasonCode || '-'}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}

                  <div className="border border-gray-200 rounded-xl overflow-hidden">
                    <table className="w-full text-left text-[11px]">
                      <thead className="bg-gray-50 text-gray-600 font-bold border-b border-gray-200">
                        <tr>
                          <th className="p-2.5">นโยบาย</th>
                          <th className="p-2.5">Key</th>
                          <th className="p-2.5">เวอร์ชัน</th>
                          <th className="p-2.5">ค่าปัจจุบัน</th>
                          <th className="p-2.5">ผู้แก้ไข</th>
                          <th className="p-2.5">เหตุผล</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-100">
                        {policyVersions.length === 0 ? (
                          <tr>
                            <td colSpan={6} className="p-4 text-center text-gray-400">
                              ยังไม่มีประวัติการเปลี่ยนแปลง
                            </td>
                          </tr>
                        ) : (
                          policyVersions.map((v, idx) => (
                            <tr key={idx} className="hover:bg-gray-50/50">
                              <td className="p-2.5 font-bold text-gray-800">{v.PolicyName}</td>
                              <td className="p-2.5 font-mono text-gray-600">{v.SettingKey}</td>
                              <td className="p-2.5 text-center font-bold text-[#0C447C]">v{v.VersionNumber}</td>
                              <td className="p-2.5 font-mono text-gray-900 font-semibold">{v.NewValue}</td>
                              <td className="p-2.5 text-gray-600">{v.ChangedBy}</td>
                              <td className="p-2.5 text-gray-500 truncate max-w-[120px]">{v.ReasonText || v.ReasonCode || '-'}</td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {/* Mandatory Reason & Scheduling Section (Hidden on read-only History tab) */}
              {activeTab !== 'history' && (
                <div className="pt-3 border-t border-gray-200 bg-amber-50/60 rounded-xl p-4 space-y-2 border">
                  <div className="flex items-center justify-between text-xs font-bold text-amber-900">
                    <div className="flex items-center gap-1.5">
                      <ShieldAlert size={14} className="text-amber-700" /> ระบุเหตุผลและการบังคับใช้นโยบาย (Audit & Schedule)
                    </div>
                    {reasonCode === 'OTHER' && (
                      <span className="text-[10px] text-red-600 font-normal">
                        * ต้องระบุรายละเอียดอย่างน้อย 5 ตัวอักษร
                      </span>
                    )}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs">
                    <select
                      value={reasonCode}
                      onChange={e => setReasonCode(e.target.value)}
                      className="p-2 rounded-lg border border-amber-200 bg-white font-medium text-gray-800 outline-none focus:border-[#0C447C]"
                    >
                      <option value="">-- กรุณาเลือกเหตุผล (จำเป็น) --</option>
                      {reasonOptions.map(r => (
                        <option key={r.code} value={r.code}>
                          {r.label}
                        </option>
                      ))}
                    </select>

                    <input
                      type="text"
                      value={reasonText}
                      onChange={e => setReasonText(e.target.value)}
                      placeholder={reasonCode === 'OTHER' ? 'ระบุรายละเอียดเพิ่มเติม (จำเป็น อย่างน้อย 5 ตัวอักษร)' : 'บันทึกรายละเอียดเพิ่มเติม (ถ้ามี)'}
                      className={`p-2 rounded-lg border bg-white text-gray-800 outline-none ${
                        reasonCode === 'OTHER' && (!reasonText.trim() || reasonText.trim().length < 5)
                          ? 'border-red-400 focus:border-red-500'
                          : 'border-amber-200 focus:border-[#0C447C]'
                      }`}
                    />

                    <div className="flex items-center gap-1.5 bg-white px-2 py-1 rounded-lg border border-amber-200">
                      <span className="text-[11px] text-gray-500 shrink-0">มีผล:</span>
                      <div className="flex-1 min-w-0">
                        <ThaiDateTimePicker
                          value={effectiveFrom}
                          onChange={setEffectiveFrom}
                          placeholder="มีผลทันที (หรือระบุวัน-เวลา)"
                          className="w-full text-xs bg-transparent text-gray-800 outline-none py-0.5"
                        />
                      </div>
                    </div>
                  </div>
                  <div className="text-[10px] text-gray-500">
                    * กำหนดวันมีผล: หากเว้นว่าง นโยบายจะมีผลทันที (Immediate Effective) หรือระบุวันเวลาล่วงหน้าเพื่อจัดตารางล่วงหน้า (Scheduled Effective)
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        {/* Save Footer */}
        {activeTab !== 'history' && (
          <div className={`p-4 border-t border-gray-100 flex items-center justify-end gap-2 ${embedded ? 'bg-transparent px-0 pb-0' : 'bg-gray-50'}`}>
            {!embedded && (
              <button
                onClick={onClose}
                className="py-2.5 px-4 rounded-xl border border-gray-200 text-gray-600 font-semibold text-xs bg-white hover:bg-gray-100 transition"
              >
                ยกเลิก
              </button>
            )}
            <button
              onClick={handleSave}
              disabled={saving || loading}
              className="py-2.5 px-6 rounded-xl text-white font-bold text-xs bg-[#0C447C] hover:bg-[#093560] flex items-center justify-center gap-1.5 disabled:opacity-50 transition shadow-sm ml-auto"
            >
              <Save size={16} /> {saving ? 'กำลังบันทึก...' : 'บันทึกนโยบาย'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
