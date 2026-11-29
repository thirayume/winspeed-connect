# เอกสารตรวจสอบและคู่มือนโยบายการอนุมัติ (Approval Policies — FR-028 · v3.0.0)
<!-- เอกสารส่งมอบและผลการตรวจสอบระบบจริง: Sale-App World Fertilizer -->

## อัปเดตเวอร์ชัน v3.0.0 — 29 พฤศจิกายน 2569 (Deploy จริง UAT + PROD + Migration 299)

- **การอนุมัติ Pricelist & Costlist ตามตำแหน่งองค์กร (Migration 299 — Deployed):**
  - กำหนดผู้จัดทำ/ส่งขออนุมัติ (`PRICING_MAKER_POSITION`, ค่าเริ่มต้น `EXEC-SALE` — กรรมการบริหาร ฝ่ายขายและการตลาด + ผู้ช่วยที่แต่งตั้งได้ 1 คน) และผู้อนุมัติ/ประกาศใช้ (`PRICING_APPROVER_POSITION`, ค่าเริ่มต้น `EXEC-PUR` — กรรมการบริหาร จัดซื้อ/ต่างประเทศ + ผู้ช่วยที่แต่งตั้งได้ 1 คน) โดยตั้งค่าเปลี่ยนได้ใน **App Settings › ขาย · ราคา · เครดิต** (`backend/services/price-cost-governance.js`)
  - ลำดับสถานะเป็น **`DRAFT → PENDING_APPROVAL → ACTIVE`** (`POST /:id/submit`, `POST /:id/activate`, `POST /:id/reject`) ทั้ง `/api/pricebook` และ `/api/costbook`; เมื่อประกาศใช้ฉบับทับซ้อนกลางงวด ระบบปรับวันสิ้นสุดฉบับ `ACTIVE` เดิมและ sync WinSpeed อัตโนมัติ พร้อมแจ้ง `pricebook_updated` แบบ realtime ไปหน้าขาย
- **ค่าเริ่มต้นนโยบาย 2569 & Budget Plan ส่วนที่ 1–3 (Migrations 292–298 — Deployed):**
  - เปิดใช้ **Budget Plan ส่วนที่ 1–3** ครบทั้งฐานหลักและบริษัทที่ 2 (`dbwins_worldfert2`) โดยยึดตำแหน่งผู้ลงนาม 3 ท่าน (`AMD-MKT`, `EXEC-SALE`, `EXEC`/`EXEC-FIN-HR`) และสายบังคับบัญชา `wf.AppUser`
  - รวมศูนย์วันเริ่มข้อมูล `2026-01-01`, Aging เครดิต `120` วัน, และค่าเริ่มต้นรูปแบบรีเบทบิลขาย `REBATE_DEFAULT_PRICING_MODE = 'POOL'` ใน App Settings

## ยืนยันเพิ่มเติมจากเจ้าของ — 25 พฤศจิกายน 2569: ยืนยันบิลตั้งแต่ SALES ขึ้นไปโดยไม่ต้องผ่าน Counter-Sales (FR-022)

- ผู้ใช้ตั้งแต่ `SALES` ขึ้นไป (`SALES`, `COUNTER_SALES`, `APPROVER`, `ACCOUNTING`, `MANAGER`, `C_LEVEL`, `ADMIN` ที่มีสิทธิ์ `so.confirm` และอยู่ในขอบเขตของตน) สามารถกดยืนยันบิลและเที่ยวรถได้ทันที ทั้งบิลร่างใหม่ (`wf.SalesOrder`) และบิล WinSpeed ที่ปลดล็อกกลับมาแก้ไข (`wf.SalesOrderExt.IsUnlocked = 1`) โดยไม่ติดเงื่อนไขต้องให้ `COUNTER_SALES` กดตรวจซ้ำก่อน (`FR-022`)
- เพิ่มสิทธิ์ `so.create`, `so.edit`, `so.confirm` ให้บทบาท `MANAGER` ครบสายงานขาย (`SALES` → `COUNTER_SALES` → `MANAGER` → `C_LEVEL` → `ADMIN`) พร้อม Migration `280_manager_so_permissions.sql` (และ `down/280_manager_so_permissions.down.sql`) สำหรับอัปเดตตาราง `wf.RolePermission` แบบย้อนกลับได้

## ยืนยันเพิ่มเติมจากเจ้าของ — 23 พฤศจิกายน 2569: Budget Plan และรายงาน

ข้อกำหนดนี้อยู่ใน source candidate ของงานรายงาน **ยังไม่ deploy หรือลง migration 278 บนระบบใช้งานจริง**

