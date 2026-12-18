import { useUnsavedChanges } from '../../hooks/useUnsavedChanges';
import { confirmLeaveEditors } from '../../utils/unsaved-changes';
import { useEffect, useState, useMemo } from "react";
import {
  Plus,
  Save,
  Shield,
  History,
  Trash2,
  Lock,
  ShieldCheck,
  Crown,
  LayoutGrid,
  CheckCircle2,
  AlertTriangle,
} from "lucide-react";
import { RoleMembers } from "./RoleMembers";
import { req } from "../../services/api";
import { appConfirm } from "../ui/AppAlert";
import { formatThaiDate } from "../../utils/date";

export type RoleProfile = {
  Code: string;
  Name: string;
  BaseRole: string;
  permissions: string[];
  MemberCount?: number;
  Revision: number;
};

type Catalog = {
  roles: RoleProfile[];
  actions: Record<string, string[]>;
  menus: Record<string, string[]>;
  editable: string[];
};

type AuditEntry = {
  Id: number;
  ActorId: number;
  Action: string;
  Target: string;
  Detail: string;
  CreatedAt: string;
};

const auditNames: Record<string, string> = {
  ROLE_SAVE: "บันทึก Role",
  ROLE_DELETE: "ลบ Role",
  USER_ROLES: "แก้บทบาทรายบุคคล",
  BATCH_role: "เปลี่ยน Role",
  BATCH_status: "เปลี่ยนสถานะ",
  "BATCH_reset-password": "รีเซ็ตรหัสผ่าน",
  "BATCH_clear-line": "ล้างการผูก LINE",
};

const names: Record<string, string> = {
  "so.create": "สร้างบิลขาย",
  "so.edit": "แก้ไขบิลขาย",
  "so.cancel": "ยกเลิกบิล",
  "so.verify": "ตรวจบิล",
  "so.confirm": "ยืนยันบิล",
  "so.approve-native": "อนุมัติ AI",
  "so.create-native-delivery": "ออกใบสั่งขาย 104",
  "credit.approve-native": "อนุมัติเกินวงเงิน",
  "coupon.request116": "ยื่นขอตัดตั๋ว 116",
  "coupon.manual116": "ตัดตั๋ว 116",
  "invoice.post-native": "Post Invoice 107",
  "native.print-104": "พิมพ์ 104",
  "native.print-116": "พิมพ์ 116",
  "native.print-107": "พิมพ์ 107",
  "trip.view": "ดูเที่ยวรถ",
  "quotation.create": "สร้างใบเสนอราคา",
  "quotation.manage": "จัดการใบเสนอราคา",
  "coupon.settle": "ตัดยอดตั๋ว",
  "giveaway.budget": "จัดการงบของแถม",
  "roles.manage": "จัดการ Role และสมาชิก",
  "settings.manage": "ตั้งค่าแอปและแม่แบบรายงาน",
  "policy.manage": "จัดการนโยบายการอนุมัติ (ข้ามเครดิต / ทริปหลายลูกค้า)",
  "users.manage": "จัดการผู้ใช้",
  "access-as": "ทำรายการแทน",
  "database.switch": "สลับฐานใน session",
  "database.set-system": "ตั้งฐานระบบ",
  "giveaway.borrow": "ขอเบิกของแถม",
  "so.giveaway-fertilizer": "แถมสินค้าปุ๋ยสูตร/แม่ปุ๋ยในบิลขาย (กลุ่ม 7 & 9)",
  "edit-request.create": "ขอแก้ไขเอกสาร",
  "reports.manage": "จัดการแม่แบบและหัวกระดาษรายงาน",
  "budget.plan.create": "จัดทำและยื่นงบส่งเสริมการขายรายปี",
  "budget.plan.review": "ตรวจสอบงบส่งเสริมการขาย",
  "budget.plan.approve": "อนุมัติงบส่งเสริมการขาย",
  "so.control-ticket": "จำหน่ายตั๋วคุม",
  "master.manage": "จัดการข้อมูลหลัก (สินค้า/ลูกค้า/รถ/ของแถม)",
  "pricing.view": "ดูตารางราคาขาย (Pricelist)",
  "pricing.manage": "แก้ไขตารางราคาขายและ Sync WinSpeed",
  "cost.view": "ดูตารางราคาทุน (Costlist)",
  "cost.manage": "แก้ไขและเปิดใช้ราคาทุน (Costlist)",
  "rebate.approve-over-limit": "อนุมัติราคาขายต่ำกว่าเกณฑ์ Rebate (เกินกรอบ)",
  "rebate.evidence.verify": "ตรวจหลักฐานเวลาขนส่งสำหรับยอด Rebate ที่พักไว้",
  "rebate.conversion.request": "ยื่นคำขอแปลง Rebate เป็นตั๋ว",
  "rebate.conversion.approve": "พิจารณาคำขอแปลง Rebate เป็นตั๋ว",
  "rebate.convert": "แปลงยอด Rebate เป็นตั๋ว (ปิดรายการ/ตัดบัญชี)",
  "rebate.ticket-redeem": "ใช้ตั๋ว Rebate ตัดรับสินค้า",
  "rebate.ticket-extend": "ขยายวันหมดอายุตั๋ว Rebate",
  "rebate.aging-override": "อนุญาตข้ามเกณฑ์ Aging สำหรับ Rebate",
};

