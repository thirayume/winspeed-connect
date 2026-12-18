/** SQL Server pools. local = Windows; remote = Docker SQL auth; remote_b = Hostinger. */
require('dotenv').config({ path: require('path').resolve(__dirname, '.env') });
const { AsyncLocalStorage } = require('async_hooks');
const os = require('os');
const isWindows = os.platform() === 'win32';
// DB_DRIVER=tedious runs the Linux (Docker) driver path on a Windows workstation, to rehearse the on-prem target
// against SQL Server 2008 R2 before the server is ready; the native Windows driver otherwise
const nativeDriver = isWindows && String(process.env.DB_DRIVER || '').trim().toLowerCase() !== 'tedious';

// Use msnodesqlv8 on Windows for Windows Auth support, standard tedious on Linux (Docker)
const sql = nativeDriver ? require('mssql/msnodesqlv8') : require('mssql');

// The Linux driver refuses a number in a text parameter ("Validation failed for parameter ... Invalid string"), and
// screens send ids as numbers: every quotation saved from a screen failed this way while API tests sending strings passed.
const TEXT_PARAMETER_TYPES = [sql.TYPES.VarChar, sql.TYPES.NVarChar, sql.TYPES.Char, sql.TYPES.NChar];
const bindParameter = sql.Request.prototype.input;
sql.Request.prototype.input = function input(name, type, value) {
  const declared = typeof type === 'function' ? type() : type;
  if (arguments.length >= 3 && typeof value === 'number' && TEXT_PARAMETER_TYPES.includes(declared?.type)) {
    return bindParameter.call(this, name, type, String(value));
  }
  return bindParameter.apply(this, arguments);
};
const { withNativeSessionSettings } = require('./services/native-session-pool');
const RuntimePool = nativeDriver ? withNativeSessionSettings(sql.ConnectionPool) : sql.ConnectionPool;

/** Explicit configured database targets; never silently fall back to another database. */
const { VALID_TARGETS, validateTarget } = require('./db-target-policy');
const RAW_MODE = (process.env.DB_MODE || 'local').toLowerCase().trim();
if (!VALID_TARGETS.includes(RAW_MODE)) {
  throw new Error(
    `DB_MODE="${RAW_MODE}" ไม่ถูกต้อง — รองรับเฉพาะ ${VALID_TARGETS.join(' | ')}`);
}
const DEFAULT_TARGET = RAW_MODE;
const DB = process.env.DB_NAME || 'dbwins_worldfert9';
const als = new AsyncLocalStorage();

function localConfig() {
  const localConnectionString = process.env.LOCAL_DB_CONNECTION_STRING;
  if (localConnectionString) {
    return { connectionString: localConnectionString, pool: { max: 10, min: 0, idleTimeoutMillis: 30000 } };
  }
  const server = process.env.LOCAL_DB_SERVER || 'localhost\\SQLEXPRESS';
  if (/^np:/i.test(server)) {
    return {
      connectionString:
        `Driver={SQL Server Native Client 11.0};Server=${server};Database=${DB};` +
        'Trusted_Connection=Yes;TrustServerCertificate=Yes;',
      pool: { max: 10, min: 0, idleTimeoutMillis: 30000 },
    };
  }
  return {
    server,
    database: DB,
    options: { trustedConnection: true, trustServerCertificate: true, enableArithAbort: true },
    driver: 'msnodesqlv8',
    pool: { max: 10, min: 0, idleTimeoutMillis: 30000 },
  };
}
function remoteConfig() {
  const server = process.env.REMOTE_DB_SERVER;
  const port   = parseInt(process.env.REMOTE_DB_PORT || '1433', 10);
  const user   = process.env.REMOTE_DB_USER || 'sa';
  const pwd    = process.env.REMOTE_DB_PASSWORD || '';
  if (!server || !pwd) throw new Error('DB_MODE=remote requires explicit REMOTE_DB_SERVER / REMOTE_DB_PASSWORD (Docker SQL Server)');
  
  if (nativeDriver) {
    const connectionString =
      `Driver={ODBC Driver 17 for SQL Server};Server=${server},${port};Database=${DB};` +
      `Uid=${user};Pwd={${pwd}};Encrypt=yes;TrustServerCertificate=yes;`;
    return { connectionString, pool: { max: 10, min: 0, idleTimeoutMillis: 30000 } };
  } else {
    return {
      user,
      password: pwd,
      server,
      port,
      database: DB,
      requestTimeout:    30000,
      connectionTimeout: 15000,
      options: { encrypt: true, trustServerCertificate: true, enableArithAbort: true },
      pool: { max: 10, min: 0, idleTimeoutMillis: 30000 }
    };
  }
}

