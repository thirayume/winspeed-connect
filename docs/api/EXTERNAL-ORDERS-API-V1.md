# WorldFert Sale-App — External Read-Only Orders API v1 (Integration Guide)

คู่มือการเชื่อมต่อ **External Orders API v1** สำหรับดึงข้อมูล **ใบสั่งจอง (`DocuType 103`)** และ **ใบสั่งขาย (`DocuType 104`)** แบบอ่านอย่างเดียว (`GET` Only)

- **OpenAPI 3.0.3 Spec:** [external-orders-v1.openapi.yaml](./external-orders-v1.openapi.yaml) *(สามารถ Import เข้า Postman, Insomnia หรือ Swagger UI ได้ทันที)*
- **Postman Collection (UAT Ready):** [worldfert-external-orders-v1.postman_collection.json](./worldfert-external-orders-v1.postman_collection.json)
- **Postman Environment (UAT):** [worldfert-external-orders-v1.uat.postman_environment.json](./worldfert-external-orders-v1.uat.postman_environment.json)

---

## 1. Environments & Base URLs

| Environment | Public HTTPS URL | Internal LAN HTTPS URL | หมายเหตุ |
|---|---|---|---|
| **UAT (Testing)** | `https://wfuat.duckdns.org` | `https://172.16.30.169:8444` | เปิดใช้งานสำหรับทดสอบเชื่อมต่อ (Key ขึ้นต้นด้วย `wf_uat_`) |
| **Production** | `https://worldfert.duckdns.org` | `https://172.16.30.169` | **ปิดใช้งานอยู่** จนกว่าจะผ่าน UAT และได้รับอนุมัติ Go-Live |

