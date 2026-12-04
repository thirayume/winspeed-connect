# นโยบายการอนุมัติและกฎควบคุมระบบ (Approval Policies — v3.0.0)

> **Single Source of Truth (SSOT)** · Baseline: **Release `v3.0.0` (Commit `921ad251`, Deployed 2026-12-04)**
>
> อ้างอิงจากโค้ดจริงใน [`backend/services/policy-contract.js`](../../../backend/services/policy-contract.js), [`backend/services/role-capabilities.js`](../../../backend/services/role-capabilities.js), `backend/routes/`, และ Migrations ถึง `307_quotation_so_prefix.sql` (Ledger `303`)

---

## 1. เกณฑ์ราคาประกาศ, ส่วนลด และการอนุมัติ Pricelist / Costlist

### 1.1 เพดานส่วนลดและสเต็ปราคาต่อบิล (ทุกบิลขาย)
- ตั้งค่าใน **App Settings** (`wf.SystemSetting`):
  - `PRICE_STEP_PER_TON` = **`100`** บาท/ตัน — ราคาขายปรับขึ้นหรือลงจากราคาประกาศได้เฉพาะจำนวนเท่าของ 100 บาท/ตัน มิฉะนั้นบันทึกไม่ได้ (`PRICE_STEP_REQUIRED`)
  - `REBATE_STANDARD_LIMIT_PER_TON` = **`200`** บาท/ตัน — ลดไม่เกิน 200 บาท/ตัน **ไม่ต้องขออนุมัติ** (แสดงแถบสีฟ้า)
  - `REBATE_MAX_LIMIT_PER_TON` = **`300`** บาท/ตัน — ลดเกิน 200 แต่ไม่เกิน 300 บาท/ตัน **ต้องขออนุมัติราคา** (`wf.PriceApproval`, แสดงแถบสีเหลือง); ลดเกิน 300 บาท/ตัน **บันทึกไม่ได้** (`PRICE_DISCOUNT_OVER_MAX`, แสดงแถบสีแดง)
  - `REBATE_DEFAULT_PRICING_MODE` = **`POOL`** (`POOL` หรือ `CASH`) — รูปแบบเริ่มต้นเมื่อเปิดบิลใหม่

### 1.2 การอนุมัติ Pricelist และ Costlist ตามผังองค์กร (Migration 299)
- ลำดับสถานะ: **`DRAFT` → `PENDING_APPROVAL` → `ACTIVE`** (`POST /:id/submit`, `POST /:id/activate`, `POST /:id/reject`) ทั้ง `/api/pricebook` และ `/api/costbook`
- ตำแหน่งผู้รับผิดชอบ (ปรับเปลี่ยนได้ใน App Settings):
  - **ผู้จัดทำ / ส่งขออนุมัติ (`PRICING_MAKER_POSITION`)**: ค่าเริ่มต้น `EXEC-SALE` (+ ผู้ช่วย 1 คนผ่าน `PRICING_MAKER_ASSISTANT_USER_ID`)
  - **ผู้อนุมัติ / ประกาศใช้ (`PRICING_APPROVER_POSITION`)**: ค่าเริ่มต้น `EXEC-PUR` (+ ผู้ช่วย 1 คนผ่าน `PRICING_APPROVER_ASSISTANT_USER_ID`)
- เมื่อประกาศใช้ฉบับใหม่กลางงวด ระบบปรับวันสิ้นสุดฉบับ `ACTIVE` เดิมให้ไม่ซ้อนทับ, sync WinSpeed (`EMSetPriceHD` / `EMSetPriceDT`), และส่ง event `pricebook_updated` ผ่าน Socket.IO ไปยังหน้าขายแบบ Real-time

---

## 2. การเปิดใบเสนอราคา, ใบสั่งจอง (103) และการยืนยัน Sale Trip