/** Explicit configured database targets; never silently fall back to another database. */
function remoteBConfig() {
  const server = process.env.REMOTE_B_DB_SERVER;
  const port   = parseInt(process.env.REMOTE_B_DB_PORT || '1433', 10);
  const user   = process.env.REMOTE_B_DB_USER || 'sa';
  const pwd    = process.env.REMOTE_B_DB_PASSWORD || '';
  const db     = process.env.REMOTE_B_DB_NAME || DB;

  if (!server || !pwd) {
    throw new Error('DB_MODE=remote_b แต่ยังไม่ได้ตั้ง REMOTE_B_DB_SERVER / REMOTE_B_DB_PASSWORD');
  }

  if (nativeDriver) {
    // tunnel เป็น loopback จึงไม่บังคับเข้ารหัส แต่ยอมรับได้ถ้าเซิร์ฟเวอร์บังคับเอง
    const connectionString =
      `Driver={ODBC Driver 17 for SQL Server};Server=${server},${port};Database=${db};` +
      `Uid=${user};Pwd={${pwd}};Encrypt=yes;TrustServerCertificate=yes;`;
    return { connectionString, pool: { max: 10, min: 0, idleTimeoutMillis: 30000 } };
  }
  return {
    user, password: pwd, server, port, database: db,
    requestTimeout: 30000,
    connectionTimeout: 15000,
    options: { encrypt: true, trustServerCertificate: true, enableArithAbort: true },
    pool: { max: 10, min: 0, idleTimeoutMillis: 30000 },
  };
}

const { validateLocalTargetRecord } = require('./safety-validator');
const { onpremConnectionConfig, assertOnpremPools } = require('./onprem-target');

function parseConnectionString(connStr) {
  if (!connStr || typeof connStr !== 'string') {
    throw new Error('SECURITY_ERROR: Connection string must be a non-empty string.');
  }
  const pairs = connStr.split(';').map(s => s.trim()).filter(Boolean);
  const fields = {};
  const duplicateKeys = [];
  for (const pair of pairs) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx === -1) continue;
    const key = pair.slice(0, eqIdx).trim().toLowerCase();
    const val = pair.slice(eqIdx + 1).trim();
    if (fields[key] !== undefined) {
      duplicateKeys.push(key);
    }
    fields[key] = val;
  }
  if (duplicateKeys.length > 0) {
    throw new Error(`SECURITY_ERROR: Duplicate connection string parameters are prohibited: ${duplicateKeys.join(', ')}`);
  }
  return fields;
}

function validateLocalConnectionString(connStr, target) {
  const fields = parseConnectionString(connStr);
  const trusted = (fields['trusted_connection'] || '').toLowerCase();
  const integrated = (fields['integrated security'] || '').toLowerCase();
  if (trusted === 'yes' || trusted === 'true' || integrated === 'sspi' || integrated === 'true') {
    throw new Error(`SECURITY_ERROR: Connection string for ${target} cannot use Windows authentication; explicit approved SQL authentication is required.`);
  }

  const isRehearsal = target === 'local_rehearsal';
  const expectedDb = isRehearsal ? 'dbwins_worldfert9_rehearsal' : process.env.ALLOW_RESTORED_LOCAL_UAT === 'true' ? 'dbwins_worldfert9' : 'dbwins_worldfert9_local_uat';
  const expectedUser = isRehearsal ? 'wf_uat_migrator' : 'wf_uat_app';

  const actualDb = fields['database'] || fields['initial catalog'] || '';
  if (actualDb.toLowerCase() !== expectedDb.toLowerCase()) {
    throw new Error(`SECURITY_ERROR: Connection string for ${target} must target database "${expectedDb}" (got: "${actualDb}").`);
  }

  const actualUser = fields['uid'] || fields['user id'] || fields['user'] || '';
  if (actualUser.toLowerCase() !== expectedUser.toLowerCase()) {
    throw new Error(`SECURITY_ERROR: Connection string for ${target} must use principal "${expectedUser}" (got: "${actualUser}").`);
  }

  const actualServer = fields['server'] || fields['data source'] || fields['address'] || '';
  const sLower = actualServer.toLowerCase();
  const validServers = ['amyou-yoga7\\v2008r2', 'localhost\\v2008r2', '(local)\\v2008r2'];
  if (!validServers.includes(sLower)) {
    throw new Error(`SECURITY_ERROR: Connection string for ${target} must target local instance "AMYOU-YOGA7\\V2008R2" (got: "${actualServer}").`);
  }
}

