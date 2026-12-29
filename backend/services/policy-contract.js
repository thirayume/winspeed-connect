/**
 * policy-contract.js — Service for system policy settings, validation, versioning, and audit
 *
 * Enforces:
 * 1. Whitelist validation of all system setting keys and allowable bounds (fail-closed, prototype-safe).
 * 2. Immutable PolicyVersion & coherent PolicySnapshot recording for every setting modification.
 * 3. Before/After change tracking in wf.ChangeEvent with mandatory reason.
 * 4. Reason validation against active wf.EditReason master (OTHER requires detail >= 5 chars).
 * 5. Optimistic concurrency control (expectedRevision) to prevent lost updates.
 * 6. Strictly ADMIN-authorized policy administration.
 */
const { sql, wfQuery, wfTransaction } = require('../db');

const POLICY_DEFINITIONS = Object.freeze(Object.assign(Object.create(null), {
  PICKUP_DUE_DEFAULT_DAYS: {
    policyName: 'PICKUP_POLICY',
    type: 'INT',
    min: 1,
    max: 365,
    default: 7,
    description: 'จำนวนวันกำหนดรับสินค้าค่าเริ่มต้นนับจาก SO Confirmation (วัน)',
  },
  PICKUP_DUE_OPTIONS: {
    policyName: 'PICKUP_POLICY',
    type: 'CSV_INT',
    default: '7,15,30,45',
    description: 'ตัวเลือกวันกำหนดรับสินค้าสำหรับหน้าสร้าง/แก้ไข SO',
    validator: (v) => {
      const parts = String(v).split(',').map(s => s.trim());
      if (!parts.length) return false;
      return parts.every(p => /^\d+$/.test(p) && parseInt(p, 10) >= 1 && parseInt(p, 10) <= 365);
    },
  },
  PICKUP_STRICT_MODE: {
    policyName: 'PICKUP_POLICY',
    type: 'BOOLEAN',
    default: 'false',
    description: 'true = บล็อกการดำเนินงานหากรับนอกกรอบวันกำหนดรับ · false = อนุญาตพร้อมคำเตือน (ค่าเริ่มต้น false)',
  },
  PICKUP_LEAD_TIME_DAYS: {
    policyName: 'PICKUP_POLICY',
    type: 'INT',
    min: 0,
    max: 60,
    default: 1,
    description: 'จำนวนวันล่วงหน้าขั้นต่ำสำหรับการนัดหมายรถเข้ารับสินค้า (วัน)',
  },
  BOOKING_MIN_LEAD_TIME_MINUTES: {
    policyName: 'PICKUP_POLICY',
    type: 'INT',
    min: 0,
    max: 240,
    default: 15,
    description: 'ระยะเวลาขั้นต่ำก่อนรถลงทะเบียนชั่งหลังเปิดใบจอง (นาที; 0 = ปิดการตรวจจับเปิดบิลกระชั้นชิดหน้าด่าน)',
  },
  INCIDENT_WEEKLY_ALERT_THRESHOLD: {
    policyName: 'INCIDENT_MONITOR',
    type: 'INT',
    min: 1,
    max: 1000,
    default: 30,
    description: 'เกณฑ์จำนวนเหตุการณ์ผิดกฎปฏิบัติการจริงรายสัปดาห์เพื่อแจ้งเตือนผู้ดูแล (เคส/สัปดาห์)',
  },
  INCIDENT_AUTO_VERIFY_ENABLED: {
    policyName: 'INCIDENT_MONITOR',
    type: 'BOOLEAN',
    default: 'true',
    description: 'เปิดระบบยืนยัน/ปิดเหตุการณ์ผิดกฎอัตโนมัติเมื่อเอกสาร WinSpeed (116/107/AI) จบสมบูรณ์',
  },
  AUTO_AI_ON_DRAFT_PROMOTE_ENABLED: {
    policyName: 'INCIDENT_MONITOR',
    type: 'BOOLEAN',
    default: 'true',
    description: 'เปิดออกใบอนุมัติ AI (119) อัตโนมัติเมื่อซิงค์ร่าง Sale-App ที่ชั่งในตาชั่งแล้ว (เฉพาะบิลที่ราคาผ่านเกณฑ์)',
  },
  INCIDENT_WEEKLY_ALERT_LINE_ENABLED: {
    policyName: 'INCIDENT_MONITOR',
    type: 'BOOLEAN',
    default: 'true',
    description: 'เปิดส่งแจ้งเตือนผ่าน LINE OA เมื่อเหตุการณ์ผิดกฎรายสัปดาห์เกินเกณฑ์',
  },
  NATIVE_116_SHIPDATE_POLICY: {
    policyName: 'TICKET_EXPIRY_POLICY',
    type: 'INT',
    min: 0,
    max: 2,
    default: 1,
    description: 'ตัดตั๋ว 116 หลังวันส่งของของใบสั่งขาย: 0 ไม่ตรวจ, 1 เตือนและบันทึกเหตุการณ์ผิดกฎ, 2 ไม่ให้ตัด (20 พ.ย. 2569)',
  },
  TICKET_EXPIRY_DEFAULT_DAYS: {
    policyName: 'TICKET_EXPIRY_POLICY',
    type: 'INT',
    min: 1,
    max: 3650,
    default: 180,
    description: 'อายุมาตรฐานของตั๋วปุ๋ยนับจากวันที่ใบสั่งขาย (วัน)',
  },
  CONTROL_TICKET_ALERT_DAYS: {
    policyName: 'TICKET_EXPIRY_POLICY',
    type: 'INT',
    min: 0,
    max: 365,
    default: 30,
    description: 'จำนวนวันแจ้งเตือนล่วงหน้าก่อนตั๋วคุมหมดอายุ (วัน)',
  },
  CONTROL_TICKET_BLOCK_EXPIRED: {
    policyName: 'TICKET_EXPIRY_POLICY',
    type: 'BOOLEAN',
    default: 'false',
    description: 'true = บล็อกการใช้ตั๋วคุมที่หมดอายุ · false = อนุญาตพร้อมคำเตือน (ค่าเริ่มต้น false)',
  },
  CUSTOMER_RATIO: {
    policyName: 'REBATE_POLICY',
    type: 'FLOAT',
    min: 0,
    max: 100,
    default: 100,
    description: 'สัดส่วนเงินรีเบทคืนลูกค้าตามนโยบายค่าเริ่มต้น (%)',
  },
  COMPANY_RATIO: {
    policyName: 'REBATE_POLICY',
    type: 'FLOAT',
    min: 0,
    max: 100,
    default: 0,
    description: 'สัดส่วนเงินรีเบทคงไว้ให้บริษัทตามนโยบายค่าเริ่มต้น (%)',
  },
  TRIP_CAPACITY_TON: {
    policyName: 'TRIP_CAPACITY_POLICY',
    type: 'FLOAT',
    min: 1,
    max: 100,
    default: 50,
    description: 'พิกัดความจุสินค้ามาตรฐานต่อเที่ยวรถ (ตัน)',
  },
  TRIP_OVERLOAD_TOLERANCE_PCT: {
    policyName: 'TRIP_CAPACITY_POLICY',
    type: 'FLOAT',
    min: 0,
    max: 20,
    default: 5,
    description: 'เปอร์เซ็นต์ส่วนต่างน้ำหนักเกินที่ยอมรับได้ตามดุลยพินิจธุรกิจ (%)',
  },
  WEIGHT_TOLERANCE_MIN_PCT: {
    policyName: 'WEIGHT_CALIBRATION_POLICY',
    type: 'FLOAT',
    min: 0,
    max: 10,
    default: 2.0,
    description: 'เปอร์เซ็นต์เกณฑ์ความต่างน้ำหนักต่ำสุดของเครื่องชั่ง (%)',
  },
  WEIGHT_TOLERANCE_MAX_PCT: {
    policyName: 'WEIGHT_CALIBRATION_POLICY',
    type: 'FLOAT',
    min: 0,
    max: 20,
    default: 5.0,
    description: 'เปอร์เซ็นต์เกณฑ์ความต่างน้ำหนักสูงสุดของเครื่องชั่ง (%)',
  },
  STANDARD_BAG_WEIGHT_KG: {
    policyName: 'WEIGHT_CALIBRATION_POLICY',
    type: 'FLOAT',
    min: 1,
    max: 100,
    default: 50.0,
    description: 'น้ำหนักกระสอบมาตรฐาน (กก.)',
  },
  COUPON_SETTLEMENT_WINDOW_DAYS: {
    policyName: 'COUPON_SETTLEMENT_POLICY',
    type: 'INT',
    min: 0,
    max: 60,
    default: 3,
    description: 'แสดงและให้ตัดตั๋วแบบแมนนวลได้เฉพาะใบตัดตั๋วที่ลงวันที่ไม่เกิน N วันก่อนวันสร้างรายการจอง (วัน)',
  },
  COUPON_GOLIVE_CUTOFF_DATE: {
    policyName: 'COUPON_SETTLEMENT_POLICY',
    type: 'DATE',
    default: '2026-01-01',
    description: 'วันเริ่มใช้งานระบบ (YYYY-MM-DD) — ใบตัดตั๋วที่ลงวันที่ก่อนวันนี้จะไม่ถูกแสดงหรือจับคู่',
  },
  GIVEAWAY_BORROW_MAX_PCT: {
    policyName: 'GIVEAWAY_BORROW_POLICY',
    type: 'INT',
    min: 0,
    max: 100,
    default: 100,
    description: 'ยืมของแถมได้สูงสุดกี่ % ของโควต้าคงเหลือของผู้ให้ยืม (%)',
  },
  GIVEAWAY_ALLOW_NEGATIVE_QUOTA: {
    policyName: 'GIVEAWAY_QUOTA_OVERDRAFT_POLICY',
    type: 'BOOLEAN',
    default: false,
    readOnly: true,
    lockedFalse: true,
    description: 'ปิดถาวร: ห้ามเบิก/ออกบิลของแถมจนโควต้าติดลบ (นโยบาย zero-negative)',
  },
  GIVEAWAY_IC_STRICT_EFFECTIVE_DATE: {
    policyName: 'GIVEAWAY_POLICY',
    type: 'DATE',
    default: '2026-12-30',
    description: 'วันเริ่มบังคับใช้การพักยอดเกินโควต้าและแจ้งเตือน GIVEAWAY_IC_OVER_QUOTA สำหรับใบเบิก WinSpeed 703 (YYYY-MM-DD)',
  },
  GIVEAWAY_IC_SYNC_ENABLED: {
    policyName: 'GIVEAWAY_POLICY',
    type: 'BOOLEAN',
    default: 'true',
    description: 'เปิดการซิงค์ใบเบิก/รับคืนของแถม WinSpeed (DocuType 703/704) อัตโนมัติ',
  },
  GIVEAWAY_IC_SYNC_CUTOFF_DATE: {
    policyName: 'GIVEAWAY_POLICY',
    type: 'DATE',
    default: '2026-12-03',
    description: 'วันเริ่มต้นดึงใบเบิก WinSpeed 703/704 สำหรับของแถมทั่วไป (YYYY-MM-DD)',
  },
  GIVEAWAY_IC_SYNC_CALENDAR_CUTOFF_DATE: {
    policyName: 'GIVEAWAY_POLICY',
    type: 'DATE',
    default: '2026-11-30',
    description: 'วันเริ่มต้นดึงใบเบิก WinSpeed 703/704 สำหรับปฏิทิน PM00015 (YYYY-MM-DD)',
  },
  // owner 2026-10-09: the bill editor shows the salesperson only a colour for the price, never an amount
  PRICE_WARN_BELOW_PER_TON: {
    policyName: 'PRICE_INDICATOR_POLICY',
    type: 'INT',
    min: 0,
    max: 100000,
    default: 500,
    description: 'เลิกใช้ 18 พ.ย. 2569: สีราคาใช้ REBATE_STANDARD_LIMIT_PER_TON และ REBATE_MAX_LIMIT_PER_TON แทน',
  },
  // owner 2026-10-09 & 2026-11-28: unified cutoff date synced with GLOBAL_DATA_START_DATE (2026-01-01)
  LEGACY_DOC_CUTOFF_DATE: {
    policyName: 'LEGACY_DOC_POLICY',
    type: 'DATE',
    default: '2026-01-01',
    description: 'ซ่อนใบสั่งจองของ WinSpeed ที่ลงวันที่ก่อนวันนี้ออกจากกระดาน รายการบิล และรายงาน (ตั๋วคุมที่ยังมียอดค้างแสดงเสมอ)',
  },
  // Historical compatibility only. Owner 2026-11-13 allows unused opening
  // balances from previous years; changing this setting no longer expires them.
  REBATE_CLAIM_FISCAL_START_MONTH: {
    policyName: 'REBATE_CLAIM_CUTOFF_POLICY',
    type: 'INT',
    min: 0,
    max: 12,
    default: 1,
    description: 'ค่าเดิมเก็บเพื่อประวัติ ไม่มีผลตัดสิทธิ์ยอดรีเบทยกมาจากปีก่อน',
  },
  CREDIT_LIMIT_STRICT_MODE: {
    policyName: 'CREDIT_POLICY',
    type: 'BOOLEAN',
    default: 'false',
    description: 'true = บล็อกการสร้างบิลขายทันทีเมื่อเกินวงเงินเครดิต · false = แจ้งเตือนและบันทึกเหตุการณ์ผิดปกติ (ค่าเริ่มต้น false)',
  },
  CREDIT_AGING_STRICT_MODE: {
    policyName: 'CREDIT_POLICY',
    type: 'BOOLEAN',
    default: 'false',
    description: 'true = บล็อกการสร้างบิลขายทันทีเมื่อมีหนี้ค้างชำระเกินกำหนด Aging · false = แจ้งเตือนและบันทึกเหตุการณ์ผิดปกติ (ค่าเริ่มต้น false)',
  },
  CREDIT_AGING_DEFAULT_DAYS: {
    policyName: 'CREDIT_POLICY',
    type: 'INT',
    min: 0,
    max: 730,
    default: 60,
    description: 'จำนวนวันเครดิต Aging มาตรฐานกรณีไม่ระบุในข้อมูลลูกค้า (0 = ขายเงินสด, ค่าเริ่มต้น 60 วัน)',
  },
  CREDIT_AGING_MAX_DAYS: {
    policyName: 'CREDIT_POLICY',
    type: 'INT',
    min: 0,
    max: 730,
    default: 120,
    description: 'เกณฑ์ Aging สูงสุดตามนโยบายบริษัท (วัน, ค่าเริ่มต้น 120 วัน) ใช้แจ้งเตือนเมื่อกำหนดค่าลูกค้าเกินหรือมีหนี้ค้างเกินเกณฑ์',
  },
  CREDIT_AGING_ALERT_POPUP: {
    policyName: 'CREDIT_POLICY',
    type: 'BOOLEAN',
    default: 'true',
    description: 'แสดงหน้าต่างแจ้งเตือนยืนยันก่อนบันทึกบิลขายเมื่อลูกค้าเกินวงเงินหรือเกิน Aging (true = แสดง, false = แจ้งเตือนเฉพาะแบนเนอร์)',
  },
  QUOTATION_MAE_PUI_MAX_VALID_DAYS: {
    policyName: 'QUOTATION_POLICY',
    type: 'INT',
    min: 1,
    max: 90,
    default: 3,
    description: 'จำนวนวันยืนราคาสูงสุดสำหรับใบเสนอราคาที่มีสินค้ากลุ่มแม่ปุ๋ย (วัน, ค่าเริ่มต้น 3 วัน) ใช้ทั้งตอนสร้างและตอนขอขยายเวลาต่อครั้ง',
  },
  TRIP_MULTI_CUST_APPROVAL_MIN_CUSTOMERS: {
    policyName: 'TRIP_CAPACITY_POLICY',
    type: 'INT',
    min: 2,
    max: 50,
    default: 2,
    description: 'จำนวนลูกค้าขั้นต่ำต่อ 1 Sale Trip ที่ต้องส่งขออนุมัติก่อนยืนยันการสั่งซื้อ (ราย, ค่าเริ่มต้น 2 รายขึ้นไป)',
  },
  REBATE_STANDARD_LIMIT_PER_TON: {
    policyName: 'REBATE_POOL_POLICY',
    type: 'INT',
    min: 0,
    max: 1000,
    default: 200,
    description: 'ลดราคาต่ำกว่าราคาประกาศได้ไม่เกินค่านี้โดยไม่ต้องขออนุมัติ (บาท/ตัน, ทุกบิล ตั้งแต่ 18 พ.ย. 2569)',
  },
  REBATE_MAX_LIMIT_PER_TON: {
    policyName: 'REBATE_POOL_POLICY',
    type: 'INT',
    min: 0,
    max: 1500,
    default: 300,
    description: 'เพดานลดราคาที่ผู้จัดการ (MANAGER+) อนุมัติได้ หากลดเกินกว่านี้แต่ไม่ต่ำกว่าต้นทุน Costlist รายวันจะส่งอนุมัติระดับผู้บริหาร (EXEC-SALE+) (บาท/ตัน)',
  },
  // Owner, 21 Nov 2026: a price moves up or down from the announced price only in whole steps of this many baht a
  // ton; the discount limits above must be whole steps too.
  PRICE_STEP_PER_TON: {
    policyName: 'REBATE_POOL_POLICY',
    type: 'INT',
    min: 1,
    max: 1000,
    default: 100,
    description: 'ปรับราคาขึ้นหรือลงจากราคาประกาศได้ทีละกี่บาท/ตัน เกณฑ์ลดราคาทั้งสองค่าต้องเป็นจำนวนเท่าของค่านี้ (ค่าเริ่มต้น 100)',
  },
  REBATE_CYCLE_MONTHS: {
    policyName: 'REBATE_POOL_POLICY',
    type: 'INT',
    min: 1,
    max: 24,
    default: 12,
    description: 'ระยะเวลารอบสะสม Rebate Pool ก่อนเข้าคิวแปลงเป็นตั๋วปุ๋ย (เดือน)',
  },
  REBATE_DEFAULT_PRICING_MODE: {
    policyName: 'REBATE_POOL_POLICY',
    type: 'ENUM',
    allowedValues: ['POOL', 'CASH'],
    default: 'POOL',
    description: 'รูปแบบรีเบท/ส่วนลดเริ่มต้นของรายการสินค้าเมื่อเปิดบิลใหม่ (POOL = สะสมรีเบท, CASH = ส่วนลดเงินสด; ค่าเริ่มต้น POOL)',
  },
  BUDGET_INSPECTOR_MONTHLY_LIMIT: {
    policyName: 'BUDGET_PLAN_POLICY',
    type: 'FLOAT',
    min: 0,
    max: 10000000,
    default: 30000,
    description: 'วงเงินลิมิตงานรับรองดูแลสารวัตรประจำเขตต่างๆ (บาท/เดือน, ค่าเริ่มต้น 30,000 บาท/เดือน)',
  },
  BUDGET_LOCAL_POLICE_DEFAULT: {
    policyName: 'BUDGET_PLAN_POLICY',
    type: 'FLOAT',
    min: 0,
    max: 100000000,
    default: 10000,
    description: 'ตัวเลขตั้งต้นเงินดูแลตำรวจในท้องที่ (**, บาท/ปี, ปรับเปลี่ยนได้ในแผนรายปี)',
  },
  BUDGET_DEFAULT_SIGNER_REQUESTER: {
    policyName: 'BUDGET_PLAN_POLICY',
    type: 'STRING',
    allowEmpty: true,
    maxLength: 150,
    default: '',
    description: 'ชื่อผู้ขอพิจารณาอนุมัติ (ค่าเริ่มต้นในแผนงบประมาณรายปี)',
  },
  BUDGET_DEFAULT_SIGNER_APPROVER: {
    policyName: 'BUDGET_PLAN_POLICY',
    type: 'STRING',
    allowEmpty: true,
    maxLength: 150,
    default: '',
    description: 'ชื่อผู้อนุมัติ กรรมการบริหารฝ่ายขาย (ค่าเริ่มต้นในแผนงบประมาณรายปี)',
  },
  BUDGET_DEFAULT_SIGNER_ACKNOWLEDGER: {
    policyName: 'BUDGET_PLAN_POLICY',
    type: 'STRING',
    allowEmpty: true,
    maxLength: 150,
    default: '',
    description: 'ชื่อผู้รับทราบ กรรมการบริหารบัญชีและการเงิน (ค่าเริ่มต้นในแผนงบประมาณรายปี)',
  },
  BUDGET_SECTION_SUPERVISORS_JSON: {
    policyName: 'BUDGET_PLAN_POLICY',
    type: 'STRING',
    allowEmpty: true,
    maxLength: 450,
    default: '{}',
    description: 'รายชื่อผู้กำกับดูแลค่าเริ่มต้นของหมวดงบประมาณ 2–8 (JSON)',
  },
  BUDGET_SIGNER_REQUESTER_POSITION: {
    policyName: 'BUDGET_PLAN_POLICY',
    type: 'STRING',
    allowEmpty: true,
    maxLength: 50,
    default: 'AMD-MKT',
    description: 'รหัสตำแหน่งผังองค์กรของ ผู้ขอพิจารณาอนุมัติ (ค่าเริ่มต้น AMD-MKT)',
  },
  BUDGET_SIGNER_APPROVER_POSITION: {
    policyName: 'BUDGET_PLAN_POLICY',
    type: 'STRING',
    allowEmpty: true,
    maxLength: 50,
    default: 'EXEC-SALE',
    description: 'รหัสตำแหน่งผังองค์กรของ ผู้อนุมัติ (ค่าเริ่มต้น EXEC-SALE)',
  },
  BUDGET_SIGNER_ACKNOWLEDGER_POSITION: {
    policyName: 'BUDGET_PLAN_POLICY',
    type: 'STRING',
    allowEmpty: true,
    maxLength: 50,
    default: 'EXEC',
    description: 'รหัสตำแหน่งผังองค์กรของ ผู้รับทราบ (ค่าเริ่มต้น EXEC หากว่างจะใช้ตำแหน่งลำดับถัดมาแทน)',
  },
  BUDGET_SIGNER_REQUESTER_FALLBACK_POSITION: {
    policyName: 'BUDGET_PLAN_POLICY',
    type: 'STRING',
    allowEmpty: true,
    maxLength: 50,
    default: '',
    description: 'รหัสตำแหน่งสำรองลำดับถัดมาของ ผู้ขอพิจารณาอนุมัติ กรณีตำแหน่งหลักไม่มีผู้ครองตำแหน่ง',
  },
  BUDGET_SIGNER_APPROVER_FALLBACK_POSITION: {
    policyName: 'BUDGET_PLAN_POLICY',
    type: 'STRING',
    allowEmpty: true,
    maxLength: 50,
    default: '',
    description: 'รหัสตำแหน่งสำรองลำดับถัดมาของ ผู้อนุมัติ กรณีตำแหน่งหลักไม่มีผู้ครองตำแหน่ง',
  },
  BUDGET_SIGNER_ACKNOWLEDGER_FALLBACK_POSITION: {
    policyName: 'BUDGET_PLAN_POLICY',
    type: 'STRING',
    allowEmpty: true,
    maxLength: 50,
    default: 'EXEC-FIN-HR',
    description: 'รหัสตำแหน่งสำรองลำดับถัดมาของ ผู้รับทราบ กรณีตำแหน่งหลักไม่มีผู้ครองตำแหน่ง (ค่าเริ่มต้น EXEC-FIN-HR)',
  },
  PRICING_MAKER_POSITION: {
    policyName: 'PRICING_GOVERNANCE_POLICY',
    type: 'STRING',
    allowEmpty: true,
    maxLength: 50,
    default: 'EXEC-SALE',
    description: 'รหัสตำแหน่งผังองค์กรผู้มีสิทธิ์จัดทำ/ส่งขออนุมัติ Pricelist และ Costlist (ค่าเริ่มต้น EXEC-SALE)',
  },
  PRICING_MAKER_ASSISTANT_USER_ID: {
    policyName: 'PRICING_GOVERNANCE_POLICY',
    type: 'STRING',
    allowEmpty: true,
    maxLength: 20,
    default: '',
    description: 'รหัสผู้ใช้งานผู้ช่วยผู้กำหนดราคา (เลือกได้ 1 คน, เว้นว่างถ้าไม่แต่งตั้ง)',
    validator: (v) => v === '' || /^\d+$/.test(v),
  },
  PRICING_APPROVER_POSITION: {
    policyName: 'PRICING_GOVERNANCE_POLICY',
    type: 'STRING',
    allowEmpty: true,
    maxLength: 50,
    default: 'EXEC-PUR',
    description: 'รหัสตำแหน่งผังองค์กรผู้อนุมัติ/ประกาศใช้ Pricelist และ Costlist (ค่าเริ่มต้น EXEC-PUR)',
  },
  PRICING_APPROVER_ASSISTANT_USER_ID: {
    policyName: 'PRICING_GOVERNANCE_POLICY',
    type: 'STRING',
    allowEmpty: true,
    maxLength: 20,
    default: '',
    description: 'รหัสผู้ใช้งานผู้ช่วยผู้อนุมัติราคา/ต้นทุน (เลือกได้ 1 คน, เว้นว่างถ้าไม่แต่งตั้ง)',
    validator: (v) => v === '' || /^\d+$/.test(v),
  },
  NATIVE_AI_APPROVER_POSITION: {
    policyName: 'NATIVE_AI_APPROVER_POLICY',
    type: 'STRING',
    allowEmpty: false,
    maxLength: 50,
    default: 'EXEC-SALE',
    description: 'รหัสตำแหน่งผังองค์กรผู้ลงนามอนุมัติเอกสาร AI (119) ใน WinSpeed (ค่าเริ่มต้น EXEC-SALE)',
    validator: (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,50}$/.test(v.trim()),
  },
  // Owner (Migration 322): POS Giveaway & Bag Tabs + Two-Tier Approval Escalation
  POS_GIVEAWAY_TAB_LABEL: {
    policyName: 'POS_TAB_POLICY',
    type: 'STRING',
    allowEmpty: false,
    maxLength: 40,
    default: 'ของแถม',
    description: 'ชื่อแท็บของแถมปุ๋ยในหน้าเปิดบิลขาย (POS)',
  },
  POS_BAG_TAB_ENABLED: {
    policyName: 'POS_TAB_POLICY',
    type: 'BOOLEAN',
    default: 'true',
    description: 'เปิดใช้งานแท็บกระสอบ (แถม) ในหน้าเปิดบิลขาย (true = เปิด, false = ปิด)',
  },
  POS_BAG_TAB_LABEL: {
    policyName: 'POS_TAB_POLICY',
    type: 'STRING',
    allowEmpty: false,
    maxLength: 40,
    default: 'กระสอบ (แถม)',
    description: 'ชื่อแท็บกระสอบ (แถม) ในหน้าเปิดบิลขาย (POS)',
  },
  // Dormant feature (v3.5.0): Paper Trail 4-color QR tracking & overdue alerts.
  // Default false so printing no longer creates stale overdue alerts; all code/history remain intact.
  PAPER_COPY_QR_TRACKING_ENABLED: {
    policyName: 'PAPERTRAIL_POLICY',
    type: 'BOOLEAN',
    default: false,
    description: 'เปิดใช้งานระบบสแกน QR และแจ้งเตือนใบเอกสารกระดาษ 4 สีค้าง/แจ้งหายในหน้า Paper Trail (ค่าเริ่มต้นปิดไว้เพื่อลดแจ้งเตือนค้าง; โค้ดและประวัติเดิมอยู่ครบ เปิดคืนได้ทันที)',
  },
  EXECUTIVE_APPROVER_POSITIONS: {
    policyName: 'APPROVAL_ESCALATION_POLICY',
    type: 'STRING',
    allowEmpty: false,
    maxLength: 200,
    default: 'EXEC-SALE,EXEC',
    description: 'รหัสตำแหน่งผังองค์กรระดับผู้บริหารที่มีสิทธิ์อนุมัติขั้น 2 (คั่นด้วยเครื่องหมายจุลภาค เช่น EXEC-SALE,EXEC)',
    validator: (v) => {
      if (typeof v !== 'string') return false;
      const parts = v.split(',').map(s => s.trim());
      return parts.length > 0 && parts.every(p => /^[A-Za-z0-9_-]{1,50}$/.test(p));
    },
  },
  CREDIT_MANAGER_MAX_OVER_LIMIT_AMT: {
    policyName: 'APPROVAL_ESCALATION_POLICY',
    type: 'FLOAT',
    min: 0,
    max: 1000000000,
    default: 0,
    description: 'วงเงินเกินเครดิตสูงสุดที่ผู้จัดการ (MANAGER+) อนุมัติได้ หากเกินจะส่งอนุมัติระดับผู้บริหาร (0 = ปิดการยกระดับ)',
  },
  TRIP_MANAGER_MAX_CUSTOMERS: {
    policyName: 'APPROVAL_ESCALATION_POLICY',
    type: 'INT',
    min: 0,
    max: 50,
    default: 0,
    description: 'จำนวนลูกค้าต่อเที่ยวสูงสุดที่ผู้จัดการ (MANAGER+) อนุมัติได้ หากเกินจะส่งอนุมัติระดับผู้บริหาร (0 = ปิดการยกระดับ)',
  },
  PRICELIST_SIGNER_LEFT_POSITION: {
    policyName: 'PRICELIST_SIGNATORY_POLICY',
    type: 'STRING',
    allowEmpty: true,
    maxLength: 50,
    default: 'AMD-MKT',
    description: 'รหัสตำแหน่งผังองค์กรของผู้ลงนามด้านซ้ายในรายงานตารางราคาขาย (Pricelist)',
  },
  PRICELIST_SIGNER_LEFT_NAME_OVERRIDE: {
    policyName: 'PRICELIST_SIGNATORY_POLICY',
    type: 'STRING',
    allowEmpty: true,
    maxLength: 150,
    default: '',
    description: 'ชื่อผู้ลงนามด้านซ้ายแบบกำหนดเอง (หากระบุจะใช้แทนชื่อผู้ครองตำแหน่งในรายงาน Pricelist)',
  },
  PRICELIST_SIGNER_RIGHT_POSITION: {
    policyName: 'PRICELIST_SIGNATORY_POLICY',
    type: 'STRING',
    allowEmpty: true,
    maxLength: 50,
    default: 'EXEC-SALE',
    description: 'รหัสตำแหน่งผังองค์กรของผู้อนุมัติด้านขวาในรายงานตารางราคาขาย (Pricelist)',
  },
  PRICELIST_SIGNER_RIGHT_NAME_OVERRIDE: {
    policyName: 'PRICELIST_SIGNATORY_POLICY',
    type: 'STRING',
    allowEmpty: true,
    maxLength: 150,
    default: '',
    description: 'ชื่อผู้อนุมัติด้านขวาแบบกำหนดเอง (หากระบุจะใช้แทนชื่อผู้ครองตำแหน่งในรายงาน Pricelist)',
  },
}));