- สายเริ่มต้น: ผู้จัดทำ/ฝ่ายขายยื่น → Manager ตรวจสอบ → C_Level อนุมัติ โดย Admin จัดสิทธิ์และผู้พิจารณาได้ผ่าน Role Management และการมอบหมายในแผน
- ใช้สิทธิ์ `budget.plan.create`, `budget.plan.review`, `budget.plan.approve` ร่วมกับผู้ที่ถูกมอบหมาย ไม่ให้มีสิทธิ์แล้วอนุมัติแผนอื่นแทนโดยอัตโนมัติ
- ผู้จัดทำ ผู้ตรวจ และผู้อนุมัติต้องแยกทั้งตัวตนจริงและตัวตนทำแทน กำหนด EditVersion ป้องกันบันทึก/พิจารณาร่างเก่า ทุกการเปลี่ยนแผนและ ChangeEvent อยู่ใน transaction เดียวกัน
- คำขอถูกส่งคืนต้องเริ่มตรวจใหม่เมื่อยื่นอีกครั้ง ยกเลิกได้เฉพาะแผนที่ยังไม่อนุมัติ โดยคงรายละเอียดและประวัติไว้
- วงเงินรายภาคเป็นคนละยอดกับประมาณการรายการ `จำนวน × ราคา` รายงานรายปี 1 ม.ค.–31 ธ.ค. รวมเฉพาะแผนอนุมัติแล้ว ไม่ใช่ค่าใช้จ่ายจริง และไม่เปลี่ยน Rebate/โควต้าของแถม
- ปี ค.ศ./พ.ศ. ของปีเดียวกันต้องไม่สร้างแผนซ้ำในช่องทางเดียวกัน แผนเดิมที่ไม่มีรายละเอียดประมาณการต้องเตือนว่าไม่ครบ ห้ามนับเป็นศูนย์หรือสวมเป็นรายการประมาณการ
- ยอดขายสุทธินับลดหนี้ เพิ่มหนี้ และรับคืนตาม **วันที่เอกสารปรับปรุง** ไม่ย้อนเปลี่ยนเดือนของใบขายเดิม
- การเผยแพร่ ลำดับ และ ISO Stamp รายรายงานให้ ADMIN ตั้งค่า พร้อม AdminChangeAudit; ห้ามใช้ Access As เปลี่ยนค่ากลุ่มนี้

ทดสอบหน่วย/HTTP/หน้าจอจำลองและอ่านข้อมูล UAT จริงแล้ว หลังเจ้าของอนุญาตได้ซ้อม source Budget Plan กับ SQL จริงบนฐานสำเนาโดย rollback ครบ: ยื่น/ตรวจ/อนุมัติด้วยตัวตนทดสอบสามบทบาท, audit ล้มเหลวต้องย้อนแผน, บล็อกรุ่นเก่า/อนุมัติผิดลำดับ/SALES อนุมัติ, รายงานวงเงิน/ประมาณการและผู้ลงนามผ่าน ตรวจ baseline และ postflight ไม่เหลือ schema/บัญชี/แผน/session ซ้อม การซ้อมใช้บัญชี Windows ของ QA กับ savepoint ใน outer transaction เดียว จึงยังต้องทดสอบผู้ใช้จริงผ่านเว็บ สิทธิ์ SQL ของบัญชีแอป และหลาย transaction พร้อมกันก่อนรับรองส่งมอบ ดูสถานะล่าสุดใน `docs/deploy/r740/GO-LIVE-STATUS.md`

ผลต่อเนื่อง: ผ่าน service ภายใต้ database principal ของแอป QA และผ่านหน้าล็อกอิน/JWT/RoleProfile/API จริงด้วยบัญชีซ้อมสามบทบาทใน browser แยกกันครบยื่น→ตรวจ→อนุมัติ→พิมพ์ และ rollback ตรวจคงเหลือศูนย์ แก้ช่องเหตุผลหายระหว่างโหลดแผน ปี ค.ศ./พ.ศ. และเมนูที่ต้องตามสิทธิ์ที่ Admin มอบหมายแล้ว แบบพิมพ์งบใช้ผู้ลงนามจาก workflow โดยไม่ซ้ำช่องคลังสินค้า ยังไม่ใช่ผลทดสอบบัญชีพนักงานจริง SQL password/TCP login หรือหลาย SQL transaction อิสระ การซ้อมแบบ commit ข้อมูลชั่วคราวบนฐานแยกต้องได้รับอนุญาตเพิ่มเติมตามแผนก่อนดำเนินการ

ผลล่าสุดหลังอนุญาตฐาน/บัญชีซ้อมแยก: สำรอง COPY_ONLY/CHECKSUM/VERIFY v3 แล้ว restore ไปฐานใหม่เท่านั้น ลง 278 และ commit ข้อมูลสมมติเฉพาะที่นั่น ผ่าน SQL password/TCP login และ connection pools ของ `backend/db.js` จริง บัญชีไม่มี owner/CONTROL/native ALTER/UPDATE และเปิด PROD/primary UAT ไม่ได้ การสร้างซ้ำ ค.ศ./พ.ศ. บันทึกรุ่นเดียวกัน ยื่น ตรวจ และอนุมัติพร้อมกันผ่าน transaction อิสระสอง SPID ได้ผู้ชนะหนึ่ง/409 หนึ่งและ audit ครั้งเดียวต่อ action พร้อม rollback header/รายละเอียด/วงเงิน/audit เมื่อ SQL trigger ทำ audit ล้มเหลว ผ่านเว็บจริงสามบัญชีสมมติและ HTTP คู่แข่งอีกห้าขั้น รายงานรายปี/Excel แยกวงเงิน 1,000 ประมาณการ 110 เหลือ 890 เป็นเซลล์ตัวเลขและเวลา UTC→กรุงเทพถูกต้อง ลบฐาน บัญชี session รหัสซ้อมและไฟล์ remote ครบ ตรวจ baseline ต้นทาง/native triggers/settings ตรงเดิมแล้ว