async function validateStartupTargetIdentity(readerPool, ownerPool, target) {
  const isRehearsal = target === 'local_rehearsal';
  const targetType = isRehearsal ? 'rehearsal' : 'uat';
  const isMigratorOp = isRehearsal || process.env.DB_OPERATION === 'migration';
  const operation = isMigratorOp ? 'migrator' : 'runtime';
  const query = `
    SELECT 
      DB_NAME() AS dbName,
      @@SERVERNAME AS serverName,
      SUSER_SNAME() AS loginName,
      ORIGINAL_LOGIN() AS originalLogin,
      SERVERPROPERTY('ProductVersion') AS productVersion,
      CONNECTIONPROPERTY('net_transport') AS netTransport,
      IS_SRVROLEMEMBER('sysadmin') AS isSysadmin,
      IS_SRVROLEMEMBER('securityadmin') AS isSecurityadmin,
      IS_SRVROLEMEMBER('serveradmin') AS isServeradmin,
      IS_SRVROLEMEMBER('dbcreator') AS isDbcreator,
      HAS_PERMS_BY_NAME(null, null, 'CONTROL SERVER') AS hasControlServer,
      HAS_DBACCESS('dbwins_worldfert9') AS prodAccess,
      HAS_DBACCESS('dbwins_worldfert9') AS hasProdAccess,
      (SELECT COUNT(*) FROM sys.databases WHERE name NOT IN ('master','tempdb','model','msdb', DB_NAME()) AND HAS_DBACCESS(name) = 1) AS otherUserDbCount;
  `;

  const readerRes = await readerPool.request().query(query);
  const readerRow = readerRes.recordset && readerRes.recordset[0];
  validateLocalTargetRecord(readerRow, process.env, { targetType, operation });

  const ownerRes = await ownerPool.request().query(query);
  const ownerRow = ownerRes.recordset && ownerRes.recordset[0];
  validateLocalTargetRecord(ownerRow, process.env, { targetType, operation });
}

function localUatConfig() {
  const connStr = process.env.LOCAL_UAT_CONNECTION_STRING;
  if (process.env.ALLOW_RESTORED_LOCAL_UAT === 'true' && connStr) throw new Error('Restored localhost UAT requires structured connection fields');
  if (connStr) {
    validateLocalConnectionString(connStr, 'local_uat');
    return { connectionString: connStr, pool: { max: 10, min: 0, idleTimeoutMillis: 30000 } };
  }
  const isMigrator = process.env.DB_OPERATION === 'migration';
  const server = process.env.LOCAL_UAT_SERVER || 'AMYOU-YOGA7\\V2008R2';
  const db = process.env.LOCAL_UAT_DB || (process.env.ALLOW_RESTORED_LOCAL_UAT === 'true' ? 'dbwins_worldfert9' : 'dbwins_worldfert9_local_uat');
  const user = isMigrator
    ? (process.env.LOCAL_UAT_MIGRATOR_USER || process.env.LOCAL_UAT_USER || 'wf_uat_migrator')
    : (process.env.LOCAL_UAT_USER || 'wf_uat_app');
  const pwd = isMigrator
    ? (process.env.LOCAL_UAT_MIGRATOR_PASSWORD || process.env.LOCAL_UAT_PASSWORD)
    : process.env.LOCAL_UAT_PASSWORD;
  const allowedRestoredLogins = ['wf_uat_app', 'wf_uat_migrator'];
  if (process.env.ALLOW_RESTORED_LOCAL_UAT === 'true' && (server.toLowerCase() !== 'amyou-yoga7\\v2008r2' || db !== 'dbwins_worldfert9' || !allowedRestoredLogins.includes(user))) throw new Error('Restored localhost connection tuple mismatch');
  if (!pwd) {
    throw new Error('SECURITY_ERROR: Missing password for local_uat; implicit Windows authentication fallback is prohibited.');
  }
  const connectionString =
    `Driver={SQL Server Native Client 10.0};Server=lpc:${server};Database=${db};` +
    `Uid=${user};Pwd={${pwd}};`;
  return { connectionString, pool: { max: 10, min: 0, idleTimeoutMillis: 30000 } };
}