> [!NOTE]
> - บน LAN (`172.16.30.169`) ใช้ Certificate จาก Internal CA ขององค์กร สำหรับการทดสอบด้วย `curl`/สคริปต์แนะนำให้ใช้ Public URL `https://wfuat.duckdns.org` (Let's Encrypt)
> - บน UAT ฐานข้อมูล `dbwins_worldfert9_uat` จะถูก Restore จาก PROD ทุกคืนเวลา 21:00 น.

---

## 2. การยืนยันตัวตน (Authentication)

ส่ง API Key ผ่าน HTTP Header **`X-API-Key`** ทุกครั้ง:

```http
GET /api/v1/external/orders?docuDateFrom=2026-11-01&docuDateTo=2026-11-30
Host: wfuat.duckdns.org
X-API-Key: wf_uat_xxxxxxxx_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
Accept: application/json
```

**ข้อกำหนดความปลอดภัย:**
- **ห้าม** ส่ง API Key ผ่าน Query String (เช่น `?apiKey=...`) — ระบบจะปฏิเสธด้วย `400 API_KEY_IN_QUERY_FORBIDDEN` ทันที เพื่อป้องกัน Key รั่วใน Access Log
- อนุญาตเฉพาะ **`GET`** เท่านั้น — Method อื่น (`POST`, `PUT`, `PATCH`, `DELETE`) จะถูกปฏิเสธด้วย `405 METHOD_NOT_ALLOWED`
- API Key แต่ละคีย์ถูกผูกตายตัวกับฐานข้อมูล (`BoundDatabase`) และสามารถจำกัด IP ต้นทาง (`AllowedIps`) ได้

---

## 3. รายการ Endpoints และ Scopes

### Endpoints ที่เปิดให้บริการ

| Endpoint Code | HTTP Method & Path | คำอธิบาย | Scope ที่ต้องมี |
|---|---|---|---|
| `me.read` | `GET /api/v1/external/me` | ตรวจสถานะ Key, Scopes, Endpoints และ Rate Limit | *(ไม่ต้องใช้ Scope เพิ่ม)* |
| `orders.list` | `GET /api/v1/external/orders` | ค้นหารายการเอกสารรวม (`103` และ/หรือ `104`) | `orders:103:read` และ/หรือ `orders:104:read` |
| `bookings.list` | `GET /api/v1/external/bookings` | ค้นหารายการเฉพาะ **ใบสั่งจอง (`103`)** | `orders:103:read` |
| `sales_orders.list` | `GET /api/v1/external/sales-orders` | ค้นหารายการเฉพาะ **ใบสั่งขาย (`104`)** | `orders:104:read` |
| `orders.by_docuno` | `GET /api/v1/external/orders/by-docuno/{docuNo}` | ค้นหาเอกสาร 1 ใบตาม `DocuNo` แบบตรงตัว | ตาม `DocuType` ของเอกสาร |
| `orders.detail` | `GET /api/v1/external/orders/{soid}` | ดูรายละเอียดเอกสาร 1 ใบตาม `SOID` | ตาม `DocuType` ของเอกสาร |

### Scopes (สิทธิ์ระดับข้อมูลและฟิลด์)

| Scope | สิทธิ์ที่ได้รับ |
|---|---|
| `orders:103:read` | อ่านข้อมูล **ใบสั่งจอง (`DocuType 103`)** |
| `orders:104:read` | อ่านข้อมูล **ใบสั่งขาย (`DocuType 104`)** |
| `orders:lines:read` | แนบรายการสินค้า (`lines[]`) ในผลลัพธ์ |
| `orders:amounts:read` | แสดงฟิลด์ราคาและยอดเงิน (`pricePerTon`, `lineAmount`, `sumGoodAmount`, `vatAmount`, `netAmount`) |
| `orders:cancelled:read` | รวมเอกสารที่ยกเลิกใน WinSpeed (`DocuStatus = 'C'`) |

---

## 4. Query Parameters & Guardrails (สำหรับ List Endpoints)

| Parameter | ตัวอย่าง | คำอธิบายและข้อจำกัด |
|---|---|---|
| `docuType` | `103` หรือ `104` หรือ `103,104` | กรองประเภทเอกสาร (ใช้ได้กับ `/orders`) |
| `docuDateFrom` | `2026-11-01` | วันที่เริ่มต้น (`YYYY-MM-DD`) — หากไม่ส่งทั้งคู่และไม่ส่ง `docuNo` จะตั้งต้นเป็น **30 วันล่าสุด** |
| `docuDateTo` | `2026-11-30` | วันที่สิ้นสุด (`YYYY-MM-DD`) — ช่วงห่างต้องไม่เกิน `maxDateRangeDays` (ค่าเริ่มต้น **90 วัน**) |
| `docuNo` | `SO6911-` | ค้นหาแบบขึ้นต้นด้วยเลขที่เอกสาร (Prefix match) |
| `custId` | `1045` | รหัส ID ลูกค้าใน WinSpeed (`CustID`) |
| `custCode` | `C-0012` | รหัสลูกค้า (`CustCode`) |
| `truckPlate` | `70-1234` | ทะเบียนรถ (ค้นหาแบบมีคำที่ระบุ) |
| `status` | `ACTIVE` \| `APPROVED` \| `PENDING` \| `CANCELLED` | `CANCELLED` ต้องมี Scope `orders:cancelled:read` |
| `refSoId` | `123400` | ค้นหาใบสั่งขาย (`104`) ที่อ้างอิงจากใบสั่งจอง (`103`) `SOID` นี้ |
| `includeLines` | `true` \| `false` | แนบ `lines[]` ในลิสต์ (ต้องมี `orders:lines:read` และจำกัด `limit <= 25`) |
| `page` | `1` | หมายเลขหน้า (เริ่มที่ `1`) |
| `limit` | `20` | จำนวนต่อหน้า (สูงสุด **100**, หรือ **25** เมื่อ `includeLines=true`) |
| `sort` | `docuDate:desc` | รองรับ `docuDate:desc`, `docuDate:asc`, `soId:desc`, `soId:asc`, `docuNo:asc`, `docuNo:desc` |

---

## 5. Rate Limit & Error Codes

### Response Headers มาตรฐาน
- `RateLimit-Limit` / `RateLimit-Remaining` / `RateLimit-Reset`
- `X-Daily-Quota-Limit` / `X-Daily-Quota-Remaining`
- `Retry-After` *(ส่งกลับมาเมื่อได้รับ `429`)*

### ตาราง HTTP Status & Error Code

| HTTP | Code | ความหมาย |
|---|---|---|
| `400` | `API_KEY_IN_QUERY_FORBIDDEN` / `DATE_RANGE_EXCEEDED` / `LIMIT_EXCEEDED` | ส่ง Key ใน Query String หรือเงื่อนไขเกินขอบเขตที่กำหนด |
| `401` | `API_KEY_REQUIRED` / `API_KEY_INVALID` / `API_KEY_DISABLED` / `API_KEY_EXPIRED` / `API_KEY_REVOKED` | ไม่มี Key, Key ไม่ถูกต้อง, ถูกปิด, หมดอายุ หรือถูกเพิกถอน |
| `403` | `ENDPOINT_NOT_ALLOWED` / `INSUFFICIENT_SCOPE` / `IP_NOT_ALLOWED` | คีย์ไม่มีสิทธิ์เรียก Endpoint/Scope นี้ หรือ IP ไม่อยู่ใน Allowlist |
| `404` | `ORDER_NOT_FOUND` | ไม่พบเอกสารที่ค้นหา |
| `405` | `METHOD_NOT_ALLOWED` | เรียกด้วย Method อื่นที่ไม่ใช่ `GET` |
| `429` | `RATE_LIMIT_EXCEEDED` / `DAILY_QUOTA_EXCEEDED` / `CONCURRENCY_LIMIT_EXCEEDED` | ยิงถี่เกิน Rate Limit, เกินโควตารายวัน, หรือส่ง Concurrent เกินกำหนด |

---

## 6. ตัวอย่างการใช้งาน (Code Examples)

### `curl`
```bash
# 1) ตรวจสอบสิทธิ์ของ API Key
curl -sS https://wfuat.duckdns.org/api/v1/external/me \
  -H "X-API-Key: wf_uat_YOUR_KEY_HERE"

# 2) ดึงลิสต์ใบสั่งจอง (103) และใบสั่งขาย (104) ในช่วงวันที่ พร้อมรายการสินค้า
curl -sS "https://wfuat.duckdns.org/api/v1/external/orders?docuDateFrom=2026-11-01&docuDateTo=2026-11-30&includeLines=true&limit=25&page=1" \
  -H "X-API-Key: wf_uat_YOUR_KEY_HERE"

# 3) ค้นหาตามเลขที่เอกสาร (DocuNo) แบบตรงตัว
curl -sS "https://wfuat.duckdns.org/api/v1/external/orders/by-docuno/SO6911-00123" \
  -H "X-API-Key: wf_uat_YOUR_KEY_HERE"
```

### Node.js (`fetch`)
```javascript
const res = await fetch(
  'https://wfuat.duckdns.org/api/v1/external/bookings?docuDateFrom=2026-11-01&docuDateTo=2026-11-30&page=1&limit=50',
  {
    method: 'GET',
    headers: {
      'X-API-Key': process.env.WORLDFERT_API_KEY,
      Accept: 'application/json',
    },
  }
);
if (res.status === 429) {
  const retryAfter = Number(res.headers.get('Retry-After') || 5);
  // Wait retryAfter seconds before retrying
}
const payload = await res.json();
```

### Python (`requests`)
```python
import os
import requests

resp = requests.get(
    "https://wfuat.duckdns.org/api/v1/external/sales-orders",
    params={
        "docuDateFrom": "2026-11-01",
        "docuDateTo": "2026-11-30",
        "page": 1,
        "limit": 50,
    },
    headers={"X-API-Key": os.environ["WORLDFERT_API_KEY"]},
    timeout=15,
)
resp.raise_for_status()
data = resp.json()
```

### C# (`HttpClient`)
```csharp
using var client = new HttpClient { BaseAddress = new Uri("https://wfuat.duckdns.org") };
client.DefaultRequestHeaders.Add("X-API-Key", Environment.GetEnvironmentVariable("WORLDFERT_API_KEY"));
var json = await client.GetStringAsync("/api/v1/external/orders/by-docuno/SO6911-00123");
```
