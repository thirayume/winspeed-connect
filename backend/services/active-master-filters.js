'use strict';

/**
 * Canonical SQL Server 2008 R2-compatible predicates excluding inactive,
 * soft-deleted, resigned, or SEPARATION master records from dropdown/listing APIs.
 */

function activeCustomerSql(alias = 'c') {
  return `(UPPER(LTRIM(RTRIM(ISNULL(NULLIF(LTRIM(RTRIM(${alias}.Inactive)), ''), 'A')))) NOT IN ('I', 'Y', '1')
   AND NOT (${alias}.InactiveDate IS NOT NULL AND UPPER(LTRIM(RTRIM(ISNULL(${alias}.Inactive, '')))) <> 'A')
   AND ISNULL(${alias}.CustName, N'') NOT LIKE N'%ไม่ใช้%'
   AND ISNULL(${alias}.CustName, N'') NOT LIKE N'%ยกเลิก%')`;
}

function activeGoodSql(alias = 'g') {
  return `(UPPER(LTRIM(RTRIM(ISNULL(NULLIF(LTRIM(RTRIM(${alias}.Inactive)), ''), 'A')))) = 'A'
   AND NOT (${alias}.InactiveDate IS NOT NULL AND UPPER(LTRIM(RTRIM(ISNULL(${alias}.Inactive, '')))) <> 'A')
   AND ISNULL(${alias}.GoodName1, N'') NOT LIKE N'%ไม่ใช้%'
   AND ISNULL(${alias}.GoodName1, N'') NOT LIKE N'%ยกเลิก%')`;
}

function activeAppUserSql(userAlias = 'u') {
  return `(ISNULL(${userAlias}.IsActive, 0) = 1
   AND UPPER(ISNULL(${userAlias}.Role, '')) <> 'SEPARATION'
   AND UPPER(ISNULL(${userAlias}.RoleCode, '')) <> 'SEPARATION'
   AND NOT EXISTS (SELECT 1 FROM wf.UserRole urSep WITH (NOLOCK) WHERE urSep.UserId = ${userAlias}.Id AND UPPER(urSep.RoleCode) = 'SEPARATION')
   AND NOT EXISTS (
     SELECT 1 FROM dbo.EMEmp eRes WITH (NOLOCK)
     WHERE CONVERT(varchar(20), eRes.EmpID) = CONVERT(varchar(20), ${userAlias}.EmpId)
       AND (ISNULL(eRes.EmpStatus, '1') <> '1' OR eRes.EmpResignDate IS NOT NULL
            OR ISNULL(eRes.EmpName, N'') LIKE N'%ไม่ใช้%' OR ISNULL(eRes.EmpName, N'') LIKE N'%ยกเลิก%')
   ))`;
}

function activeEmployeeSql(empAlias = 'e') {
  return `(${empAlias}.EmpStatus = '1'
   AND ${empAlias}.EmpResignDate IS NULL
   AND ISNULL(${empAlias}.EmpName, N'') NOT LIKE N'%ไม่ใช้%'
   AND ISNULL(${empAlias}.EmpName, N'') NOT LIKE N'%ยกเลิก%'
   AND NOT EXISTS (
     SELECT 1 FROM wf.AppUser sep WITH (NOLOCK)
     WHERE sep.EmpId = CONVERT(varchar(20), ${empAlias}.EmpID)
       AND (UPPER(ISNULL(sep.Role, '')) = 'SEPARATION'
            OR UPPER(ISNULL(sep.RoleCode, '')) = 'SEPARATION'
            OR EXISTS (SELECT 1 FROM wf.UserRole ur WITH (NOLOCK) WHERE ur.UserId = sep.Id AND UPPER(ur.RoleCode) = 'SEPARATION'))
   )
   AND (
     NOT EXISTS (SELECT 1 FROM wf.AppUser au0 WITH (NOLOCK) WHERE au0.EmpId = CONVERT(varchar(20), ${empAlias}.EmpID))
     OR EXISTS (SELECT 1 FROM wf.AppUser au1 WITH (NOLOCK) WHERE au1.EmpId = CONVERT(varchar(20), ${empAlias}.EmpID) AND au1.IsActive = 1)
   ))`;
}

module.exports = {
  activeCustomerSql,
  activeGoodSql,
  activeAppUserSql,
  activeEmployeeSql,
};
