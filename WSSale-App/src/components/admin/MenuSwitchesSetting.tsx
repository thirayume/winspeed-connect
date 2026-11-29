import { useEffect, useMemo, useState } from 'react';
import {
  BarChart3,
  Database,
  LayoutDashboard,
  Search,
  Settings,
  ShoppingCart,
  Warehouse,
} from 'lucide-react';
import { req } from '../../services/api';
import { useUnsavedChanges } from '../../hooks/useUnsavedChanges';
import { AdminReportCatalogModal } from './AdminReportCatalogModal';

/** Owner, 20 Nov 2026: ADMIN switches any menu (and, through the report catalog, any report) on or off. */
type MenuMeta = { label: string; sub: string };

const MENU_META: Record<string, MenuMeta> = {
  papertrail: { label: 'Paper Trail', sub: 'Kanban · คิววันนัดรับ' },
  sales: { label: 'ขาย', sub: 'POS · สั่งขายปุ๋ย' },
  quotation: { label: 'เสนอราคา', sub: 'ใบเสนอราคา (102) → บิล' },
  'control-ticket': { label: 'ชุดตั๋วคุม', sub: 'พร้อมใช้ · เตือนอายุ · ตามสังกัด' },
  voucher: { label: 'ชุดตั๋วคุม — รายชื่อตามสังกัด', sub: 'แท็บย่อยในเมนูชุดตั๋วคุม' },
  rebate: { label: 'รีเบท (App)', sub: 'Rebate Pool FIFO · แปลงตั๋ว · คำขอเคลม' },
  giveaway: { label: 'ของแถม', sub: 'งบของแถมรายภาค · เบิก' },
  'budget-plan': { label: 'Budget Plan — แผนงบประมาณประจำปี', sub: 'งบส่งเสริมการขายรายปี · แตกยอด · ตัดคุมงบ' },
  store: { label: 'คลัง / รับสินค้า', sub: 'คิวนัดรับ · โหลดสินค้า · สถานะชั่งรถ' },
  stock: { label: 'สต๊อกปฏิบัติการ', sub: 'ยอดคงเหลือ · พร้อมจ่าย' },
  aging: { label: 'บิลค้างส่ง', sub: 'ติดตามจัดส่ง · อายุบิล' },
  accounting: { label: 'บัญชี', sub: 'Sync WINSpeed · อนุมัติ CN' },
  recon: { label: 'กระทบยอด', sub: 'ตรวจบิล ↔ ชั่ง ↔ บัญชี' },
  incidents: { label: 'เหตุการณ์ผิดกฎ', sub: 'งานที่ไม่เป็นไปตามขั้นตอน · ผู้เกี่ยวข้อง' },
  reports: { label: 'รายงาน', sub: 'ศูนย์รายงาน · Export Excel / PDF' },
  master: { label: 'ข้อมูลหลัก', sub: 'สินค้า · ลูกค้า · ต้นทุน & ราคาขาย' },
  policy: { label: 'นโยบายอนุมัติ', sub: 'อำนาจอนุมัติ · วงเงิน' },
  ops: { label: 'สถานะระบบ', sub: 'Health · Watchdog · Alert' },
  org: { label: 'ผังองค์กร', sub: 'แท็บในเมนูผู้ใช้งานและสิทธิ์' },
  beneficiaries: { label: 'จัดการสิทธิ์ตั๋วร่วม', sub: 'แท็บในเมนูผู้ใช้งานและสิทธิ์' },
};

const SIDEBAR_GROUPS: {
  label: string;
  color: string;
  Icon: typeof LayoutDashboard;
  keys: string[];
}[] = [
  { label: 'ภาพรวม', color: 'text-blue-700', Icon: LayoutDashboard, keys: ['papertrail'] },
  {
    label: 'งานขาย & โปรโมชัน',
    color: 'text-indigo-700',
    Icon: ShoppingCart,
    keys: ['sales', 'quotation', 'control-ticket', 'voucher', 'rebate', 'giveaway', 'budget-plan'],
  },
  { label: 'คลัง / ขนส่ง / ชั่ง', color: 'text-orange-700', Icon: Warehouse, keys: ['store', 'stock', 'aging'] },
  { label: 'บัญชี & ตรวจสอบ', color: 'text-emerald-700', Icon: BarChart3, keys: ['accounting', 'recon', 'incidents', 'reports'] },
  { label: 'ข้อมูลหลัก & ราคา', color: 'text-purple-700', Icon: Database, keys: ['master', 'policy'] },
  { label: 'ผู้ดูแลระบบ & ตั้งค่า', color: 'text-slate-700', Icon: Settings, keys: ['ops', 'org', 'beneficiaries'] },
];

