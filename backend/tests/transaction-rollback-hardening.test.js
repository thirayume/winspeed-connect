'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const tarn = require('tarn');
const { runTransaction } = require('../services/transaction-execution');

function makeError(message, code) {
  const err = new Error(message);
  if (code) err.code = code;
  return err;
}

test('rollback EREQINPROG cancels active request, waits briefly, and retries rollback cleanly when request settles', async () => {
  let cancelCalls = 0;
  let rollbackCalls = 0;
  let cleanupCalls = 0;
  let releasedConn = null;
  let closeCalls = 0;

  const conn = Object.assign(new EventEmitter(), {
    closed: false,
    hasError: false,
    close() {
      closeCalls++;
      this.closed = true;
    },
  });

  const tx = Object.assign(new EventEmitter(), {
    _acquiredConnection: conn,
    _acquiredConfig: {},
    _aborted: false,
    _activeRequest: {
      cancel() {
        cancelCalls++;
        setTimeout(() => {
          tx._activeRequest = null;
        }, 15);
      },
    },
    parent: {
      release(c) {
        releasedConn = c;
      },
    },
    async rollback() {
      rollbackCalls++;
      if (this._activeRequest) {
        throw makeError("Can't rollback transaction. There is a request in progress.", 'EREQINPROG');
      }
      this.parent.release(this._acquiredConnection);
      this._acquiredConnection = null;
      this._acquiredConfig = null;
    },
    async commit() {},
  });

  const boom = makeError('second concurrent request failed', 'EREQINPROG');
  await assert.rejects(
    () => runTransaction(tx, async () => { throw boom; }, async () => { cleanupCalls++; }, { rollbackRetryTimeoutMs: 250 }),
    e => e === boom
  );

  assert.equal(cancelCalls, 1);
  assert.equal(rollbackCalls, 2);
  assert.equal(cleanupCalls, 1);
  assert.equal(releasedConn, conn);
  assert.equal(tx._acquiredConnection, null);
  assert.equal(closeCalls, 0);
  assert.equal(conn.hasError, false);
});

test('rollback EREQINPROG that never settles marks connection errored, closes physical connection, and releases tarn pool slot without leaking', async () => {
  let createdCount = 0;
  let destroyedCount = 0;
  let cancelCalls = 0;
  let cleanupCalls = 0;

  const pool = new tarn.Pool({
    max: 1,
    min: 0,
    acquireTimeoutMillis: 1000,
    create: async () => {
      createdCount++;
      return Object.assign(new EventEmitter(), {
        id: createdCount,
        closed: false,
        hasError: false,
        closeCalls: 0,
        close() {
          this.closeCalls++;
          this.closed = true;
        },
      });
    },
    validate: (conn) => Boolean(conn && !conn.closed && !conn.hasError),
    destroy: async (conn) => {
      destroyedCount++;
      if (!conn.closed) conn.close();
    },
  });

  try {
    const conn1 = await pool.acquire().promise;
    const abortHandler = () => {};
    conn1.on('rollbackTransaction', abortHandler);

    const tx = Object.assign(new EventEmitter(), {
      _acquiredConnection: conn1,
      _acquiredConfig: {},
      _aborted: false,
      _abort: abortHandler,
      _activeRequest: {
        cancel() {
          cancelCalls++;
          // Simulate stuck request that refuses to clear _activeRequest
        },
      },
      parent: {
        release(c) {
          pool.release(c);
        },
      },
      async rollback() {
        throw makeError("Can't rollback transaction. There is a request in progress.", 'EREQINPROG');
      },
      async commit() {},
    });

    const boom = makeError('concurrent query exploded', 'EREQINPROG');
    await assert.rejects(
      () => runTransaction(tx, async () => { throw boom; }, async () => { cleanupCalls++; }, { rollbackRetryTimeoutMs: 60 }),
      e => e === boom
    );

    // Active request was canceled, leaked connection was invalidated, closed, detached, and released to tarn
    assert.equal(cancelCalls, 1);
    assert.equal(conn1.hasError, true);
    assert.equal(conn1.closed, true);
    assert.equal(conn1.closeCalls, 1);
    assert.equal(conn1.listenerCount('rollbackTransaction'), 0);
    assert.equal(tx._acquiredConnection, null);
    assert.equal(tx._activeRequest, null);
    // Unconfirmed rollback must NOT invoke onRollbackConfirmed
    assert.equal(cleanupCalls, 0);

    // Crucial proof: pool (max: 1) is NOT leaked; acquiring again discards conn1 and creates a fresh healthy conn2
    const conn2 = await pool.acquire().promise;
    assert.notEqual(conn2, conn1);
    assert.equal(conn2.id, 2);
    assert.equal(conn2.closed, false);
    assert.equal(conn2.hasError, false);
    assert.equal(destroyedCount, 1);
    pool.release(conn2);
  } finally {
    await pool.destroy();
  }
});

