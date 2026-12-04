# ระบบซิงก์และการจัดแนวฐานข้อมูล (Database Sync & Alignment — v3.0.0)

> **Single Source of Truth (SSOT)** · Baseline: **Release `v3.0.0` (Commit `921ad251`, Deployed 2026-12-04)**
>
> อธิบายสถาปัตยกรรมจริงของการแลกเปลี่ยนและซิงก์ข้อมูลระหว่าง **Sale-App (`wf.*`)**, **Prosoft WinSpeed (`dbo.*`)**, **TruckScale (`dbo.WGHD`)**, และฐานข้อมูล 3 ก้อนบน `R740-SRV\SQL2008`

---

## 1. ภาพรวมฐานข้อมูล 3 ก้อนบน `R740-SRV\SQL2008`

| ฐานข้อมูล | บทบาท | Native Writers (`wf.fn_IsNativeDocumentTarget()`) | แหล่งข้อมูลหลัก |
| --- | --- | --- | --- |
| **`dbwins_worldfert9`** | Production (บริษัทหลัก 9) | **`1`** (เปิด) | ฐาน WinSpeed + `wf.*` ใช้งานจริง |
| **`dbwins_worldfert9_uat`** | UAT (สำเนาจาก PROD) | **`1`** (เปิดหลัง Remap รายคืน) | Restore จาก PROD ทุกคืน 21:00 น. |
| **`dbwins_worldfert2`** | บริษัทที่ 2 (CO2) | **`0`** (**ปิด** Native Document Writers) | ฐาน WinSpeed บริษัท 2 + Schema `wf.*` ครบเท่ากัน (ใช้ Budget Plan 1–3 และรายงาน) |

---

## 2. กลไกการซิงก์ข้อมูลจริง 5 ช่องทางใน v3.0.0

### 1) WinSpeed Employee Auto-Sync (`dbo.EMEmp` → `wf.AppUser`)
- **โมดูล**: [`backend/services/employee-auto-sync.js`](../../../backend/services/employee-auto-sync.js), [`backend/routes/auth.js`](../../../backend/routes/auth.js)
- **การทำงาน**:
  - Worker ทำงานอัตโนมัติทุก **5 นาที** (เริ่ม 10 วินาทีหลังเปิด Backend), เมื่อผู้ใช้ล็อกอินไม่พบบัญชี (`POST /api/auth/login`), เมื่อเปิดหน้าผู้ใช้ (`GET /api/auth/users`), และผ่านปุ่ม **"ซิงค์จาก WinSpeed"** (`POST /api/auth/users/sync-employees`)
  - ตรวจพนักงานที่ยัง Active ใน WinSpeed (`EmpStatus = '1'` และ `EmpResignDate IS NULL`) ที่ยังไม่มีใน `wf.AppUser` → สร้างบัญชีใหม่ (`Username = LOWER(EmpCode)`, `Role = 'SALES'`, `IsActive = 1`, `MustChangePassword = 1`, ออกรหัสเอกสารรีเบท)
  - รหัสผ่านเริ่มต้นอ่านจาก Env `DEFAULT_EMPLOYEE_PASSWORD` บนเซิร์ฟเวอร์ (ไม่เก็บใน Git) หรือสุ่มรหัสเฉพาะรายบุคคลด้วย `crypto.randomBytes` หากไม่ได้ตั้ง Env

### 2) การซิงก์และเขียน Master Data / เอกสาร WinSpeed (Single Source — No Duplicate Copy)
- Sale-App **ไม่ทำสำเนา Master Data ไว้ต่างหาก** — อ่านสินค้า (`dbo.EMGood`), ลูกค้า (`dbo.EMCust` + `EMCustType` + `EMCustMultiEmp` + `EMSaleArea`), ราคา (`dbo.EMSetPriceHD` / `DT`), พนักงาน (`dbo.EMEmp`) และสต๊อกตรงจาก WinSpeed
- การสร้าง/แก้ไข Master Data จาก Sale-App (เช่น สินค้า, ของแถมกลุ่ม `1005`, ราคาขายผ่าน PriceBook Approval) ต้องผ่าน **`wf` stored procedures** ภายใน Transaction เดียว, เปิด WinSpeed triggers, ล็อก ID ล่าสุด, และบันทึก `wf.ChangeEvent` ตามกฎ [`WINSPEED-MASTER-DATA-RULES.md`](WINSPEED-MASTER-DATA-RULES.md)