// Read one setting with its default; cached briefly because bill and board queries call it per request
const _settingCache = new Map();
async function getSettingValue(key, { maxAgeMs = 30000 } = {}) {
  const def = POLICY_DEFINITIONS[key];
  if (!def) throw new Error(`unknown setting ${key}`);
  // Settings are read through the current database context. A cached value
  // from another database must never influence this session's credit policy.
  const db = require('../db');
  const cacheKey = `${String(db.getTarget?.() || 'default').toLowerCase()}::${String(db.getDbName?.() || 'default').toLowerCase()}::${key}`;
  const hit = _settingCache.get(cacheKey);
  if (hit && Date.now() - hit.at < maxAgeMs) return hit.value;
  let raw = null;
  try {
    raw = (await wfQuery(`SELECT TOP 1 SettingValue FROM wf.SystemSetting WHERE SettingKey = @k`,
      { k: { type: sql.VarChar(100), value: key } })).recordset?.[0]?.SettingValue ?? null;
  } catch { raw = null; }
  const s = raw == null || String(raw).trim() === '' ? String(def.default) : String(raw).trim();
  const value = def.type === 'INT' ? parseInt(s, 10) : def.type === 'FLOAT' ? parseFloat(s) : def.type === 'BOOLEAN' ? s === 'true' : s;
  _settingCache.set(cacheKey, { at: Date.now(), value });
  return value;
}
function clearSettingCache() { _settingCache.clear(); }

