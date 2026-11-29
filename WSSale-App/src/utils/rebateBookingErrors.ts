const REBATE_CONFIRM_ERRORS: Record<string, string> = {
  REBATE_PRICING_MODE_REQUIRED:
    'บิลนี้ยังไม่ได้ระบุ "ประเภทส่วนลด" (สะสม Rebate หรือ ส่วนลดเงินสด) ในรายการสินค้า กรุณากด "แก้ไขบิล" เพื่อเลือกประเภทส่วนลดแล้วบันทึกก่อนกดยืนยัน',
  REBATE_PRICE_APPROVAL_REQUIRED:
    'ราคาขายต่ำกว่าเกณฑ์มาตรฐาน ต้องได้รับการอนุมัติราคาจากผู้จัดการก่อนยืนยัน',
  REBATE_BASE_PRICE_NOT_FOUND:
    'ไม่พบราคาประกาศของสินค้าในวันที่ขาย กรุณาตรวจสอบตารางราคาประกาศ (Price List) ใน WinSpeed',
  REBATE_PRICE_LIST_NOT_FOUND:
    'ไม่พบราคาประกาศของสินค้าในวันที่ขาย กรุณาตรวจสอบตารางราคาประกาศ (Price List) ใน WinSpeed',
  REBATE_BASE_PRICE_AMBIGUOUS:
    'พบราคาประกาศซ้ำซ้อนในวันเดียวกัน กรุณาติดต่อผู้ดูแลระบบตรวจสอบตารางราคา',
  REBATE_BOOKING_DRAFT_CHANGED:
    'ข้อมูลร่างเอกสารมีการเปลี่ยนแปลงระหว่างยืนยัน กรุณารีเฟรชแล้วลองใหม่อีกครั้ง',
  REBATE_NONCOMMERCIAL_PROOF_UNAVAILABLE:
    'รายการของแถมหรือเบิกตั๋วไม่ตรงเงื่อนไขระบบ Rebate Pool กรุณาตรวจสอบรายการสินค้าในบิล',
  REBATE_CUSTOMER_AMBIGUOUS:
    'รหัสลูกค้าซ้ำซ้อนในระบบ WinSpeed กรุณาติดต่อผู้ดูแลระบบตรวจสอบ',
  REBATE_LIMITS_INVALID:
    'ค่าเพดานส่วนลดใน App Settings ไม่ถูกต้อง กรุณาติดต่อผู้ดูแลระบบ',
};

export function formatRebateConfirmError(err: unknown): string {
  const e = err as { data?: { code?: string; message?: string }; code?: string; message?: string } | null | undefined;
  const code = String(e?.data?.code || e?.code || '').trim();
  if (code && REBATE_CONFIRM_ERRORS[code]) return REBATE_CONFIRM_ERRORS[code];

  const msg = String(e?.message || e?.data?.message || '').trim();
  if (msg && REBATE_CONFIRM_ERRORS[msg]) return REBATE_CONFIRM_ERRORS[msg];
  for (const [k, v] of Object.entries(REBATE_CONFIRM_ERRORS)) {
    if (msg.includes(k)) return v;
  }

  return msg || 'เกิดข้อผิดพลาด';
}
