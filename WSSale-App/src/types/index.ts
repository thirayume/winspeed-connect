export const SCHEMA_VERSION = '4.0';

// ── Company Info (dbo.EMComp) ─────────────────────────────────
export interface CompanyInfo {
  compCode: string;
  compName: string;
  compNameEng: string;
  compOwner: string;
  compOwnerEng: string;
  taxId: string;
  taxId13: string;
  addr1: string;
  addr2: string;
  addr3?: string | null;
  addr1Eng?: string | null;
  addr2Eng?: string | null;
  addr3Eng?: string | null;
  tel?: string | null;
  fax?: string | null;
  email?: string | null;
  homepage?: string | null;
}

// ── Auth ──────────────────────────────────────────────────────
export type UserRole =
  | 'ADMIN'
  | 'C_LEVEL'
  | 'SALES'
  | 'COUNTER_SALES'
  | 'WAREHOUSE'
  | 'ACCOUNTING'
  | 'MANAGER'
  | 'APPROVER'
  | 'WEIGHBRIDGE'
  | 'REPORT_PILOT'
  | 'SEPARATION';

export type AppUser = {
  id: number;
  username: string;
  displayName: string;
  role: UserRole;
  roleCode?: string;
  roleCodes?: string[];
  roles?: string[];
  isPilot?: boolean;
  actorId?: number;
  actorUsername?: string;
  actorDisplayName?: string;
  actorRole?: UserRole;
  actorPositionCode?: string | null;
  actorPositionName?: string | null;
  isImpersonating?: boolean;
  empId?: string | null;
  positionCode?: string | null;
  positionName?: string | null;
  positionTier?: number | null;
  isActive: boolean;
  address?: string | null;
  phone?: string | null;
  email?: string | null;
  idCardNo?: string | null;
  taxId?: string | null;
  signatureFile?: string | null;
  lineUserId?: string | null;
  lineDisplayName?: string | null;
  lineLinkedAt?: string | null;
  mustChangePassword?: boolean;
  // R12 item 3: menus/actions of the effective role from the backend role-capability map
  capabilities?: { menus: string[]; actions: string[]; features?: string[]; disabledMenus?: string[] };
};

/** WINSpeed employee (dbo.EMEmp) — for mapping AppUser.empId */
export type Employee = {
  EmpID: string;
  EmpCode: string;
  EmpName: string;
  EmpNameEng?: string;
  IsActive: number;
};

/** Row in admin user-management list (joins EMEmp for display) */
export type AdminUser = {
  Id: number;
  Username: string;
  DisplayName: string;
  Role: UserRole;
  RoleCodes?: string[];
  Roles?: string[];
  RoleCode?: string | null;
  EmpId: string | null;
  EmpCode: string | null;
  EmpName: string | null;
  LineUserId?: string | null;
  LineDisplayName?: string | null;
  LineLinkedAt?: string | null;
  IsActive: boolean;
  Address?: string | null;
  Phone?: string | null;
  Email?: string | null;
  IdCardNo?: string | null;
  TaxId?: string | null;
  SignatureFile?: string | null;
  // ── ตำแหน่งในผังองค์กร (wf.OrgPosition) — เติมโดย GET /auth/users ──
  PositionCode?: string | null;
  PositionName?: string | null;
  OrgUnit?: string | null;
  Tier?: number | null;
  /** บทบาทที่ตำแหน่งนี้ "ควร" ได้ — ใช้เทียบกับ Role จริงเพื่อหาความไม่ตรงกัน */
  PositionDefaultRole?: string | null;
  CanApprove?: boolean | null;
  // ผู้อนุมัติที่ใกล้ที่สุด คำนวณจาก wf.v_NearestApprover (ไต่ ReportsTo ขึ้นไป)
  ApproverPosition?: string | null;
  ApproverName?: string | null;
  ApproverRole?: string | null;
};

// ── Master Data (maps to dbo views — READ ONLY) ───────────────
export type EMCust = {
  CustCode?: string;
  CustID: string;
  CustName: string;
  CustTypeID?: number | string | null;
  CustTypeCode?: string | null;
  CustTypeName?: string | null;
  CustTypeRemark?: string | null;
  DefaultBillPrefix?: 'I' | 'K' | null;
  Tel?: string;
  PrimaryPhone?: string | null;
  Mobile?: string;
  SecondaryPhone?: string | null;
  Email?: string | null;
  LineId?: string | null;
  Remark?: string;
  salespersonId?: string | null;
  salespersonName?: string | null;
  areaId?: string | null;
  areaCode?: string | null;
  areaName?: string | null;
  regionCode?: string | null;
  regionName?: string | null;
  groupId?: string | null;
  groupName?: string | null;
  employeeId?: string | null;
  employeeName?: string | null;
  CreditDays?: number | null;
  RawAgingDays?: number | null;
  IsDefaultAging?: number | boolean;
  CreditLimit?: number | null;
  AgingDays?: number | null;
  CreditHold?: boolean;
  Inactive?: string | null;
};

export type CustomerCreditOverdueInvoice = {
  docuNo: string;
  docuDate: string;
  unpaidAmnt: number;
  ageDays: number;
  overdueDays: number;
};

export type CustomerCreditStatus = {
  custId: string;
  custName?: string;
  creditLimit: number | null;
  rawAgingDays?: number | null;
  agingLimitDays: number;
  defaultAgingDays?: number;
  maxPolicyAgingDays?: number;
  agingAlertPopup?: boolean;
  isUsingDefaultAging?: boolean;
  isCashOnly?: boolean;
  isConfiguredAgingOverPolicyMax?: boolean;
  totalOutstanding: number;
  maxAgingDays: number;
  orderAmount: number;
  totalWithOrder?: number;
  projectedTotal: number;
  creditExcessAmount?: number;
  isOverCreditLimit: boolean;
  isCreditLimitExceeded?: boolean;
  isOverAging: boolean;
  isAgingExceeded?: boolean;
  isOverPolicyMaxAging?: boolean;
  overdueAmount?: number;
  openingOverdueCount?: number;
  openingOverdueAmount?: number;
  overdueInvoices?: CustomerCreditOverdueInvoice[];
  unpaidCount?: number;
  strictCredit: boolean;
  strictAging: boolean;
  strictCreditMode?: boolean;
  strictAgingMode?: boolean;
  creditHold: boolean;
  blocked: boolean;
  blockReasons: string[];
  warnings: string[];
};

export type CustomerFilterOption = {
  value: string;
  label: string;
  count: number;
};

export type CustomerFilterOptions = {
  columns: Record<'salesperson' | 'area' | 'group' | 'employee', string | null>;
  salesperson: CustomerFilterOption[];
  area: CustomerFilterOption[];
  group: CustomerFilterOption[];
  employee: CustomerFilterOption[];
  regions?: CustomerFilterOption[];
};

export type CustomerRequestStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'COMPLETED';

export type CustomerGroup = {
  CustGroupID: number;
  CustGroupCode?: string | null;
  CustGroupName: string;
  CustGroupNameEng?: string | null;
  Remark?: string | null;
  CustomerCount?: number;
};