| หัวข้อ | กฎที่บังคับใช้จริงในระบบ v3.0.0 |
| --- | --- |
| **ประเภทบิล (`I` / `K`) จากข้อมูลลูกค้า** | ดึงค่าจาก WinSpeed `dbo.EMCust` → `dbo.EMCustType` (`I` = บัญชี 1 / `K` = บัญชี 2) มากำหนดเป็นแบบ **Read-Only** อัตโนมัติทั้งในบิลขายและใบเสนอราคา; กรณีลูกค้ายังไม่ระบุใน WinSpeed จึงเปิดให้เลือก |
| **ขอบเขตลูกค้าตามเขตการขายและพนักงานขาย** | อ่านความสัมพันธ์จาก `dbo.EMCust`, `dbo.EMSales`, `dbo.EMSaleArea`, และ `dbo.EMCustMultiEmp` เพื่อแสดงเฉพาะลูกค้าในสายงาน/เขตพื้นที่ของพนักงานและผู้ใต้บังคับบัญชา |
| **ผู้มีสิทธิ์ยืนยันบิลและทริป (FR-022)** | ตั้งแต่บทบาท **`SALES` ขึ้นไป** (`SALES`, `COUNTER_SALES`, `APPROVER`, `ACCOUNTING`, `MANAGER`, `C_LEVEL`, `ADMIN` ที่มีสิทธิ์ `so.confirm`) สามารถกดยืนยันบิลและ Sale Trip ได้โดยไม่ต้องผ่าน Counter ซ้ำ |
| **การขายตั๋วคุม (`so.control-ticket`)** | จำกัดเฉพาะ **`COUNTER_SALES` ขึ้นไป** (`COUNTER_SALES`, `MANAGER`, `C_LEVEL`, `ADMIN`) และใช้คำนำหน้าเอกสาร/ทะเบียนตามกติกา `ตั๋วคุม` (`" (ตัดตั๋ว)"` ไม่เกิน 30 ตัวอักษร) |
| **ใบเสนอราคาแม่ปุ๋ย (Migration 307)** | กำหนดอายุยืนราคาสูงสุดสำหรับสินค้ากลุ่มแม่ปุ๋ยที่ `QUOTATION_MAE_PUI_MAX_VALID_DAYS` = **`3` วัน** และรองรับ Prefix เลขที่ใบสั่งจอง/ใบเสนอราคาแยกตามบัญชี (`Q` / `I` / `K`) |
| **ทริปที่มีลูกค้าหลายราย** | หาก 1 Sale Trip มีลูกค้าตั้งแต่ `TRIP_MULTI_CUST_APPROVAL_MIN_CUSTOMERS` = **`2` รายขึ้นไป** ต้องส่งคำขออนุมัติก่อนยืนยันทริปได้สำเร็จ |
| **รถพ่วง ตัวแม่–ตัวลูก (Migration 306)** | ปิดการบล็อกแบ่งน้ำหนักขั้นต่ำตัวแม่–ตัวลูกในขั้นตอนยืนยันขาย แต่ยังคงบันทึกแยก `MasterQty`/`ChildQty` ใน `wf.SalesOrderLineExt` เพื่อใช้จัดวางบนแผนผังคลังสินค้า |
| **กำหนดวันนัดรับสินค้า (`Pickup`)** | `PICKUP_DUE_DEFAULT_DAYS` = `7` วัน (`7,15,30,45`), `PICKUP_LEAD_TIME_DAYS` = `1` วัน, `PICKUP_STRICT_MODE` = `false` (แจ้งเตือนแทนการบล็อก) |

---

## 3. เครดิตและอายุหนี้ (Credit Limit & AR Aging)

- `CREDIT_AGING_DEFAULT_DAYS` = **`60` วัน** (ค่าเริ่มต้นเมื่อลูกค้าไม่ได้ระบุวันเครดิต; `0` = เงินสด)
- `CREDIT_AGING_MAX_DAYS` = **`120` วัน** (เกณฑ์ Aging สูงสุดตามนโยบายบริษัท)
- `CREDIT_LIMIT_STRICT_MODE` = **`false`** และ `CREDIT_AGING_STRICT_MODE` = **`false`**: เมื่อลูกค้าเกินวงเงินหรือเกิน Aging ระบบแสดง Popup ยืนยัน (`CREDIT_AGING_ALERT_POPUP = true`) และบันทึกเหตุการณ์ผิดกฎ/ประวัติตรวจสอบ (หากสลับเป็น `true` จะบล็อกการบันทึก)