const PERMISSION_GROUPS: { title: string; keys: string[] }[] = [
  {
    title: "งานขาย & เอกสาร WinSpeed (103/104/116/107)",
    keys: [
      "so.create",
      "so.edit",
      "so.cancel",
      "so.verify",
      "so.confirm",
      "edit-request.create",
      "so.approve-native",
      "so.create-native-delivery",
      "credit.approve-native",
      "coupon.request116",
      "coupon.manual116",
      "invoice.post-native",
      "native.print-104",
      "native.print-116",
      "native.print-107",
    ],
  },
  {
    title: "เสนอราคา & ชุดตั๋วคุม",
    keys: ["quotation.create", "quotation.manage", "so.control-ticket", "coupon.settle"],
  },
  {
    title: "รีเบท (Rebate Pool · แปลงตั๋ว · หลักฐาน)",
    keys: [
      "rebate.approve-over-limit",
      "rebate.conversion.request",
      "rebate.conversion.approve",
      "rebate.convert",
      "rebate.evidence.verify",
      "rebate.ticket-redeem",
      "rebate.ticket-extend",
      "rebate.aging-override",
    ],
  },
  {
    title: "ของแถม & แผนงบประมาณ (Budget Plan)",
    keys: [
      "so.giveaway-fertilizer",
      "giveaway.borrow",
      "giveaway.budget",
      "budget.plan.create",
      "budget.plan.review",
      "budget.plan.approve",
    ],
  },
  {
    title: "คลัง / ขนส่ง / ชั่ง",
    keys: ["trip.view"],
  },
  {
    title: "ข้อมูลหลัก · ราคาขาย & ราคาทุน",
    keys: ["master.manage", "pricing.view", "pricing.manage", "cost.view", "cost.manage"],
  },
  {
    title: "รายงาน · ผู้ใช้งาน & ตั้งค่าระบบ",
    keys: [
      "reports.manage",
      "policy.manage",
      "users.manage",
      "roles.manage",
      "settings.manage",
      "access-as",
      "database.switch",
      "database.set-system",
    ],
  },
];

const SIDEBAR_MENU_GROUPS: {
  groupLabel: string;
  items: { key: string; label: string; sub: string }[];
}[] = [
  {
    groupLabel: "ภาพรวม",
    items: [
      { key: "dashboard", label: "Dashboard", sub: "ภาพรวมระบบ · แจ้งเตือน" },
      { key: "papertrail", label: "Paper Trail", sub: "Kanban · คิววันนัดรับ" },
    ],
  },
  {
    groupLabel: "งานขาย & โปรโมชัน",
    items: [
      { key: "sales", label: "ขาย", sub: "POS · สั่งขายปุ๋ย" },
      { key: "quotation", label: "เสนอราคา", sub: "ใบเสนอราคา (102) → บิล" },
      { key: "control-ticket", label: "ชุดตั๋วคุม", sub: "พร้อมใช้ · เตือนอายุ · ตามสังกัด" },
      { key: "rebate", label: "รีเบท (App)", sub: "Rebate Pool FIFO · แปลงตั๋ว · คำขอเคลม" },
      { key: "giveaway", label: "ของแถม", sub: "งบของแถมรายภาค · เบิก" },
      { key: "budget-plan", label: "Budget Plan", sub: "งบส่งเสริมการขายรายปี · แตกยอด · ตัดคุมงบ" },
    ],
  },
  {
    groupLabel: "คลัง / ขนส่ง / ชั่ง",
    items: [
      { key: "store", label: "คลัง / รับสินค้า", sub: "คิวนัดรับ · โหลดสินค้า · สถานะชั่งรถ" },
      { key: "stock", label: "สต๊อกปฏิบัติการ", sub: "ยอดคงเหลือ · พร้อมจ่าย" },
      { key: "aging", label: "บิลค้างส่ง", sub: "ติดตามจัดส่ง · อายุบิล" },
    ],
  },
  {
    groupLabel: "บัญชี & ตรวจสอบ",
    items: [
      { key: "accounting", label: "บัญชี", sub: "Sync WINSpeed · อนุมัติ CN" },
      { key: "recon", label: "กระทบยอด", sub: "ตรวจบิล ↔ ชั่ง ↔ บัญชี" },
      { key: "incidents", label: "เหตุการณ์ผิดกฎ", sub: "งานที่ไม่เป็นไปตามขั้นตอน · ผู้เกี่ยวข้อง" },
      { key: "reports", label: "รายงาน", sub: "ศูนย์รายงาน · Export" },
    ],
  },
  {
    groupLabel: "ข้อมูลหลัก & ราคา",
    items: [
      { key: "master", label: "ข้อมูลหลัก", sub: "สินค้า · ลูกค้า · ต้นทุน & ราคาขาย" },
    ],
  },
  {
    groupLabel: "ผู้ดูแลระบบ & ตั้งค่า",
    items: [
      { key: "admin", label: "ผู้ใช้งานและสิทธิ์", sub: "จัดการผู้ใช้งาน · บทบาท · ผังองค์กร · ผู้อนุมัติ" },
      { key: "app-settings", label: "App Settings", sub: "นโยบายระบบ · แม่แบบรายงาน" },
      { key: "ops", label: "สถานะระบบ", sub: "Health · Watchdog · Alert" },
    ],
  },
];

/** ลำดับบทบาทตามผังโครงสร้างองค์กร (ADMIN เป็น root ถัดมาคือผู้บริหาร C_LEVEL ไล่ลงมาถึงฝ่ายขาย) */
const ROLE_HIERARCHY_RANK: Record<string, number> = {
  ADMIN: 0,
  C_LEVEL: 1,
  MANAGER: 2,
  ACCOUNTING: 3,
  APPROVER: 4,
  WAREHOUSE: 5,
  WEIGHBRIDGE: 6,
  COUNTER_SALES: 7,
  SALES: 8,
  SEPARATION: 99,
};

function getRoleRank(role: RoleProfile): number {
  if (role.Code === "ADMIN") return 0;
  if (role.Code === "SEPARATION") return 999;
  if (ROLE_HIERARCHY_RANK[role.Code] !== undefined) {
    return ROLE_HIERARCHY_RANK[role.Code] * 10;
  }
  const baseRank = ROLE_HIERARCHY_RANK[role.BaseRole] ?? 90;
  return baseRank * 10 + 5;
}