export type CustomerRequest = {
  Id: number;
  CustName: string;
  ContactName?: string | null;
  Tel?: string | null;
  Mobile?: string | null;
  Email?: string | null;
  LineId?: string | null;
  TaxId?: string | null;
  Address?: string | null;
  SalespersonUserId?: number | null;
  SalespersonName?: string | null;
  RegionCode?: string | null;
  CustGroupId?: number | null;
  CustGroupName?: string | null;
  CreditLimit?: number | null;
  AgingDays?: number | null;
  CreditHold?: boolean | null;
  Note?: string | null;
  Status: CustomerRequestStatus;
  WinspeedCustId?: string | null;
  RequestedBy?: number | null;
  RequestedByName?: string | null;
  ReviewedBy?: number | null;
  ReviewedByName?: string | null;
  ReviewedAt?: string | null;
  ReviewNote?: string | null;
  CreatedAt: string;
  UpdatedAt: string;
};

/** ปุ๋ย FG (StockFlag='Y', MainGoodUnitID=1002 ตัน) */
export type EMGood = {
  GoodID: string;
  GoodCode: string;
  GoodName: string;
  GoodGroupID?: number | null;
  GoodGroupName?: string;
  BagPerTon: number;        // 20 ถ้าไม่มีใน wf.GoodExtra
  WeightKgPerBag: number;   // 50
  ImageUrl?: string;
  StockQty?: number;
  RemaQty?: number;
  TotalQtyTon?: number;
  TotalQtyTonThisYear?: number;
  RemainingQty?: number;
  NetAvailable?: number | null;
  CentralNetStock?: number | null;
  UnmatchedAppQty?: number | null;
  OpenDraftQty?: number | null;
  OwnOpenDraftQty?: number | null;
  QuarantinedQty?: number | null;
  Inactive?: 'A' | 'I';
  // ของแถม: บรรทัดงบที่ตัวจับคู่ฝั่งเซิร์ฟเวอร์เลือกให้ (R11 U-8)
  Brand?: string;
  ItemName?: string;
  Region?: string | null;
  QuotaMatched?: boolean;
  UnitName?: string;
  SetPrice?: number;
  GoodPrice?: number;
  GoodPrice1?: number;
  IsBagGiveaway?: number | boolean;
};

export type EMGoodGroup = {
  GoodGroupID: number;
  GoodGroupCode: string;
  GoodGroupName: string;
  GoodsCount?: number;
};

export type CurrentPrice = {
  SetPriceID?: number;
  ListNo?: number;
  CustID: string;
  GoodID: string;
  GoodPriceNet: number;
  BeginDate: string;
  EndDate: string;
  startgoodqty: number;
  endgoodqty: number;
  IsExpired?: number;
};

// ── wf.SalesOrder State Machine ───────────────────────────────
export type SOStatus =
  | 'DRAFT'
  // ยืนยันในแอปแล้ว แต่ยังรอผู้มีอำนาจกดอนุมัติในหน้าจอ Approve Confirm Order (WF)
  // ใบยังไม่มีเลข AI จึงยังไม่เกิดใบส่งของและคูปอง
  | 'PENDING_APPROVAL'
  | 'CONFIRMED'
  | 'PICKING'
  | 'LOADED'
  | 'SHIPPED'
  | 'IMPORTED'
  | 'CANCELLED';

export type SOPrefix = 'I' | 'K' | 'AI';

// ── Which WinSpeed documents a bill has reached (backend/services/document-stage.js) ──
export type DocStageCode =
  | 'DRAFT'
  | 'BOOKING_WAITING_APPROVAL'
  | 'BOOKING_APPROVED'
  | 'BOOKING_ORDERED'
  | 'ORDER_ISSUED'
  | 'TICKET_ISSUED'
  | 'TICKET_CLOSED_WITHOUT_CUT'
  | 'CUT_PARTLY'
  | 'CUT_WAITING_INVOICE'
  | 'INVOICED_PARTLY'
  | 'INVOICED'
  | 'CANCELLED';

export type DocStage = {
  code: DocStageCode;
  /** the document the bill has reached: 103, 104, 116 or 107; null for a draft */
  docType: number | null;
  /** tonnes on the fertilizer tickets of a 104, what is left on them, what was cut (116) and what was invoiced (107) */
  ticketQty?: number;
  ticketRemaining?: number;
  cutQty?: number;
  invoicedQty?: number;
  /** J or N once a 107 exists */
  invoiceBook?: string | null;
};

/** Read-only TruckScale evidence, resolved through WGHD.SPID → booking 103. */
export type SalesOrderWeighingLink = {
  linkStatus: 'LINKED' | 'AMBIGUOUS' | 'UNLINKED';
  bookingSoid: number | null;
  weighingCount: number;
  waitingCount: number;
  weighedInCount: number;
  weighedOutCount: number;
  vehicleStatus: 'NO_WEIGHING' | 'SINGLE_VEHICLE' | 'MULTIPLE_VEHICLES' | 'PLATE_MISSING';
  actualPlate: string | null;
  lastWeighing: {
    id: number; status: number; statusText: string; plate: string | null; moveBill: string | null;
    dateReg: string | null; dateIn: string | null; dateOut: string | null;
    weightNet: number | null; totalTon: number | null;
  } | null;
};

export type SalesOrderLine = {
  id?: number;
  /** client-side ordering used when composing a save payload */
  lineNo: number;
  /** server-assigned (wf.v_AllSalesOrderLines.LineNum); present on lines read back */
  lineNum?: number;
  goodId: string;
  goodCode: string;
  goodName: string;
  qtyTon: number;
  qtyBag: number;
  pricePerTon: number;
  netPricePerTon: number;
  rebatePricingMode?: 'POOL' | 'CASH' | null;
  snapshotRevision?: number | null;
  snapshotBasePrice?: number | null;
  snapshotSellingPrice?: number | null;
  snapshotInvoicePrice?: number | null;
  snapshotRebatePerTon?: number | null;
  lineAmount?: number;        // computed: qtyTon * pricePerTon
  rebatePerTon?: number;      // computed: pricePerTon - netPricePerTon
  rebateAmount?: number;      // computed: rebatePerTon * qtyTon
  isGiveaway: boolean;
  isFertilizerGiveaway?: boolean;
  goodGroupId?: number | null;
  unitName?: string | null;
  giveawayUnit?: 'ตัน' | 'ใบ' | 'ชิ้น' | string | null;
  giveawayApprovalStatus?: 'PENDING' | 'APPROVED' | 'REJECTED' | null;
  giveawayApprovedBy?: number | null;
  giveawayApprovedAt?: string | null;
  giveawayApprovalNote?: string | null;
  giveawayApprovedByName?: string | null;
  isControlTicketDrawn?: boolean;
  refControlTicketNo?: string;
  rebateBooked?: boolean;
  loadSequence?: number;
  masterQty?: number;
  childQty?: number;
  salesMasterQty?: number | null;
  salesChildQty?: number | null;
};

export type SaleOwnerSummary = {
  userId?: number | null;
  empId?: number | null;
  empCode?: string | null;
  displayName: string;
};