Backend ล่าสุด 1,367/1,367, frontend build และ browser 8/8 ผ่าน รวม regression แบ่งหน้าตามความสูงเนื้อหาแทนแถวคงที่: รายปี 80 รายการ/9 ภาคและ Daily Invoice หลายหน้า มี ISO/เลขหน้า/รายการครบใน PDF จริง ยังต้องให้พนักงานและเจ้าของรายงานตรวจรับช่วงข้อมูลเต็ม แบบพิมพ์จริง และรายละเอียดแผนเก่าก่อนรับรองส่งมอบ ไม่ได้ deploy เปลี่ยน Rebate หรือเขียนฐานรองจากการอนุญาตซ้อมครั้งนี้

## กติกาเป้าหมายล่าสุดจากเจ้าของ — 22 พฤศจิกายน 2569

ส่วนนี้เป็นข้อกำหนดสำหรับพัฒนาและตรวจรับ ไม่ใช่คำรับรองว่าระบบที่ deploy แล้วรองรับครบ

- PROD และ UAT ต้องใช้ฟังก์ชัน กติกาธุรกิจ และการตรวจสิทธิ์ชุดเดียวกัน แยกข้อมูล ฐานข้อมูล URL บัญชีเชื่อมต่อ และช่องทางแจ้งเตือนของแต่ละ environment
- ต้องทดสอบครบทั้ง Sale Trip, ใบจอง 103, การอนุมัติ, ส่วนลด, การขาย/ออกตั๋วปุ๋ย, การขอตัดและตัดตั๋ว, Rebate สะสมจากขนส่งจริง, ยื่นและอนุมัติใช้ Rebate กับบิล, Budget Plan, ของแถม, โควต้า และยืม/คืนโควต้าระหว่างฝ่ายขาย
- SALES สร้าง Sale Trip/ใบจองตามสิทธิ์ ยื่นขอตัดตั๋วเดิม และยื่นขอใช้ Rebate สะสมของลูกค้าตนเองได้ แต่ห้ามขาย/ออกตั๋วปุ๋ยใหม่ สิทธิ์ขายตั๋วเริ่มที่ COUNTER_SALES และบทบาทที่ได้รับสิทธิ์งานนี้ใน Role Management
- แยกสิทธิ์ยื่นคำขอ 116 ออกจากอนุมัติและบันทึกตัดจริง การให้ SALES ยื่นได้ไม่ให้สิทธิ์ตัดเองอัตโนมัติ ต้องบังคับทั้ง API และหน้าจอ รวมตัวตนจริง/ทำแทนของ Access As
- ใช้กระบวนการ Rebate Pool ใหม่สำหรับรายการใหม่ ส่วนประวัติ/รายการเดิมที่ยังมีภาระให้เก็บติดตามได้ ต้องตรวจการใช้ยอดร่วมกันก่อนปิดเส้นทางเดิม ห้ามล้างประวัติหรือยกเลิกรายการอัตโนมัติจากข้อกำหนดนี้
- การรับรองต้องทดสอบทั้งกรณีทำสำเร็จและการปฏิเสธสิทธิ์ เช่น SALES เรียก API ออกตั๋วใหม่ไม่ได้ และใช้ Rebate ของลูกค้านอกขอบเขตไม่ได้ ไม่รับรองจากการมองเห็นปุ่มเพียงอย่างเดียว
- อายุของตั๋ว: เจ้าของยืนยันล่าสุดให้เตือนและยังใช้ได้ทุกกรณีตามโค้ดปัจจุบัน ใช้วันที่กำหนดจริงบน Control Ticket ก่อนวันที่กำหนดบนตั๋วและอายุเริ่มต้น บันทึก `TICKET_USED_EXPIRED` ร่วมธุรกรรมเมื่อใช้ตั๋วหมดอายุ การส่งรายการเดิมซ้ำไม่หักยอดหรือสร้างเหตุการณ์เพิ่ม ข้อนี้ไม่ยกเลิกการตรวจยอดคงเหลือ สิทธิ์ หรือสถานะยกเลิก

### โค้ดที่เตรียมไว้ 22 พฤศจิกายน — ยังไม่ deploy