const TIER_BADGES: Record<string, { label: string; class: string }> = {
  ADMIN: { label: "👑 Root", class: "bg-purple-100 text-purple-800 border-purple-200" },
  C_LEVEL: { label: "Executive (ผู้บริหาร)", class: "bg-blue-100 text-blue-800 border-blue-200" },
  MANAGER: { label: "Management (บริหารจัดการ)", class: "bg-indigo-100 text-indigo-800 border-indigo-200" },
  ACCOUNTING: { label: "Finance (การเงิน-บัญชี)", class: "bg-emerald-100 text-emerald-800 border-emerald-200" },
  APPROVER: { label: "Approval (สายอนุมัติ)", class: "bg-teal-100 text-teal-800 border-teal-200" },
  WAREHOUSE: { label: "Operations (คลังสินค้า)", class: "bg-amber-100 text-amber-800 border-amber-200" },
  WEIGHBRIDGE: { label: "Operations (เครื่องชั่ง)", class: "bg-orange-100 text-orange-800 border-orange-200" },
  COUNTER_SALES: { label: "Operations (หน้าร้าน)", class: "bg-sky-100 text-sky-800 border-sky-200" },
  SALES: { label: "Operations (ฝ่ายขาย)", class: "bg-slate-100 text-slate-800 border-slate-200" },
  SEPARATION: { label: "สิ้นสภาพพนักงาน", class: "bg-rose-100 text-rose-800 border-rose-200" },
};