export type SalesOrder = {
  docuDate?:string|null;
  docuType?:number;
  awaitingAi?: boolean;
  aiNo?: string | null;
  deliveryNo?: string | null;
  deliverySoid?: number | null;
  reservedSoid?: number | null;
  hasBookingSnapshot?: boolean;
  snapshotRevision?: number | null;
  /** set by the bill list; null when the stage could not be read */
  docStage?: DocStage | null;
  /** WGHD evidence; populated for native 103/104 rows on the Sales Portal list. */
  weighingLink?: SalesOrderWeighingLink | null;
  id?: string | number;
  wfRef?: string;
  soPrefix: SOPrefix;
  custId: string;
  custCode?: string | null;
  custName: string;
  creditDays?: number;
  tripId?: number;
  tripCode?: string;
  truckPlate?: string;
  controlTicketNo?: string;
  deliveryDate?: string;
  requestedAt?: string;
  isOwnTruck?: boolean;
  noTruckRequired?: boolean | number;
  isControlTicket?: boolean;
  isPromoZeroControlTicket?: boolean;
  pSling?: boolean;
  splitSpecified?: boolean;
  truckTypeId?: string | null;
  truckTypeName?: string | null;
  truckMaxWeightMain?: number | null;
  truckMaxWeightTrailer?: number | null;
  isTrailerTruck?: boolean;
  truckTypeVerifiedByWarehouse?: boolean;
  loadPlanStatus?: string | null;
  warehouseAckAt?: string | null;
  remark?: string;
  status: SOStatus;
  salesUserId?: number | null;
  salesName?: string | null;
  salesEmpCode?: string | null;
  customerPrimaryEmpId?: number | null;
  customerPrimarySalesUserId?: number | null;
  customerPrimarySalesName?: string | null;
  resolvedEmpId?: number | null;
  empIdSource?: string | null;
  enteredByUserId?: number | null;
  createdByUserId?: number | null;
  createdBy?: number | null;
  createdByName?: string | null;
  createdByActorUserId?: number | null;
  createdByActorName?: string | null;
  updatedByUserId?: number | null;
  updatedBy?: number | null;
  updatedByName?: string | null;
  updatedByActorUserId?: number | null;
  updatedByActorName?: string | null;
  updatedAt?: string | null;
  rebateDiscountAmt?: number;
  importFilePath?: string;
  importedDocuNo?: string;
  importedAt?: string;
  createdAt?: string;
  lines: SalesOrderLine[];
  auditLogs?: AuditLog[];
  needsApproval?: boolean;
  requiresPriceApproval?: boolean;
  priceApprovalStatus?: string;
  linkedQuoteId?: number | null;
  linkedQuoteNo?: string | null;
  linkedQuoteStatus?: QuoteStatus | null;
  linkedQuoteRemark?: string | null;
  linkedQuoteValidUntil?: string | null;
  quotationLockReason?: string | null;
  weighOutWeight?: number;
  weighOutAt?: string | null;
  wghdStatus?: number | null;
  wghdStatusText?: string | null;
  wghdMoveBill?: string | null;
  wghdLastAt?: string | null;
  isLoaded?: boolean;
  statusTimeline?: StatusTimelineItem[];
  /**
   * WINSpeed posting info consumed by SODetailsPanel. GET /so/:id does not
   * populate these yet, so the "WINSpeed Posted" badge stays hidden until it does.
   */
  winspeedInvoices?: WinspeedInvoiceRef[];
  isWinspeedPosted?: boolean;
  pickupDueDate?: string | null;
  pickupDueType?: 'EXPLICIT' | 'DEFAULT' | 'UNKNOWN' | null;
  confirmedAt?: string | null;
  pickupPolicySnapshotId?: number | null;
  pickupEvaluation?: {
    in?: { status: 'EARLY' | 'ON_TIME' | 'LATE' | 'UNKNOWN'; deltaDays: number | null; actualDate?: string | null; dueDate?: string | null; provenance?: string };
    out?: { status: 'EARLY' | 'ON_TIME' | 'LATE' | 'UNKNOWN'; deltaDays: number | null; actualDate?: string | null; dueDate?: string | null; provenance?: string };
  } | null;
};

export type WinspeedInvoiceRef = {
  docuNo?: string;
  soInvID?: number | string;
  docuDate?: string;
  postID?: number | string;
};

export type StatusTimelineItem = {
  status: SOStatus;
  label: string;
  at?: string | null;
  source?: string | null;
};

export type AuditLog = {
  id: number;
  action: string;
  fromStatus?: SOStatus;
  toStatus?: SOStatus;
  note?: string;
  displayName: string;
  createdAt: string;
};

// ── Rebate ────────────────────────────────────────────────────
export type RebatePool = {
  Id: number;
  SalesUserId: number;
  SalesName?: string;
  PeriodYear: number;
  PeriodMonth: number;
  AccruedAmt: number;
  ClaimedAmt: number;
  AllocatedAmt: number;
  UsedAmt?: number;
  AvailableAmt?: number;
};

export type RebateLedger = {
  Id: number;
  PoolId: number;
  SoId: string | number;
  CustId: string;
  GoodCode: string;
  QtyTon: number;
  PricePerTon: number;
  NetPricePerTon: number;
  RebatePerTon: number;
  RebateAmount: number;
  RemainingAmt: number;
  Status: 'PENDING' | 'CLAIMED' | 'REVERSED';
  CreatedAt: string;
};

export type RebateClaim = {
  Id: number;
  PoolId: number;
  SalesName?: string;
  CustId?: string;
  /** attached by GET /rebate/claims/:id via an EMCust lookup; absent on the list endpoint */
  CustName?: string;
  ClaimAmt: number;
  RemainingAmt: number;
  CustomerRatio?: number;
  CompanyRatio?: number;
  CustomerAmount?: number;
  RetainedAmount?: number;
  IsSelfClaim?: boolean;
  PolicyVersionId?: number | null;
  Status: 'PENDING' | 'APPROVED' | 'TIER2_PENDING' | 'TIER3_PENDING' | 'TIER4_PENDING' | 'REJECTED';
  CnDocuNo?: string;
  Note?: string;
  /** wf.RebateClaim.PeriodYear / PeriodMonth — nullable since migration 079 */
  PeriodYear?: number | null;
  PeriodMonth?: number | null;
  CreatedAt: string;
};

export type RebatePlan = {
  PlanId: number;
  PlanNo: string;
  Title?: string | null;
  RefDoc?: string | null;
  GoodCodePattern?: string | null;
  Region: string;
  ReturnType: 'REBATE' | 'PRICEDIFF';
  NetPrice?: number | null;
  ValidFrom?: string | null;
  ValidTo?: string | null;
  AllocatedAmount: number;
  Priority: number;
  Status: 'DRAFT' | 'ACTIVE' | 'CLOSED' | string;
  Note?: string | null;
  PlanCategory?: string | null;
  Objective?: string | null;
  DetailsJson?: string | null;
  CreatedByName?: string | null;
  CreatedAt: string;
  LedgerCount?: number;
  AccruedAmt?: number;
};

export type RebateSummary = {
  SalesName: string;
  TotalAccrued: number;
  TotalClaimed: number;
  TotalAvailable: number;
  TotalAllocated: number;
};

/** dbo.WFCoupon — Winspeed loyalty coupon (แลกสินค้าฟรี คนละระบบกับรีเบทเงิน) */
export type CouponRow = {
  CouponID: number;
  CouponNo: string;
  SONo: string;
  DocuDate: string;
  CustID: string;
  CustName: string;
  EmpID: string;
  EmpName: string;
  GoodID: number;
  GoodName: string;
  GoodQty: number;
  RemaQty: number;
  RedeemedQty: number;
  expiryDate?: string;
  daysLeft?: number;
  isExpired?: boolean;
  isExpiringSoon?: boolean;
  beneficiaries?: Array<{
    id: number;
    beneficiaryCustId: string;
    beneficiaryCustCode?: string;
    beneficiaryCustName: string;
  }>;
};