function localRehearsalConfig() {
  const connStr = process.env.LOCAL_REHEARSAL_CONNECTION_STRING;
  if (connStr) {
    validateLocalConnectionString(connStr, 'local_rehearsal');
    return { connectionString: connStr, pool: { max: 10, min: 0, idleTimeoutMillis: 30000 } };
  }
  const server = process.env.LOCAL_REHEARSAL_SERVER || 'AMYOU-YOGA7\\V2008R2';
  const db = process.env.LOCAL_REHEARSAL_DB || 'dbwins_worldfert9_rehearsal';
  const user = process.env.LOCAL_REHEARSAL_USER || 'wf_uat_migrator';
  const pwd = process.env.LOCAL_REHEARSAL_PASSWORD;
  if (!pwd) {
    throw new Error('SECURITY_ERROR: Missing password for local_rehearsal; implicit Windows authentication fallback is prohibited.');
  }
  const connectionString =
    `Driver={SQL Server Native Client 10.0};Server=${server};Database=${db};` +
    `Uid=${user};Pwd={${pwd}};`;
  return { connectionString, pool: { max: 10, min: 0, idleTimeoutMillis: 30000 } };
}

// registry: target -> { readerPool, ownerPool, ready }
const CONFIG_BY_TARGET = {
  local: localConfig,
  remote: remoteConfig,
  remote_b: remoteBConfig,
  local_uat: localUatConfig,
  local_rehearsal: localRehearsalConfig,
  onprem: (dbName, poolRole = 'owner') => onpremConnectionConfig(process.env, process.env.DB_OPERATION === 'migration' ? 'migration' : 'runtime', nativeDriver, dbName, poolRole),
};
const registry = {};
// Only onprem supports a per-session database; other targets ignore dbName.
function registryKey(target, dbName) { return target === 'onprem' && dbName ? `onprem::${dbName}` : target; }
function makeTarget(target, dbName = null, maxConnections = null) {
  if (process.env.LOCAL_ONLY_MODE === 'true' && target !== 'local_uat') throw new Error('LOCAL_ONLY_MODE prohibits this database target');
  const cfgFn = CONFIG_BY_TARGET[target];
  if (!cfgFn) throw new Error(`ปลายทางฐานข้อมูลไม่รู้จัก: ${target}`);
  // ⚠ ต้องสร้าง config แยก object ต่อ pool — msnodesqlv8 mutate config (แชร์ object → pool ที่ 2 hang)
  const config = (poolRole = 'owner') => {
    const value = cfgFn(dbName, poolRole);
    if (maxConnections !== null) value.pool = { ...value.pool, max: maxConnections };
    return value;
  };
  const readerPool = new RuntimePool(config('reader'));
  const ownerPool  = new RuntimePool(config('owner'));
  // Handle pool-level errors so they don't become uncaught exceptions that corrupt process state
  readerPool.on('error', (e) => console.error(`[DB] readerPool (${target}) error:`, e.message));
  ownerPool.on('error',  (e) => console.error(`[DB] ownerPool (${target}) error:`, e.message));
  const ready = Promise.all([readerPool.connect(), ownerPool.connect()])
    .then(async () => {
      if (target === 'local_uat' || target === 'local_rehearsal') {
        await validateStartupTargetIdentity(readerPool, ownerPool, target);
      }
      if (target === 'onprem') await assertOnpremPools(readerPool, ownerPool, process.env, dbName);
      console.log(`✓ DB pools connected — ${registryKey(target, dbName)}`);
    })
    .catch(e => {
      console.error(`✗ DB ${registryKey(target, dbName)} connect failed:`, e.message);
      readerPool.close().catch(() => {});
      ownerPool.close().catch(() => {});
      throw e;
    });
  return { readerPool, ownerPool, ready };
}
function pools(target, dbName) {
  const store = als.getStore();
  const t = target || store?.target || DEFAULT_TARGET;
  // The per-session database applies only to onprem; the default target keeps the primary.
  const db = t === 'onprem' ? (dbName !== undefined ? dbName : store?.dbName || null) : null;
  const key = registryKey(t, db);
  if (!registry[key]) {
    const entry = makeTarget(t, db);
    // ถ้าต่อไม่ติด ให้เคลียร์ออกเพื่อ retry ครั้งถัดไป (ไม่ค้าง promise reject)
    entry.ready.catch(() => { if (registry[key] === entry) delete registry[key]; });
    registry[key] = entry;
  }
  return registry[key];
}
function getTarget() { return als.getStore()?.target || DEFAULT_TARGET; }
function getDbName() { return als.getStore()?.dbName || null; }