- เพิ่ม `coupon.request116` ให้ยื่นแยกจาก `coupon.manual116` ที่ใช้อนุมัติ/บันทึกจริง ผู้ยื่น SALES ไม่ต้องมีรหัสพนักงานผู้บันทึก WinSpeed แต่ผู้บันทึกจริงต้องมี และต้องเก็บตัวตนจริงกับตัวตนทำแทน ขอบเขตเอกสารต้องผ่านทั้งสองตัวตน
- เพดานการขายตั๋วตรวจทั้ง API/client และ `wf.fn_UserHasPermission` แม้มี permission เก่าค้างหรือ custom profile ก็ไม่ทำให้บัญชี SALES ล้วนออกตั๋วใหม่ได้ บทบาทงานที่สูงกว่าต้องมี permission ของงานนั้นด้วย
- ยืม/คืนโควต้ารายบุคคล: งบต้องมีเจ้าของต่างคน สินค้าและปีงบเดียวกัน ยืมภาคเดียวกันได้ ผู้ยืมหรือผู้จัดการในขอบเขตยื่น ผู้ให้ยืมหรือผู้จัดการในขอบเขตอนุมัติ ผู้ยืมหรือผู้จัดการในขอบเขตคืนบางส่วน/ครบได้ ทั้ง Access As ต้องมีสิทธิ์และขอบเขตคู่กรณีที่กำลังทำแทน
- ระหว่างรอยังไม่ย้ายโควต้า เมื่ออนุมัติจึงลดงบผู้ให้ยืมและเพิ่มผู้ยืมจำนวนเท่ากัน คืนได้ไม่เกินยอดค้างและโควต้าที่เหลือใช้ ยอด/สถานะ/หลักฐานคืน/audit บันทึกใน transaction เดียวกัน และการส่งคำขอหรือคืนซ้ำด้วย request ID เดิมไม่ย้ายยอดซ้ำ
- การเบิกเกินงบยังคงอนุญาตพร้อมคำเตือนตามการตัดสินใจเดิม การยืมใหม่ใช้ยอดที่ยังเหลือจริง และไม่อนุญาตคืนโควต้าที่ถูกเบิกไปแล้ว
- งบที่มีประวัติยืม/คืนห้ามลบหรือเปลี่ยนเจ้าของ/สินค้าเพื่อรักษาประวัติ ปรับจำนวนงบพร้อม audit ได้ รายการยืมแบบภาคเดิมไม่ถูกแปลงเจ้าของหรือสร้างยอดคืนย้อนหลังอัตโนมัติ
- migrations 260–262 ซ้อม SQL UAT แบบ rollback แล้ว การยืม/คืนพร้อมกันซ้อมหลาย SQL connections บนตารางชั่วคราวแล้ว แต่ยังต้องทดสอบ Full Loop ด้วยผู้ใช้และ schema ของ release จริง ตัวเขียน native ยังจำกัดฐานซ้อม จึงยังไม่รับรอง PROD/UAT ทำงานเท่ากันครบทุกกรณี

### ผลพัฒนาและตรวจรับ v3 เพิ่มเติม — ยังไม่ deploy

- ตัวเขียนร่วมมี contract สำหรับฐานหลัก PROD/UAT และฐาน QA แยก เปิดเฉพาะ QA ระหว่างพัฒนา ค่า version ใน target ทั้งสองยังเป็น `legacy` และไม่ seed contract ที่เปิดใช้จาก migration
- 104 ออกครบทุกบรรทัดพร้อม 202 และตั๋วต่อบรรทัด ต้องผ่านการพิจารณาเครดิตโดยสิทธิ์บัญชี ตรวจตัวตน/ขอบเขตทั้งผู้ยื่น ผู้อนุมัติและผู้บันทึกสดใน transaction การเปลี่ยนต้นทาง เครดิต หรือราคาทำให้คำอนุมัติเดิมใช้ต่อไม่ได้ Credit Hold ต้องปลดก่อนออก 104
- 116 ขอโดย SALES ได้ ตัดได้บางส่วน/หลาย C-D ในใบเดียว ผู้มีสิทธิ์พิจารณาหลักฐานและผู้บันทึกจริงทำงานแยกจากผู้ขอ ยอดจองอื่นยังถูกกัน ยอดจองที่เลือกต้องอยู่ในขอบเขตและยังไม่ถูกผูกหลักฐาน native การตัด WinSpeed/reservation/settlement/receipt/audit จาก API อยู่ใน transaction เดียว ไม่ได้หมายความว่า WinSpeed โดยตรงมี guard ร่วมแล้ว
- 107 แยกตาม 104 และวันที่ขน 116 กระจายส่วนลด/ภาษีแบบสะสมและคืนเศษให้รอบสุดท้าย ไม่ตั้งลูกหนี้หรือ VAT ซ้ำกับ 202 เมื่อออกครบจึงปิดงานขาย `PostGL=N` ให้บัญชีทำงานต่อใน WinSpeed
- authenticated QA run ผ่าน 280 checks/12 เฟส รวมยืมคืนรายบุคคล, browser สี่บทบาท และการแย่งยอดด้วยคำขอคนละ ID ผ่าน แต่ยังไม่รับรอง Rebate-on, WinSpeed พร้อม Sale-App หรือเอกสารเดิมทุกรูปแบบ ดูเกณฑ์ค้างและหลักฐานใน `docs/deploy/r740/GO-LIVE-STATUS.md`