export type CouponWorklistRow = {
  couponId: number;
  couponNo: string;
  goodName: string;
  goodCode?: string;
  remaQty: number;
  goodQty: number;
  redeemedQty: number;
  docuDate: string;
  custId: string;
  custName: string;
  custCode?: string;
  ownerCustCode?: string;
  expiryDate: string;
  daysLeft: number;
  isExpired: boolean;
  isExpiringSoon: boolean;
  beneficiaries?: Array<{
    id: number;
    beneficiaryCustId: string;
    beneficiaryCustCode?: string;
    beneficiaryCustName: string;
  }>;
};

export type CouponCustomer = {
  CustID: string;
  CustName: string;
  EmpID: string;
  EmpName: string;
  CouponCount: number;
  OutstandingTon: number;
  OldestDate: string;
};

// ── Accounting: ออกของวันนี้ (dbo.SOHD) ──────────────────────
export type ShippedRow = {
  Id: number;
  SOID?: number;
  WfRef: string;
  CustCode?: string;
  CustName: string;
  DocuDate: string;
  DocuStatus: string;
  TotalTon: number;
  LineCount: number;
  TruckPlate: string;
  // Trip info
  TripId?: number | null;
  TripCode?: string | null;
  DriverName?: string | null;
  TripPlate?: string | null;
  TripDate?: string | null;
  TripStatus?: string | null;
  // Scale / WGHD info
  MoveBill?: string | null;
  WeightIn?: number | null;
  WeightOut?: number | null;
  WeightNet?: number | null;
  ScaleStatus?: string | null;
  ScaleDateOut?: string | null;
  // Downstream documents
  Delivery104No?: string | null;
  Delivery104Date?: string | null;
  Finance202No?: string | null;
  PaymentStatus?: 'Y' | 'P' | 'N' | 'NONE' | 'C' | string;
  FinanceNetAmnt?: number | null;
  FinanceRemaAmnt?: number | null;
  Slip116No?: string | null;
  Slip116Date?: string | null;
  Invoice107No?: string | null;
  Invoice107Date?: string | null;
  PostGL?: string | null;
  InvoiceNetAmnt?: number | null;
  // Salesperson
  SalesEmpCode?: string | null;
  SalesEmpName?: string | null;
  SalesUserName?: string | null;
};

export type AccountingBillDetail = {
  header: {
    SOID: number;
    BookingNo: string;
    BookingDate: string;
    DocuStatus: string;
    PaymentStatus?: 'Y' | 'P' | 'N' | 'NONE' | 'C' | string;
    FinanceRemaAmnt?: number | null;
    CustID: string | number;
    CustCode?: string;
    CustName: string;
    TruckPlate: string;
    ContactName?: string;
    Remark?: string;
    SalesEmpCode?: string;
    SalesEmpName?: string;
    SalesUserName?: string;
    TripId?: number;
    TripCode?: string;
    TripPlate?: string;
    DriverName?: string;
    TripRemark?: string;
    TripDate?: string;
    TripStatus?: string;
  };
  items: Array<{
    ListNo: number;
    GoodID: number | string;
    GoodCode: string;
    GoodName: string;
    BagQty: number;
    TonQty: number;
    PricePerTon: number;
    Amount: number;
    NetAmnt: number;
  }>;
  giveaways: Array<{
    Id: number;
    GoodId?: string;
    GoodCode?: string;
    GoodName?: string;
    Brand?: string;
    Qty: number;
    Unit?: string;
  }>;
  scale: {
    Id: number;
    MoveBill: string;
    ScaleNo?: string;
    TruckPlate: string;
    WeightIn: number;
    WeightOut: number;
    WeightNet: number;
    Status: string;
    DateIn?: string;
    TimeIn?: string;
    DateOut?: string;
    TimeOut?: string;
    FullDateOut?: string;
  } | null;
  trace: {
    DocAI?: string;
    Doc104?: string;
    Tickets?: string;
    Doc202?: string;
    Doc116?: string;
    Doc107?: string;
  };
  audit: Array<{
    Id: number;
    Action: string;
    Detail: string;
    ActorName?: string;
    CreatedAt: string;
  }>;
};

// ── CN Rebate (dbo — single source of truth) ─────────────────
export type CnRebateSummary = {
  EmpID: string;
  SalesName: string;
  CNCount: number;
  CustCount: number;
  TotalRebate: number;
  FirstCN: string;
  LastCN: string;
};

export type CnRebateRow = {
  SOInvID: number;
  CNDocuNo: string;
  CNDate: string;
  CustID: string;
  CustName: string;
  EmpID: string;
  SalesName: string;
  OrigInvNo: string;
  OrigInvDate: string;
  CNAmt: number;
  RemaAmnt: number;
  DocuStatus: string;
  Reason: string;
};

export type CnRebateDetail = {
  ListNo: number;
  GoodName: string;
  QtyTon: number;
  RebatePerTon: number;
  RebateAmt: number;
  OrigPrice: number | null;
};

export type VoucherSummary = {
  EmpID: string;
  EmpName: string;
  CustCount: number;
  CouponCount: number;
  OutstandingTon: number;
};

// ── Giveaway (qty model จาก xls: ภาค × ตรา × รายการ) ──────────
export type GiveawayItem = {
  Id: number;
  GoodID?: string;
  GoodCode?: string;
  GoodName?: string;
  Brand: string;       // รถเกษตร / ปุ๋ยเทพ / ส่วนกลาง
  ItemName: string;    // "16-8-8" / "เสื้อยืดแขนยาว" / "แบนเนอร์ รถเกษตร"
  ItemType: 'BAG' | 'SHIRT' | 'BANNER' | 'OTHER';
  StockQty?: number;
  RemaQty?: number;
  BagPerTon?: number;
  WeightKgPerBag?: number;
  ImageUrl?: string | null;
  Unit?: string;
  Inactive?: 'A' | 'I';
};

export type GiveawayRegion = {
  Region: string;
  RegionCode?: string | null;
  RegionLabel?: string | null;
  SalesUserId?: number | null;
  DisplayName?: string | null;
  EmpCode: string | null;
  EmpId: string | null;
  EmpName: string | null;
  PositionCode?: string | null;
  PositionName?: string | null;
  OrgUnit?: string | null;
  TotalBudget: number;
  TotalWithdrawn: number;
  TotalRemaining: number;
  ItemCount: number;
  OverCount: number;
  OverQty: number;
  HasQuota?: boolean;
};

export type GiveawayBudgetLine = {
  Id: number;
  EditToken: string;
  Region: string;
  RegionCode?: string | null;
  SalesUserId?: number | null;
  SalesUserName?: string | null;
  SalesPositionCode?: string | null;
  SalesPositionName?: string | null;
  PeriodYear: number;
  Brand: string;
  ItemName: string;
  GoodId?: string | null;
  GoodCode?: string | null;
  GoodName?: string | null;
  BudgetQty: number;
  WithdrawnQty: number;
  RemainingQty: number;
  WarehouseStockQty?: number | null;
  CentralNetStock?: number | null;
  UnmatchedAppQty?: number | null;
  OpenDraftQty?: number | null;
  OwnOpenDraftQty?: number | null;
  QuarantinedQty?: number | null;
  NetAvailable?: number | null;
  EmpId: string | null;
  EmpCode: string | null;
};