// ── helpers (เลือก pool ตาม target ปัจจุบัน) ──────────────────
async function query(text, inputs = {}) {
  const pl = pools();
  const metrics = require('./services/performance-metrics');
  await metrics.measure('db.reader.ready', () => pl.ready);
  const req = pl.readerPool.request();
  for (const [k, { type, value }] of Object.entries(inputs)) req.input(k, type, value);
  const actualText = nativeDriver ? text : `SET ARITHABORT ON; SET ANSI_WARNINGS ON; ${text}`;
  return (await metrics.measure('db.reader.query', () => req.query(actualText))).recordset;
}
/**
 * เขียนข้อมูลใน dbo (WINSpeed) — ต้องใช้ ownerPool ไม่ใช่ readerPool
 *
 * query() ด้านบนใช้ readerPool และคืนเฉพาะ .recordset จึงใช้เขียนไม่ได้ด้วยสองเหตุผล
 *   1. readerPool อาจถูกตั้งสิทธิ์อ่านอย่างเดียวในบางสภาพแวดล้อม
 *   2. ไม่มี rowsAffected ให้ตรวจว่ามีแถวถูกแก้จริงหรือไม่
 *
 * คืน result object เต็มเหมือน wfQuery เพื่อให้ตรวจ rowsAffected ได้
 */
async function dboWrite(text, inputs = {}) {
  const pl = pools();
  await pl.ready;
  const req = pl.ownerPool.request();
  for (const [k, { type, value }] of Object.entries(inputs)) req.input(k, type, value);
  const actualText = nativeDriver ? text : `SET ARITHABORT ON; SET ANSI_WARNINGS ON; ${text}`;
  return await req.query(actualText);
}

async function wfQuery(text, inputs = {}) {
  const pl = pools();
  const metrics = require('./services/performance-metrics');
  await metrics.measure('db.owner.ready', () => pl.ready);
  const req = pl.ownerPool.request();
  for (const [k, { type, value }] of Object.entries(inputs)) req.input(k, type, value);
  const actualText = nativeDriver ? text : `SET ARITHABORT ON; SET ANSI_WARNINGS ON; ${text}`;
  return await metrics.measure('db.owner.query', () => req.query(actualText));
}

/**
 * Read-only query helper with wfQuery's exact return shape ({ recordset, recordsets, rowsAffected }).
 * On `onprem` runtime it routes to `readerPool` (respecting the AsyncLocalStorage DB target/dbName),
 * leaving `ownerPool` free for writes & transactions. Falls back cleanly to `wfQuery` in local/mock/test modes.
 */
async function wfReadQuery(text, inputs = {}) {
  const currentExports = require.cache[__filename]?.exports || module.exports;
  const target = typeof currentExports.getTarget === 'function' ? currentExports.getTarget() : getTarget();
  if (target !== 'onprem' || currentExports.wfQuery !== wfQuery) {
    return currentExports.wfQuery(text, inputs);
  }
  const pl = typeof currentExports.pools === 'function' ? currentExports.pools() : pools();
  if (!pl?.readerPool) return currentExports.wfQuery(text, inputs);
  const metrics = require('./services/performance-metrics');
  await metrics.measure('db.reader.ready', () => pl.ready);
  const req = pl.readerPool.request();
  for (const [k, { type, value }] of Object.entries(inputs)) req.input(k, type, value);
  const actualText = nativeDriver ? text : `SET ARITHABORT ON; SET ANSI_WARNINGS ON; ${text}`;
  return await metrics.measure('db.reader.query', () => req.query(actualText));
}
async function wfTransaction(fn, { isolationLevel, onRollbackConfirmed } = {}) {
  const pl = pools();
  await pl.ready;
  const tx = new sql.Transaction(pl.ownerPool);
  await tx.begin(isolationLevel);
  // A transaction that asks for an isolation level (the serializable ones) holds range
  // locks, some on tables WinSpeed users write to. Bound its own lock waits so it cannot
  // keep those locks for an unbounded time. WF_SERIALIZABLE_LOCK_TIMEOUT_MS=0 turns it off.
  const configured = Number(process.env.WF_SERIALIZABLE_LOCK_TIMEOUT_MS);
  const lockTimeoutMs = isolationLevel == null ? null
    : (Number.isSafeInteger(configured) && configured >= 0 ? configured : 10000);
  // A commit failure may be ambiguous even when rollback resolves. Only
  // clean external staging after a confirmed pre-commit rollback.
  return require('./services/transaction-execution').runTransaction(tx, fn, onRollbackConfirmed, { lockTimeoutMs });
}

