'use strict';

// SQL Server error numbers that mean "someone else holds the lock": lock wait timed out,
// or this transaction was chosen as the deadlock victim. Both are safe to retry.
const LOCK_CONFLICTS = new Set([1222, 1205]);

function lockConflictNumber(error) {
  for (const e of [error, error?.originalError, error?.originalError?.info, ...(error?.precedingErrors || [])]) {
    if (e && LOCK_CONFLICTS.has(Number(e.number))) return Number(e.number);
  }
  return null;
}
function nativeStageConflict(error){
 return [error,error?.originalError,error?.originalError?.info,...(error?.precedingErrors||[])].some(e=>
  Number(e?.number)===50000&&/\bNATIVE_116_(?:COUPON|DOCUMENT)_PENDING_REVIEW\b/.test(String(e?.message||'')));
}

async function setLockTimeout(tx, ms) {
  // A parameterless query may execute under sp_executesql, whose SET scope ends
  // when the RPC returns. A batch applies the setting to the pinned session.
  await tx.request().batch(`SET LOCK_TIMEOUT ${Number(ms)}`);
}

const DEFAULT_ROLLBACK_RETRY_TIMEOUT_MS = 500;
const ROLLBACK_POLL_INTERVAL_MS = 25;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function closePhysicalConnection(conn) {
  if (!conn) return false;
  if (conn.closed) return true;
  if (typeof conn.close === 'function') {
    try {
      conn.close();
      return true;
    } catch (_) {
      return Boolean(conn.closed);
    }
  }
  if (typeof conn.destroy === 'function') {
    try {
      conn.destroy();
      return true;
    } catch (_) {
      return false;
    }
  }
  return false;
}

/**
 * Best-effort recovery when `tx.rollback()` throws (e.g. `EREQINPROG` because a
 * request is still in flight on the pinned connection, or a driver/wire failure).
 * Guarantees that a failed rollback NEVER leaks a pool slot or leaves an abandoned
 * `open_tran = 1` session holding locks on SQL Server.
 *
 * Returns `true` only if a subsequent `tx.rollback()` call succeeded cleanly.
 */
async function recoverFailedRollback(tx, rollbackError, initialConnection, retryTimeoutMs) {
  const hadActiveRequest = Boolean(tx?._activeRequest);
  let finalError = rollbackError;

  if (tx?._activeRequest) {
    try {
      tx._activeRequest.cancel?.();
    } catch (_) {}

    const waitBudget = Number.isSafeInteger(retryTimeoutMs) && retryTimeoutMs >= 0
      ? retryTimeoutMs
      : DEFAULT_ROLLBACK_RETRY_TIMEOUT_MS;
    const deadline = Date.now() + waitBudget;
    while (tx._activeRequest && tx._acquiredConnection && Date.now() < deadline) {
      await sleep(Math.min(ROLLBACK_POLL_INTERVAL_MS, Math.max(1, deadline - Date.now())));
    }

    if (!tx._activeRequest && tx._acquiredConnection && !tx._aborted) {
      try {
        await tx.rollback();
        console.warn('[transaction] ROLLBACK_RETRY_SUCCEEDED', {
          code: rollbackError?.code || null,
          hadActiveRequest,
        });
        return true;
      } catch (retryErr) {
        finalError = retryErr;
      }
    }
  }

  // Case 1: The driver never released `_acquiredConnection` (e.g. BaseTransaction._rollback
  // rejected early on EREQINPROG before tedious could call `parent.release`). Force-close
  // the physical connection so SQL Server immediately aborts the SPID & releases all locks,
  // mark it errored, detach it from `tx`, and return it to `tx.parent` so tarn discards it
  // and reclaims the pool slot.
  const leakedConn = tx?._acquiredConnection || null;
  if (leakedConn) {
    leakedConn.hasError = true;
    if (typeof tx._abort === 'function' && typeof leakedConn.removeListener === 'function') {
      try { leakedConn.removeListener('rollbackTransaction', tx._abort); } catch (_) {}
    }
    const closed = closePhysicalConnection(leakedConn);
    tx._acquiredConnection = null;
    tx._acquiredConfig = null;
    tx._activeRequest = null;
    let released = false;
    if (tx.parent && typeof tx.parent.release === 'function') {
      try {
        tx.parent.release(leakedConn);
        released = true;
      } catch (_) {}
    }
    console.error('[transaction] ROLLBACK_FAILED', {
      code: finalError?.code || null,
      hadActiveRequest,
      closed,
      released,
    });
    return false;
  }

  // Case 2: The driver already released the connection back to the pool during a failed
  // `rollbackTransaction` (not a normal driver XACT_ABORT auto-rollback). Mark it errored
  // and close it so tarn never reuses a session that may still have `open_tran = 1`.
  if (initialConnection && !tx?._aborted && finalError?.code !== 'EABORT') {
    initialConnection.hasError = true;
    const closed = closePhysicalConnection(initialConnection);
    console.error('[transaction] ROLLBACK_FAILED', {
      code: finalError?.code || null,
      hadActiveRequest,
      closed,
      released: true,
    });
  }

  return false;
}

