export type CustomerBillPrefix = 'I' | 'K';

export interface CustomerBillTypeSource {
  CustTypeID?: number | string | null;
  CustTypeCode?: string | null;
  CustTypeName?: string | null;
  DefaultBillPrefix?: string | null;
  custTypeId?: number | string | null;
  custTypeCode?: string | null;
  custTypeName?: string | null;
  defaultBillPrefix?: CustomerBillPrefix | string | null;
}

export interface ResolvedCustomerBillType {
  defaultBillPrefix: CustomerBillPrefix | null;
  locked: boolean;
  custTypeName: string | null;
  custTypeCode: string | null;
}

export function resolveCustomerBillType(
  source?: CustomerBillTypeSource | null,
): ResolvedCustomerBillType {
  if (!source) {
    return { defaultBillPrefix: null, locked: false, custTypeName: null, custTypeCode: null };
  }

  const custTypeName = (source.CustTypeName ?? source.custTypeName ?? null) || null;
  const rawCode = source.CustTypeCode ?? source.custTypeCode ?? null;
  const custTypeCode = rawCode ? String(rawCode).trim() : null;

  const explicit = String(source.DefaultBillPrefix ?? source.defaultBillPrefix ?? '').trim().toUpperCase();
  if (explicit === 'I' || explicit === 'K') {
    return {
      defaultBillPrefix: explicit,
      locked: true,
      custTypeName,
      custTypeCode,
    };
  }

  const rawId = source.CustTypeID ?? source.custTypeId ?? null;
  const id = rawId != null && rawId !== '' ? Number(rawId) : null;
  const codeUpper = (custTypeCode || '').toUpperCase();
  const nameUpper = (custTypeName || '').toUpperCase();

  if (codeUpper === 'I' || id === 1000 || /\(\s*I\s*\)/.test(nameUpper)) {
    return { defaultBillPrefix: 'I', locked: true, custTypeName, custTypeCode };
  }
  if (codeUpper === 'II' || codeUpper === 'K' || id === 1001 || /\(\s*K\s*\)/.test(nameUpper)) {
    return { defaultBillPrefix: 'K', locked: true, custTypeName, custTypeCode };
  }

  return { defaultBillPrefix: null, locked: false, custTypeName, custTypeCode };
}
