'use strict';

/**
 * Maps WinSpeed dbo.EMCustType fields on a customer row to the default SO bill
 * prefix ('I' or 'K'). Returns null when the customer has no mapped type or uses
 * an open/unmapped account type (e.g. CustTypeID 1002 / CustTypeCode 'III').
 */
function resolveCustomerBillPrefix(row) {
  if (!row || typeof row !== 'object') return null;
  const rawId = row.CustTypeID ?? row.custTypeId ?? row.CustTypeId ?? null;
  const id = rawId != null && rawId !== '' ? Number(rawId) : null;
  const code = String(row.CustTypeCode ?? row.custTypeCode ?? '').trim().toUpperCase();
  const name = String(row.CustTypeName ?? row.custTypeName ?? '').trim().toUpperCase();

  if (code === 'I' || id === 1000 || /\(\s*I\s*\)/.test(name)) return 'I';
  if (code === 'II' || code === 'K' || id === 1001 || /\(\s*K\s*\)/.test(name)) return 'K';
  return null;
}

function enrichCustomerBillType(row) {
  return {
    ...row,
    DefaultBillPrefix: resolveCustomerBillPrefix(row),
  };
}

module.exports = {
  resolveCustomerBillPrefix,
  enrichCustomerBillType,
};