/**
 * Runs fn inside the already begun transaction, commits, and rolls back on any error.
 *
 * options.lockTimeoutMs (positive integer): the transaction gives up a lock wait after
 * that long instead of waiting without limit while it holds its own locks. Serializable
 * transactions use it to bound each lock wait. It does not bound total transaction time
 * or how long previously acquired locks are held. A lock timeout or deadlock then surfaces
 * as HTTP 409 with a retry message.
 */
async function runTransaction(tx, fn, onRollbackConfirmed, options = {}) {
  const lockTimeoutMs = Number.isSafeInteger(options.lockTimeoutMs) && options.lockTimeoutMs > 0 ? options.lockTimeoutMs : null;
  const rollbackRetryTimeoutMs = Number.isSafeInteger(options.rollbackRetryTimeoutMs) && options.rollbackRetryTimeoutMs >= 0
    ? options.rollbackRetryTimeoutMs
    : DEFAULT_ROLLBACK_RETRY_TIMEOUT_MS;
  let commitStarted=false;
  let timeoutSet=false;
  // Always capture the pinned connection so we can both invalidate tainted
  // session settings (e.g. LOCK_TIMEOUT) on auto-abort and force-close/release
  // the physical connection if rollback fails (e.g. EREQINPROG).
  const connection = tx._acquiredConnection || null;
  const invalidate = () => { if (connection) connection.hasError = true; };
  const onAutoRollback = aborted => { if (aborted && timeoutSet) invalidate(); };
  if (connection && typeof tx.on === 'function') tx.on('rollback', onAutoRollback);
  try {
    // If the driver reports a failure after the server applied SET, still
    // attempt to restore the session before returning it to the pool.
    if (lockTimeoutMs) { timeoutSet=true; await setLockTimeout(tx, lockTimeoutMs); }
    const result=await fn(tx);
    if (timeoutSet) { await setLockTimeout(tx, -1); timeoutSet=false; }
    commitStarted=true;
    await tx.commit();
    return result;
  } catch(error) {
    // If a reset cannot be confirmed, prevent the possibly tainted connection
    // from being reused with this transaction's session setting.
    if (timeoutSet && !commitStarted) { try { await setLockTimeout(tx, -1); } catch (_) { invalidate(); } }
    let rolledBack=false;
    try {
      await tx.rollback();
      rolledBack=true;
    } catch (rollbackError) {
      rolledBack = await recoverFailedRollback(tx, rollbackError, connection, rollbackRetryTimeoutMs);
    }
    if (!commitStarted && rolledBack && typeof onRollbackConfirmed==='function') {
      try { await onRollbackConfirmed(); } catch (_) { console.error('[transaction] ROLLBACK_CLEANUP_FAILED'); }
    }
    const conflict = lockTimeoutMs && !commitStarted ? lockConflictNumber(error) : null;
    if (conflict) {
      throw Object.assign(new Error('มีผู้ใช้อื่นกำลังทำรายการเดียวกันอยู่ กรุณาลองใหม่อีกครั้ง'),
        { status: 409, code: conflict === 1205 ? 'DEADLOCK_RETRY' : 'LOCK_TIMEOUT', number: conflict, originalError: error });
    }
    if(!commitStarted&&nativeStageConflict(error))throw Object.assign(new Error('WinSpeed กำลังบันทึกใบขนหรือมีรายการค้างตรวจสอบ กรุณารอแล้วโหลดข้อมูลใหม่'),
      {status:409,code:'COUPON_NATIVE116_PENDING_REVIEW',originalError:error});
    throw error;
  } finally {
    if (connection && typeof tx.removeListener === 'function') tx.removeListener('rollback', onAutoRollback);
  }
}
module.exports={runTransaction, lockConflictNumber, nativeStageConflict};