export type GiveawayWithdrawal = {
  Id: number;
  SalesUserId?: number | null;
  Region: string;
  PeriodYear: number;
  IssueMonth: number | null;
  IssueDate?: string | null;
  Brand: string;
  ItemName: string;
  GoodId?: string | null;
  GoodCode?: string | null;
  GoodName?: string | null;
  Qty: number;
  CustId: string | null;
  Note: string | null;
  Source: 'IMPORT' | 'APP' | 'WINSPEED_IC' | 'APP_NATIVE_IC';
  WinSpeedDocuId?: number | null;
  WinSpeedDocuNo?: string | null;
  WinSpeedDocuType?: number | null;
  WinSpeedListNo?: number | null;
  ReconciledStatus?: 'UNMATCHED' | 'SETTLED' | 'MATCHED_APP' | 'CANCELLED_IN_WS' | string | null;
  MatchedWithdrawalId?: number | null;
  QuarantinedQty?: number | null;
  EffectiveDeductedQty?: number | null;
  QuarantineStatus?: 'PENDING' | 'RESOLVED' | 'SOURCE_CANCELLED' | string | null;
  CreatedAt: string;
};

export type GiveawayIcQuarantineItem = {
  Id: number;
  WinSpeedDocuId?: number | null;
  WinSpeedDocuNo?: string | null;
  WinSpeedDocuType?: number | null;
  WinSpeedListNo?: number | null;
  IssueDate?: string | null;
  PeriodYear: number;
  SalesUserId?: number | null;
  EmpCode?: string | null;
  EmpName?: string | null;
  DisplayName?: string | null;
  Region?: string | null;
  GoodId?: string | null;
  GoodCode?: string | null;
  GoodName?: string | null;
  Brand?: string | null;
  ItemName?: string | null;
  Qty: number;
  QuarantinedQty: number;
  EffectiveDeductedQty?: number | null;
  QuarantineStatus: 'PENDING' | 'SOURCE_CANCELLED' | 'CLEARED' | 'RESOLVED' | string;
  QuarantineIncidentId?: number | null;
  IncidentStatus?: string | null;
  IncidentResolutionCode?: string | null;
  ReconciledStatus?: string | null;
  CurrentRemainingQty?: number | null;
  QuarantineResolvedAt?: string | null;
  QuarantineResolvedBy?: string | number | null;
  QuarantineResolutionNote?: string | null;
};

export type GiveawayIcQuarantineSummary = {
  pendingCount: number;
  pendingQty: number;
  sourceCancelledCount: number;
  clearedCount?: number;
};

export type GiveawayIcQuarantineResponse = {
  items: GiveawayIcQuarantineItem[];
  summary: GiveawayIcQuarantineSummary;
};

export type GiveawayHandoutPendingRow = {
  WithdrawalId: number;
  SourceKind: 'STANDALONE' | 'SO_LINKED';
  SoId?: number | null;
  WfRef?: string | null;
  DocuNo?: string | null;
  IssueDate?: string | null;
  PeriodYear: number;
  QuotaOwnerUserId: number;
  QuotaOwnerEmpCode?: string | null;
  QuotaOwnerName?: string | null;
  Region?: string | null;
  GoodId: string;
  GoodCode?: string | null;
  GoodName?: string | null;
  Brand?: string | null;
  ItemName?: string | null;
  Qty: number;
  Note?: string | null;
  CentralNetStock?: number | null;
  PersonalRemainingQty?: number | null;
};

export type GiveawayHandoutReceiptLine = {
  ListNo: number;
  GoodId: string;
  GoodCode?: string | null;
  GoodName?: string | null;
  Qty: number;
  UnitName?: string | null;
};

export type GiveawayHandoutReceiptRow = {
  ReceiptId: number;
  DocuId: number;
  DocuNo: string;
  DocuDate: string;
  SourceKind: 'STANDALONE' | 'SO_LINKED';
  SoId?: number | null;
  WfRef?: string | null;
  QuotaOwnerUserId: number;
  QuotaOwnerEmpCode?: string | null;
  QuotaOwnerName?: string | null;
  IssuerEmpCode?: string | null;
  IssuerName?: string | null;
  Status: 'ISSUED' | 'VOIDED' | string;
  Remark?: string | null;
  CreatedAtUtc?: string | null;
  VoidedAtUtc?: string | null;
  VoidReason?: string | null;
  Lines: GiveawayHandoutReceiptLine[];
};

export type GiveawayHandoutQueueResponse = {
  featureEnabled: boolean;
  canIssueNative703: boolean;
  isNativeTarget: boolean;
  pending: GiveawayHandoutPendingRow[];
  issued: GiveawayHandoutReceiptRow[];
  voided: GiveawayHandoutReceiptRow[];
  summary: {
    pendingCount: number;
    issuedCount: number;
    voidedCount: number;
  };
};

export type NativeGiveaway703IssuePayload = {
  requestId: string;
  sourceKind: 'STANDALONE' | 'SO_LINKED';
  pairedAppWithdrawalId?: number;
  soId?: number;
  quotaOwnerUserId?: number;
  lines?: Array<{ goodId: string | number; qty: number }>;
  remark?: string;
  docuDate?: string;
};

export type NativeGiveaway703IssueResponse = {
  ok: boolean;
  replayed?: boolean;
  receiptId: number;
  docuId: number;
  docuNo: string;
  docuDate: string;
  status: 'ISSUED' | string;
  lines: Array<{ listNo?: number; goodId?: string; goodCode?: string; goodName?: string; qty: number; unitName?: string }>;
};

export type NativeGiveaway703PrintData = {
  docuId: number;
  docuNo: string;
  docuDate: string;
  sourceKind: 'STANDALONE' | 'SO_LINKED' | string;
  wfRef?: string | null;
  status: 'ISSUED' | 'VOIDED' | string;
  remark?: string | null;
  owner: { empCode?: string | null; name?: string | null; region?: string | null };
  issuer: { empCode?: string | null; name?: string | null };
  lines: Array<{ listNo: number; goodCode?: string | null; goodName?: string | null; qty: number; unitName?: string | null }>;
  company: { name?: string | null; taxId?: string | null };
  isoStamp?: string | null;
  voidInfo?: { at?: string | null; by?: string | null; reason?: string | null } | null;
};

export type GiveawayIcSyncResult = {
  ok: boolean;
  skipped?: boolean;
  reason?: string;
  inserted: number;
  updated: number;
  settledApp: number;
  cancelled: number;
  skippedRows: number;
  totalScanned: number;
  cutoffDate?: string;
  calendarCutoffDate?: string;
  syncedAt: string;
};

export type GiveawayStockReconcileRow = {
  GoodId: string;
  GoodCode: string;
  GoodName: string;
  Unit: string;
  WarehouseStockQty: number;
  CentralNetStock?: number | null;
  UnmatchedAppQty?: number | null;
  OpenDraftQty?: number | null;
  OrphanIcQty?: number | null;
  TotalBudgetQty: number;
  TotalWithdrawnQty: number;
  TotalRemainingQuota: number;
  WinSpeed703WithdrawnQty: number;
  StockVsQuotaDiff: number;
};

export type GiveawayOrphanIcWithdrawal = {
  GoodId: string;
  GoodCode: string;
  GoodName: string;
  SalesUserId?: number | null;
  EmpCode?: string | null;
  Region?: string | null;
  Qty: number;
  DocuNos?: string | string[] | null;
  Count: number;
};