/**
 * Validate a single setting key and value (fail-closed against prototype pollution and trailing garbage).
 * Returns { valid: true, formattedValue, policyName } or { valid: false, error: string }
 */
function validateSetting(key, val) {
  // Prototype key guard: must be an own property of POLICY_DEFINITIONS
  if (!Object.prototype.hasOwnProperty.call(POLICY_DEFINITIONS, key)) {
    return { valid: false, error: `ไม่อนุญาตให้แก้ไขการตั้งค่าที่ไม่ได้รับอนุญาต: ${key}` };
  }

  const def = POLICY_DEFINITIONS[key];
  if (!def) {
    return { valid: false, error: `ไม่อนุญาตให้แก้ไขการตั้งค่าที่ไม่ได้รับอนุญาต: ${key}` };
  }

  if (def.type === 'STRING') {
    const s = val === null || val === undefined ? '' : String(val).trim();
    if (!s && !def.allowEmpty) {
      return { valid: false, error: `ค่าของการตั้งค่า ${key} ต้องไม่เป็นค่าว่าง` };
    }
    if (def.maxLength !== undefined && s.length > def.maxLength) {
      return { valid: false, error: `${key} ยาวได้ไม่เกิน ${def.maxLength} ตัวอักษร` };
    }
    if (typeof def.validator === 'function' && !def.validator(s)) {
      return { valid: false, error: `ค่าของการตั้งค่า ${key} ไม่ถูกต้องตามรูปแบบที่กำหนด` };
    }
    return { valid: true, formattedValue: s, policyName: def.policyName };
  }

  if (val === null || val === undefined || String(val).trim() === '') {
    return { valid: false, error: `ค่าของการตั้งค่า ${key} ต้องไม่เป็นค่าว่าง` };
  }

  const strVal = String(val).trim();

  switch (def.type) {
    case 'INT': {
      // Must not accept trailing junk (e.g. '80junk')
      if (typeof val === 'number') {
        if (!Number.isInteger(val) || !Number.isFinite(val)) {
          return { valid: false, error: `${key} ต้องเป็นจำนวนเต็ม` };
        }
      } else {
        if (!/^-?\d+$/.test(strVal)) {
          return { valid: false, error: `${key} ต้องเป็นจำนวนเต็ม (ไม่อนุญาตอักขระแปลกปลอม)` };
        }
      }

      const n = Number(strVal);
      if (!Number.isInteger(n) || !Number.isFinite(n)) {
        return { valid: false, error: `${key} ต้องเป็นจำนวนเต็ม` };
      }
      if (def.min !== undefined && n < def.min) {
        return { valid: false, error: `${key} ต้องมีค่าไม่ต่ำกว่า ${def.min}` };
      }
      if (def.max !== undefined && n > def.max) {
        return { valid: false, error: `${key} ต้องมีค่าไม่เกิน ${def.max}` };
      }
      return { valid: true, formattedValue: String(n), policyName: def.policyName };
    }

    case 'FLOAT': {
      // Must not accept trailing junk (e.g. '80junk')
      if (typeof val === 'number') {
        if (isNaN(val) || !Number.isFinite(val)) {
          return { valid: false, error: `${key} ต้องเป็นตัวเลข` };
        }
      } else {
        if (!/^-?\d+(\.\d+)?$/.test(strVal)) {
          return { valid: false, error: `${key} ต้องเป็นตัวเลข (ไม่อนุญาตอักขระแปลกปลอม)` };
        }
      }

      const n = Number(strVal);
      if (isNaN(n) || !Number.isFinite(n)) {
        return { valid: false, error: `${key} ต้องเป็นตัวเลข` };
      }

      // Max 2 decimal places precision check for monetary / ratio / tolerance fields
      const dotIdx = strVal.indexOf('.');
      if (dotIdx !== -1 && strVal.length - dotIdx - 1 > 2) {
        return { valid: false, error: `${key} รองรับทศนิยมสูงสุดไม่เกิน 2 ตำแหน่ง` };
      }

      if (def.min !== undefined && n < def.min) {
        return { valid: false, error: `${key} ต้องมีค่าไม่ต่ำกว่า ${def.min}` };
      }
      if (def.max !== undefined && n > def.max) {
        return { valid: false, error: `${key} ต้องมีค่าไม่เกิน ${def.max}` };
      }
      return { valid: true, formattedValue: String(n), policyName: def.policyName };
    }

    case 'BOOLEAN': {
      const lower = strVal.toLowerCase();
      if (lower === 'true' || lower === '1') {
        if (def.lockedFalse) {
          return {
            valid: false,
            status: 400,
            code: 'POLICY_LOCKED_FALSE',
            error: `การตั้งค่า ${key} ถูกล็อกถาวรเป็น false ตามนโยบายห้ามโควต้าของแถมติดลบ`,
          };
        }
        return { valid: true, formattedValue: 'true', policyName: def.policyName };
      }
      if (lower === 'false' || lower === '0') {
        return { valid: true, formattedValue: 'false', policyName: def.policyName };
      }
      return { valid: false, error: `${key} ต้องเป็นค่าความจริง (true หรือ false)` };
    }

    case 'CSV_INT': {
      const parts = strVal.split(',').map(s => s.trim());
      if (!parts.length || parts.some(p => !/^\d+$/.test(p))) {
        return { valid: false, error: `${key} ต้องเป็นชุดตัวเลขจำนวนเต็มบวกคั่นด้วยจุลภาค เช่น 7,15,30,45` };
      }
      const nums = [];
      for (const p of parts) {
        const num = parseInt(p, 10);
        if (isNaN(num) || num < 1 || num > 365) {
          return { valid: false, error: `${key} ตัวเลือกจำนวนวันแต่ละค่าต้องอยู่ระหว่าง 1 ถึง 365 วัน` };
        }
        nums.push(num);
      }
      return { valid: true, formattedValue: nums.join(','), policyName: def.policyName };
    }

    case 'DATE': {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(strVal);
      const d = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : null;
      if (!d || d.toISOString().slice(0, 10) !== strVal) {
        return { valid: false, error: `${key} ต้องเป็นวันที่รูปแบบ YYYY-MM-DD` };
      }
      return { valid: true, formattedValue: strVal, policyName: def.policyName };
    }

    case 'ENUM': {
      const upper = strVal.toUpperCase();
      if (!Array.isArray(def.allowedValues) || !def.allowedValues.includes(upper)) {
        return { valid: false, error: `${key} ต้องเป็นหนึ่งในค่า: ${(def.allowedValues || []).join(', ')}` };
      }
      return { valid: true, formattedValue: upper, policyName: def.policyName };
    }

    default:
      return { valid: true, formattedValue: strVal, policyName: def.policyName };
  }
}