### 3) การอ่านข้อมูลตาชั่งจาก WinSpeed (`dbo.WGHD` / `WGDT` — Read-Only)
- **โมดูล**: `backend/services/scale-ship-sync.js`, `backend/services/native-plate-and-wghd.js`, `backend/routes/weighing.js`, `backend/routes/trips.js`
- ตั้งแต่ 4 ก.ย. 2569 ระบบอ่านข้อมูลชั่งเข้า–ชั่งออกจากตาราง **`dbo.WGHD`** / **`dbo.WGDT`** ใน SQL Server ของ WinSpeed โดยตรงแบบ **Read-Only** (ยกเลิกการใช้ฐาน MySQL `db_truckscale` แล้ว)
- นำมา Sync สถานะทริป/การโหลดใน **Visual Truck Loader** (กำลังโหลดเมื่อชั่งเข้า / ล็อกห้ามแก้เมื่อชั่งเข้าหรือชั่งออก) และ Reconciliation

### 4) การ Restore และ Refresh `PROD → UAT` อัตโนมัติทุกคืน 21:00 น. (`R740-SRV`)
- **สคริปต์**: [`docs/deploy/r740/host/Invoke-NightlyBackup.ps1`](../../deploy/r740/host/Invoke-NightlyBackup.ps1) และ [`docs/deploy/r740/host/Uat-ApiState.ps1`](../../deploy/r740/host/Uat-ApiState.ps1)
- **ขั้นตอนทุกคืนเวลา 21:00 น. (Task `AUTO Backup SQL2008`)**:
  1. สำรอง `dbwins_worldfert9` และ `dbwins_worldfert2` พร้อม `CHECKSUM` + `RESTORE VERIFYONLY`
  2. ดึงข้อมูล `wf.ApiClientKey` และ `wf.ApiClientAuditLog` ของ UAT เก็บเข้ารหัสด้วย Windows DPAPI (`D:\SaleApp\uat\api-state`)
  3. Restore `dbwins_worldfert9` ทับลง `dbwins_worldfert9_uat`
  4. Remap สิทธิ์ UAT principals (`r740-uat-principals.sql`) → Deploy/Revalidate UAT (`deploy-r740.ps1`) → ต่ออายุ Native Release (ต้องตรง Exact-SHA กับ PROD) → คงสถานะ Rebate ของ UAT (`r740-uat-rebate-adopt.sql`) → คืน API State กลับเข้า UAT ผ่าน `SqlBulkCopy`

### 5) Cross-Database Sync & Ops Console (IT / Admin Tools)
- หน้า **สถานะระบบ (Ops Console)** มีเครื่องมือสำหรับ `ADMIN` เพื่อเปรียบเทียบ Schema/Migration Ledger (`wf.SchemaMigration`), การตั้งค่าระบบ (`wf.SystemSetting`), และสถานะการเชื่อมต่อระหว่างฐานข้อมูล
- ทุกการ Run Migration บนฐานบริษัทที่ 2 (`dbwins_worldfert2`) ต้องรันผ่าน [`docs/deploy/r740/migrate-company.sh`](../../deploy/r740/migrate-company.sh) เพื่อให้ `wf.SchemaMigration` ของทั้ง 3 ฐานตรงกัน (`303` migrations ถึง `307_quotation_so_prefix.sql`) โดยยังคง `wf.fn_IsNativeDocumentTarget() = 0` บนบริษัท 2

---

## 3. ข้อควรระวังในการปฏิบัติการ

- ก่อนเวลา 21:00 น. บน `R740-SRV` ต้องปิดโปรแกรม WinSpeed / SSMS ที่จับ Connection ค้างบน `dbwins_worldfert9_uat` เพื่อให้ Guard ของระบบ Restore ผ่านอย่างปลอดภัย (ระบบห้ามฆ่า Connection อัตโนมัติ)
- ทุก Commit ที่ Deploy ต้องรักษา `origin/main === origin/uat === R740 PROD === R740 UAT === PROD NativeRelease sourceRevision` ให้ตรงกัน 100% มิฉะนั้นงาน Refresh 21:00 น. จะปฏิเสธการคืนฐานเพื่อความปลอดภัย (`UAT_PROD_SOURCE_MISMATCH_REFRESH_REFUSED`)