// The global Rebate fence must not occupy the normal primary owner pool while
// business operations wait for that same pool. Keep a separate, bounded pair
// of pools with the same on-prem identity verification and shutdown lifecycle.
async function rebateFenceTransaction(fn, primaryDatabase) {
  const primary = String(process.env.ONPREM_DB_NAME || '').trim();
  if (DEFAULT_TARGET !== 'onprem' || !primary || String(primaryDatabase || '').trim().toLowerCase() !== primary.toLowerCase()) {
    throw Object.assign(new Error('REBATE_RESET_PRIMARY_INVALID'), { code: 'REBATE_RESET_PRIMARY_INVALID', status: 503 });
  }
  const key = `rebate-fence::${primary.toLowerCase()}`;
  if (!registry[key]) {
    const entry = makeTarget('onprem', primary, 4);
    registry[key] = entry;
    entry.ready.catch(() => { if (registry[key] === entry) delete registry[key]; });
  }
  const entry = registry[key];
  await entry.ready;
  const tx = new sql.Transaction(entry.ownerPool);
  await tx.begin();
  try {
    const result = await fn(tx);
    await tx.commit();
    return result;
  } catch (err) {
    try { await tx.rollback(); } catch (_) {}
    throw err;
  }
}

// รัน callback ภายใต้ DB target ที่กำหนด (ใช้ใน middleware)
function runWithTarget(target, fn, dbName = null) {
  const t = validateTarget(target);
  return als.run({ target: t, dbName: t === 'onprem' ? dbName : null }, fn);
}
// Run fn with the session's database overridden, keeping the current target (onprem only).
function runWithDb(dbName, fn) {
  const store = als.getStore() || {};
  const t = store.target || DEFAULT_TARGET;
  return als.run({ ...store, target: t, dbName: t === 'onprem' ? (dbName || null) : null }, fn);
}

async function closeAll() {
  const promises = [];
  let closedPools = 0;
  const closedTargets = [];
  for (const [target, entry] of Object.entries(registry)) {
    if (entry?.readerPool) {
      promises.push(entry.readerPool.close().catch(() => {}));
      closedPools++;
    }
    if (entry?.ownerPool) {
      promises.push(entry.ownerPool.close().catch(() => {}));
      closedPools++;
    }
    closedTargets.push(target);
    delete registry[target];
  }
  await Promise.all(promises);
  return { success: true, closedPools, closedTargets };
}

// A bounded, one-off connection for IT diagnostics; never enters the runtime pool registry.
function createOnpremProbePool(env, database) {
  const config = onpremConnectionConfig(env, 'runtime', nativeDriver, database);
  return new sql.ConnectionPool({ ...config, connectionTimeout:6000, requestTimeout:6000,
    pool:{max:1,min:0,idleTimeoutMillis:1000} });
}

module.exports = {
  sql, query, dboWrite, wfQuery, wfReadQuery, wfTransaction, rebateFenceTransaction, runWithTarget, runWithDb, getTarget, getDbName, pools, closeAll,
  DEFAULT_TARGET,
  createOnpremProbePool,
  parseConnectionString,
  validateLocalConnectionString,
  CONFIG_BY_TARGET,
  // backward-compat: pool ของ default target (ใช้โดย scripts + /admin/migrate) — lazy loaded
  get readerPool() { return pools(DEFAULT_TARGET).readerPool; },
  get ownerPool() { return pools(DEFAULT_TARGET).ownerPool; },
  get readerReady() { return pools(DEFAULT_TARGET).ready; },
  get ownerReady() { return pools(DEFAULT_TARGET).ready; },
};