/**
 * Validate Reason Code against active wf.EditReason master table.
 * If reasonCode === 'OTHER', reasonText must be provided with length >= 5.
 */
async function validateReasonCode(txOrReq, reasonCode, reasonText, context = 'POLICY') {
  if (!reasonCode || typeof reasonCode !== 'string' || !reasonCode.trim()) {
    return { valid: false, error: 'ต้องระบุรหัสเหตุผล (reasonCode)' };
  }
  const cleanCode = reasonCode.trim().toUpperCase();
  const cleanText = reasonText ? String(reasonText).trim() : '';

  let row = null;
  const sqlQuery = `
    SELECT ReasonCode, ReasonText, AppliesTo, IsActive
    FROM wf.EditReason
    WHERE ReasonCode = @code
  `;

  if (txOrReq && typeof txOrReq.request === 'function') {
    const r = txOrReq.request();
    r.input('code', sql.VarChar(30), cleanCode);
    const res = await r.query(sqlQuery);
    row = res.recordset?.[0];
  } else {
    const res = await wfQuery(sqlQuery, { code: { type: sql.VarChar(30), value: cleanCode } });
    row = res.recordset?.[0];
  }

  if (!row || !row.IsActive) {
    return { valid: false, error: `รหัสเหตุผล "${cleanCode}" ไม่ถูกต้องหรือยังไม่เปิดใช้งานในระบบ` };
  }

  if (context && row.AppliesTo) {
    const validContexts = row.AppliesTo.split(',').map(s => s.trim().toUpperCase());
    if (!validContexts.includes(context.toUpperCase()) && !validContexts.includes('ALL')) {
      return { valid: false, error: `รหัสเหตุผล "${cleanCode}" ไม่สามารถใช้กับบริบท ${context} ได้` };
    }
  }

  if (cleanCode === 'OTHER') {
    if (!cleanText || cleanText.length < 5) {
      return { valid: false, error: 'กรณีเลือกเหตุผล "อื่น ๆ" ต้องระบุรายละเอียดเพิ่มเติมอย่างน้อย 5 ตัวอักษร' };
    }
  }

  return { valid: true, reasonCode: cleanCode, reasonText: cleanText || row.ReasonText };
}

