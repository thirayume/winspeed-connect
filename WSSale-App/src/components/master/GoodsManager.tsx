import { useEffect, useState, Fragment, useMemo } from 'react';
import { Package, Search, Image as ImageIcon, Edit2, Save, X, RefreshCw, Upload, Tag, ArrowUpDown, Ban, RotateCcw, Plus, Layers, Trash2 } from 'lucide-react';
import { fetchGoods, updateGood, toggleGoodStatus, fetchPrices, fetchGoodGroups, createGoodGroup, updateGoodGroup, deleteGoodGroup, createGood, fetchGoodUnits, deleteGoodPermanent, type GoodUnit } from '../../services/api';
import '../../store/app-store';
import { DataSummaryCard } from '../ui/DataSummaryCard';
import { appAlert, appConfirm } from '../ui/AppAlert';
import type { EMGood, EMGoodGroup, CurrentPrice } from '../../types';

import { Pagination, usePageSize } from '../ui/Pagination';
import { ImageLightboxModal } from '../ui/ImageLightboxModal';
import { ThaiNumberInput } from '../ui/ThaiNumberInput';
import { formatMoney, formatNumber, formatQty } from '../../utils/number';
export const GoodsManager = ({ onViewPrices }: { onViewPrices?: (target: { goodId: string; goodCode?: string; goodName?: string }) => void }) => {
  const [goods, setGoods] = useState<EMGood[]>([]);
  const [prices, setPrices] = useState<CurrentPrice[]>([]);
  const [goodGroups, setGoodGroups] = useState<EMGoodGroup[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<string>('ALL');
  const [showInactive, setShowInactive] = useState(false);
  const [lightbox, setLightbox] = useState<{ src: string; title: string; subtitle?: string } | null>(null);
  
  // Modals
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [showGroupsModal, setShowGroupsModal] = useState(false);
  const [creatingGood, setCreatingGood] = useState(false);
  const [newGoodForm, setNewGoodForm] = useState({
    GoodCode: '',
    GoodName: '',
    GoodGroupID: 1003,
    MainGoodUnitID: '' as number | '',
    TemplateGoodID: '' as string,
    BagPerTon: 20,
    WeightKgPerBag: 50,
    ImageUrl: '',
  });
  const [units, setUnits] = useState<GoodUnit[]>([]);

  // Groups management state
  const [newGroupCode, setNewGroupCode] = useState('');
  const [newGroupName, setNewGroupName] = useState('');
  const [editingGroupId, setEditingGroupId] = useState<number | null>(null);
  const [editingGroupName, setEditingGroupName] = useState('');
  const [groupSaving, setGroupSaving] = useState(false);
  
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editForm, setEditForm] = useState<Partial<EMGood>>({});
  const [saving, setSaving] = useState(false);

  const [statusModal, setStatusModal] = useState<{
    good: EMGood;
    targetStatus: 'A' | 'I';
  } | null>(null);
  const [statusLoading, setStatusLoading] = useState(false);

  // Pagination & Sorting
  const [currentPage, setCurrentPage] = useState(1);
  const [itemsPerPage, setItemsPerPage] = usePageSize('master-goods', 50);
  const [sortConfig, setSortConfig] = useState<{ key: string; direction: 'asc' | 'desc' }>({ key: 'default', direction: 'asc' });

  const pricedGoodIds = useMemo(() => {
    const set = new Set<string>();
    for (const p of prices) {
      const pr = Number(p.GoodPriceNet ?? (p as any).Price ?? 0);
      if (pr > 0 && p.GoodID) {
        set.add(String(p.GoodID));
      }
    }
    return set;
  }, [prices]);

  async function loadData() {
    setLoading(true);
    try {
      const [goodsData, pricesData, groupsData] = await Promise.all([
        fetchGoods({ includeInactive: showInactive }),
        fetchPrices({ custId: '' }),
        fetchGoodGroups().catch(() => [] as EMGoodGroup[]),
      ]);
      setGoods(goodsData);
      setPrices(pricesData);
      setGoodGroups(groupsData);
      fetchGoodUnits().then(setUnits).catch(() => setUnits([]));
    } catch (err) {
      console.error(err);
    }
    setLoading(false);
  }

  useEffect(() => {
    loadData();
  }, [showInactive]);

  // Canonical category ordering matching billing / SO (ยกเว้นส่งเสริมการขายที่ย้ายไปแท็บของแถม)
  const categoryOrder = [
    'ปุ๋ยสูตร บรรจุกระสอบ',
    'แม่ปุ๋ย บรรจุกระสอบ',
    'ภาชนะบรรจุ',
    'วัตถุดิบ',
    'ธาตุอาหาร',
  ];

  const categoryCounts = useMemo(() => {
    const counts = new Map<string, number>();
    goods.forEach(g => {
      const name = g.GoodGroupName || 'ไม่ระบุกลุ่ม';
      counts.set(name, (counts.get(name) || 0) + 1);
    });
    return counts;
  }, [goods]);

  const categories = useMemo(() => {
    const existing = Array.from(categoryCounts.keys());
    existing.sort((a, b) => {
      const idxA = categoryOrder.findIndex(c => a.includes(c) || c.includes(a));
      const idxB = categoryOrder.findIndex(c => b.includes(c) || c.includes(b));
      if (idxA !== -1 && idxB !== -1) return idxA - idxB;
      if (idxA !== -1) return -1;
      if (idxB !== -1) return 1;
      return a.localeCompare(b, 'th');
    });
    return existing;
  }, [categoryCounts]);

  const filteredGoods = useMemo(() => {
    return goods.filter(g => {
      const matchesSearch = (g.GoodCode ?? '').toLowerCase().includes(searchQuery.toLowerCase()) ||
                            (g.GoodName ?? '').toLowerCase().includes(searchQuery.toLowerCase());
      const gGroup = g.GoodGroupName || 'ไม่ระบุกลุ่ม';
      const matchesCategory = selectedCategory === 'ALL' || gGroup === selectedCategory;
      return matchesSearch && matchesCategory;
    });
  }, [goods, searchQuery, selectedCategory]);

  const sortedGoods = useMemo(() => {
    const sortableItems = [...filteredGoods];
    if (sortConfig.key === 'default') {
      sortableItems.sort((a, b) => {
        // 1. สินค้าที่มี Pricelist อยู่ก่อน
        const aHasPrice = pricedGoodIds.has(String(a.GoodID)) ? 1 : 0;
        const bHasPrice = pricedGoodIds.has(String(b.GoodID)) ? 1 : 0;
        if (aHasPrice !== bHasPrice) {
          return bHasPrice - aHasPrice; // มีราคา (1) ขึ้นก่อนไม่มีราคา (0)
        }
        // 2. เรียงตามกลุ่มสินค้า (GoodGroupName)
        const aGroup = a.GoodGroupName || 'ไม่ระบุกลุ่ม';
        const bGroup = b.GoodGroupName || 'ไม่ระบุกลุ่ม';
        const aIsUnassigned = aGroup === 'ไม่ระบุกลุ่ม' || aGroup === '000';
        const bIsUnassigned = bGroup === 'ไม่ระบุกลุ่ม' || bGroup === '000';
        if (aIsUnassigned !== bIsUnassigned) {
          return aIsUnassigned ? 1 : -1;
        }
        const groupCmp = aGroup.localeCompare(bGroup, 'th');
        if (groupCmp !== 0) return groupCmp;
        // 3. ตามด้วยรหัสสินค้า (GoodCode)
        return (a.GoodCode || '').localeCompare(b.GoodCode || '');
      });
    } else if (sortConfig.key) {
      sortableItems.sort((a, b) => {
        let aVal: any = a[sortConfig.key as keyof EMGood];
        let bVal: any = b[sortConfig.key as keyof EMGood];
        
        if (sortConfig.key === 'StockQty') {
          aVal = Number(aVal) || 0;
          bVal = Number(bVal) || 0;
        }

        if (aVal < bVal) return sortConfig.direction === 'asc' ? -1 : 1;
        if (aVal > bVal) return sortConfig.direction === 'asc' ? 1 : -1;

        // Tie-breaker: pricelist -> group -> code
        const aHasPrice = pricedGoodIds.has(String(a.GoodID)) ? 1 : 0;
        const bHasPrice = pricedGoodIds.has(String(b.GoodID)) ? 1 : 0;
        if (aHasPrice !== bHasPrice) return bHasPrice - aHasPrice;
        return (a.GoodCode || '').localeCompare(b.GoodCode || '');
      });
    }
    return sortableItems;
  }, [filteredGoods, sortConfig, pricedGoodIds]);

  const totalPages = Math.ceil(sortedGoods.length / itemsPerPage);
  const paginatedGoods = useMemo(() => {
    const start = (currentPage - 1) * itemsPerPage;
    return sortedGoods.slice(start, start + itemsPerPage);
  }, [sortedGoods, currentPage, itemsPerPage]);

  useEffect(() => {
    setCurrentPage(1);
  }, [searchQuery, selectedCategory]);

  const requestSort = (key: string) => {
    let direction: 'asc' | 'desc' = 'asc';
    if (sortConfig.key === key && sortConfig.direction === 'asc') {
      direction = 'desc';
    }
    setSortConfig({ key, direction });
  };

  const handleEdit = (good: EMGood) => {
    setEditingId(good.GoodID);
    setEditForm({ ...good });
  };

  const handleSave = async () => {
    if (!editingId) return;
    setSaving(true);
    try {
      await updateGood(editingId, editForm);
      setGoods(prev => prev.map(g => g.GoodID === editingId ? { ...g, ...editForm } as EMGood : g));
      setEditingId(null);
    } catch (err) {
      // R12 item 15: show the server's reason (permission / validation / not found)
      await appAlert('บันทึกไม่สำเร็จ: ' + ((err as Error)?.message || 'ไม่ทราบสาเหตุ'), 'error');
      console.error(err);
    }
    setSaving(false);
  };

  // Removes a good from WinSpeed only when nothing uses it (WinSpeed documents or Sale-App); otherwise the
  // server says where it is used and the good should be stopped instead (migration 248).
  const handleDeletePermanent = async (good: EMGood) => {
    const ok = await appConfirm(`ลบสินค้า "${good.GoodCode} · ${good.GoodName}" ออกจาก WinSpeed ถาวรหรือไม่? ลบได้เฉพาะสินค้าที่ยังไม่เคยใช้ในเอกสารใด ๆ`);
    if (!ok) return;
    try {
      await deleteGoodPermanent(good.GoodID);
      setGoods(prev => prev.filter(g => g.GoodID !== good.GoodID));
      await appAlert(`ลบสินค้า ${good.GoodCode} แล้ว`, 'success');
    } catch (err) {
      await appAlert((err as Error)?.message || 'ลบไม่สำเร็จ', 'error');
    }
  };

  const handleStatusConfirm = async () => {
    if (!statusModal) return;
    setStatusLoading(true);
    try {
      await toggleGoodStatus(statusModal.good.GoodID, statusModal.targetStatus);
      if (statusModal.targetStatus === 'I' && !showInactive) {
        setGoods(prev => prev.filter(g => g.GoodID !== statusModal.good.GoodID));
      } else {
        setGoods(prev => prev.map(g => g.GoodID === statusModal.good.GoodID ? { ...g, Inactive: statusModal.targetStatus } : g));
      }
      setStatusModal(null);
    } catch (err: any) {
      await appAlert('ไม่สามารถเปลี่ยนสถานะสินค้าได้: ' + (err?.message || 'ข้อผิดพลาดระบบ'), 'error');
      console.error(err);
    }
    setStatusLoading(false);
  };

  const handleCreateGood = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newGoodForm.GoodCode.trim() || !newGoodForm.GoodName.trim()) {
      await appAlert('กรุณากรอกรหัสสินค้าและชื่อสินค้า', 'warning');
      return;
    }
    setCreatingGood(true);
    try {
      await createGood({
        GoodCode: newGoodForm.GoodCode.trim(),
        GoodName: newGoodForm.GoodName.trim(),
        GoodGroupID: Number(newGoodForm.GoodGroupID) || 1003,
        // empty: WinSpeed settings and unit come from the newest good of the group (migration 248)
        MainGoodUnitID: newGoodForm.MainGoodUnitID === '' ? undefined : Number(newGoodForm.MainGoodUnitID),
        TemplateGoodID: newGoodForm.TemplateGoodID ? Number(newGoodForm.TemplateGoodID) : undefined,
        BagPerTon: Number(newGoodForm.BagPerTon) || 20,
        WeightKgPerBag: Number(newGoodForm.WeightKgPerBag) || 50,
        ImageUrl: newGoodForm.ImageUrl.trim() || undefined,
      });
      await appAlert(`สร้างสินค้า [${newGoodForm.GoodCode.trim()}] เรียบร้อยแล้ว`, 'success');
      setShowCreateModal(false);
      setNewGoodForm({
        GoodCode: '',
        GoodName: '',
        GoodGroupID: 1003,
        MainGoodUnitID: '',
        TemplateGoodID: '',
        BagPerTon: 20,
        WeightKgPerBag: 50,
        ImageUrl: '',
      });
      await loadData();
    } catch (err: any) {
      await appAlert('ไม่สามารถสร้างสินค้าได้: ' + (err?.message || 'ข้อผิดพลาดระบบ'), 'error');
    } finally {
      setCreatingGood(false);
    }
  };

  const handleAddGroup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newGroupName.trim()) {
      await appAlert('กรุณาระบุชื่อกลุ่มสินค้า', 'warning');
      return;
    }
    setGroupSaving(true);
    try {
      await createGoodGroup({
        GoodGroupCode: newGroupCode.trim() || undefined,
        GoodGroupName: newGroupName.trim(),
      });
      setNewGroupCode('');
      setNewGroupName('');
      const updated = await fetchGoodGroups();
      setGoodGroups(updated);
      await loadData();
    } catch (err: any) {
      await appAlert('ไม่สามารถเพิ่มกลุ่มสินค้าได้: ' + (err?.message || 'ข้อผิดพลาดระบบ'), 'error');
    } finally {
      setGroupSaving(false);
    }
  };

  const handleUpdateGroup = async (id: number) => {
    if (!editingGroupName.trim()) return;
    setGroupSaving(true);
    try {
      await updateGoodGroup(id, { GoodGroupName: editingGroupName.trim() });
      setEditingGroupId(null);
      setEditingGroupName('');
      const updated = await fetchGoodGroups();
      setGoodGroups(updated);
      await loadData();
    } catch (err: any) {
      await appAlert('ไม่สามารถแก้ไขกลุ่มสินค้าได้: ' + (err?.message || 'ข้อผิดพลาดระบบ'), 'error');
    } finally {
      setGroupSaving(false);
    }
  };

  const handleDeleteGroup = async (group: EMGoodGroup) => {
    if ([1003, 1004, 1005].includes(group.GoodGroupID)) {
      await appAlert('กลุ่มมาตรฐานของระบบไม่สามารถลบได้', 'warning');
      return;
    }
    if ((group.GoodsCount || 0) > 0) {
      await appAlert(`ไม่สามารถลบกลุ่ม "${group.GoodGroupName}" ได้ เนื่องจากมีสินค้าผูกอยู่ ${group.GoodsCount} รายการ`, 'warning');
      return;
    }
    const confirmed = await appConfirm(`ต้องการลบกลุ่มสินค้า "${group.GoodGroupName}" (${group.GoodGroupCode}) หรือไม่?`);
    if (!confirmed) return;
    setGroupSaving(true);
    try {
      await deleteGoodGroup(group.GoodGroupID);
      const updated = await fetchGoodGroups();
      setGoodGroups(updated);
      await loadData();
    } catch (err: any) {
      await appAlert('ไม่สามารถลบกลุ่มสินค้าได้: ' + (err?.message || 'ข้อผิดพลาดระบบ'), 'error');
    } finally {
      setGroupSaving(false);
    }
  };

  const handleImageUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onloadend = () => {
      setEditForm(prev => ({ ...prev, ImageUrl: reader.result as string }));
    };
    reader.readAsDataURL(file);
  };

  const SortableHeader = ({ title, sortKey, align = 'left' }: { title: string, sortKey: string, align?: 'left'|'center'|'right' }) => (
    <th className={`px-6 py-4 border-b border-gray-100 cursor-pointer hover:bg-gray-100 transition-colors text-${align}`} onClick={() => requestSort(sortKey)}>
      <div className={`flex items-center gap-1 ${align === 'right' ? 'justify-end' : align === 'center' ? 'justify-center' : ''}`}>
        {title}
        <ArrowUpDown size={12} className={`text-gray-400 ${sortConfig.key === sortKey ? 'text-[#0C447C] font-bold' : ''}`} />
      </div>
    </th>
  );

  const totalYtd = useMemo(() => goods.reduce((sum, g) => sum + (g.TotalQtyTonThisYear || 0), 0), [goods]);
  const activeCount = goods.length;

  return (
    <div className="h-full flex flex-col gap-4 overflow-hidden w-full max-w-full">
      
      {/* Summary Cards */}
      <div className="grid grid-cols-3 gap-2 sm:gap-4 shrink-0">
        <DataSummaryCard
          title="สินค้าทั้งหมด"
          value={activeCount.toLocaleString()}
          icon={<Package size={24} />}
          colorClass="bg-blue-100 text-blue-600"
        />
        <DataSummaryCard
          title="ค้นพบ"
          value={filteredGoods.length.toLocaleString()}
          icon={<Search size={24} />}
          colorClass="bg-emerald-100 text-emerald-600"
        />
        <DataSummaryCard
          title="ยอดขายรวมปีนี้ (ตัน)"
          value={totalYtd.toLocaleString()}
          icon={<Tag size={24} />}
          colorClass="bg-orange-100 text-orange-600"
        />
      </div>

      <div className="flex-1 grid grid-rows-[auto_auto_1fr_auto] bg-white rounded-none sm:rounded-lg sm:rounded-2xl shadow-sm sm:shadow-sm shadow-none border-y sm:border border-gray-100 overflow-hidden relative min-h-0">
        
        {/* Category Filter Pills (หมวดหมู่สินค้าเหมือนหน้าเปิดบิล) */}
        <div className="px-3 sm:px-4 py-2 border-b border-gray-100 bg-white flex items-center gap-1.5 overflow-x-auto scrollbar-hide shrink-0">
          <button
            onClick={() => setSelectedCategory('ALL')}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap transition flex items-center gap-1.5 ${
              selectedCategory === 'ALL'
                ? 'bg-[#0C447C] text-white shadow-xs'
                : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
            }`}
          >
            <span>ทั้งหมด</span>
            <span className={`px-1.5 py-0.2 rounded-full text-[10px] ${selectedCategory === 'ALL' ? 'bg-white/20 text-white' : 'bg-gray-200 text-gray-700'}`}>
              {goods.length}
            </span>
          </button>
          {categories.map(c => {
            const count = categoryCounts.get(c) || 0;
            const isSelected = selectedCategory === c;
            return (
              <button
                key={c}
                onClick={() => setSelectedCategory(c)}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap transition flex items-center gap-1.5 ${
                  isSelected
                    ? 'bg-[#0C447C] text-white shadow-xs'
                    : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                }`}
              >
                <span>{c}</span>
                <span className={`px-1.5 py-0.2 rounded-full text-[10px] ${isSelected ? 'bg-white/20 text-white' : 'bg-gray-200 text-gray-700'}`}>
                  {count}
                </span>
              </button>
            );
          })}
        </div>

        {/* Search Toolbar */}
        <div className="p-2 sm:p-4 border-b border-gray-100 flex flex-row items-center gap-2 bg-gray-50/50 overflow-x-auto scrollbar-hide w-full">
          <div className="relative flex-1 min-w-[140px]">
            <Search className="absolute left-2 top-1/2 -translate-y-1/2 text-gray-400" size={14} />
            <input
              type="text"
              placeholder="ค้นหารหัส หรือ ชื่อสินค้า..."
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              className="w-full pl-9 pr-8 py-2 border border-gray-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-[#0C447C] focus:border-transparent"
            />
            {searchQuery && (
              <button onClick={() => setSearchQuery('')} className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600">
                <X size={14} />
              </button>
            )}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setShowCreateModal(true)}
              className="px-3 py-1.5 rounded-lg bg-[#0C447C] text-white text-xs font-semibold hover:bg-blue-900 transition flex items-center gap-1.5 shrink-0"
              title="เพิ่มสินค้าใหม่"
            >
              <Plus size={14} /> <span>เพิ่มสินค้าใหม่</span>
            </button>
            <button
              type="button"
              onClick={() => setShowGroupsModal(true)}
              className="px-3 py-1.5 rounded-lg bg-blue-50 text-[#0C447C] border border-blue-200 text-xs font-semibold hover:bg-blue-100 transition flex items-center gap-1.5 shrink-0"
              title="จัดการกลุ่มสินค้า"
            >
              <Layers size={14} /> <span>กลุ่มสินค้า ({goodGroups.length})</span>
            </button>
            <label className="flex items-center gap-1.5 text-xs text-gray-600 cursor-pointer select-none px-2.5 py-1.5 bg-white border border-gray-200 rounded-lg hover:bg-gray-50 transition">
              <input
                type="checkbox"
                checked={showInactive}
                onChange={e => setShowInactive(e.target.checked)}
                className="rounded text-[#0C447C] focus:ring-[#0C447C] w-3.5 h-3.5"
              />
              <span className="font-medium whitespace-nowrap">รวมสินค้างดจำหน่าย</span>
            </label>
            <button onClick={loadData} className="p-1.5 text-gray-500 hover:bg-gray-100 rounded-lg transition-colors" title="โหลดข้อมูลใหม่">
              <RefreshCw size={16} className={loading ? 'animate-spin' : ''} />
            </button>
          </div>
        </div>

        <div className="overflow-auto min-h-0 relative">
          <table className="w-full text-sm text-left min-w-full">
            <thead className="bg-gray-50 sticky top-0 z-10 text-gray-600 font-semibold text-xs uppercase tracking-wider shadow-sm whitespace-nowrap">
              <tr>
                <th className="px-6 py-4 border-b border-gray-100 w-16 whitespace-nowrap">รูปภาพ</th>
                <SortableHeader title="รหัส/ชื่อสินค้า" sortKey="GoodCode" />
                <SortableHeader title="คงเหลือ" sortKey="StockQty" align="right" />
                <SortableHeader title="ยอดขายปีนี้ (ตัน)" sortKey="TotalQtyTonThisYear" align="center" />
                <SortableHeader title="ยอดขายรวม (ตัน)" sortKey="TotalQtyTon" align="center" />
                <th className="px-6 py-4 border-b border-gray-100 text-right whitespace-nowrap">ราคาล่าสุด</th>
                <th className="px-6 py-4 border-b border-gray-100 whitespace-nowrap">สเปค</th>
                <th className="px-6 py-4 border-b border-gray-100 text-right whitespace-nowrap">จัดการ</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-50">
              {loading ? (
                <tr>
                  <td colSpan={7} className="px-6 py-16 text-center whitespace-nowrap">
                    <div className="flex flex-col items-center justify-center text-[#0C447C]">
                      <RefreshCw size={32} className="animate-spin mb-4 opacity-50" />
                      <p className="text-sm font-medium animate-pulse opacity-70">กำลังโหลดข้อมูลสินค้า...</p>
                    </div>
                  </td>
                </tr>
              ) : paginatedGoods.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-6 py-12 text-center text-gray-400 whitespace-nowrap">
                    <Package size={32} className="mx-auto mb-3 opacity-30" />
                    <p>ไม่พบข้อมูลสินค้า</p>
                  </td>
                </tr>
              ) : (
                paginatedGoods.map((good) => {
                  const isEditing = editingId === good.GoodID;
                  const ytdSales = good.TotalQtyTonThisYear || 0;
                  const totalSales = good.TotalQtyTon || 0;
                  
                  return (
                    <Fragment key={good.GoodID}>
                      <tr className="hover:bg-gray-50/50 transition-colors">
                        <td className="px-6 py-3 whitespace-nowrap">
                          {good.ImageUrl ? (
                            <button
                              type="button"
                              onClick={() =>
                                setLightbox({
                                  src: good.ImageUrl!,
                                  title: good.GoodName,
                                  subtitle: good.GoodCode,
                                })
                              }
                              className="h-10 w-10 bg-gray-100 rounded-lg flex items-center justify-center overflow-hidden border border-gray-200 hover:ring-2 hover:ring-[#0C447C] transition cursor-zoom-in"
                              title="คลิกเพื่อขยายดูภาพ"
                            >
                              <img src={good.ImageUrl} alt={good.GoodCode} className="h-full w-full object-cover" />
                            </button>
                          ) : (
                            <div className="h-10 w-10 bg-gray-100 rounded-lg flex items-center justify-center overflow-hidden border border-gray-200">
                              <ImageIcon className="text-gray-400" size={16} />
                            </div>
                          )}
                        </td>
                        <td className="px-6 py-3 whitespace-nowrap">
                          {isEditing ? (
                            <div className="space-y-1">
                              <div className="text-xs text-gray-500 font-mono">{good.GoodCode}</div>
                              <input 
                                type="text" 
                                value={editForm.GoodName || ''} 
                                onChange={e => setEditForm({ ...editForm, GoodName: e.target.value })}
                                className="w-full border border-gray-300 rounded px-2 py-1 text-sm focus:outline-none focus:border-[#0C447C]"
                              />
                            </div>
                          ) : (
                            <div>
                              <div className="font-bold text-gray-800 text-sm whitespace-normal">{good.GoodName}</div>
                              <div className="flex items-center gap-2 mt-0.5 flex-wrap">
                                <div className="text-xs text-gray-400 font-mono">{good.GoodCode}</div>
                                {good.GoodGroupName && (
                                  <span className="bg-gray-100 text-gray-500 text-[10px] px-2 py-0.5 rounded-full font-semibold">
                                    {good.GoodGroupName}
                                  </span>
                                )}
                                {good.Inactive === 'I' && (
                                  <span className="bg-red-50 text-red-700 text-[10px] px-2 py-0.5 rounded-full font-semibold border border-red-200">
                                    งดจำหน่ายชั่วคราว
                                  </span>
                                )}
                              </div>
                            </div>
                          )}
                        </td>
                        <td className="px-6 py-3 text-right whitespace-nowrap">
                          <div className="font-bold text-[#0C447C]">{good.StockQty ? good.StockQty.toLocaleString() : '0'}</div>
                        </td>
                        <td className="px-6 py-3 text-center whitespace-nowrap">
                          <span className={`inline-flex items-center justify-center font-bold h-7 min-w-[28px] rounded-full px-2 ${ytdSales > 0 ? 'bg-orange-100 text-orange-700' : 'bg-gray-100 text-gray-500'}`}>
                            {ytdSales.toLocaleString()}
                          </span>
                        </td>
                        <td className="px-6 py-3 text-center whitespace-nowrap">
                          <span className={`inline-flex items-center justify-center font-bold h-7 min-w-[28px] rounded-full px-2 ${totalSales > 0 ? 'bg-blue-100 text-blue-700' : 'bg-gray-100 text-gray-500'}`}>
                            {totalSales.toLocaleString()}
                          </span>
                        </td>
                        <td className="px-6 py-3 text-right whitespace-nowrap">
                          {(() => {
                            const pObj = prices.find(p => p.GoodID === good.GoodID);
                            if (!pObj || !pObj.GoodPriceNet) return <div className="text-xs text-orange-400 font-medium">ไม่มีข้อมูล</div>;
                            const isExpired = pObj.IsExpired === 1;
                            return (
                              <div>
                                <div className={`font-bold text-sm tabular-nums ${isExpired ? 'text-red-600' : 'text-[#0C447C]'}`}>
                                  ฿{formatMoney(pObj.GoodPriceNet)}
                                </div>
                              </div>
                            );
                          })()}
                        </td>
                        <td className="px-6 py-3 text-gray-600 whitespace-nowrap">
                          {isEditing ? (
                            <div className="flex items-center gap-2">
                              <ThaiNumberInput
                                decimals={0}
                                value={editForm.BagPerTon || ''}
                                onValueChange={val => setEditForm({ ...editForm, BagPerTon: val ?? 0 })}
                                onChange={() => {}}
                                className="w-20 border border-gray-300 rounded px-2 py-1 text-sm focus:outline-none focus:border-[#0C447C]"
                              /> กระสอบ/ตัน
                              <ThaiNumberInput
                                decimals="auto"
                                maxDecimals={2}
                                value={editForm.WeightKgPerBag || ''}
                                onValueChange={val => setEditForm({ ...editForm, WeightKgPerBag: val ?? 0 })}
                                onChange={() => {}}
                                className="w-20 border border-gray-300 rounded px-2 py-1 text-sm focus:outline-none focus:border-[#0C447C]"
                              /> กก.
                            </div>
                          ) : (
                            <div className="text-xs text-right tabular-nums">
                              {formatNumber(good.BagPerTon, 0)} กระสอบ/ตัน <br/>
                              <span className="text-gray-400">{formatQty(good.WeightKgPerBag, 2)} กก./กระสอบ</span>
                            </div>
                          )}
                        </td>
                        <td className="px-6 py-3 text-right whitespace-nowrap">
                          {isEditing ? (
                            <div className="flex items-center justify-end gap-2">
                              <button onClick={() => setEditingId(null)} className="p-1.5 text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded">
                                <X size={16} />
                              </button>
                              <button onClick={handleSave} disabled={saving} className="p-1.5 text-white bg-[#0C447C] hover:bg-[#0a3866] rounded disabled:opacity-50 flex items-center gap-1 text-xs">
                                {saving ? <RefreshCw size={14} className="animate-spin" /> : <Save size={14} />} บันทึก
                              </button>
                            </div>
                          ) : (
                            <div className="flex items-center justify-end gap-1">
                              {onViewPrices && (
                                <button 
                                  onClick={() => onViewPrices({ goodId: good.GoodID, goodCode: good.GoodCode, goodName: good.GoodName })} 
                                  className="p-1.5 text-gray-400 hover:text-[#0C447C] hover:bg-blue-50 rounded-lg transition-colors inline-flex items-center justify-center" 
                                  title="ดูราคาขาย (Pricelist)"
                                >
                                  <Tag size={16} />
                                </button>
                              )}
                              <button onClick={() => handleEdit(good)} className="p-1.5 text-gray-400 hover:text-[#0C447C] hover:bg-blue-50 rounded-lg transition-colors inline-flex items-center justify-center" title="แก้ไขสเปค/รูปภาพ">
                                <Edit2 size={16} />
                              </button>
                              {good.Inactive === 'I' ? (
                                <button 
                                  onClick={() => setStatusModal({ good, targetStatus: 'A' })} 
                                  className="p-1.5 text-emerald-600 hover:text-emerald-700 hover:bg-emerald-50 rounded-lg transition-colors inline-flex items-center justify-center" 
                                  title="เปิดจำหน่ายอีกครั้ง (Restore)"
                                >
                                  <RotateCcw size={16} />
                                </button>
                              ) : (
                                <button 
                                  onClick={() => setStatusModal({ good, targetStatus: 'I' })} 
                                  className="p-1.5 text-amber-500 hover:text-amber-700 hover:bg-amber-50 rounded-lg transition-colors inline-flex items-center justify-center" 
                                  title="งดจำหน่ายชั่วคราว (Soft-Delete)"
                                >
                                  <Ban size={16} />
                                </button>
                              )}
                              <button
                                onClick={() => handleDeletePermanent(good)}
                                className="p-1.5 text-red-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors inline-flex items-center justify-center"
                                title="ลบถาวร (เฉพาะสินค้าที่ยังไม่เคยใช้)"
                                aria-label={`ลบถาวร ${good.GoodCode}`}
                              >
                                <Trash2 size={16} />
                              </button>
                            </div>
                          )}
                        </td>
                      </tr>
                      {isEditing && (
                        <tr className="bg-blue-50/30">
                          <td colSpan={7} className="px-6 py-4 border-t border-blue-100 whitespace-nowrap">
                            <div className="flex flex-col sm:flex-row sm:items-center gap-3 mb-3">
                              <label className="flex items-center gap-2 text-sm text-gray-700">
                                <span className="font-medium whitespace-nowrap">รหัสสินค้า:</span>
                                <input
                                  aria-label="รหัสสินค้า"
                                  value={editForm.GoodCode || ''}
                                  onChange={e => setEditForm({ ...editForm, GoodCode: e.target.value })}
                                  className="w-48 border border-gray-300 rounded-lg px-3 py-1.5 text-sm font-mono focus:outline-none focus:border-[#0C447C]"
                                />
                              </label>
                              <label className="flex items-center gap-2 text-sm text-gray-700">
                                <span className="font-medium whitespace-nowrap">กลุ่มสินค้า:</span>
                                <select
                                  aria-label="กลุ่มสินค้าที่แก้ไข"
                                  value={(editForm as { GoodGroupID?: number }).GoodGroupID ?? ''}
                                  onChange={e => setEditForm({ ...editForm, GoodGroupID: e.target.value === '' ? undefined : Number(e.target.value) } as Partial<EMGood>)}
                                  className="border border-gray-300 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:border-[#0C447C]"
                                >
                                  <option value="">ไม่มีกลุ่ม</option>
                                  {goodGroups.map(g => <option key={g.GoodGroupID} value={g.GoodGroupID}>{g.GoodGroupName}</option>)}
                                </select>
                              </label>
                            </div>
                            <div className="flex flex-col sm:flex-row sm:items-center gap-4">
                              <span className="text-sm font-medium text-gray-700 whitespace-nowrap">รูปภาพสินค้า:</span>
                              <label className="flex items-center gap-2 px-3 py-1.5 bg-white border border-gray-300 rounded-lg cursor-pointer hover:bg-gray-50 text-sm shadow-sm transition-colors">
                                <Upload size={14} className="text-gray-600" />
                                <span className="text-gray-700 font-medium">อัปโหลดรูปภาพ</span>
                                <input type="file" accept="image/*" className="hidden" onChange={handleImageUpload} />
                              </label>
                              <div className="flex-1 flex items-center gap-2">
                                <span className="text-xs text-gray-400">หรือระบุ URL:</span>
                                <input 
                                  type="text" 
                                  placeholder="https://example.com/image.png"
                                  value={editForm.ImageUrl || ''} 
                                  onChange={e => setEditForm({ ...editForm, ImageUrl: e.target.value })}
                                  className="flex-1 border border-gray-300 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:border-[#0C447C] focus:ring-1 focus:ring-[#0C447C]"
                                />
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination Footer */}
        <div className="p-3 border-t border-gray-100 bg-gray-50/50">
          <Pagination
            page={currentPage}
            total={filteredGoods.length}
            pageSize={itemsPerPage}
            onPageChange={setCurrentPage}
            onPageSizeChange={n => { setItemsPerPage(n); setCurrentPage(1); }}
            unit="สินค้า"
          />
        </div>
      </div>

      {statusModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-xs p-4">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-xl border border-gray-100 animate-in fade-in zoom-in-95 duration-150">
            <div className="flex items-center gap-3 mb-4">
              <div className={`w-10 h-10 rounded-full flex items-center justify-center shrink-0 ${statusModal.targetStatus === 'I' ? 'bg-amber-100 text-amber-600' : 'bg-emerald-100 text-emerald-600'}`}>
                {statusModal.targetStatus === 'I' ? <Ban size={20} /> : <RotateCcw size={20} />}
              </div>
              <div>
                <h3 className="font-bold text-gray-900 text-base">
                  {statusModal.targetStatus === 'I' ? 'ยืนยันงดจำหน่ายสินค้านี้ชั่วคราว' : 'ยืนยันเปิดจำหน่ายสินค้าอีกครั้ง'}
                </h3>
                <p className="text-xs text-gray-500 font-mono mt-0.5">
                  [{statusModal.good.GoodCode}] {statusModal.good.GoodName}
                </p>
              </div>
            </div>
            <p className="text-sm text-gray-600 mb-6 leading-relaxed">
              {statusModal.targetStatus === 'I'
                ? 'ระบบจะทำ Soft-Delete โดยกำหนดสถานะเป็น Inactive เพื่อซ่อนสินค้านี้จากหน้ารายการสินค้า ใบเสนอราคา ออกบิลขาย และการจัดทำตารางราคา (Pricelist) โดยไม่กระทบต่อประวัติบิลย้อนหลังใน WinSpeed และสามารถเปิดจำหน่ายใหม่ได้ตลอดเวลา'
                : 'สินค้าจะกลับมาแสดงในรายการสินค้า ใบเสนอราคา ออกบิลขาย และสามารถทำตารางราคาได้ตามปกติ'}
            </p>
            <div className="flex justify-end gap-2.5">
              <button
                onClick={() => setStatusModal(null)}
                disabled={statusLoading}
                className="px-4 py-2 text-sm font-medium text-gray-700 bg-gray-100 hover:bg-gray-200 rounded-lg transition"
              >
                ยกเลิก
              </button>
              <button
                onClick={handleStatusConfirm}
                disabled={statusLoading}
                className={`px-4 py-2 text-sm font-semibold text-white rounded-lg transition flex items-center gap-1.5 ${
                  statusModal.targetStatus === 'I'
                    ? 'bg-amber-600 hover:bg-amber-700'
                    : 'bg-emerald-600 hover:bg-emerald-700'
                }`}
              >
                {statusLoading && <RefreshCw size={14} className="animate-spin" />}
                {statusModal.targetStatus === 'I' ? 'งดจำหน่ายชั่วคราว' : 'เปิดจำหน่าย'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: เพิ่มสินค้าใหม่ */}
      {showCreateModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-xs p-4">
          <div className="bg-white rounded-2xl max-w-lg w-full p-6 shadow-2xl border border-gray-100 animate-in fade-in zoom-in-95 duration-150">
            <div className="flex items-center justify-between pb-3 border-b border-gray-100 mb-4">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-lg bg-blue-50 text-[#0C447C] flex items-center justify-center">
                  <Package size={18} />
                </div>
                <h3 className="font-bold text-gray-900 text-lg">เพิ่มสินค้าใหม่</h3>
              </div>
              <button
                type="button"
                onClick={() => setShowCreateModal(false)}
                className="text-gray-400 hover:text-gray-600 p-1 rounded-lg"
              >
                <X size={20} />
              </button>
            </div>

            <form onSubmit={handleCreateGood} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-gray-700 mb-1">
                  รหัสสินค้า (GoodCode) <span className="text-red-500">*</span>
                </label>
                <input
                  type="text"
                  required
                  placeholder="เช่น 7-15151500BB, 1-46000000BB"
                  value={newGoodForm.GoodCode}
                  onChange={e => setNewGoodForm(p => ({ ...p, GoodCode: e.target.value }))}
                  className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-[#0C447C]"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-gray-700 mb-1">
                  ชื่อสินค้า / สูตรปุ๋ย (GoodName) <span className="text-red-500">*</span>
                </label>
                <input
                  type="text"
                  required
                  placeholder="เช่น 15-15-15 เชิงผสม ตรารถเกษตร"
                  value={newGoodForm.GoodName}
                  onChange={e => setNewGoodForm(p => ({ ...p, GoodName: e.target.value }))}
                  className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-[#0C447C]"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-gray-700 mb-1">
                  กลุ่มสินค้า <span className="text-red-500">*</span>
                </label>
                <select
                  value={newGoodForm.GoodGroupID}
                  onChange={e => setNewGoodForm(p => ({ ...p, GoodGroupID: Number(e.target.value) }))}
                  className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-[#0C447C]"
                >
                  {goodGroups.map(g => (
                    <option key={g.GoodGroupID} value={g.GoodGroupID}>
                      {g.GoodGroupName} ({g.GoodGroupCode})
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">หน่วยนับหลัก</label>
                  <select
                    aria-label="หน่วยนับหลัก"
                    value={newGoodForm.MainGoodUnitID}
                    onChange={e => setNewGoodForm(p => ({ ...p, MainGoodUnitID: e.target.value === '' ? '' : Number(e.target.value) }))}
                    className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-[#0C447C]"
                  >
                    <option value="">ตามสินค้าต้นแบบ</option>
                    {units.map(u => <option key={u.GoodUnitID} value={u.GoodUnitID}>{u.GoodUnitName}</option>)}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">คัดลอกค่าตั้งต้น WinSpeed จาก</label>
                  <select
                    aria-label="สินค้าต้นแบบ"
                    value={newGoodForm.TemplateGoodID}
                    onChange={e => setNewGoodForm(p => ({ ...p, TemplateGoodID: e.target.value }))}
                    className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-[#0C447C]"
                  >
                    <option value="">สินค้าล่าสุดในกลุ่มเดียวกัน</option>
                    {goods.filter(g => Number(g.GoodGroupID) === Number(newGoodForm.GoodGroupID))
                      .slice(0, 300)
                      .map(g => <option key={g.GoodID} value={g.GoodID}>{g.GoodCode} · {g.GoodName}</option>)}
                  </select>
                </div>
              </div>
              <p className="text-[11px] text-gray-500 -mt-1">
                สินค้าใหม่ได้ประเภท ภาษี บัญชี และค่าตั้งต้นอื่นของ WinSpeed เหมือนสินค้าต้นแบบ ยอดคงเหลือเริ่มที่ศูนย์
              </p>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">
                    กระสอบ / ตัน (BagPerTon)
                  </label>
                  <ThaiNumberInput
                    decimals={0}
                    min={1}
                    value={newGoodForm.BagPerTon}
                    onValueChange={val => setNewGoodForm(p => ({ ...p, BagPerTon: val || 1 }))}
                    onChange={() => {}}
                    className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-[#0C447C]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">
                    น้ำหนัก กก. / กระสอบ
                  </label>
                  <ThaiNumberInput
                    decimals="auto"
                    maxDecimals={2}
                    min={0.1}
                    value={newGoodForm.WeightKgPerBag}
                    onValueChange={val => setNewGoodForm(p => ({ ...p, WeightKgPerBag: val || 0.1 }))}
                    onChange={() => {}}
                    className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-[#0C447C]"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-gray-700 mb-1">
                  ลิงก์รูปภาพ (ImageUrl)
                </label>
                <input
                  type="text"
                  placeholder="https://... หรือ /images/..."
                  value={newGoodForm.ImageUrl}
                  onChange={e => setNewGoodForm(p => ({ ...p, ImageUrl: e.target.value }))}
                  className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-[#0C447C]"
                />
              </div>

              <div className="flex justify-end gap-2.5 pt-3 border-t border-gray-100">
                <button
                  type="button"
                  onClick={() => setShowCreateModal(false)}
                  disabled={creatingGood}
                  className="px-4 py-2 text-sm font-medium text-gray-700 bg-gray-100 hover:bg-gray-200 rounded-lg transition"
                >
                  ยกเลิก
                </button>
                <button
                  type="submit"
                  disabled={creatingGood}
                  className="px-4 py-2 text-sm font-semibold text-white bg-[#0C447C] hover:bg-blue-900 rounded-lg transition flex items-center gap-1.5"
                >
                  {creatingGood && <RefreshCw size={14} className="animate-spin" />}
                  <span>สร้างสินค้า</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal: จัดการกลุ่มสินค้า (Product Groups CRUD) */}
      {showGroupsModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-xs p-4">
          <div className="bg-white rounded-2xl max-w-2xl w-full p-6 shadow-2xl border border-gray-100 animate-in fade-in zoom-in-95 duration-150 flex flex-col max-h-[85vh]">
            <div className="flex items-center justify-between pb-3 border-b border-gray-100 mb-4 shrink-0">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-lg bg-blue-50 text-[#0C447C] flex items-center justify-center">
                  <Layers size={18} />
                </div>
                <div>
                  <h3 className="font-bold text-gray-900 text-lg">จัดการกลุ่มสินค้า (EMGoodGroup)</h3>
                  <p className="text-xs text-gray-500">กำหนดและแก้ไขหมวดหมู่สินค้าในระบบ WinSpeed</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowGroupsModal(false)}
                className="text-gray-400 hover:text-gray-600 p-1 rounded-lg"
              >
                <X size={20} />
              </button>
            </div>

            {/* Add New Group Form */}
            <form onSubmit={handleAddGroup} className="bg-gray-50 p-3 rounded-xl border border-gray-200 mb-4 shrink-0">
              <div className="text-xs font-bold text-gray-700 mb-2">+ เพิ่มกลุ่มสินค้าใหม่</div>
              <div className="flex flex-col sm:flex-row items-center gap-2">
                <input
                  type="text"
                  placeholder="รหัสกลุ่ม (เว้นว่าง ระบบตั้งให้)"
                  value={newGroupCode}
                  onChange={e => setNewGroupCode(e.target.value)}
                  className="w-full sm:w-32 px-3 py-1.5 border border-gray-200 rounded-lg text-xs bg-white focus:outline-none focus:ring-2 focus:ring-[#0C447C]"
                />
                <input
                  type="text"
                  required
                  placeholder="ชื่อกลุ่มสินค้า เช่น ปุ๋ยเกล็ด, ฮอร์โมน"
                  value={newGroupName}
                  onChange={e => setNewGroupName(e.target.value)}
                  className="flex-1 w-full px-3 py-1.5 border border-gray-200 rounded-lg text-xs bg-white focus:outline-none focus:ring-2 focus:ring-[#0C447C]"
                />
                <button
                  type="submit"
                  disabled={groupSaving}
                  className="w-full sm:w-auto px-4 py-1.5 bg-[#0C447C] text-white text-xs font-semibold rounded-lg hover:bg-blue-900 transition flex items-center justify-center gap-1 shrink-0"
                >
                  {groupSaving ? <RefreshCw size={12} className="animate-spin" /> : <Plus size={12} />}
                  <span>เพิ่มกลุ่ม</span>
                </button>
              </div>
            </form>

            {/* Groups Table */}
            <div className="flex-1 overflow-y-auto border border-gray-200 rounded-xl">
              <table className="w-full text-xs text-left">
                <thead className="bg-gray-100 text-gray-600 font-semibold sticky top-0">
                  <tr>
                    <th className="py-2.5 px-3">รหัสกลุ่ม</th>
                    <th className="py-2.5 px-3">ชื่อกลุ่มสินค้า</th>
                    <th className="py-2.5 px-3 text-right">จำนวนสินค้า</th>
                    <th className="py-2.5 px-3 text-right">จัดการ</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {goodGroups.map(group => {
                    const isEditing = editingGroupId === group.GoodGroupID;
                    const isProtected = [1003, 1004, 1005].includes(group.GoodGroupID);
                    return (
                      <tr key={group.GoodGroupID} className="hover:bg-gray-50/60">
                        <td className="py-2 px-3 font-mono font-semibold text-[#0C447C]">
                          {group.GoodGroupCode || group.GoodGroupID}
                        </td>
                        <td className="py-2 px-3">
                          {isEditing ? (
                            <div className="flex items-center gap-1.5">
                              <input
                                type="text"
                                value={editingGroupName}
                                onChange={e => setEditingGroupName(e.target.value)}
                                className="px-2 py-1 border border-blue-300 rounded text-xs w-full"
                              />
                              <button
                                type="button"
                                disabled={groupSaving}
                                onClick={() => handleUpdateGroup(group.GoodGroupID)}
                                className="p-1 bg-[#0C447C] text-white rounded hover:bg-blue-900"
                                title="บันทึก"
                              >
                                <Save size={12} />
                              </button>
                              <button
                                type="button"
                                onClick={() => setEditingGroupId(null)}
                                className="p-1 bg-gray-200 text-gray-600 rounded hover:bg-gray-300"
                                title="ยกเลิก"
                              >
                                <X size={12} />
                              </button>
                            </div>
                          ) : (
                            <span className="font-semibold text-gray-800">{group.GoodGroupName}</span>
                          )}
                          {isProtected && (
                            <span className="ml-1.5 text-[9px] px-1 py-0.2 bg-blue-50 text-[#0C447C] rounded font-normal">
                              กลุ่มมาตรฐาน
                            </span>
                          )}
                        </td>
                        <td className="py-2 px-3 text-right tabular-nums text-gray-600">
                          {Number(group.GoodsCount || 0).toLocaleString()} รายการ
                        </td>
                        <td className="py-2 px-3 text-right whitespace-nowrap">
                          {!isEditing && (
                            <div className="inline-flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingGroupId(group.GoodGroupID);
                                  setEditingGroupName(group.GoodGroupName);
                                }}
                                className="p-1 text-gray-500 hover:text-[#0C447C] hover:bg-gray-100 rounded"
                                title="แก้ไขชื่อกลุ่ม"
                              >
                                <Edit2 size={12} />
                              </button>
                              {!isProtected && (
                                <button
                                  type="button"
                                  onClick={() => handleDeleteGroup(group)}
                                  disabled={Number(group.GoodsCount || 0) > 0 || groupSaving}
                                  className="p-1 text-red-500 hover:bg-red-50 rounded disabled:opacity-20 cursor-pointer"
                                  title={Number(group.GoodsCount || 0) > 0 ? 'มีสินค้าผูกอยู่ ไม่สามารถลบได้' : 'ลบกลุ่มนี้'}
                                >
                                  <Trash2 size={12} />
                                </button>
                              )}
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="flex justify-end pt-3 border-t border-gray-100 mt-4 shrink-0">
              <button
                type="button"
                onClick={() => setShowGroupsModal(false)}
                className="px-4 py-2 text-xs font-semibold text-gray-700 bg-gray-100 hover:bg-gray-200 rounded-lg transition"
              >
                ปิด
              </button>
            </div>
          </div>
        </div>
      )}

      {lightbox && (
        <ImageLightboxModal
          src={lightbox.src}
          title={lightbox.title}
          subtitle={lightbox.subtitle}
          onClose={() => setLightbox(null)}
        />
      )}
    </div>
  );
};