## 1. ภาพรวมและการตรวจสอบการใช้งานจริง (Executive Summary)

> ส่วนด้านล่างอธิบายนโยบายการอนุมัติเดิม 8 รายการใน `wf.ApprovalPolicy` และจุดเชื่อมในโค้ด ไม่ใช่ผลรับรองปัจจุบันของทุกฟังก์ชันบน PROD/UAT หรือของ Rebate Pool รุ่นใหม่ ให้ใช้ข้อกำหนดล่าสุดด้านบน โค้ดปัจจุบัน และผลทดสอบของ commit ที่จะ deploy เป็นเกณฑ์ตรวจรับ

---

## 2. โครงสร้างตารางฐานข้อมูล `wf.ApprovalPolicy`

นโยบายการอนุมัติถูกเก็บไว้ในตาราง `wf.ApprovalPolicy` ซึ่งรองรับการปรับเปลี่ยนเกณฑ์โดยผู้ดูแลระบบ (ADMIN) โดยมีโครงสร้างฟิลด์หลักดังนี้:

| ชื่อคอลัมน์ | ชนิดข้อมูล | คำอธิบาย |
| :---------- | :--------- | :------- |
| `PolicyCode` | `VARCHAR(50)` | รหัสเอกลักษณ์ของนโยบาย (Primary Key ร่วม) |
| `ThresholdMin` | `DECIMAL(18,2)` | เกณฑ์ขั้นต่ำในการเริ่มบังคับใช้ (เช่น 200.01 บาท/ตัน) |
| `ThresholdMax` | `DECIMAL(18,2)` | เกณฑ์ขั้นสูงสุดที่อนุญาตให้ขออนุมัติได้ (เช่น 300.00 บาท/ตัน) |
| `ApproverRole` | `VARCHAR(50)` | บทบาทผู้มีอำนาจอนุมัติ (เช่น `MANAGER`, `APPROVER`, `C_LEVEL`, `ADMIN`) |
| `EffectiveDate` | `DATE` | วันที่เริ่มมีผลบังคับใช้นโยบาย |
| `IsActive` | `BIT` | สถานะเปิดใช้งาน (1 = ใช้งาน, 0 = ปิดใช้งาน) |
| `Description` | `NVARCHAR(255)` | คำอธิบายเงื่อนไขและวัตถุประสงค์ของนโยบาย |

---

## 3. รายละเอียดและผลการตรวจสอบทั้ง 8 นโยบาย (Detailed Verification)

### 1) ลดราคาต่ำกว่าราคาประกาศ และสเต็ปราคา (เจ้าของกำหนด 18 พ.ย. 2569)
- **เกณฑ์**: ตั้งใน App Settings › ราคา & เอกสาร (`REBATE_STANDARD_LIMIT_PER_TON` = 200, `REBATE_MAX_LIMIT_PER_TON` = 300 บาท/ตัน) ใช้กับบิลทุกใบ ไม่ขึ้นกับสวิตช์ Rebate Pool
- **พฤติกรรมของระบบ** (บังคับตอนบันทึกบิลที่ server):
  - ลดไม่เกิน 200 บาท/ตัน: **ไม่ต้องขออนุมัติ** (สีฟ้า)
  - ลดเกิน 200 แต่ไม่เกิน 300 บาท/ตัน: **ต้องขออนุมัติราคา** (สีเหลือง) สร้างคำขอใน `wf.PriceApproval`
  - ลดเกิน 300 บาท/ตัน: **บันทึกไม่ได้** (สีแดง) รหัส `PRICE_DISCOUNT_OVER_MAX`
  - ปรับราคาขึ้นหรือลงจากราคาประกาศได้ **ทีละ 100 บาท** ราคาที่ไม่ลงสเต็ปบันทึกไม่ได้ รหัส `PRICE_STEP_REQUIRED`
  - ของแถม ตั๋วที่จองสิทธิ์ถูกต้อง ไม่ถูกตรวจ; สินค้าที่ไม่มีราคาประกาศยังต้องขออนุมัติ
  - บิลที่บันทึกก่อนกฎนี้ ถ้าแก้โดยไม่เปลี่ยนราคา ไม่ถูกตรวจซ้ำ
- **โค้ดที่ควบคุม**: `backend/services/price-authority.js` (`evaluateLinePrice`, `priceRuleError`), `backend/routes/so.js` (สร้าง/แก้บิล, `priceLevel`), `WSSale-App/src/components/sales/CreateSODialog.tsx` (สีราคา, ปุ่ม −100/+100)
- **ทดสอบ**: `backend/tests/price-discount-rules.test.js`, `backend/tests/owner-decisions-20261009.test.js`
- **สิทธิ์ผู้อนุมัติ**: `MANAGER`, `C_LEVEL`, `ADMIN`