/**
 * Validate full settings payload and cross-field constraints.
 */
function validateSettingsPayload(updates, currentSettings = {}) {
  const errors = [];
  const errorCodes = [];
  const validated = {};

  for (const [key, val] of Object.entries(updates)) {
    const result = validateSetting(key, val);
    if (!result.valid) {
      errors.push(result.error);
      if (result.code) errorCodes.push(result.code);
    } else {
      validated[key] = {
        value: result.formattedValue,
        policyName: result.policyName,
      };
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors, ...(errorCodes[0] ? { code: errorCodes[0] } : {}) };
  }

  // Cross-field validation: Rebate Ratios must sum to 100%
  const effectiveCustRatio = validated.CUSTOMER_RATIO
    ? parseFloat(validated.CUSTOMER_RATIO.value)
    : (currentSettings.CUSTOMER_RATIO !== undefined ? parseFloat(currentSettings.CUSTOMER_RATIO) : 100);

  const effectiveCompRatio = validated.COMPANY_RATIO
    ? parseFloat(validated.COMPANY_RATIO.value)
    : (currentSettings.COMPANY_RATIO !== undefined ? parseFloat(currentSettings.COMPANY_RATIO) : 0);

  if (Math.abs((effectiveCustRatio + effectiveCompRatio) - 100) > 0.001) {
    errors.push(`สัดส่วนเงินรีเบทลูกค้า (${effectiveCustRatio}%) และบริษัท (${effectiveCompRatio}%) รวมกันต้องเท่ากับ 100%`);
  }

  // Cross-field validation (owner, 21 Nov 2026): the discount limits are whole price steps, standard <= maximum.
  const effectiveInt = (key, fallback) => {
    if (validated[key] !== undefined) return parseInt(validated[key].value, 10);
    const n = parseInt(currentSettings[key], 10);
    return Number.isFinite(n) ? n : fallback;
  };
  const effectiveStep = effectiveInt('PRICE_STEP_PER_TON', 100);
  const effectiveStandard = effectiveInt('REBATE_STANDARD_LIMIT_PER_TON', 200);
  const effectiveMax = effectiveInt('REBATE_MAX_LIMIT_PER_TON', 300);
  if (effectiveStandard > effectiveMax) {
    errors.push(`ลดได้โดยไม่ต้องขออนุมัติ (${effectiveStandard}) ต้องไม่มากกว่าเพดานลดราคา (${effectiveMax}) บาท/ตัน`);
  }
  if (effectiveStep > 0 && (effectiveStandard % effectiveStep !== 0 || effectiveMax % effectiveStep !== 0)) {
    errors.push(`เกณฑ์ลดราคา (${effectiveStandard} และ ${effectiveMax}) ต้องเป็นจำนวนเท่าของ step ราคา ${effectiveStep} บาท/ตัน`);
  }

  // Cross-field validation: Weight tolerance min <= max
  const effectiveMinPct = validated.WEIGHT_TOLERANCE_MIN_PCT
    ? parseFloat(validated.WEIGHT_TOLERANCE_MIN_PCT.value)
    : (currentSettings.WEIGHT_TOLERANCE_MIN_PCT !== undefined ? parseFloat(currentSettings.WEIGHT_TOLERANCE_MIN_PCT) : 2.0);

  const effectiveMaxPct = validated.WEIGHT_TOLERANCE_MAX_PCT
    ? parseFloat(validated.WEIGHT_TOLERANCE_MAX_PCT.value)
    : (currentSettings.WEIGHT_TOLERANCE_MAX_PCT !== undefined ? parseFloat(currentSettings.WEIGHT_TOLERANCE_MAX_PCT) : 5.0);

  if (effectiveMinPct > effectiveMaxPct) {
    errors.push(`เกณฑ์ความต่างน้ำหนักต่ำสุด (${effectiveMinPct}%) ต้องไม่มากกว่าเกณฑ์สูงสุด (${effectiveMaxPct}%)`);
  }

  // Cross-field validation: Standard Aging days <= Max Policy Aging days
  const parseAgingBound = (validatedObj, key, currentObj, fallback) => {
    if (validatedObj[key] !== undefined) return parseInt(validatedObj[key].value, 10);
    if (currentObj[key] !== undefined && currentObj[key] !== null && String(currentObj[key]).trim() !== '') {
      const n = parseInt(currentObj[key], 10);
      if (Number.isFinite(n)) return n;
    }
    return fallback;
  };
  const effectiveDefaultAging = parseAgingBound(validated, 'CREDIT_AGING_DEFAULT_DAYS', currentSettings, 60);
  const effectiveMaxAging = parseAgingBound(validated, 'CREDIT_AGING_MAX_DAYS', currentSettings, 90);

  if (effectiveDefaultAging > effectiveMaxAging) {
    errors.push(`ค่ามาตรฐาน Aging (${effectiveDefaultAging} วัน) ต้องไม่มากกว่าเกณฑ์สูงสุดตามนโยบาย (${effectiveMaxAging} วัน)`);
  }

  return {
    valid: errors.length === 0,
    errors,
    validated,
  };
}