---

## 4. คลังสินค้า, แผนผังการโหลด, รถชั่ง (`WGHD`), คำขอแก้ไข 104 และ Emergency HOLD

- **ขั้นตอนเอกสารคลัง (AI + 104 + 202)**:
  - เริ่มรับสินค้าจากทริปที่ยืนยันแล้ว → อนุมัติ `AI` (Procedure Migration `305`) + สร้างใบสั่งขาย `104` (พร้อม `wf.WFCoupon` หากเป็นตั๋วคุม และรายการแถม `202`) โดยอัตโนมัติใน Transaction เดียว
- **Visual Truck Loading Diagram & Live `WGHD` Integration (`trips.js`, `so.js`, `VisualTruckLoader.tsx`)**:
  - คลังตรวจสอบลำดับการโหลดแยกตัวแม่–ตัวลูก, แถบ **Pre-Sling**, ยืนยันชนิดรถ (`wf.TruckPlateProfile`), และกดยืนยันแผนการโหลด (`POST /api/trips/:id/load-plan/warehouse-confirm`)
  - ระบบอ่าน `dbo.WGHD` แบบ **Read-Only** แสดงสถานะ **กำลังโหลด (ชั่งเข้าแล้ว)** หรือ **ชั่งออกแล้ว** — ระหว่างสถานะชั่ง/โหลด ระบบ **ล็อก** ห้ามแก้ไขหรือยกเลิกทริปโดยพลการ
- **คำขอแก้ไข/ยกเลิกหลังออก 104 และ Emergency HOLD (`edit-requests.js`)**:
  - หลังออก `104` แล้ว การแก้ไข/ยกเลิกต้องยื่นคำขออนุมัติ (`wf.EditRequest`)
  - หากเลือกเหตุฉุกเฉินระหว่างโหลดสินค้า (`HoldTruck = 1`): ระบบบันทึก `wf.RuleIncident` ประเภท **`EMERGENCY_HOLD_DURING_LOADING`** (`severity = HIGH`) และเปลี่ยน `wf.SalesTrip.LoadPlanStatus = 'HOLD'` ทันที
  - การอนุมัติ/ปฏิเสธคำขอ **ไม่ปลดล็อก `HOLD` อัตโนมัติ** — ฝ่ายคลังต้องดูแผนผังการโหลดอีกครั้งและกดปุ่ม **"แจ้งดำเนินการต่อ & ยืนยันแผนการโหลด"** (`resumeFromHold: true`) จึงจะดำเนินการโหลดต่อได้ (มิฉะนั้นคืน `409 HOLD_RESUME_CONFIRM_REQUIRED` หรือ `409 TRIP_ON_HOLD`)

---

## 5. ระบบของแถม (Giveaway & Group `1005`)

- สินค้าของแถมทุกตัวอยู่ในกลุ่มสินค้า WinSpeed **`1005`** เท่านั้น (รหัสขึ้นต้น `PM` เมื่อสร้างใหม่)
- `GIVEAWAY_BORROW_MAX_PCT` = **`100%`** ของโควต้าคงเหลือผู้ให้ยืม และ `GIVEAWAY_ALLOW_NEGATIVE_QUOTA` = **`true`** (อนุญาตเบิกเกินโควต้าพร้อมเตือน)
- รองรับ **ยืม/คืนโควต้าระหว่างฝ่ายขาย (Quota Loans)**: ผู้ยืม/ผู้จัดการในขอบเขตยื่น → ผู้ให้ยืม/ผู้จัดการในขอบเขตอนุมัติ → คืนโควต้าบางส่วนหรือทั้งหมดได้ โดยไม่ย้ายยอดจนกว่าจะได้รับอนุมัติและตรวจทั้งตัวตนจริงกับตัวตนทำแทน (`Access As`)

---

## 6. ระบบ Rebate Pool & อายุตั๋วคุม (`180 / 30` และ ตัดตั๋ว `116`)