export type GiveawayStockReconcileResponse = {
  periodYear: number;
  cutoffDate: string;
  calendarCutoffDate: string;
  syncEnabled: boolean;
  lastSyncedAt: string | null;
  rows: GiveawayStockReconcileRow[];
  orphanIcWithdrawals?: GiveawayOrphanIcWithdrawal[];
  quarantineSummary?: GiveawayIcQuarantineSummary;
};

export type GiveawayOrgRoster = {
  regions: { RegionCode: string; RegionName: string; Description?: string | null; IsActive?: boolean }[];
  staff: {
    UserId: number;
    Username: string;
    DisplayName: string;
    Role: string;
    EmpId: string | null;
    EmpCode: string | null;
    EmpName: string | null;
    PositionCode: string | null;
    PositionName: string | null;
    OrgUnit: string | null;
    RegionCode: string | null;
    RegionName: string;
  }[];
};

// ── New Rebate Pool & FIFO Fertilizer Ticket Conversion ──────────
export type RebatePricingMode =
  | 'CASH_DISCOUNT'
  | 'STANDARD_LIST'
  | 'REBATE_WITHIN_LIMIT'
  | 'REBATE_OVER_LIMIT'
  | 'MARKUP_STANDARD'
  | 'MARKUP_EXTRA_PROFIT'
  | 'CASE_A_CASH_DISCOUNT'
  | 'CASE_B_TIER1_AUTO'
  | 'CASE_B_TIER2_APPROVAL'
  | 'CASE_C_AT_BASE'
  | 'CASE_C_MARKUP_REWARD';

export type RebatePoolApprovalStatus =
  | 'NOT_REQUIRED'
  | 'PENDING_MANAGER_APPROVAL'
  | 'APPROVED'
  | 'REJECTED';

export type RebatePoolLedgerStatus =
  | 'ACTIVE'
  | 'PARTIALLY_CONVERTED'
  | 'CONVERTED'
  | 'READY_FOR_CONVERSION'
  | 'CANCELLED';

export type RebateCalculationResult = {
  basePrice: number;
  sellingPrice: number;
  qtyTons: number;
  isCashDiscount: boolean;
  invoiceUnitPrice: number;
  rebatePerTon: number;
  totalRebateEarned: number;
  companyExtraProfitPerTon: number;
  totalCompanyExtraProfit: number;
  requiresManagerApproval: boolean;
  excessApprovalAmount: number;
  totalExcessApprovalAmount: number;
  approvalStatus: RebatePoolApprovalStatus;
  pricingMode: RebatePricingMode;
};

export type RebatePoolLedgerEntry = {
  id: number;
  soId: number | null;
  soLineId: number | null;
  docNo: string | null;
  custId: number;
  custCode: string | null;
  custName: string | null;
  goodId: number | null;
  goodCode: string | null;
  goodName: string | null;
  qtyTons: number;
  basePrice: number;
  sellingPrice: number;
  invoiceUnitPrice: number;
  isCashDiscount: boolean;
  pricingMode: RebatePricingMode;
  rebatePerTon: number;
  totalRebateEarned: number;
  companyExtraProfitPerTon: number;
  totalCompanyExtraProfit: number;
  remainingAmount: number;
  requiresManagerApproval: boolean;
  excessApprovalAmount: number;
  approvalStatus: RebatePoolApprovalStatus;
  approvedByUserId: number | null;
  approvedByName: string | null;
  approvedAt: string | null;
  approvalNote: string | null;
  earnedDate: string;
  cycleExpiryDate: string;
  status: RebatePoolLedgerStatus;
  createdByUserId: number | null;
  createdAt: string;
  updatedAt: string;
};

export type RebateCustomerQueue = {
  custId: number;
  asOfDate: string;
  maturedBalance: number;
  activeUnmaturedBalance: number;
  totalFifoEligibleBalance: number;
  pendingApprovalBalance: number | null;
  withoutPlanCount: number;
  openingEligibleBalance: number;
  openingEligibleCount: number;
  detailLimit: number;
  eligibleLedgers: { id: string; docNo: string | null; earnedDate: string | null;
    cycleExpiryDate: string | null; remainingAmount: number }[];
};

export type Oct31StandingPriceItem = {
  id: number;
  standingYear: number;
  goodId: number;
  goodCode: string | null;
  goodName: string | null;
  basePrice: number;
  standingDate: string;
  sourceType: string;
  capturedByUserId: number | null;
  capturedAt: string;
  note: string | null;
};

export type RebateConversionAlertItem = {
  Id: number | string;
  AlertYear: number;
  CustId: number;
  CustCode: string | null;
  CustName: string | null;
  MaturedBalance: number;
  LedgerCount: number;
};

export type RebateConversionRecord = {
  id: number;
  conversionNo: string;
  custId: number;
  custCode: string | null;
  custName: string | null;
  goodId: number;
  goodCode: string | null;
  goodName: string | null;
  standingYear: number;
  standingPricePerTon: number;
  convertedTons: number;
  convertedValueBaht: number;
  executionMode: string;
  allocations: { ledgerId: number | null; sourceSOID?: number; sourceListNo?: number; qtyTon?: number;
    docNo: string | null; earnedDate: string | null; deductedAmount: number; remainingAfter: number | null }[];
  note: string | null;
  convertedByUserId: number | null;
  convertedByRole: string | null;
  convertedAt: string;
};

// ── Quotation (ใบเสนอราคา) ────────────────────────────────────
export type QuoteStatus = 'DRAFT' | 'SENT' | 'ACCEPTED' | 'CONVERTED' | 'EXPIRED' | 'CANCELLED';

export type QuotationLine = {
  Id?: number;
  LineNum?: number;
  GoodId: string;
  GoodCode: string;
  GoodName: string;
  GoodGroupID?: number | null;
  GoodGroupName?: string | null;
  IsMaePui?: boolean;
  QtyTon: number;
  PricePerTon: number;
  NetPricePerTon: number;
  LineAmount?: number;
  IsGiveaway?: boolean;
  // เติมจาก SO ต้นทางใน GET /quotation/:id (มีเมื่อสร้างจาก SO)
  MasterQty?: number;
  ChildQty?: number;
  LoadSequence?: number;
};

export type Quotation = {
  Id: number;
  IsNativeOnly?: boolean;
  HasMaePui?: boolean;
  MaePuiMaxValidDays?: number;
  QuoteNo: string;
  CustId: string;
  CustName: string;
  SoPrefix?: 'I' | 'K' | null;
  CustTypeID?: number | string | null;
  CustTypeCode?: string | null;
  CustTypeName?: string | null;
  DefaultBillPrefix?: 'I' | 'K' | null;
  ValidUntil?: string;
  Status: QuoteStatus;
  SalesUserId?: number | null;
  SalesName?: string | null;
  CustomerPrimaryEmpId?: number | null;
  CustomerPrimarySalesUserId?: number | null;
  CustomerPrimarySalesName?: string | null;
  ResolvedEmpId?: number | null;
  EmpIdSource?: string | null;
  EnteredByUserId?: number | null;
  EnteredActorUserId?: number | null;
  CreatedByName?: string | null;
  CreatedByActorName?: string | null;
  UpdatedBy?: number | null;
  UpdatedActorUserId?: number | null;
  UpdatedByName?: string | null;
  UpdatedByActorName?: string | null;
  UpdatedAt?: string | null;
  ConvertedSoId?: number;
  ConvertedWfRef?: string | null;
  WinspeedQuoteSOID?: number | null;
  WinspeedQuoteNo?: string | null;
  WinspeedQuoteSyncedAt?: string | null;
  WinspeedConfirmSOID?: number | null;
  WinspeedConfirmNo?: string | null;
  WinspeedConfirmSyncedAt?: string | null;
  WinspeedEstimateID?: number | null;
  WinspeedEstimateNo?: string | null;
  WinspeedEstimateSyncedAt?: string | null;
  Remark?: string;
  CreatedAt: string;
  // เติมจาก SO ต้นทางใน GET /quotation/:id (มีเมื่อสร้างจาก SO)
  TruckPlate?: string;
  TranspId?: number;
  CreditDays?: number;
  IsOwnTruck?: boolean;
  NoTruckRequired?: boolean;
  PSling?: boolean;
  DeliveryDate?: string;
  TruckRemark?: string;
  BillRemark?: string;
  lines?: QuotationLine[];
  LineCount?: number;
  TotalTon?: number;
  TotalAmount?: number;
  SourceSoCount?: number;
  sourceSos?: Array<{
    SoId: number;
    SourceWfRef?: string;
    Status?: SOStatus;
    CustId?: string;
    CustName?: string;
    TruckPlate?: string;
  }>;
};