/**
 * Log an audit change event into wf.ChangeEvent
 */
async function logChangeEvent(txOrReq, {
  entityType,
  entityId,
  action,
  beforeJson,
  afterJson,
  reasonCode,
  reasonText,
  userId,
  ipAddress,
}) {
  // R12 item 4: record the Access As actor next to the effective user (column from migration 144)
  const { currentActorId, hasColumn } = require('./request-context');
  const withActor = await hasColumn(wfQuery, 'wf.ChangeEvent', 'ActorUserId');
  const sqlStr = withActor ? `
    INSERT INTO wf.ChangeEvent (
      EntityType, EntityId, Action, BeforeJson, AfterJson, ReasonCode, ReasonText, UserId, IpAddress, ActorUserId
    ) VALUES (
      @entityType, @entityId, @action, @beforeJson, @afterJson, @reasonCode, @reasonText, @userId, @ipAddress, @actorUserId
    );
  ` : `
    INSERT INTO wf.ChangeEvent (
      EntityType, EntityId, Action, BeforeJson, AfterJson, ReasonCode, ReasonText, UserId, IpAddress
    ) VALUES (
      @entityType, @entityId, @action, @beforeJson, @afterJson, @reasonCode, @reasonText, @userId, @ipAddress
    );
  `;

  const params = {
    ...(withActor ? { actorUserId: { type: sql.VarChar(50), value: String(currentActorId() ?? userId ?? 'SYSTEM').slice(0, 50) } } : {}),
    entityType: { type: sql.VarChar(50), value: String(entityType || '').slice(0, 50) },
    entityId:   { type: sql.VarChar(100), value: String(entityId || '').slice(0, 100) },
    action:     { type: sql.VarChar(30), value: String(action || '').slice(0, 30) },
    beforeJson: { type: sql.NVarChar(sql.MAX), value: beforeJson ? (typeof beforeJson === 'string' ? beforeJson : JSON.stringify(beforeJson)) : null },
    afterJson:  { type: sql.NVarChar(sql.MAX), value: afterJson ? (typeof afterJson === 'string' ? afterJson : JSON.stringify(afterJson)) : null },
    reasonCode: { type: sql.VarChar(30), value: reasonCode ? String(reasonCode).slice(0, 30) : null },
    reasonText: { type: sql.NVarChar(500), value: reasonText ? String(reasonText).slice(0, 500) : null },
    userId:     { type: sql.VarChar(50), value: String(userId || 'SYSTEM').slice(0, 50) },
    ipAddress:  { type: sql.VarChar(50), value: ipAddress ? String(ipAddress).slice(0, 50) : null },
  };

  if (txOrReq && typeof txOrReq.request === 'function') {
    const r = txOrReq.request();
    for (const [k, { type, value }] of Object.entries(params)) r.input(k, type, value);
    await r.query(sqlStr);
  } else {
    await wfQuery(sqlStr, params);
  }
}

/**
 * Retrieve current system settings with type-parsed dictionary, raw rows, and policy version history.
 */
async function getPolicySettings() {
  const rows = (await wfQuery(`
    SELECT SettingKey, SettingValue, Description, UpdatedAt
    FROM wf.SystemSetting
  `)).recordset || [];

  const raw = {};
  const typed = {};

  for (const r of rows) {
    raw[r.SettingKey] = r.SettingValue;
    const def = POLICY_DEFINITIONS[r.SettingKey];
    if (def) {
      if (def.type === 'INT') typed[r.SettingKey] = parseInt(r.SettingValue, 10);
      else if (def.type === 'FLOAT') typed[r.SettingKey] = parseFloat(r.SettingValue);
      else if (def.type === 'BOOLEAN') typed[r.SettingKey] = r.SettingValue === 'true';
      else typed[r.SettingKey] = r.SettingValue;
    } else {
      typed[r.SettingKey] = r.SettingValue;
    }
  }

  // Populate defaults for any missing definitions
  for (const [key, def] of Object.entries(POLICY_DEFINITIONS)) {
    if (raw[key] === undefined) {
      raw[key] = String(def.default);
      if (def.type === 'INT') typed[key] = parseInt(def.default, 10);
      else if (def.type === 'FLOAT') typed[key] = parseFloat(def.default);
      else if (def.type === 'BOOLEAN') typed[key] = def.default === 'true';
      else typed[key] = def.default;
    }
  }

  // Latest policy snapshots (coherent immutable set)
  let snapshots = [];
  try {
    snapshots = (await wfQuery(`
      SELECT ps.*
      FROM wf.PolicySnapshot ps
      INNER JOIN (
        SELECT PolicyName, MAX(RevisionNumber) AS MaxRev
        FROM wf.PolicySnapshot
        GROUP BY PolicyName
      ) mr ON ps.PolicyName = mr.PolicyName AND ps.RevisionNumber = mr.MaxRev
    `)).recordset || [];
  } catch (_) {}

  // Latest policy versions (legacy individual keys)
  let versions = [];
  try {
    versions = (await wfQuery(`
      SELECT pv.*
      FROM wf.PolicyVersion pv
      INNER JOIN (
        SELECT PolicyName, MAX(VersionNumber) AS MaxVersion
        FROM wf.PolicyVersion
        GROUP BY PolicyName
      ) mv ON pv.PolicyName = mv.PolicyName AND pv.VersionNumber = mv.MaxVersion
    `)).recordset || [];
  } catch (_) {}

  // Current revision number
  const maxRev = snapshots.reduce((m, s) => Math.max(m, Number(s.RevisionNumber) || 0), 0)
    || versions.reduce((m, v) => Math.max(m, Number(v.VersionNumber) || 0), 0)
    || 1;

  return {
    settings: typed,
    raw,
    rows,
    versions,
    snapshots,
    currentRevision: maxRev,
    definitions: POLICY_DEFINITIONS,
  };
}