test('rollbackTransaction driver failure after release still invalidates and closes the physical connection without double-releasing', async () => {
  let releaseCalls = 0;
  let closeCalls = 0;
  let cleanupCalls = 0;

  const conn = {
    closed: false,
    hasError: false,
    close() {
      closeCalls++;
      this.closed = true;
    },
  };

  const tx = Object.assign(new EventEmitter(), {
    _acquiredConnection: conn,
    _acquiredConfig: {},
    _aborted: false,
    parent: {
      release() {
        releaseCalls++;
      },
    },
    async rollback() {
      // Mirrors tedious/transaction.js:87-98 where rollbackTransaction errors AFTER calling parent.release & nulling _acquiredConnection
      this.parent.release(this._acquiredConnection);
      this._acquiredConnection = null;
      this._acquiredConfig = null;
      throw makeError('rollback wire failure', 'ETIMEOUT');
    },
    async commit() {},
  });

  const boom = makeError('work failed');
  await assert.rejects(
    () => runTransaction(tx, async () => { throw boom; }, async () => { cleanupCalls++; }),
    e => e === boom
  );

  assert.equal(releaseCalls, 1);
  assert.equal(conn.hasError, true);
  assert.equal(conn.closed, true);
  assert.equal(closeCalls, 1);
  assert.equal(cleanupCalls, 0);
});

test('driver XACT_ABORT auto-rollback (EABORT) preserves healthy connection closing rules and 409 deadlock rewrite', async () => {
  let closeCalls = 0;
  const conn = {
    closed: false,
    hasError: false,
    close() {
      closeCalls++;
      this.closed = true;
    },
  };

  const tx = Object.assign(new EventEmitter(), {
    _acquiredConnection: conn,
    _acquiredConfig: {},
    _aborted: false,
    request: () => ({
      batch: async () => ({ recordset: [] }),
    }),
    async rollback() {
      throw makeError('Transaction has been aborted.', 'EABORT');
    },
    async commit() {},
  });

  const deadlock = Object.assign(new Error('deadlock victim'), { number: 1205, code: 'EREQUEST' });
  await assert.rejects(
    () => runTransaction(tx, async () => {
      tx._aborted = true;
      tx._acquiredConnection = null;
      tx.emit('rollback', true);
      throw deadlock;
    }, null, { lockTimeoutMs: 5000 }),
    e => e.status === 409 && e.code === 'DEADLOCK_RETRY' && e.number === 1205
  );

  // onAutoRollback marked hasError=true because lockTimeoutMs was set, without calling close() manually
  assert.equal(conn.hasError, true);
  assert.equal(closeCalls, 0);
});

test('commit failure with dangling active request force-discards leaked connection and never calls onRollbackConfirmed', async () => {
  let cleanupCalls = 0;
  let releaseCalls = 0;
  const conn = {
    closed: false,
    hasError: false,
    close() { this.closed = true; },
  };
  const tx = Object.assign(new EventEmitter(), {
    _acquiredConnection: conn,
    _acquiredConfig: {},
    _aborted: false,
    _activeRequest: { cancel() {} },
    parent: { release() { releaseCalls++; } },
    async commit() {
      throw makeError("Can't commit transaction. There is a request in progress.", 'EREQINPROG');
    },
    async rollback() {
      throw makeError("Can't rollback transaction. There is a request in progress.", 'EREQINPROG');
    },
  });

  await assert.rejects(
    () => runTransaction(tx, async () => 'ok', async () => { cleanupCalls++; }, { rollbackRetryTimeoutMs: 40 }),
    e => e.code === 'EREQINPROG'
  );

  assert.equal(conn.hasError, true);
  assert.equal(conn.closed, true);
  assert.equal(releaseCalls, 1);
  assert.equal(tx._acquiredConnection, null);
  assert.equal(cleanupCalls, 0);
});