// ── Paper Trail (Kanban) ──────────────────────────────────────
export type PaperCard = {
  docuDate?:string|null;
  deliveryNo?: string | null;
  id: string | number;
  bookingSoid?: number | null;
  approved104EditAction?: 'EDIT' | 'CANCEL' | string | null;
  docStage?: DocStage | null;
  wfRef: string;
  custId?: string;
  custCode?: string | null;
  custName: string;
  status: SOStatus;
  truckPlate?: string;
  controlTicketNo?: string;
  importedDocuNo?: string;
  createdAt: string;
  deliveryDate?: string;
  tripPickupDueDate?: string | null;
  tripCode?: string | null;
  salesName?: string;
  docuType?: number;
  totalQtyTon?: number;
  drawnQtyTon?: number;
  qtyTon: number;
  lineCnt: number;
  daysOpen: number;
  copyCnt?: number;
  lostCnt?: number;
  verifiedAt?: string | null;
  tripId?: number | null;
  soPrefix?: string;
  noTruckRequired?: boolean | number;
  ticketExpiryDate?: string | null;
  ticketDaysLeft?: number | null;
  couponNo?: string | null;
  beneficiaryCustName?: string | null;
  ownerCustCode?: string | null;
  pSling?: boolean;
  loadInOrder?: boolean;
  truckPlateSource?: 'BILL' | 'TRIP' | 'BOOKING_103' | 'WGHD' | null;
  wghdStatus?: number | null;
  wghdStatusText?: string | null;
  wghdMoveBill?: string | null;
  wghdLastAt?: string | null;
  updatedAt?: string | null;
  tripUpdatedAt?: string | null;
  statusUpdatedAt?: string | null;
  isOnHold?: boolean;
  holdReason?: string | null;
  holdRequestedAt?: string | null;
  holdRequestedBy?: string | null;
  holdRequestType?: string | null;
  holdCount?: number;
};

export type PaperBoard = {
  stages: SOStatus[];
  board: Record<string, PaperCard[]>;
  paperCopyQrTrackingEnabled?: boolean;
};

// ── Paper Trail v2 — เอกสาร 4 สี + QR + scan ──────────────────
export type PaperCopyStatus = 'PRINTED' | 'IN_TRANSIT' | 'SIGNED' | 'FILED' | 'LOST';
export type PaperCopy = {
  Id: number;
  SoId: string;
  WfRef: string;
  DocType: string;
  CopyColor: string;
  CopyLabel: string;
  QrNonce: string;
  Status: PaperCopyStatus;
  HolderUserId: number | null;
  HolderName?: string | null;
  PrintedAt: string;
  UpdatedAt: string;
  DaysStuck?: number;
};
export type PaperDocLine = {
  LineNum: number;
  GoodCode: string;
  GoodName: string;
  QtyTon: number;
  QtyBag: number;
  PricePerTon: number;
  NetPricePerTon: number;
  IsGiveaway: boolean;
  LoadSequence: number | null;
  MasterQty?: number | null;
  ChildQty?: number | null;
};
export type PaperDocument = {
  Id: string;
  WfRef: string;
  CustId: string;
  CustName: string;
  CustDocName?: string | null;
  TruckPlate?: string;
  TruckTypeId?: string | null;
  TruckTypeName?: string | null;
  MaxWeightMain?: number | null;
  MaxWeightTrailer?: number | null;
  IsTrailerTruck?: boolean;
  SplitSpecified?: boolean;
  WarehouseConfirmed?: boolean;
  ControlTicketNo?: string;
  Status: string;
  DeliveryDate?: string;
  CreatedAt: string;
  SalesName?: string;
  lines: PaperDocLine[];
};
export type PrintedCopy = { color: string; label: string; qrNonce: string };
export type PaperScanRow = {
  Id: number; Action: string; FromStatus: string; ToStatus: string;
  ScannerName?: string; Location?: string; Note?: string; ScannedAt: string;
};

// ── Trucks ────────────────────────────────────────────────────
export type TruckType = {
  Id: string;
  Name: string;
  MaxWeightMain: number;
  MaxWeightTrailer?: number | null;
  IsActive?: boolean;
};

export type TruckStats = {
  truckPlate: string;
  custName: string;
  count: number;
  lastVisit: string;
  truckTypeId?: string | null;
  truckTypeName?: string | null;
  maxWeightTotal?: number | null;
};

export type TruckPlateProfile = {
  plateKey: string;
  truckPlate: string;
  truckTypeId: string;
  truckTypeName: string | null;
  maxWeightMain: number;
  maxWeightTrailer: number;
  maxWeightTotal: number;
  updatedAt?: string | null;
};

export type TruckHistoryItem = {
  date: string;
  so: string;
  soId: string | number;
  qtyTon: number;
};

// ── Dashboard ─────────────────────────────────────────────────
export type AgingRow = {
  docStage?: DocStage | null;
  CustName: string;
  GoodCode: string;
  GoodName?: string;
  QtyTon: number;
  DaysOpen: number;
  Status: SOStatus;
  WfRef: string;
  SoId: string | number;
  CreatedAt?: string;
  PickupDueDate?: string | null;
  TruckPlate?: string;
};

// ── TruckScale (MySQL — FR-024/025/026) ───────────────────────
export type TruckScaleWeigh = {
  Sequence: string;
  Movebill: string;
  Plate: string;
  CustName: string;
  WeightIn: number;
  WeightOut: number;
  WeightNet: number;
  DateIn: string;
  TimeIn?: string;
  DateOut: string;
  TimeOut?: string;
  WeighType: string;
  ScaleNo: number;
  OneNum: number;
  Sid: number;
};
export type TruckScaleProduct = { GoodName: string; Brand?: string; WantWeightTon: number; Bag?: number; Destination?: string; RecvType?: string };
export type TruckScaleDetail = TruckScaleWeigh & { products: TruckScaleProduct[] };