/**
 * Update policy settings with strict validation, coherent version incrementing, and change event auditing.
 * All mutations execute inside a single atomic database transaction.
 */
async function updatePolicySettings({ updates, expectedRevision, userId, reasonCode, reasonText, ipAddress, effectiveFrom }) {
  if (!updates || typeof updates !== 'object' || Object.keys(updates).length === 0) {
    throw { status: 400, message: 'ไม่มีข้อมูลการตั้งค่าที่จะปรับปรุง' };
  }

  const result = await wfTransaction(async (tx) => {
    // 1. Validate Reason Code against wf.EditReason master
    const reasonCheck = await validateReasonCode(tx, reasonCode, reasonText, 'POLICY');
    if (!reasonCheck.valid) {
      throw { status: 400, message: reasonCheck.error };
    }
    const cleanReasonCode = reasonCheck.reasonCode;
    const cleanReasonText = reasonCheck.reasonText;

    // 2. Concurrency / Optimistic Locking check (A4, R8)
    // expectedRevision is strictly mandatory for all normal Admin updates
    const revCheck = await tx.request().query(`
      SELECT ISNULL(MAX(RevisionNumber), 0) AS CurrentRev
      FROM wf.PolicySnapshot WITH (UPDLOCK, HOLDLOCK)
    `);
    const currentRev = Number(revCheck.recordset?.[0]?.CurrentRev || 0);

    const parsedExpectedRev = Number(expectedRevision);
    if (
      expectedRevision === undefined ||
      expectedRevision === null ||
      !Number.isInteger(parsedExpectedRev) ||
      parsedExpectedRev <= 0
    ) {
      throw {
        status: 400,
        message: 'ต้องระบุ expectedRevision ที่เป็นจำนวนเต็มบวกสำหรับการปรับปรุงนโยบาย เพื่อป้องกันการแก้ไขทับซ้อน (Optimistic Concurrency Control)',
      };
    }

    if (currentRev > 0 && currentRev !== parsedExpectedRev) {
      throw {
        status: 409,
        message: `การตั้งค่าถูกปรับปรุงโดยผู้ดูแลระบบท่านอื่นแล้ว (เวอร์ชันปัจจุบัน: ${currentRev}, ที่ส่งมา: ${expectedRevision}) กรุณารีเฟรชหน้าจอแล้วทำรายการใหม่`,
      };
    }

    // Parse optional effectiveFrom date
    let effectiveDate = null;
    if (effectiveFrom) {
      const parsed = new Date(effectiveFrom);
      if (isNaN(parsed.getTime())) {
        throw { status: 400, message: 'รูปแบบวันที่มีผลบังคับใช้ (effectiveFrom) ไม่ถูกต้อง' };
      }
      effectiveDate = parsed;
    }

    // 3. Fetch current settings with lock
    const currentRows = (await tx.request().query(`
      SELECT SettingKey, SettingValue
      FROM wf.SystemSetting WITH (UPDLOCK, HOLDLOCK)
    `)).recordset || [];

    const currentMap = {};
    for (const r of currentRows) {
      currentMap[r.SettingKey] = r.SettingValue;
    }

    // 4. Validate payload
    const validation = validateSettingsPayload(updates, currentMap);
    if (!validation.valid) {
      throw {
        status: 400,
        ...(validation.code ? { code: validation.code } : {}),
        message: validation.errors.join('; '),
      };
    }

    const updatedKeys = [];
    const beforeSnapshots = {};
    const afterSnapshots = {};
    const affectedPolicies = new Set();

    // 5. Process each setting update
    for (const [key, { value: newVal, policyName }] of Object.entries(validation.validated)) {
      const oldVal = currentMap[key] !== undefined ? currentMap[key] : null;

      // Only record if value actually changed
      if (oldVal === newVal) continue;

      beforeSnapshots[key] = oldVal;
      afterSnapshots[key] = newVal;
      updatedKeys.push(key);
      affectedPolicies.add(policyName);

      const isImmediate = (!effectiveDate || effectiveDate <= new Date());

      // 5.1 Upsert into wf.SystemSetting only if effective immediately (C3)
      // Future scheduled settings must NOT overwrite current active settings!
      if (isImmediate) {
        const reqMerge = tx.request();
        reqMerge.input('k', sql.NVarChar(50), key);
        reqMerge.input('v', sql.NVarChar(500), newVal);
        reqMerge.input('desc', sql.NVarChar(500), POLICY_DEFINITIONS[key]?.description || null);
        await reqMerge.query(`
          MERGE wf.SystemSetting AS t
          USING (SELECT @k AS SettingKey) AS s
          ON t.SettingKey = s.SettingKey
          WHEN MATCHED THEN
            UPDATE SET SettingValue = @v, UpdatedAt = SYSUTCDATETIME()
          WHEN NOT MATCHED THEN
            INSERT (SettingKey, SettingValue, Description) VALUES (@k, @v, @desc);
        `);

        // Keep legacy companion settings in sync when ticket life or warning lead changes
        const companionKeys = key === 'TICKET_EXPIRY_DEFAULT_DAYS'
          ? [{ key: 'TICKET_VALIDITY_DAYS', desc: 'จำนวนวันอายุการใช้งานตั๋วปุ๋ย (ซิงก์กับ TICKET_EXPIRY_DEFAULT_DAYS)' }]
          : key === 'CONTROL_TICKET_ALERT_DAYS'
            ? [
                { key: 'TICKET_EXPIRY_WARNING_LEAD_DAYS', desc: 'จำนวนวันแจ้งเตือนล่วงหน้าก่อนตั๋วปุ๋ยหมดอายุ (วัน)' },
                { key: 'TICKET_EXPIRY_WARNING_DAYS', desc: 'จำนวนวันก่อนหมดอายุตั๋วปุ๋ยที่จะแจ้งเตือน (วัน)' },
              ]
            : [];
        for (const comp of companionKeys) {
          await tx.request()
            .input('ck', sql.NVarChar(50), comp.key)
            .input('cv', sql.NVarChar(500), newVal)
            .input('cdesc', sql.NVarChar(500), comp.desc)
            .query(`
              IF EXISTS (SELECT 1 FROM wf.SystemSetting WITH (UPDLOCK, HOLDLOCK) WHERE SettingKey = @ck)
                UPDATE wf.SystemSetting SET SettingValue = @cv, UpdatedAt = SYSUTCDATETIME() WHERE SettingKey = @ck;
              ELSE
                INSERT INTO wf.SystemSetting (SettingKey, SettingValue, Description) VALUES (@ck, @cv, @cdesc);
            `);
        }
      }

      // 5.2 Determine next version number for this policy (wf.PolicyVersion)
      const reqVer = tx.request();
      reqVer.input('pname', sql.VarChar(50), policyName);
      const verRes = await reqVer.query(`
        SELECT ISNULL(MAX(VersionNumber), 0) + 1 AS NextVersion
        FROM wf.PolicyVersion WITH (UPDLOCK, HOLDLOCK)
        WHERE PolicyName = @pname
      `);
      const nextVersion = verRes.recordset?.[0]?.NextVersion || 1;

      // 5.3 Insert into wf.PolicyVersion
      const reqPv = tx.request();
      reqPv.input('pname', sql.VarChar(50), policyName);
      reqPv.input('ver', sql.Int, nextVersion);
      reqPv.input('k', sql.NVarChar(50), key);
      reqPv.input('oldV', sql.NVarChar(500), oldVal);
      reqPv.input('newV', sql.NVarChar(500), newVal);
      reqPv.input('by', sql.VarChar(50), String(userId || 'ADMIN'));
      reqPv.input('rcode', sql.VarChar(30), cleanReasonCode);
      reqPv.input('rtext', sql.NVarChar(400), cleanReasonText);
      await reqPv.query(`
        INSERT INTO wf.PolicyVersion (
          PolicyName, VersionNumber, SettingKey, OldValue, NewValue, ChangedBy, ReasonCode, ReasonText
        ) VALUES (
          @pname, @ver, @k, @oldV, @newV, @by, @rcode, @rtext
        )
      `);
    }

    // 6. Create Coherent PolicySnapshot for affected policies (R3, C3)
    if (updatedKeys.length > 0) {
      // Build full updated map
      const mergedMap = { ...currentMap };
      for (const [k, v] of Object.entries(afterSnapshots)) {
        mergedMap[k] = v;
      }
      if (afterSnapshots.TICKET_EXPIRY_DEFAULT_DAYS !== undefined) {
        mergedMap.TICKET_VALIDITY_DAYS = afterSnapshots.TICKET_EXPIRY_DEFAULT_DAYS;
      }
      if (afterSnapshots.CONTROL_TICKET_ALERT_DAYS !== undefined) {
        mergedMap.TICKET_EXPIRY_WARNING_LEAD_DAYS = afterSnapshots.CONTROL_TICKET_ALERT_DAYS;
        mergedMap.TICKET_EXPIRY_WARNING_DAYS = afterSnapshots.CONTROL_TICKET_ALERT_DAYS;
      }

      const isImmediate = (!effectiveDate || effectiveDate <= new Date());

      // Check if Rebate Policy affected
      if (affectedPolicies.has('REBATE_POLICY')) {
        const custRatio = mergedMap.CUSTOMER_RATIO !== undefined ? parseFloat(mergedMap.CUSTOMER_RATIO) : 100.00;
        const compRatio = mergedMap.COMPANY_RATIO !== undefined ? parseFloat(mergedMap.COMPANY_RATIO) : 0.00;

        const reqRev = tx.request();
        const revRes = await reqRev.query(`
          SELECT ISNULL(MAX(RevisionNumber), 0) + 1 AS NextRev
          FROM wf.PolicySnapshot WITH (UPDLOCK, HOLDLOCK)
          WHERE PolicyName = 'REBATE_POLICY'
        `);
        const nextRev = revRes.recordset?.[0]?.NextRev || 1;

        if (isImmediate) {
          await tx.request().query(`
            UPDATE wf.PolicySnapshot
            SET EffectiveTo = SYSUTCDATETIME()
            WHERE PolicyName = 'REBATE_POLICY'
              AND EffectiveTo IS NULL
              AND EffectiveFrom <= SYSUTCDATETIME()
          `);
        } else {
          const reqRetire = tx.request();
          reqRetire.input('effDate', sql.DateTime2, effectiveDate);
          await reqRetire.query(`
            UPDATE wf.PolicySnapshot
            SET EffectiveTo = @effDate
            WHERE PolicyName = 'REBATE_POLICY'
              AND (EffectiveTo IS NULL OR EffectiveTo > @effDate)
              AND EffectiveFrom < @effDate
          `);
        }

        const reqSnap = tx.request();
        reqSnap.input('rev', sql.Int, nextRev);
        reqSnap.input('json', sql.NVarChar(sql.MAX), JSON.stringify({ CUSTOMER_RATIO: custRatio, COMPANY_RATIO: compRatio }));
        reqSnap.input('cRatio', sql.Decimal(5,2), custRatio);
        reqSnap.input('compRatio', sql.Decimal(5,2), compRatio);
        reqSnap.input('by', sql.VarChar(50), String(userId || 'ADMIN'));
        reqSnap.input('rcode', sql.VarChar(30), cleanReasonCode);
        reqSnap.input('rtext', sql.NVarChar(500), cleanReasonText);
        reqSnap.input('effFrom', sql.DateTime2, effectiveDate);
        await reqSnap.query(`
          INSERT INTO wf.PolicySnapshot (
            PolicyName, RevisionNumber, SnapshotJson, CustomerRatio, CompanyRatio, ChangedBy, ReasonCode, ReasonText, EffectiveFrom
          ) VALUES (
            'REBATE_POLICY', @rev, @json, @cRatio, @compRatio, @by, @rcode, @rtext, ISNULL(@effFrom, SYSUTCDATETIME())
          )
        `);
      }

      // Record System-wide snapshot
      const reqSysRev = tx.request();
      const sysRevRes = await reqSysRev.query(`
        SELECT ISNULL(MAX(RevisionNumber), 0) + 1 AS NextRev
        FROM wf.PolicySnapshot WITH (UPDLOCK, HOLDLOCK)
        WHERE PolicyName = 'SYSTEM_POLICY'
      `);
      const nextSysRev = sysRevRes.recordset?.[0]?.NextRev || 1;

      if (isImmediate) {
        await tx.request().query(`
          UPDATE wf.PolicySnapshot
          SET EffectiveTo = SYSUTCDATETIME()
          WHERE PolicyName = 'SYSTEM_POLICY'
            AND EffectiveTo IS NULL
            AND EffectiveFrom <= SYSUTCDATETIME()
        `);
      } else {
        const reqSysRetire = tx.request();
        reqSysRetire.input('effDate', sql.DateTime2, effectiveDate);
        await reqSysRetire.query(`
          UPDATE wf.PolicySnapshot
          SET EffectiveTo = @effDate
          WHERE PolicyName = 'SYSTEM_POLICY'
            AND (EffectiveTo IS NULL OR EffectiveTo > @effDate)
            AND EffectiveFrom < @effDate
        `);
      }

      const reqSysSnap = tx.request();
      reqSysSnap.input('rev', sql.Int, nextSysRev);
      reqSysSnap.input('json', sql.NVarChar(sql.MAX), JSON.stringify(mergedMap));
      reqSysSnap.input('by', sql.VarChar(50), String(userId || 'ADMIN'));
      reqSysSnap.input('rcode', sql.VarChar(30), cleanReasonCode);
      reqSysSnap.input('rtext', sql.NVarChar(500), cleanReasonText);
      reqSysSnap.input('effFrom', sql.DateTime2, effectiveDate);
      await reqSysSnap.query(`
        INSERT INTO wf.PolicySnapshot (
          PolicyName, RevisionNumber, SnapshotJson, ChangedBy, ReasonCode, ReasonText, EffectiveFrom
        ) VALUES (
          'SYSTEM_POLICY', @rev, @json, @by, @rcode, @rtext, ISNULL(@effFrom, SYSUTCDATETIME())
        )
      `);

      // 7. Record ChangeEvent inside the same transaction (R2)
      const entityIdStr = updatedKeys.length > 3
        ? `${updatedKeys.length}_SETTINGS:${updatedKeys.slice(0, 2).join(',')}`.slice(0, 100)
        : updatedKeys.join(',').slice(0, 100);

      await logChangeEvent(tx, {
        entityType: 'POLICY_SETTINGS',
        entityId: entityIdStr,
        action: 'UPDATE',
        beforeJson: beforeSnapshots,
        afterJson: afterSnapshots,
        reasonCode: cleanReasonCode,
        reasonText: cleanReasonText,
        userId: String(userId || 'ADMIN'),
        ipAddress: ipAddress || null,
      });
    }

    return {
      updatedKeys,
      updatedCount: updatedKeys.length,
      before: beforeSnapshots,
      after: afterSnapshots,
    };
  });
  clearSettingCache();
  return result;
}