---

### 2) `CREDIT_OVERRIDE` — ขออนุมัติปลดล็อกวงเงิน / เกินกำหนดชำระหนี้ (Over Credit Limit / Aging)
- **เกณฑ์ที่กำหนด**: ลูกค้ามียอดหนี้ค้างชำระเกินวงเงินเครดิต หรือมีหนี้ค้างเกินกำหนดระยะเวลา Aging Policy (Migration 183)
- **สถานะการทำงานจริง**: **ใช้งานได้จริง (Active & Enforced)**
- **โค้ดที่ควบคุม**:
  - `backend/services/credit-service.js` (`assertCreditAvailable()`)
  - `backend/services/draft-confirmation.js` (`evaluateCreditAndAging()`)
- **พฤติกรรมของระบบ**:
  - ในขั้นตอนยืนยันใบจอง (Confirm Trip/SO) ระบบจะคำนวณยอดหนี้คงค้างใน WinSpeed (`ARCustomer.CreditLimit`) บวกรวมกับยอดสั่งซื้อใหม่
  - หากยอดรวมเกินวงเงิน หรือมีใบแจ้งหนี้ค้างชำระเกินเกณฑ์ Aging ของระบบ ระบบจะบล็อกการออกใบสั่งขาย และสร้างคำขอปลดล็อก `CREDIT_OVERRIDE` ไปยังผู้อนุมัติ
- **สิทธิ์ผู้อนุมัติ**: `APPROVER`, `MANAGER`, `C_LEVEL`, `ADMIN`

---

### 3) `MULTI_CUST_TRIP` — ขออนุมัติเที่ยวรถรวมหลายลูกค้า (Multi-Customer Trip)
- **เกณฑ์ที่กำหนด**: เที่ยวรถคันเดียวกันมีสินค้าส่งให้ลูกค้ามากกว่า 1 ราย (หรือเกินเกณฑ์ `tripMultiCustMin` ใน App Settings)
- **สถานะการทำงานจริง**: **ใช้งานได้จริง (Active & Enforced)**
- **โค้ดที่ควบคุม**:
  - `backend/services/trip-multi-cust-approval.js` (`evaluateTripMultiCustomer()`)
  - `backend/routes/trips.js`
- **พฤติกรรมของระบบ**:
  - ระบบตรวจสอบจำนวน `CustomerId` ในกลุ่มเที่ยวรถเดียวกัน
  - หากพบการจัดส่งมากกว่า 1 รายชื่อ เที่ยวรถจะติด Flag `MULTI_CUST_PENDING_APPROVAL` และแสดงป้ายเตือนในหน้าจัดคิวรถ โดยต้องได้รับความเห็นชอบจากผู้จัดการก่อนปล่อยรถออกจากโรงงาน
- **สิทธิ์ผู้อนุมัติ**: `MANAGER`, `ADMIN`

---

### 4) `PRICE_CHANGE` — ขอปรับราคาขายจากตารางราคาประกาศ (Price Deviation Request)
- **เกณฑ์ที่กำหนด**: การเสนอราคาขายต่อตันที่แตกต่างจากตารางราคาประกาศกลาง (Active PriceBook) นอกเหนือกติการีเบทมาตรฐาน
- **สถานะการทำงานจริง**: **ใช้งานได้จริง (Active & Enforced)**
- **โค้ดที่ควบคุม**:
  - `backend/routes/edit-requests.js`
  - `backend/routes/pricebook.js`
- **พฤติกรรมของระบบ**:
  - เจ้าหน้าที่ฝ่ายขายไม่สามารถพิมพ์ราคาตามอำเภอใจได้ หากราคาที่ระบุต่ำกว่าราคาประกาศ ระบบจะสร้างใบขอปรับราคา (Price Approval Request) พร้อมบันทึกเหตุผล
  - ผู้อนุมัติสามารถกดอนุมัติ/ปฏิเสธผ่านหน้า **นโยบายอนุมัติ** ได้แบบ Real-time
- **สิทธิ์ผู้อนุมัติ**: `MANAGER`, `C_LEVEL`, `ADMIN`

---

### 5) `GIVEAWAY_OVERRUN` — ขอเบิกของแถมเกินโควตา (Giveaway Quota Overrun)
- **เกณฑ์ที่กำหนด**: ขอเบิกของแถมเกินสัดส่วนมาตรฐาน (เช่น เกิน 1 กระสอบต่อ 20 ตัน) หรือเกินโควตาสะสมของผู้แทนขาย
- **สถานะการทำงานจริง**: **ใช้งานได้จริง (Active & Enforced)**
- **โค้ดที่ควบคุม**:
  - `backend/services/giveaway-quota.js` (`checkGiveawayQuota()`)
  - `backend/routes/giveaway.js`