// ── Control Ticket (ชุดตั๋วคุม — FR-021) ───────────────────────
export type ControlTicket = {
  SOID: string | number;
  DocuNo: string;
  AppvDocuNo?: string;
  DisplayDocuNo: string;
  BookingDocuNo?: string;
  DeliveryDocuNo?: string;
  DocuDate: string;
  CustID: string;
  CustName: string;
  TruckPlate?: string;
  AppvFlag?: string;
  AppvDate?: string;
  DocuStatus?: string;
  TotalQtyTon: number;
  DrawnQtyTon: number;
  CouponID?: number;
  CouponNo?: string;
  GoodID?: number;
  GoodCode?: string;
  GoodName?: string;
  GoodPrice?: number;
  GoodUnitName?: string;
  IssuedQtyTon?: number;
  NativeRemainingQtyTon?: number;
  ReservedQtyTon?: number;
  AvailableQtyTon?: number;
  BalanceState?: 'POSITIVE' | 'RESERVED_FULL' | 'ZERO' | 'NEGATIVE' | 'UNKNOWN';
  Lifecycle?: 'DRAFT' | 'PENDING_APPROVAL' | 'APPROVED_NOT_ISSUED' | 'ISSUED' | 'CANCELLED' | 'UNKNOWN';
  ExpiryState?: 'VALID' | 'EXPIRING' | 'EXPIRED' | 'UNKNOWN';
  Eligibility?: 'ELIGIBLE' | 'WARNING' | 'BLOCKED' | 'UNKNOWN';
  Reasons?: string[];
  expiryDate?: string | null;
  expiryStatus?: string;
  daysRemaining?: number | null;
  strictMode?: boolean;
  strictOverride?: boolean;
  isBlocked?: boolean;
  isSpendable?: boolean;
  entityType?: 'COUPON' | 'BOOKING' | 'DRAFT' | string;
  exactId?: number;
  entityKey?: string;
  warning?: string | null;
  error?: string | null;
  customerCandidate?: any;
};
export type ControlTicketDraw = {
  SOID: string | number;
  DocuNo: string;
  DocuDate: string;
  CustName: string;
  TruckPlate?: string;
  DrawnQtyTon: number;
  LineCnt: number;
};

// ── Weigh Ticket (FR — gross/tare/net) ────────────────────────
export type WeighTicket = {
  Id: number;
  SoId: string;
  WfRef?: string | null;
  TruckPlate?: string | null;
  GrossKg?: number | null;
  TareKg?: number | null;
  NetKg?: number | null;
  ScaleNo?: number | null;
  WeighInAt?: string | null;
  WeighOutAt?: string | null;
  Status: 'WEIGH_IN' | 'WEIGH_OUT' | 'DONE';
  Movebill?: string | null;
  CreatedAt: string;
};

// ── Unlock Request (FR-006/007) ───────────────────────────────
export type UnlockReq = {
  Id: number;
  SoId: string;
  WfRef?: string | null;
  Reason: string;
  Status: 'PENDING' | 'APPROVED' | 'REJECTED';
  ReqType: 'UNLOCK' | 'EDIT' | 'CANCEL';
  RequesterId: number;
  RequesterName?: string | null;
  ApproverId?: number;
  ApproverName?: string | null;
  ResponseNote?: string | null;
  RequestedAt: string;
  RespondedAt?: string | null;
};

// ── Unlock (Picking-phase edit approval) ──────────────────────
export type UnlockRequest = {
  id: string;
  SOID: string;
  wfRef?: string;
  reason?: string;
  createdAt: string;
  resolved: boolean;
};

// ── Helpers ───────────────────────────────────────────────────
export type PaginatedResult<T> = {
  data: T[];
  total: number;
  page: number;
  limit: number;
};

/** Row of wf.v_GiveawayBudgetStatus as returned by GET /giveaway/my-quota */
export type GiveawayQuota = {
  Brand: string;
  ItemName: string;
  RemainingQty: number;
};

export interface PendingGiveaway {
  SoId: number;
  LineNum: number;
  GoodName: string;
  QtyTon: number;
  QtyBag: number;
  WfRef: string;
  CustName: string;
  CreatedAt: string;
  CreatedByName: string;
  isFertilizerGiveaway?: boolean;
  goodGroupId?: number | null;
  qtyTon?: number | null;
  qtyBag?: number | null;
  estimatedCost?: number | null;
  totalPaidNetRevenue?: number | null;
  totalPaidCost?: number | null;
  totalFreeFertilizerCost?: number | null;
  blendedMargin?: number | null;
  passesCostFloor?: boolean | null;
}

// ── ยอดสะสมรีเบท (อ่านจาก WINSpeed โดยตรง — ไม่มีสำเนาในแอป) ──────────────────
// รูปร่างตรงกับ view wf.v_RebateAccrualRemaining ดู migration 076
export interface RebateAccrualSummary {
  CustId: string;
  CustName: string | null;
  CustCode: string | null;
  RegionCode: string | null;
  SalesEmpId: number | null;
  SalesEmpName: string | null;
  LotCount: number;
  RemainingTon: number;
  RemainingAmt: number;
  OpeningTon: number;
  OpeningAmt: number;
  /** ตันที่ยังไม่มีแบบขออนุมัติรายการส่งเสริมการขายครอบคลุม — คิดเป็นเงินไม่ได้ */
  TonWithoutPlan: number;
  OldestDate: string | null;
}

/** หนึ่งล็อต = หนึ่งบรรทัดของใบส่งของ (DocuType 104) = หน่วยที่ตัดสิทธิ์แบบ FIFO */
export interface RebateAccrualLot {
  SourceSOID: number;
  SourceListNo: number;
  SourceDocuNo: string;
  SourceDocuDate: string;
  TaxInvoiceNo: string | null;
  CouponNo: string | null;
  CustId: string;
  CustName: string | null;
  RegionCode: string | null;
  SalesEmpId: number | null;
  SalesEmpName: string | null;
  GoodID: number;
  GoodCode: string;
  GoodName: string | null;
  QtyTon: number;
  ListPricePerTon: number;
  /** null = ยังไม่มีแผนส่งเสริมการขายที่อนุมัติแล้วครอบคลุมล็อตนี้ */
  NetPricePerTon: number | null;
  RebatePerTon: number | null;
  PlanId: number | null;
  PlanNo: string | null;
  RemainingTon: number;
  RemainingAmt: number | null;
}

export interface RebateOpeningBalance {
  GoodCode: string;
  GoodName: string | null;
  RemainingTon: number;
  RemainingAmt: number | null;
}

// ── WF Rebate Trail (เส้นทางเอกสารรีเบทฝั่ง WINSpeed — อ่านอย่างเดียว) ─────────
// เดิมถูก import โดยไม่มีการประกาศ ทำให้ tsc ฟ้อง 6 ข้อ (vite build ไม่ typecheck จึงไม่พัง)
export interface WfRebateTrailSummary {
  EmpID: number;
  SalesName: string;
  OrderCount: number;
  CouponCount: number;
  CouponTon: number;
  RedeemedTon: number;
  RemainingTon: number;
  RedemptionCount: number;
  InvoiceCount: number;
  FirstDocuDate: string | null;
  LastDocuDate: string | null;
}

// หน้าจอนี้แสดงผลดิบจากหลายตารางของ WINSpeed จึงเปิด index signature ไว้
// (ไม่ได้ตั้งใจให้หลวม — คอลัมน์มาจาก SELECT ที่เปลี่ยนได้ตามเอกสารที่ผูกกัน)
export interface WfRebateTrailRow {
  SOID: number;
  SONo: string;
  DocuDate: string | null;
  CustID: string | number | null;
  CustName: string | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [key: string]: any;
}

export interface WfRebateTrailDetail {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [key: string]: any;
}