/**
 * Retrieve the active/effective policy snapshot for a given policy name as of a target date.
 * Fail-closed: If no snapshot is effective (EffectiveFrom <= asOf < EffectiveTo), throws an Error.
 */
async function getEffectivePolicySnapshot(policyName, asOfDate = null) {
  const cleanName = String(policyName || '').trim();
  const querySql = `
    SELECT TOP 1 SnapshotId, PolicyName, RevisionNumber, CustomerRatio, CompanyRatio, SnapshotJson,
                 EffectiveFrom, EffectiveTo, ChangedBy, ReasonCode, ReasonText, CreatedAt
    FROM wf.PolicySnapshot
    WHERE PolicyName = @pname
      AND EffectiveFrom <= @asOf
      AND (EffectiveTo IS NULL OR EffectiveTo > @asOf)
    ORDER BY EffectiveFrom DESC, RevisionNumber DESC
  `;
  const asOf = asOfDate ? new Date(asOfDate) : new Date();
  const res = await wfQuery(querySql, {
    pname: { type: sql.VarChar(50), value: cleanName },
    asOf: { type: sql.DateTime2, value: asOf },
  });
  const snap = res.recordset?.[0];
  if (!snap) {
    throw new Error(`ไม่พบนโยบายที่กำลังมีผลบังคับใช้ (Active Policy Snapshot) ในระบบ สำหรับ ${cleanName}`);
  }
  return snap;
}

module.exports = {
  POLICY_DEFINITIONS,
  validateSetting,
  validateReasonCode,
  validateSettingsPayload,
  logChangeEvent,
  getPolicySettings,
  updatePolicySettings,
  getEffectivePolicySnapshot,
  getSettingValue,
  clearSettingCache,
};