- **พฤติกรรมของระบบ**:
  - ตรวจสอบยอดแจกของแถมเปรียบเทียบกับงบประมาณประจำไตรมาส/ปีของผู้แทนขาย
  - หากขอเกินโควตา รายการของแถมจะไม่ถูกส่งออกบิลทันที แต่จะถูกกักไว้ในสถานะ `PENDING_QUOTA_APPROVAL`
- **สิทธิ์ผู้อนุมัติ**: `MANAGER`, `ADMIN`

---

### 6) `UNLOCK` — ขอปลดล็อกเอกสารหรือเที่ยวรถหลังยืนยัน (Unlock Locked Document)
- **เกณฑ์ที่กำหนด**: เอกสารที่ผ่านขั้นตอนสำคัญแล้ว (เช่น เที่ยวรถที่ออกใบสั่งขาย 104 แล้ว หรือผ่านการชั่งน้ำหนักแล้ว)
- **สถานะการทำงานจริง**: **ใช้งานได้จริง (Active & Enforced)**
- **โค้ดที่ควบคุม**:
  - `backend/routes/edit-requests.js` (`requestUnlock()`)
  - `backend/services/draft-confirmation.js`
- **พฤติกรรมของระบบ**:
  - ป้องกันการแก้ไขข้อมูลย้อนหลังโดยพลการ หากมีความจำเป็นต้องแก้ไขจำนวน/สินค้าหลังออกบิล ต้องส่งคำขอ Unlock ระบุเหตุผลตามมาตรฐาน `wf.EditReason` และผ่านการอนุมัติก่อนระบบจึงจะเปิดให้แก้ไข
- **สิทธิ์ผู้อนุมัติ**: `ADMIN`, `MANAGER`

---

### 7) `REBATE_CLAIM` — ขออนุมัติเบิกจ่ายเคลมรีเบท (Rebate Claim & CN Issuance)
- **เกณฑ์ที่กำหนด**: คำขอเบิกเงินรีเบทสะสมเป็นเงินสด โอนเข้าบัญชี หรือขอออกใบลดหนี้ (Credit Note - CN) ให้ลูกค้า
- **สถานะการทำงานจริง**: **ใช้งานได้จริง (Active & Enforced)**
- **โค้ดที่ควบคุม**:
  - `backend/routes/rebate.js`
  - `backend/routes/rebate-pool.js`
  - `backend/services/rebate-conversion-service.js`
- **พฤติกรรมของระบบ**:
  - ฝ่ายขายหรือบัญชียื่นคำขอเคลมรีเบท ระบบจะล็อกยอดเงินใน Rebate Pool ไม่ให้ถูกนำไปคำนวณซ้ำ (FIFO Ledger Allocation)
  - คำขอจะต้องได้รับการอนุมัติจากผู้มีอำนาจก่อน ฝ่ายบัญชีจึงจะสามารถนำไปสร้างเอกสาร CN ใน WinSpeed ได้
- **สิทธิ์ผู้อนุมัติ**: `APPROVER`, `MANAGER`, `ACCOUNTING`, `ADMIN`

---

### 8) `SPECIAL_PRICE` — ขออนุมัติตั้งราคาพิเศษเฉพาะรายลูกค้า (Customer Special Price)
- **เกณฑ์ที่กำหนด**: การกำหนดราคาขายล่วงหน้ารายสัญญาเฉพาะลูกค้ารายใหญ่ (Special SetPrice ใน WinSpeed)
- **สถานะการทำงานจริง**: **ใช้งานได้จริง (Active & Enforced)**
- **โค้ดที่ควบคุม**:
  - `backend/routes/pricebook.js` (`POST /api/pricebook/special-price`)
  - Stored Procedure `wf.sp_PriceBookUpsertSpecialWinSpeedPrice`
  - `backend/services/cost-authority.js` (`assertPricesAboveCost()`)
- **พฤติกรรมของระบบ**:
  - ตรวจสอบว่าราคาพิเศษที่ขอนั้นไม่ต่ำกว่าต้นทุนขั้นต่ำ (Cost Floor) ใน Costlist
  - บันทึกสถานะคำขอราคาพิเศษ และส่งให้ผู้จัดการอนุมัติ เมื่ออนุมัติแล้วระบบจะซิงค์เข้าสู่ตารางราคากลาง WinSpeed ทันที
- **สิทธิ์ผู้อนุมัติ**: `MANAGER`, `C_LEVEL`, `ADMIN`

---

## 4. รายการชุดทดสอบอัตโนมัติที่ครอบคลุม (Automated Test Traceability)

นโยบายมีชุดทดสอบอัตโนมัติ (Automated Unit & Integration Tests) ในโฟลเดอร์ `backend/tests/` ตามรายการด้านล่าง ผลผ่านต้องอ้างอิงหลักฐานของ release ที่ตรวจจริง ไม่ถือว่าร่างที่ยังพัฒนาอยู่ผ่านทั้งหมด:

