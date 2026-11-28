'use strict';

const { sql } = require('../db');

const BANGKOK_OFFSET_MS = 7 * 60 * 60 * 1000;

/**
 * Format monthly Sale Trip code prefix using Bangkok (UTC+7) Thai Buddhist year:
 * e.g. 2026-11 -> 'T6911-'.
 */
function formatTripCodePrefix(now = new Date()) {
  const bkk = new Date(now.getTime() + BANGKOK_OFFSET_MS);
  const yy = String(bkk.getUTCFullYear() + 543).slice(-2);
  const mm = String(bkk.getUTCMonth() + 1).padStart(2, '0');
  return `T${yy}${mm}-`;
}

/**
 * Parse trailing numeric sequence for codes matching `prefix`.
 * Ignores residual suffixes (`-R`, `-R2`), legacy UUID codes, and other prefixes.
 */
function parseTripCodeSeq(code, prefix) {
  if (typeof code !== 'string' || typeof prefix !== 'string' || !prefix) return 0;
  const trimmed = code.trim();
  if (!trimmed.toUpperCase().startsWith(prefix.toUpperCase())) return 0;
  const suffix = trimmed.slice(prefix.length);
  if (!/^\d+$/.test(suffix)) return 0;
  const seq = Number(suffix);
  return Number.isSafeInteger(seq) && seq > 0 ? seq : 0;
}

/**
 * Generate the next unique short TripCode (`T{YY}{MM}-{NNNN}`) inside an open transaction.
 */
async function generateNextTripCode(tx, now = new Date()) {
  const prefix = formatTripCodePrefix(now);
  const lockResource = `WF_TRIP_CODE_${prefix.slice(0, -1)}`;

  const lockRes = await tx.request()
    .input('lockResource', sql.NVarChar(255), lockResource)
    .query(`
      DECLARE @lockRes INT;
      EXEC @lockRes = sp_getapplock
        @Resource = @lockResource,
        @LockMode = 'Exclusive',
        @LockOwner = 'Transaction',
        @LockTimeout = 10000;
      SELECT @lockRes AS LockResult;
    `);

  const lockVal = Number(lockRes.recordset?.[0]?.LockResult);
  if (!Number.isFinite(lockVal) || lockVal < 0) {
    throw Object.assign(
      new Error('ไม่สามารถออกรหัสเที่ยวรถได้ในขณะนี้ กรุณาลองใหม่'),
      { status: 503 }
    );
  }

  const existing = await tx.request()
    .input('prefixLike', sql.VarChar(50), `${prefix}%`)
    .query(`
      SELECT TripCode
      FROM wf.SalesTrip WITH (UPDLOCK, HOLDLOCK)
      WHERE TripCode LIKE @prefixLike
    `);

  const rows = existing.recordset || [];
  const maxSeq = rows.reduce(
    (max, row) => Math.max(max, parseTripCodeSeq(row?.TripCode, prefix)),
    0
  );
  return `${prefix}${String(maxSeq + 1).padStart(4, '0')}`;
}

module.exports = {
  formatTripCodePrefix,
  parseTripCodeSeq,
  generateNextTripCode,
};