type Switches = { disabled: string[]; switchable?: string[]; alwaysOn?: string[] };

export function MenuSwitchesSetting() {
  const [data, setData] = useState<Switches | null>(null);
  const [disabled, setDisabled] = useState<string[]>([]);
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [reportsOpen, setReportsOpen] = useState(false);
  const dirty = Boolean(data) && [...disabled].sort().join() !== [...(data?.disabled || [])].sort().join();
  useUnsavedChanges(dirty || busy);

  useEffect(() => {
    let live = true;
    req<Switches>('/menu-switches', { silent: true })
      .then(r => { if (live) { setData(r); setDisabled(r.disabled); } })
      .catch(() => { if (live) setError('อ่านการเปิด/ปิดเมนูไม่สำเร็จ'); });
    return () => { live = false; };
  }, []);

  async function save() {
    if (!dirty || busy) return;
    setBusy(true); setError(''); setMessage('');
    try {
      const r = await req<Switches & { message: string }>('/menu-switches', { method: 'PUT', body: JSON.stringify({ disabled }), silent: true });
      setData(d => ({ ...(d || {}), disabled: r.disabled })); setDisabled(r.disabled); setMessage(r.message || 'บันทึกแล้ว');
    } catch (e) { setError(e instanceof Error ? e.message : 'บันทึกไม่สำเร็จ'); } finally { setBusy(false); }
  }

  const menus = data?.switchable || [];
  const enabledCount = menus.filter(k => !disabled.includes(keyOrSelf(k))).length;

  const grouped = useMemo(() => {
    const q = search.trim().toLowerCase();
    const switchableSet = new Set(menus);
    const assigned = new Set<string>();
    const matches = (key: string) => {
      if (!q) return true;
      const m = MENU_META[key];
      return `${key} ${m?.label || ''} ${m?.sub || ''}`.toLowerCase().includes(q);
    };

    const groups = SIDEBAR_GROUPS.map(g => {
      const allInGroup = g.keys.filter(k => switchableSet.has(k));
      allInGroup.forEach(k => assigned.add(k));
      const visibleKeys = allInGroup.filter(matches);
      return { ...g, allKeys: allInGroup, visibleKeys };
    }).filter(g => g.visibleKeys.length > 0);

    const extraAll = menus.filter(k => !assigned.has(k));
    const extraVisible = extraAll.filter(matches);
    if (extraVisible.length > 0) {
      groups.push({
        label: 'เมนูอื่นๆ',
        color: 'text-slate-700',
        Icon: Settings,
        keys: extraAll,
        allKeys: extraAll,
        visibleKeys: extraVisible,
      });
    }
    return groups;
  }, [menus, search]);

  const setGroupEnabled = (keys: string[], enable: boolean) => {
    setMessage('');
    setDisabled(prev => {
      const keySet = new Set(keys);
      const withoutGroup = prev.filter(k => !keySet.has(k));
      return enable ? withoutGroup : [...withoutGroup, ...keys];
    });
  };

  return (
    <section className="rounded-2xl border border-blue-200 bg-white p-5 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="font-bold text-[#0C447C]">เปิด/ปิดเมนูทั้งระบบ และรายงาน</h2>
          <p className="text-sm text-gray-600 mt-1">
            สวิตช์ระดับทั้งระบบ (Kill-Switch): เมนูที่ปิดจะหายไปจากผู้ใช้ทุกคน ยกเว้น ADMIN ที่ยังเห็นเพื่อเปิดกลับ โดยไม่กระทบสิทธิ์ RBAC ของบทบาท
            · เมนู Dashboard, ผู้ใช้งานและสิทธิ์ และ App Settings ปิดไม่ได้
          </p>
        </div>
        {menus.length > 0 && (
          <span className="shrink-0 text-xs font-bold px-3 py-1 rounded-full bg-blue-50 text-[#0C447C] border border-blue-200">
            เปิดอยู่ {enabledCount}/{menus.length} เมนู
          </span>
        )}
      </div>

      {menus.length > 0 && (
        <div className="relative">
          <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
          <input
            type="search"
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="ค้นหาชื่อเมนู หรือรหัสเมนู..."
            aria-label="ค้นหาเมนู"
            className="w-full sm:w-80 rounded-xl border border-slate-200 pl-9 pr-3 py-2 text-sm outline-none focus:ring-1 focus:ring-[#0C447C]"
          />
        </div>
      )}

      {!data && !error && <p className="text-sm text-gray-500">กำลังโหลด...</p>}

      {menus.length > 0 && (
        <div className="space-y-4" aria-label="รายการเมนู">
          {grouped.length === 0 ? (
            <p className="text-sm text-slate-500 py-4 text-center border border-dashed rounded-xl">
              ไม่พบเมนูที่ตรงกับคำค้นหา &quot;{search}&quot;
            </p>
          ) : (
            grouped.map(group => {
              const Icon = group.Icon;
              const groupOn = group.allKeys.filter(k => !disabled.includes(k)).length;
              return (
                <div key={group.label} className="rounded-xl border border-slate-200 bg-slate-50/50 p-3.5 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Icon size={16} className={group.color} />
                      <h3 className="font-bold text-sm text-slate-800">{group.label}</h3>
                      <span className="text-xs font-semibold text-slate-500">
                        (เปิด {groupOn}/{group.allKeys.length})
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 text-xs">
                      <button
                        type="button"
                        disabled={busy || groupOn === group.allKeys.length}
                        onClick={() => setGroupEnabled(group.allKeys, true)}
                        className="px-2.5 py-1 rounded-lg border border-slate-200 bg-white text-slate-700 font-semibold hover:bg-blue-50 hover:text-[#0C447C] disabled:opacity-40"
                      >
                        เปิดทั้งหมวด
                      </button>
                      <button
                        type="button"
                        disabled={busy || groupOn === 0}
                        onClick={() => setGroupEnabled(group.allKeys, false)}
                        className="px-2.5 py-1 rounded-lg border border-slate-200 bg-white text-slate-600 font-semibold hover:bg-amber-50 hover:text-amber-800 disabled:opacity-40"
                      >
                        ปิดทั้งหมวด
                      </button>
                    </div>
                  </div>
                  <ul className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                    {group.visibleKeys.map(key => {
                      const on = !disabled.includes(key);
                      const meta = MENU_META[key];
                      const label = meta?.label || key;
                      return (
                        <li key={key}>
                          <label
                            className={`flex items-center justify-between gap-3 rounded-lg border px-3 py-2.5 text-sm cursor-pointer bg-white transition-colors ${
                              on ? 'border-slate-200 hover:border-blue-300' : 'border-amber-300 bg-amber-50/90'
                            }`}
                          >
                            <span className="min-w-0">
                              <span className="font-semibold text-slate-800 block truncate">{label}</span>
                              {meta?.sub && (
                                <span className="block text-[11px] text-slate-500 truncate">{meta.sub}</span>
                              )}
                              <span className={`block text-[11px] font-semibold mt-0.5 ${on ? 'text-emerald-700' : 'text-amber-800'}`}>
                                {on ? '● เปิดใช้งาน' : '○ ปิดชั่วคราว'} · <span className="font-mono text-[10px] text-slate-400">{key}</span>
                              </span>
                            </span>
                            <input
                              type="checkbox"
                              aria-label={`เปิดเมนู ${label}`}
                              checked={on}
                              disabled={busy}
                              onChange={e => {
                                setMessage('');
                                setDisabled(d => (e.target.checked ? d.filter(k => k !== key) : [...d, key]));
                              }}
                              className="h-4 w-4 shrink-0 accent-[#0C447C]"
                            />
                          </label>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              );
            })
          )}
        </div>
      )}

      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
      {message && <p role="status" className="text-sm text-green-700">{message}</p>}

      <div className="flex flex-wrap gap-2 pt-1 border-t border-slate-100">
        <button
          type="button"
          onClick={save}
          disabled={!dirty || busy}
          className="rounded-lg bg-[#0C447C] px-4 py-2 text-sm font-semibold text-white disabled:opacity-50 hover:bg-blue-800"
        >
          บันทึกการเปิด/ปิดเมนู
        </button>
        <button
          type="button"
          onClick={() => setReportsOpen(true)}
          className="rounded-lg border border-[#0C447C] px-4 py-2 text-sm font-semibold text-[#0C447C] hover:bg-blue-50"
        >
          เปิด/ปิดรายงานแต่ละรายการ
        </button>
      </div>
      <AdminReportCatalogModal isOpen={reportsOpen} onClose={() => setReportsOpen(false)} onCatalogUpdated={() => {}} />
    </section>
  );
}

function keyOrSelf(k: string): string {
  return k;
}