1. `backend/tests/price-discount-rules.test.js` และ `backend/tests/owner-decisions-20261009.test.js`: ลดไม่เกิน 200 ไม่ต้องอนุมัติ, 200–300 ต้องอนุมัติ, เกิน 300 บันทึกไม่ได้, สเต็ป 100 บาท
2. `backend/tests/trip-multi-cust-approval.test.js`: ทดสอบ `MULTI_CUST_TRIP` การบล็อกและปลดล็อกเที่ยวรถหลายลูกค้า
3. `backend/tests/credit-service.test.js`: ทดสอบ `CREDIT_OVERRIDE` วงเงินและ Aging Policy
4. `backend/tests/giveaway-crud-org.test.js`: ทดสอบ `GIVEAWAY_OVERRUN` การเบิกเกินโควตา
5. `backend/tests/pricelist-costlist.test.js`: ทดสอบ `PRICE_CHANGE` และ `SPECIAL_PRICE` ตรวจสอบร่วมกับ Cost Floor
6. `backend/tests/rebate-pool.test.js`: ทดสอบ `REBATE_CLAIM` และการตัดจ่าย Rebate FIFO

### Owner instruction, 26 November 2026 — candidate under test

- SALES and higher authorized roles may confirm their own/in-scope bills and trips without the Counter-Sales verification step. This does not grant ticket-selling permission: creating or confirming a control-ticket sale still requires `so.control-ticket` for both the effective and actual actor. Drawing tickets and using the customer's Rebate retain their separate permissions.
- A role grants actions; business visibility follows the user's active organization position and descendants. An unplaced manager/executive/approver is own-only. Operational cross-team visibility is explicit `RecordScope=GLOBAL`; ADMIN retains administrative visibility. Access As and branch selection may only narrow the intersection of allowed scopes, never expose peers on the same position.
- Annual Budget Plan review/approval must move upward through active approval positions, with distinct preparer/reviewer/approver and actual actor checks. Employee linkage and structure changes are administrative actions; native employee metadata changes go through an audited `wf` procedure without changing native keys or disabling native triggers.
- The new-bill screen requests trip and bill creation in one transaction. Repeated create requests use an immutable request receipt with payload/identity/scope checks. Known validation/audit failure must roll back the trip and bills together.
- Native WinSpeed 116 supports direct recording under its native permission boundary with balance/reservation/audit checks in the v3 candidate. The deployed bridge still requires permits until the reviewed release is rolled out. Native SQL-session identity and document `SaveEmpID` are separate evidence and must not be silently treated as the same human identity. Completed native audit and saved quantities determine success; dismissing an error and seeing print selection does not establish a saved document.


### Owner decisions, 26 November 2026 — candidate branch annual budgets and system administrator

Each organization branch prepares its own annual Budget Plan, unique per branch/year/channel. Company forecasts sum only approved, non-deleted plans inside every applicable actual/effective and company scope. The branch is explicit and immutable after first assignment; existing NULL ownership remains visibly legacy and is never inferred from a staff name. Migration 282 is candidate-only. A draft prepared by an administrator for a branch remains visible to that branch; reviewing authority follows the branch's superior positions, followed by an approver above the reviewer. Maker/actual-maker separation still applies.

The owner clarified that the reserved `admin` account is a special WF-SaleApp system account. It is not evidence of a WinSpeed login or permission, and must not be substituted for the operator of a native 116. The earlier request for EMP-00000 remains subject to a reviewed system-employee link; creating employee metadata must not create native login credentials or infer a human identity. Other employees require their actual, unique native links.

Loan directories expose only the minimal counterparty quota under a salesperson's nearest active lead. This does not grant access to a peer's customers or bills. Managers/executives retain their descendant scope; Access As intersects both branches. New requests and decisions recheck the current branch inside the write transaction. Lenders retain personal consent over their own quota. A manager acting for a lender must be above both quota owners; an administrative override remains audited. Old loan balances remain repayable by their current parties.

Development evidence: latest clean backend regression 1,506/1,506; earlier offline 99, organization browser 11, bridge/recovery browser 5, Budget/PDF/synthetic Excel 12 and build passed. Candidate 280–289 and the strict audit hook are active only on the backed-up v3 copy. Both authenticated ZERO/DISCOUNT Sale-App loops passed and their fourteen owned QA accounts were retired. Physical native create/partial edits/cancellation, the explicit failed-save message and both ordering checks passed with exact balances and genuine completion audits. Existing four-line legacy adoption/edit/cancel passed a separate SQL rollback rehearsal. Seven staff profiles, independent territories, system-admin metadata linkage and supervisor correction were configured through audited ADMIN APIs only on v3; ten Access As identities passed the scoped directory/customer/bill/API gate. Actual live staff setup, reviewed cross-company bindings and release gates remain outstanding. No live rollout or Reset. See GO-LIVE-STATUS for the exact gates.