- สิทธิ์แยกขาดจากกัน:
  - ยื่นคำขอตัดตั๋ว (`coupon.request116`): `SALES` ขึ้นไป (ไม่ให้สิทธิ์ตัดจริงอัตโนมัติ)
  - ตัดตั๋ว (`coupon.manual116`): `WAREHOUSE`, `ACCOUNTING`, `MANAGER`, `C_LEVEL`, `ADMIN` (และต้องตรวจขอบเขต/ตัวตนผู้บันทึก WinSpeed)
  - ขอแปลงตั๋ว / อนุมัติแปลงตั๋ว / แปลงตั๋วจริง / ตรวจหลักฐาน (`rebate.conversion.request` / `approve` / `convert` / `rebate.evidence.verify`): แยกสิทธิ์อิสระใน Role Management
  - ขยายอายุตั๋ว / ปลดล็อก Aging: `rebate.ticket-extend` (`C_LEVEL`, `ADMIN`), `rebate.aging-override` (`MANAGER`, `C_LEVEL`, `ADMIN`)
- **นโยบายอายุตั๋ว (Migration `302`)**:
  - `TICKET_EXPIRY_DEFAULT_DAYS` = **`180` วัน**, `CONTROL_TICKET_ALERT_DAYS` = **`30` วัน**, `CONTROL_TICKET_BLOCK_EXPIRED` = **`false`** (แจ้งเตือนเมื่อใช้ตั๋วหมดอายุและบันทึก `TICKET_USED_EXPIRED` ในเหตุการณ์ผิดกฎ แต่ยังอนุญาตให้ใช้ได้)
  - `NATIVE_116_SHIPDATE_POLICY` = **`1`** (กรณีตัด `116` หลังวันส่งของ: `0` ไม่ตรวจ, `1` เตือนและบันทึกเหตุการณ์ผิดกฎ, `2` บล็อก)
- รายละเอียดเชิงลึกดูที่ [`docs/04-database-and-winspeed-native/rebate-pool-spec.md`](../../04-database-and-winspeed-native/rebate-pool-spec.md)

---

## 7. Budget Plan (ส่วนที่ 1–3) และการปิดงาน 107 + รายงาน

- **Budget Plan (1 ม.ค.–31 ธ.ค.)**:
  - สายอนุมัติ: **ผู้จัดทำ (`budget.plan.create`) → Manager (`budget.plan.review`) → C-Level (`budget.plan.approve`)** โดยบังคับแยกตัวตนทั้ง 3 บทบาทและใช้ `EditVersion` ป้องกันการเขียนทับ
  - ผู้ลงนามตามตำแหน่ง (`policy-contract.js`): `BUDGET_SIGNER_REQUESTER_POSITION = 'AMD-MKT'`, `BUDGET_SIGNER_APPROVER_POSITION = 'EXEC-SALE'`, `BUDGET_SIGNER_ACKNOWLEDGER_POSITION = 'EXEC'` (สำรอง `EXEC-FIN-HR`)
  - รองรับทั้งฐานบริษัทหลัก (`dbwins_worldfert9`) และบริษัทที่ 2 (`dbwins_worldfert2`)
- **Direct116 & Post Invoice (`107`)**:
  - เปิด `116` ตรงใน WinSpeed ภายใต้ `wf` triggers + identity audit (`NATIVE_116`) — ป้องกันเลขยกเลิกค้างผ่าน Migration `301`
  - หลัง `116` ครบ บัญชีกด **Post Invoice (`107`)** (`invoice.post-native`: `ACCOUNTING`, `ADMIN`) เพื่อออกใบกำกับภาษี `PostGL = 'N'` แล้วปิด VAT/GL ต่อใน WinSpeed
- **การตั้งค่าระบบและรายงาน (Admin Governance)**:
  - ทุกการแก้ `wf.SystemSetting` ต้องระบุเหตุผล (`wf.EditReason`) และส่ง `expectedRevision` พร้อมลง `wf.ChangeEvent`
  - การจัดลำดับ, เปิด/ปิดเมนู (`MenuSwitches`), และ ISO Stamp รายงาน 39 ชุด ให้สิทธิ์ `ADMIN` / `reports.manage` เท่านั้น