export function RoleManagementPage({
  onViewRoleUsers,
  embedded = false,
}: {
  onViewRoleUsers?: (roleCode: string) => void;
  embedded?: boolean;
} = {}) {
  const [editing, setEditing] = useState(false);
  const [roleSearch, setRoleSearch] = useState(""),
    [permissionSearch, setPermissionSearch] = useState("");
  const [view, setView] = useState<"permissions" | "menus" | "members">("permissions");
  const [data, setData] = useState<Catalog | null>(null),
    [disabledMenus, setDisabledMenus] = useState<string[]>([]),
    [form, setForm] = useState<RoleProfile | null>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState(""),
    [history, setHistory] = useState<AuditEntry[] | null>(null);

  const savedRole = data?.roles.find(r => r.Code === form?.Code);
  const signature = (r: RoleProfile | null | undefined) => r ? JSON.stringify([r.Code, r.Name, r.BaseRole, [...r.permissions].sort()]) : '';
  const dirty = Boolean(form && (editing ? signature(form) !== signature(savedRole) : form.Code || form.Name));
  const releaseDraftGuard = useUnsavedChanges(dirty);

  // Sort roles according to organization hierarchy: ADMIN (Root) pinned at row 1, followed by C_LEVEL, MANAGER, etc.
  const { adminRole, hierarchicalRoles } = useMemo(() => {
    if (!data?.roles) return { adminRole: null, hierarchicalRoles: [] };
    const needle = roleSearch.trim().toLowerCase();
    const admin = data.roles.find(r => r.Code === "ADMIN") || null;
    const others = data.roles
      .filter(r => r.Code !== "ADMIN")
      .filter(r => !needle || (r.Name + " " + r.Code + " " + r.BaseRole).toLowerCase().includes(needle))
      .sort((a, b) => {
        const rankA = getRoleRank(a);
        const rankB = getRoleRank(b);
        if (rankA !== rankB) return rankA - rankB;
        return a.Name.localeCompare(b.Name, "th");
      });

    // Check if needle filters out admin
    const adminMatches = !needle || (admin && (admin.Name + " " + admin.Code).toLowerCase().includes(needle));
    return { adminRole: adminMatches ? admin : null, hierarchicalRoles: others };
  }, [data?.roles, roleSearch]);

  const groupedPermissions = useMemo(() => {
    const allActionKeys = Object.keys(data?.actions || {});
    const availableSet = new Set(allActionKeys);
    const assigned = new Set<string>();
    const needle = permissionSearch.trim().toLowerCase();
    const matches = (k: string) =>
      !needle || (k + " " + (names[k] || "")).toLowerCase().includes(needle);

    const groups = PERMISSION_GROUPS.map(g => {
      const allKeys = g.keys.filter(k => availableSet.has(k));
      allKeys.forEach(k => assigned.add(k));
      return { title: g.title, allKeys, visibleKeys: allKeys.filter(matches) };
    }).filter(g => g.visibleKeys.length > 0);

    const extraKeys = allActionKeys.filter(k => !assigned.has(k));
    const extraVisible = extraKeys.filter(matches);
    if (extraVisible.length > 0) {
      groups.push({ title: "สิทธิ์อื่นๆ", allKeys: extraKeys, visibleKeys: extraVisible });
    }
    return groups;
  }, [data?.actions, permissionSearch]);

  async function load() {
    try {
      setData(await req<Catalog>("/admin-management/roles"));
    } catch (e) {
      setError((e as Error).message);
    }
    req<{ disabled?: string[] }>("/menu-switches", { silent: true })
      .then(r => { if (Array.isArray(r?.disabled)) setDisabledMenus(r.disabled); })
      .catch(() => {});
  }

  useEffect(() => {
    load();
  }, []);

  async function save() {
    if (!form || busy) return;
    setBusy(true);
    setError("");
    try {
      await req("/admin-management/roles/" + form.Code, {
        method: "PUT",
        body: JSON.stringify({
          code: form.Code,
          name: form.Name,
          baseRole: form.BaseRole,
          permissions: form.permissions,
          expectedRevision: form.Revision,
        }),
      });
      setNotice(
        "บันทึก Role แล้ว มีผลกับ API ในคำขอถัดไป ผู้ใช้โหลดหน้าใหม่เพื่อปรับเมนู",
      );
      releaseDraftGuard();
      setForm(null);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className={`h-full overflow-auto p-3 sm:p-5 space-y-4 ${
        embedded ? "" : "bg-[#F1EFE8]"
      }`}
    >
      {!embedded && (
        <>
          <h1 className="text-2xl font-bold text-[#0C447C] flex gap-2">
            <Shield /> Role Management
          </h1>
          <p className="text-xs sm:text-sm text-slate-600">
            สร้าง Role จากบทบาทต้นแบบ ขอบเขตข้อมูลและกติกาอนุมัติใช้ตามต้นแบบ
            เลือกเปิด/ปิดสิทธิ์งานที่ระบบรองรับ
          </p>
        </>
      )}

      {error && (
        <p
          role="alert"
          className="text-red-700 bg-red-50 p-3 rounded-xl border border-red-200 text-xs sm:text-sm"
        >
          {error}
        </p>
      )}
      {notice && (
        <p
          role="status"
          className="text-green-700 bg-green-50 p-3 rounded-xl border border-green-200 text-xs sm:text-sm"
        >
          {notice}
        </p>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3 bg-white p-3 sm:p-4 rounded-xl border border-slate-200 shadow-xs">
        <div className="flex items-center gap-2">
          <button
            aria-label="สร้างบทบาทใหม่"
            title="สร้างบทบาทใหม่"
            className="action-add px-3 py-1.5 rounded-xl bg-[#0C447C] hover:bg-[#0a3866] text-white text-xs font-semibold flex items-center gap-1.5 shadow-xs transition-all"
            onClick={async () => {
              if (busy || !(await confirmLeaveEditors())) return;
              setEditing(false);
              setView("permissions");
              setForm({
                Code: "",
                Name: "",
                BaseRole: "SALES",
                permissions: Object.entries(data?.actions || {})
                  .filter(([, rs]) => rs.includes("SALES"))
                  .map(([k]) => k),
                Revision: 0,
              });
            }}
          >
            <Plus size={16} />
            <span>สร้างบทบาทใหม่</span>
          </button>

          {!embedded && (
            <button
              onClick={async () => {
                try {
                  setHistory(await req<AuditEntry[]>("/admin-management/history"));
                } catch (e) {
                  setError((e as Error).message);
                }
              }}
              className="flex items-center gap-1.5 px-3 py-1.5 border border-slate-200 rounded-xl bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold transition-colors"
            >
              <History size={15} />
              <span>ประวัติการเปลี่ยนแปลง</span>
            </button>
          )}
        </div>

        <p className="text-xs text-slate-400">
          บทบาททั้งหมด {data?.roles.length || 0} รายการ (ปรับปรุง Permission ได้ทุกตัวใน Catalog)
        </p>
      </div>

      <div className="grid md:grid-cols-[300px_minmax(0,1fr)] lg:grid-cols-[340px_minmax(0,1fr)] gap-4 items-start w-full">
        {/* Role List Sidebar */}
        <div className="bg-white rounded-2xl p-3.5 space-y-2.5 md:sticky md:top-0 border border-slate-200 shadow-xs">
          <input
            aria-label="ค้นหาบทบาท"
            placeholder="ค้นหาบทบาท…"
            value={roleSearch}
            onChange={(e) => setRoleSearch(e.target.value)}
            className="w-full rounded-xl border border-slate-200 p-2 text-xs sm:text-sm outline-none focus:ring-1 focus:ring-[#0C447C]"
          />
          <div className="max-h-56 md:max-h-[68vh] overflow-auto space-y-2.5">
            {/* Pinned Row #1: ADMIN (Root Role) */}
            {adminRole && (
              <div className="pb-2 border-b border-slate-200">
                <div className="flex items-center gap-1.5 text-[11px] font-bold text-purple-900 mb-1 px-1">
                  <Crown size={13} className="text-purple-600" />
                  <span>บทบาทผู้ดูแลระบบสูงสุด (Pinned Root)</span>
                </div>
                <button
                  key={adminRole.Code}
                  className={`block text-left w-full p-2.5 rounded-xl border transition-all ${
                    form?.Code === adminRole.Code
                      ? "border-purple-500 bg-purple-50/90 shadow-xs ring-1 ring-purple-400"
                      : "hover:bg-purple-50/40 border-purple-200 bg-purple-50/20"
                  }`}
                  onClick={async () => {
                    if (busy || !(await confirmLeaveEditors())) return;
                    setEditing(true);
                    setView("permissions");
                    setForm({ ...adminRole });
                    setError("");
                  }}
                >
                  <div className="flex items-center justify-between gap-1">
                    <div className="flex items-center gap-1.5">
                      <Lock size={12} className="text-purple-700 shrink-0" />
                      <b className="text-xs sm:text-sm text-purple-950 font-bold">{adminRole.Name}</b>
                    </div>
                    <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-purple-200 text-purple-900 border border-purple-300">
                      👑 Root (สงวนสิทธิ์)
                    </span>
                  </div>
                  <small className="block text-purple-800 text-[11px] mt-1 font-medium">
                    {adminRole.Code} · เปิด {adminRole.permissions.length}/{Object.keys(data?.actions || {}).length} สิทธิ์ · สมาชิก {adminRole.MemberCount || 0} คน
                  </small>
                </button>
              </div>
            )}

            {/* Hierarchical Roles: C_LEVEL -> MANAGER -> ACCOUNTING -> APPROVER -> Operations -> SALES */}
            <div className="space-y-1.5">
              <div className="text-[11px] font-bold text-slate-500 mb-1 px-1 flex items-center justify-between">
                <span>ผังบทบาทตามโครงสร้างองค์กร</span>
                <span>({hierarchicalRoles.length} บทบาท)</span>
              </div>
              {hierarchicalRoles.map((p) => {
                const isSep = p.Code === "SEPARATION";
                const tier = isSep ? TIER_BADGES.SEPARATION : (TIER_BADGES[p.BaseRole] || { label: p.BaseRole, class: "bg-slate-100 text-slate-700 border-slate-200" });
                return (
                  <button
                    key={p.Code}
                    className={`block text-left w-full p-2.5 rounded-xl border transition-all ${
                      form?.Code === p.Code
                        ? isSep
                          ? "border-rose-500 bg-rose-50/80 shadow-xs ring-1 ring-rose-400"
                          : "border-blue-500 bg-blue-50/80 shadow-xs ring-1 ring-blue-400"
                        : isSep
                        ? "hover:bg-rose-50/30 border-rose-200 bg-rose-50/10"
                        : "hover:bg-slate-50 border-slate-200"
                    }`}
                    onClick={async () => {
                      if (busy || !(await confirmLeaveEditors())) return;
                      setEditing(true);
                      setView("permissions");
                      setForm({ ...p });
                      setError("");
                    }}
                  >
                    <div className="flex items-center justify-between gap-1">
                      <div className="flex items-center gap-1.5">
                        {isSep && <Lock size={12} className="text-rose-700 shrink-0" />}
                        <b className={`text-xs sm:text-sm ${isSep ? "text-rose-950 font-bold" : "text-slate-800"}`}>{p.Name}</b>
                      </div>
                      <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded border ${tier.class}`}>
                        {tier.label}
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-slate-500 text-[11px] mt-1">
                      <span className="font-mono text-[10px]">{p.Code} · {isSep ? "ไม่มีบทบาทต้นแบบ" : `ต้นแบบ ${p.BaseRole}`}</span>
                      <span>สมาชิก {p.MemberCount || 0} คน</span>
                    </div>
                  </button>
                );
              })}
              {hierarchicalRoles.length === 0 && !adminRole && (
                <div className="text-center py-6 text-slate-400 text-xs">
                  ไม่พบบทบาทที่ตรงกับคำค้นหา
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Form / Detail Area */}
        {!form && (
          <div className="bg-white rounded-2xl p-10 text-center text-slate-400 border border-slate-200 shadow-xs">
            <Shield className="mx-auto mb-3 text-[#0C447C]" size={36} />
            <h2 className="font-bold text-base text-[#0C447C]">
              เลือกบทบาทจากรายการด้านซ้ายเพื่อจัดการ
            </h2>
            <p className="text-xs mt-1.5 text-slate-500">
              กำหนด Permission ดูเมนูที่เข้าถึงได้ตามโครงสร้าง 6 หมวด หรือจัดสรรสมาชิกของบทบาทนั้น
            </p>
          </div>
        )}

        {form && data && (() => {
          const isAdmin = form.Code === "ADMIN";
          const isSeparation = form.Code === "SEPARATION";
          const isProtected = isAdmin || isSeparation;
          const allSideMenus = SIDEBAR_MENU_GROUPS.flatMap(g => g.items);
          const roleMenuSet = new Set(
            isSeparation
              ? []
              : isAdmin
              ? allSideMenus.map(m => m.key)
              : Object.entries(data.menus || {})
                  .filter(([, roles]) => Array.isArray(roles) && roles.includes(form.BaseRole))
                  .map(([k]) => k),
          );
          const accessibleCount = allSideMenus.filter(m => roleMenuSet.has(m.key)).length;

          return (
            <div className="bg-white p-4 sm:p-5 rounded-2xl space-y-4 min-w-0 border border-slate-200 shadow-xs">
              <header className="flex items-start justify-between gap-3 pb-3 border-b border-slate-100">
                <div>
                  <h2 className="font-bold text-lg text-[#0C447C] flex items-center gap-2">
                    {editing ? form.Name : "สร้างบทบาทใหม่"}
                    {isAdmin && (
                      <span className="text-xs px-2 py-0.5 rounded-full font-semibold bg-purple-100 text-purple-700">
                        System Root
                      </span>
                    )}
                    {isSeparation && (
                      <span className="text-xs px-2 py-0.5 rounded-full font-semibold bg-rose-100 text-rose-700 border border-rose-200">
                        สิ้นสภาพพนักงาน (Protected)
                      </span>
                    )}
                  </h2>
                  <p className="text-xs text-slate-500 mt-0.5">
                    {editing
                      ? `${form.Code} · ${isSeparation ? "ไม่มีบทบาทต้นแบบ" : `ต้นแบบ ${form.BaseRole}`} · สมาชิก ${form.MemberCount || 0} คน`
                      : "ตั้งชื่อ เลือกรหัสและต้นแบบ แล้วกำหนด Permission"}
                  </p>
                </div>

                {editing && (
                  <div className="flex items-center gap-2">
                    {isProtected ? (
                      <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold bg-slate-100 text-slate-600 border border-slate-200">
                        <Lock size={13} /> สิทธิ์หลักของระบบ (ลบไม่ได้)
                      </span>
                    ) : (
                      <button
                        title={
                          Boolean(form.MemberCount)
                            ? "ย้ายสมาชิกทั้งหมด รวมผู้ใช้ที่ปิดใช้งาน ก่อนลบ Role"
                            : "ลบ Role"
                        }
                        aria-label="ลบ Role"
                        className="action-delete p-2 rounded-xl text-red-600 hover:bg-red-50 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                        disabled={busy || Boolean(form.MemberCount)}
                        onClick={async () => {
                          if (!await appConfirm(`ยืนยันการลบ Role ${form.Name} (${form.Code})?`)) return;
                          setBusy(true);
                          setError("");
                          try {
                            await req("/admin-management/roles/" + form.Code, {
                              method: "DELETE",
                              body: JSON.stringify({
                                expectedRevision: form.Revision,
                              }),
                            });
                            setForm(null);
                            setNotice("ลบ Role แล้ว");
                            await load();
                          } catch (e) {
                            setError((e as Error).message);
                          } finally {
                            setBusy(false);
                          }
                        }}
                      >
                        <Trash2 size={18} />
                      </button>
                    )}
                  </div>
                )}
              </header>

              {isAdmin && (
                <div className="p-3.5 bg-blue-50/80 border border-blue-200 rounded-xl text-xs text-[#0C447C] flex items-center gap-2.5">
                  <ShieldCheck size={20} className="shrink-0 text-[#0C447C]" />
                  <div>
                    <strong className="block font-bold text-sm">Role: ADMIN ได้รับการสงวนไว้เป็นสิทธิ์หลักของระบบ</strong>
                    <span className="text-slate-600">ไม่สามารถแก้ไขหรือลบได้ เพื่อความปลอดภัยและความต่อเนื่องในการดูแลระบบ</span>
                  </div>
                </div>
              )}

              {isSeparation && (
                <div className="p-3.5 bg-rose-50/80 border border-rose-200 rounded-xl text-xs text-rose-900 flex items-center gap-2.5">
                  <Shield size={20} className="shrink-0 text-rose-700" />
                  <div>
                    <strong className="block font-bold text-sm">Role: SEPARATION ได้รับการสงวนไว้สำหรับพนักงานที่สิ้นสภาพการเป็นพนักงาน</strong>
                    <span className="text-slate-600">
                      ครอบคลุมการลาออก เกษียณ เลิกจ้าง หมดสัญญา หรือเสียชีวิต — ผู้ใช้จะถูกตั้งสถานะ Inactive ทันที ถอดสิทธิ์ทั้งหมด และไม่มีบทบาทต้นแบบ (ห้ามแก้ไขหรือลบ)
                    </span>
                  </div>
                </div>
              )}

              {editing && !isProtected && Boolean(form.MemberCount) && (
                <p className="text-xs text-amber-800 bg-amber-50 p-2.5 rounded-xl border border-amber-200 flex items-center justify-between">
                  <span>⚠️ ย้ายสมาชิกทั้งหมด ({form.MemberCount} คน รวมผู้ใช้ที่ปิดใช้งาน) ก่อนลบ Role</span>
                  <button
                    type="button"
                    onClick={() => setView("members")}
                    className="underline font-semibold ml-2 hover:text-amber-900"
                  >
                    ดูสมาชิก →
                  </button>
                </p>
              )}

              <div
                role="tablist"
                aria-label="รายละเอียด Role"
                className="flex flex-wrap gap-2 border-b border-slate-100 pb-2 text-xs sm:text-sm font-semibold"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={view === "permissions"}
                  className={`px-3 py-1.5 rounded-lg transition-colors ${
                    view === "permissions"
                      ? "bg-blue-50 text-[#0C447C] font-bold"
                      : "text-slate-500 hover:text-slate-800"
                  }`}
                  onClick={() => setView("permissions")}
                >
                  Permission ({isSeparation ? 0 : form.permissions.length})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={view === "menus"}
                  className={`px-3 py-1.5 rounded-lg transition-colors inline-flex items-center gap-1.5 ${
                    view === "menus"
                      ? "bg-blue-50 text-[#0C447C] font-bold"
                      : "text-slate-500 hover:text-slate-800"
                  }`}
                  onClick={() => setView("menus")}
                >
                  <LayoutGrid size={14} />
                  <span>เมนูที่เข้าถึงได้ ({accessibleCount}/{allSideMenus.length})</span>
                </button>
                {editing && (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={view === "members"}
                    className={`px-3 py-1.5 rounded-lg transition-colors ${
                      view === "members"
                        ? "bg-blue-50 text-[#0C447C] font-bold"
                        : "text-slate-500 hover:text-slate-800"
                    }`}
                    onClick={() => setView("members")}
                  >
                    สมาชิก ({form.MemberCount || 0})
                  </button>
                )}
              </div>

              <div
                hidden={view !== "permissions"}
                className="grid sm:grid-cols-3 gap-3.5 text-xs sm:text-sm"
              >
                <label className="block font-medium text-slate-700">
                  รหัส Role
                  <input
                    aria-label="รหัส Role"
                    disabled={editing || busy || isProtected}
                    className="border border-slate-200 rounded-xl p-2 block w-full mt-1 bg-white disabled:bg-slate-50 disabled:text-slate-500 uppercase font-mono text-xs"
                    value={form.Code}
                    onChange={(e) =>
                      setForm({ ...form, Code: e.target.value.toUpperCase() })
                    }
                  />
                </label>
                <label className="block font-medium text-slate-700">
                  ชื่อ Role
                  <input
                    disabled={editing || busy || isProtected}
                    className="border border-slate-200 rounded-xl p-2 block w-full mt-1 bg-white disabled:bg-slate-50 disabled:text-slate-500"
                    value={form.Name}
                    maxLength={100}
                    onChange={(e) => setForm({ ...form, Name: e.target.value })}
                  />
                </label>
                <label className="block font-medium text-slate-700">
                  บทบาทต้นแบบ
                  <select
                    aria-label="บทบาทต้นแบบ"
                    className="border border-slate-200 rounded-xl p-2 block w-full mt-1 bg-white disabled:bg-slate-50 disabled:text-slate-500"
                    disabled={editing || busy || isProtected}
                    value={isSeparation ? "NONE" : form.BaseRole}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        BaseRole: e.target.value,
                        permissions: Object.entries(data.actions)
                          .filter(([, rs]) => rs.includes(e.target.value))
                          .map(([k]) => k),
                      })
                    }
                  >
                    {isSeparation ? (
                      <option value="NONE">— ไม่มีบทบาทต้นแบบ (สิ้นสภาพ) —</option>
                    ) : (
                      [
                        "SALES",
                        "COUNTER_SALES",
                        "WAREHOUSE",
                        "WEIGHBRIDGE",
                        "APPROVER",
                        "ACCOUNTING",
                        "MANAGER",
                        "C_LEVEL",
                        "ADMIN",
                      ].map((x) => (
                        <option key={x} value={x}>{x}</option>
                      ))
                    )}
                  </select>
                </label>
                <p className="text-[11px] leading-relaxed text-slate-400 sm:col-span-3">
                  * เลือกได้ทุก Permission ใน Catalog ต้นแบบใช้กำหนดค่าเริ่มต้น เมนูหลัก และฐานกติกาขอบเขตข้อมูล
                  ผู้ใช้หลาย Role ได้รับสิทธิ์รวมกัน (Union)
                </p>
              </div>

              {editing && view === "members" && (
                <RoleMembers
                  key={form.Code}
                  code={form.Code}
                  onViewRoleUsers={onViewRoleUsers}
                  onChanged={async () => {
                    const fresh = await req<Catalog>("/admin-management/roles");
                    setData(fresh);
                    setForm((prev) =>
                      prev
                        ? {
                            ...prev,
                            MemberCount:
                              fresh.roles.find((r) => r.Code === prev.Code)
                                ?.MemberCount || 0,
                          }
                        : null,
                    );
                  }}
                />
              )}

              {view === "menus" && (
                <div className="space-y-3 pt-1">
                  <div className="rounded-xl border border-blue-200 bg-blue-50/60 p-3 text-xs text-slate-700 flex flex-wrap items-center justify-between gap-2">
                    <span>
                      เมนูด้านล่างกำหนดตาม <strong>บทบาทต้นแบบ ({isSeparation ? "สิ้นสภาพ" : form.BaseRole})</strong> เรียงตาม 6 หมวดใน Sidebar
                      (หากเมนูใดถูกปิดสวิตช์ทั้งระบบไว้ที่ <strong>App Settings → เปิด/ปิดเมนูและรายงาน</strong> จะแสดงป้ายเตือนสีส้ม)
                    </span>
                    <span className="font-bold text-[#0C447C]">
                      เข้าถึงได้ {accessibleCount}/{allSideMenus.length} เมนู
                    </span>
                  </div>
                  <div className="grid md:grid-cols-2 gap-3">
                    {SIDEBAR_MENU_GROUPS.map(grp => {
                      const grpCount = grp.items.filter(it => roleMenuSet.has(it.key)).length;
                      return (
                        <div key={grp.groupLabel} className="rounded-xl border border-slate-200 bg-slate-50/50 p-3 space-y-2">
                          <div className="flex items-center justify-between text-xs font-bold text-slate-800 border-b border-slate-200 pb-1.5">
                            <span>{grp.groupLabel}</span>
                            <span className="text-[11px] font-semibold text-slate-500">
                              {grpCount}/{grp.items.length} เมนู
                            </span>
                          </div>
                          <div className="space-y-1.5">
                            {grp.items.map(item => {
                              const allowed = roleMenuSet.has(item.key);
                              const globallyOff = !isAdmin && disabledMenus.includes(item.key);
                              return (
                                <div
                                  key={item.key}
                                  className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-2 text-xs ${
                                    allowed
                                      ? globallyOff
                                        ? "bg-amber-50 border-amber-300"
                                        : "bg-white border-emerald-200"
                                      : "bg-slate-100/70 border-slate-200 opacity-60"
                                  }`}
                                >
                                  <div className="min-w-0">
                                    <div className="font-semibold text-slate-800 truncate">{item.label}</div>
                                    <div className="text-[10px] text-slate-500 truncate">{item.sub}</div>
                                  </div>
                                  {allowed ? (
                                    globallyOff ? (
                                      <span className="shrink-0 inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 border border-amber-300">
                                        <AlertTriangle size={11} /> ปิดทั้งระบบที่ App Settings
                                      </span>
                                    ) : (
                                      <span className="shrink-0 inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">
                                        <CheckCircle2 size={11} /> เข้าถึงได้
                                      </span>
                                    )
                                  ) : (
                                    <span className="shrink-0 text-[10px] font-semibold px-2 py-0.5 rounded-full bg-slate-200 text-slate-600">
                                      ไม่ได้รับสิทธิ์
                                    </span>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              <div hidden={view !== "permissions"} className="space-y-3.5 pt-2">
                <input
                  aria-label="ค้นหา Permission"
                  placeholder="ค้นหาสิทธิ์การทำงาน…"
                  value={permissionSearch}
                  onChange={(e) => setPermissionSearch(e.target.value)}
                  className="w-full border border-slate-200 rounded-xl p-2.5 text-xs sm:text-sm outline-none focus:ring-1 focus:ring-[#0C447C]"
                />
                <div className="space-y-3">
                  <div className="font-bold text-xs sm:text-sm text-slate-800">
                    Permission การปฏิบัติงาน · เปิด {isSeparation ? 0 : form.permissions.length}/{Object.keys(data.actions).length} รายการ {isProtected && "(สงวนไว้ - แก้ไขไม่ได้)"}
                  </div>

                  {groupedPermissions.length === 0 ? (
                    <p className="text-xs text-slate-400 text-center py-6 border border-dashed rounded-xl">
                      ไม่พบสิทธิ์ที่ตรงกับคำค้นหา &quot;{permissionSearch}&quot;
                    </p>
                  ) : (
                    groupedPermissions.map((grp) => {
                      const enabledInGroup = grp.allKeys.filter((k) =>
                        isSeparation ? false : isAdmin ? true : form.permissions.includes(k),
                      ).length;
                      return (
                        <fieldset key={grp.title} className="rounded-xl border border-slate-200 bg-slate-50/40 p-3 space-y-2.5">
                          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-2">
                            <legend className="font-bold text-xs sm:text-sm text-[#0C447C]">
                              {grp.title}{" "}
                              <span className="text-xs font-semibold text-slate-500">
                                (เปิด {enabledInGroup}/{grp.allKeys.length})
                              </span>
                            </legend>
                            {!isProtected && (
                              <div className="flex items-center gap-1.5 text-[11px]">
                                <button
                                  type="button"
                                  disabled={busy || enabledInGroup === grp.allKeys.length}
                                  onClick={() => {
                                    const merged = new Set([...form.permissions, ...grp.allKeys]);
                                    setForm({ ...form, permissions: [...merged] });
                                  }}
                                  className="px-2 py-0.5 rounded-lg border border-slate-200 bg-white text-slate-700 font-semibold hover:bg-blue-50 hover:text-[#0C447C] disabled:opacity-40"
                                >
                                  เลือกทั้งหมวด
                                </button>
                                <button
                                  type="button"
                                  disabled={busy || enabledInGroup === 0}
                                  onClick={() => {
                                    const removeSet = new Set(grp.allKeys);
                                    setForm({
                                      ...form,
                                      permissions: form.permissions.filter((p) => !removeSet.has(p)),
                                    });
                                  }}
                                  className="px-2 py-0.5 rounded-lg border border-slate-200 bg-white text-slate-600 font-semibold hover:bg-rose-50 hover:text-rose-700 disabled:opacity-40"
                                >
                                  ล้างหมวด
                                </button>
                              </div>
                            )}
                          </div>
                          <div className="grid sm:grid-cols-2 gap-2">
                            {grp.visibleKeys.map((key) => {
                              const isChecked = isSeparation
                                ? false
                                : isAdmin
                                ? true
                                : form.permissions.includes(key);
                              return (
                                <label
                                  key={key}
                                  className={`flex gap-2.5 p-2.5 border rounded-xl text-xs transition-colors bg-white ${
                                    isAdmin
                                      ? "bg-purple-50/40 border-purple-200 cursor-default"
                                      : isSeparation
                                      ? "bg-slate-50 border-slate-200 opacity-60 cursor-not-allowed"
                                      : isChecked
                                      ? "bg-blue-50/50 border-blue-200 cursor-pointer"
                                      : "border-slate-200 hover:bg-slate-50 cursor-pointer"
                                  }`}
                                >
                                  <input
                                    type="checkbox"
                                    disabled={busy || isProtected}
                                    checked={isChecked}
                                    onChange={(e) =>
                                      setForm({
                                        ...form,
                                        permissions: e.target.checked
                                          ? [...form.permissions, key]
                                          : form.permissions.filter((p) => p !== key),
                                      })
                                    }
                                    className="accent-[#0C447C] rounded mt-0.5"
                                  />
                                  <div className="min-w-0">
                                    <b className="text-slate-800 block">{names[key] || key}</b>
                                    <small className="block text-slate-400 font-mono text-[10px]">
                                      {key}
                                    </small>
                                    {(key === "cost.view" || key === "cost.manage") && (
                                      <span className="mt-1 inline-flex items-center gap-1 rounded-md bg-rose-50 border border-rose-200 px-1.5 py-0.5 text-[10px] font-medium text-rose-800 leading-snug">
                                        ควบคุมตามตำแหน่งในผังองค์กรที่ App Settings → ขาย · ราคา · เครดิต (ADMIN เข้าถึงได้เสมอ)
                                      </span>
                                    )}
                                  </div>
                                </label>
                              );
                            })}
                          </div>
                        </fieldset>
                      );
                    })
                  )}
                </div>

                <div className="pt-3 border-t border-slate-100 flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setForm(null)}
                    className="px-4 py-2 border border-slate-200 rounded-xl text-xs sm:text-sm font-semibold hover:bg-slate-50 text-slate-600 transition-colors"
                  >
                    ปิด
                  </button>
                  {isProtected ? (
                    <span className={`text-xs font-semibold px-4 py-2 rounded-xl border ${
                      isAdmin
                        ? "text-purple-700 bg-purple-50 border-purple-200"
                        : "text-rose-700 bg-rose-50 border-rose-200"
                    }`}>
                      Role {form.Code} ได้รับการสงวนไว้ (ไม่ต้องบันทึก)
                    </span>
                  ) : (
                    <button
                      type="button"
                      disabled={busy || !form.Code || !form.Name}
                      onClick={save}
                      className="px-4 py-2 bg-[#0C447C] hover:bg-[#0a3866] text-white rounded-xl text-xs sm:text-sm font-semibold flex items-center gap-1.5 shadow-xs disabled:opacity-40 transition-all"
                    >
                      <Save size={16} />
                      <span>{busy ? "กำลังบันทึก…" : "บันทึก Role"}</span>
                    </button>
                  )}
                </div>
              </div>
            </div>
          );
        })()}
      </div>

      {history && (
        <div className="fixed inset-0 z-50 bg-black/40 backdrop-blur-xs p-4 flex items-center justify-center">
          <div className="bg-white rounded-2xl max-w-5xl w-full max-h-[90vh] p-6 overflow-auto space-y-4 border border-slate-200 shadow-2xl">
            <div className="flex items-center justify-between pb-2 border-b">
              <h2 className="text-lg font-bold text-[#0C447C] flex items-center gap-2">
                <History size={18} />
                ประวัติการแก้ไขบทบาทล่าสุด (100 รายการ)
              </h2>
              <button
                onClick={() => setHistory(null)}
                className="text-slate-400 hover:text-slate-600 text-sm"
              >
                ✕ ปิด
              </button>
            </div>
            <table className="w-full text-xs text-left">
              <thead className="bg-slate-50 text-slate-500 text-[11px]">
                <tr>
                  <th className="p-2">เวลา</th>
                  <th className="p-2">ผู้กระทำ</th>
                  <th className="p-2">คำสั่ง</th>
                  <th className="p-2">เป้าหมาย</th>
                  <th className="p-2">รายละเอียด</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {history.map((h) => (
                  <tr key={h.Id}>
                    <td className="p-2 text-slate-400 font-mono text-[10px]">
                      {formatThaiDate(h.CreatedAt, true)}
                    </td>
                    <td className="p-2 font-mono">User #{h.ActorId}</td>
                    <td className="p-2 font-semibold text-[#0C447C]">
                      {auditNames[h.Action] || h.Action}
                    </td>
                    <td className="p-2">{h.Target}</td>
                    <td className="p-2 text-slate-500 max-w-xs truncate">{h.Detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
