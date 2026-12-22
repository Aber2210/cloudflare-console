// backup.js — 加密备份包：导出 / 检查 / 恢复
//
// 为什么不是「拷数据卷」：数据卷里的 Token 是**用 config.encKey 加密**的，
// 而默认部署下 encKey 就躺在同一个卷里。所以备份包必须做两件事：
//   1. 把 encKey 一起带走（否则恢复出来的 Token 全是解不开的密文）
//   2. 用**操作方提供的口令**重新包裹整包（否则备份文件本身就是一把明文钥匙）
// 口令 → scrypt 派生密钥 → AES-256-GCM 加密，KDF 参数随包保存，换机器/换参数也能解开。
//
// 恢复的三条硬纪律：
//   · 先完整校验，再动磁盘（口令/结构/管理员数量全部过关才写）
//   · 写盘前把当前状态快照到 pre-restore-<ts>/（中途失败可人工回退）
//   · 恢复后轮换 jwtSecret 并换掉每个用户的 sessionVersion（旧会话不能跟着复活）
'use strict';
const clock = require('./clock');
const crypto = require('node:crypto');
const os = require('node:os');

const store = require('./store');
const zoneAccess = require('./zoneaccess');
const { httpError, APP_VERSION } = require('./util');
const { wrapWithPassphraseAsync, unwrapWithPassphraseAsync, randomId } = require('./crypto');

const FORMAT = 'cf-console-backup';
const FORMAT_V = 1;
const AAD = `${FORMAT}:v${FORMAT_V}`;

const MIN_PASS = 10;
const MAX_PASS = 200;
const MAX_PACKAGE_BYTES = 8 * 1024 * 1024;   // 请求体上限（router 也按这个数限制）
const MAX_RECORDS = 10000;                    // 单类记录数上限，防止畸形包把内存吃满

function assertPassphrase(p) {
  if (typeof p !== 'string' || !p) throw httpError(400, '请填写备份口令');
  if (p.length < MIN_PASS) throw httpError(400, `备份口令至少 ${MIN_PASS} 位`);
  if (p.length > MAX_PASS) throw httpError(400, `备份口令不能超过 ${MAX_PASS} 位`);
  if (/^\d+$/.test(p)) throw httpError(400, '备份口令不能是纯数字');
  return p;
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function countsOf(state) {
  const users = Array.isArray(state.users) ? state.users : [];
  return {
    users: users.length,
    admins: users.filter((u) => u.role === 'admin' && !u.disabled).length,
    accounts: Array.isArray(state.accounts) ? state.accounts.length : 0,
    alerts: Array.isArray(state.alerts) ? state.alerts.length : 0,
    viewers: users.filter((u) => u.role === 'viewer').length,
  };
}

/** 当前实例的规模（给恢复页做"将覆盖什么"的对照） */
function currentCounts() {
  const st = store.dumpState();
  return countsOf(st);
}

// ---------- 导出 ----------
async function exportPackage(passphrase) {
  const pass = assertPassphrase(passphrase);
  const state = store.dumpState();
  // 会话签名密钥与全局会话版本不必进包：恢复时一律重新生成。
  // 这样即便备份包连同口令一起泄露，也伪造不出能通过校验的会话令牌。
  delete state.config.jwtSecret;
  delete state.config.sessionVersion;
  const payload = {
    format: FORMAT,
    v: FORMAT_V,
    createdAt: clock.iso(),
    appVersion: APP_VERSION,
    source: { host: os.hostname(), dataDir: store.DATA_DIR },
    counts: countsOf(state),
    state,
  };
  const plain = JSON.stringify(payload);
  const plainBytes = Buffer.byteLength(plain, 'utf8');
  // 导入端按 MAX_PACKAGE_BYTES 校验明文，导出端必须用同一口径拦住，否则会产出"能导出但无法再导入"的包
  if (plainBytes > MAX_PACKAGE_BYTES) {
    throw httpError(400,
      `数据量过大（明文 ${(plainBytes / 1048576).toFixed(1)} MB），超过单包 ${MAX_PACKAGE_BYTES / 1048576} MB 上限，无法导出为可恢复的备份包`);
  }
  const wrapped = await wrapWithPassphraseAsync(plain, pass, AAD);
  const pkg = {
    format: FORMAT,
    v: FORMAT_V,
    createdAt: payload.createdAt,
    appVersion: payload.appVersion,
    counts: payload.counts,
    plainBytes,
    checksum: sha256(plain),
    // 加密信封：口令错误的唯一反馈就是这里解不开
    kdf: wrapped.kdf,
    cipher: wrapped.cipher,
    iv: wrapped.iv,
    tag: wrapped.tag,
    data: wrapped.data,
  };
  // base64 信封会把明文放大约 4/3，而 /backup/inspect|restore 的请求体上限与 decryptPackage 都是
  // MAX_PACKAGE_BYTES：这里按"紧凑 JSON + 包装余量"再校验一次，确保导出的包真的能被再导入。
  const compactBytes = Buffer.byteLength(JSON.stringify(pkg), 'utf8');
  const importOverhead = 64 * 1024;
  if (compactBytes > MAX_PACKAGE_BYTES - importOverhead) {
    throw httpError(400,
      `加密后的备份包约 ${(compactBytes / 1048576).toFixed(1)} MB，超过可重新导入的 `
      + `${(MAX_PACKAGE_BYTES - importOverhead) / 1048576} MB 上限；请清理历史数据后再导出`);
  }
  return pkg;
}

// ---------- 校验 ----------
function validatePayload(p) {
  if (!p || typeof p !== 'object') throw httpError(400, '备份包内容无法识别');
  if (p.format !== FORMAT) throw httpError(400, '这不是本应用的备份包（缺少 format 标识）');
  if (Number(p.v) !== FORMAT_V) throw httpError(400, `备份包格式版本不受支持（v${p.v}）`);
  const st = p.state;
  if (!st || typeof st !== 'object') throw httpError(400, '备份包里没有数据（state 缺失）');

  const { config, users, accounts, alerts } = st;
  if (!config || typeof config !== 'object') throw httpError(400, '备份包里没有 config.json');
  if (!config.encKey) {
    throw httpError(400, '备份包缺少加密主密钥（encKey），恢复后已有 Token 将无法解密');
  }
  if (!Array.isArray(users) || !users.length) throw httpError(400, '备份包里没有任何用户');
  if (!Array.isArray(accounts)) throw httpError(400, '备份包里的凭据（accounts）结构异常');
  if (!Array.isArray(alerts)) throw httpError(400, '备份包里的告警规则结构异常');
  if (users.length > MAX_RECORDS || accounts.length > MAX_RECORDS || alerts.length > MAX_RECORDS) {
    throw httpError(400, '备份包内记录数超出上限');
  }

  const ids = new Set();
  const names = new Set();
  for (const u of users) {
    if (!u || typeof u !== 'object' || !u.id || !u.username) {
      throw httpError(400, '备份包里有结构异常的用户记录');
    }
    if (ids.has(u.id)) throw httpError(400, `备份包里有重复的用户 id（${u.id}）`);
    ids.add(u.id);
    if (names.has(String(u.username).toLowerCase())) {
      throw httpError(400, `备份包里有重复的用户名（${u.username}）`);
    }
    names.add(String(u.username).toLowerCase());
    if (!u.passSalt || !u.passHash) throw httpError(400, `用户 ${u.username} 缺少口令哈希`);
    if (!u.role) u.role = 'viewer';
  }
  if (!users.some((u) => u.role === 'admin' && !u.disabled)) {
    throw httpError(400, '备份包里没有任何启用的管理员，恢复后将无法登录');
  }

  const accIds = new Set();
  for (const a of accounts) {
    if (!a || typeof a !== 'object' || !a.id) throw httpError(400, '备份包里有结构异常的凭据记录');
    if (accIds.has(a.id)) throw httpError(400, `备份包里有重复的凭据 id（${a.id}）`);
    accIds.add(a.id);
    if (!a.token || typeof a.token !== 'object' || !a.token.data) {
      throw httpError(400, `凭据 ${a.name || a.id} 缺少加密 Token`);
    }
  }

  for (const r of alerts) {
    if (!r || typeof r !== 'object' || !r.id || !r.type) {
      throw httpError(400, '备份包里有结构异常的告警规则');
    }
  }
  return st;
}

async function decryptPackage(pkg, passphrase) {
  if (!pkg || typeof pkg !== 'object') throw httpError(400, '备份包内容无法识别');
  if (pkg.format !== FORMAT) throw httpError(400, '这不是本应用的备份包（缺少 format 标识）');
  if (Number(pkg.v) !== FORMAT_V) throw httpError(400, `备份包格式版本不受支持（v${pkg.v}）`);
  const pass = assertPassphrase(passphrase);

  let plain;
  try {
    plain = await unwrapWithPassphraseAsync(pkg, pass, AAD);
  } catch (e) {
    // 口令错 / 包被改过 / KDF 参数异常都收敛成 400，别把内部细节抛给前端
    throw httpError(400, e.message || '备份包无法解密');
  }
  if (Buffer.byteLength(plain, 'utf8') > MAX_PACKAGE_BYTES) {
    throw httpError(400, '备份包解压后体积超出上限');
  }
  if (typeof pkg.checksum === 'string' && pkg.checksum && pkg.checksum !== sha256(plain)) {
    // GCM 已经认证过密文；这一条只用来发现"外层元信息被改过"的包
    throw httpError(400, '备份包校验失败（内容与摘要不一致）');
  }
  let payload;
  try {
    payload = JSON.parse(plain);
  } catch {
    throw httpError(400, '备份包内容不是合法的 JSON');
  }
  validatePayload(payload);
  return payload;
}

/** 只解密校验 + 返回元信息，不写任何东西。前端据此展示"将覆盖什么" */
async function inspectPackage(pkg, passphrase) {
  const payload = await decryptPackage(pkg, passphrase);
  return {
    ok: true,
    createdAt: payload.createdAt || null,
    appVersion: payload.appVersion || null,
    source: payload.source || null,
    // U13：counts 只由服务端按已校验的 state 现算，不信任备份包里可被篡改的 payload.counts
    counts: countsOf(payload.state),
    current: currentCounts(),
    willRotateSessions: true,
  };
}

// ---------- 恢复 ----------
// 口令派生改为异步后，restorePackage 在第一个 await 处会让出事件循环，单线程不再等于"天然互斥"：
// 必须显式加锁，且在第一次 await 之前同步置位，否则两个并发恢复会同时通过检查、交错写状态。
let restoreInFlight = false;

async function restorePackage(pkg, passphrase) {
  if (restoreInFlight) throw httpError(409, '另一项备份恢复正在进行，请稍后再试');
  restoreInFlight = true;
  try {
    // ① 先全部校验（含解密），任何一项不过都不碰磁盘
    const payload = await decryptPackage(pkg, passphrase);
    const st = payload.state;
    const now = clock.iso();

    // ② 覆盖前快照
    const tag = now.replace(/[-:T.Z]/g, '').slice(0, 14);
    let snapshot;
    try {
      snapshot = store.snapshotState(tag);
    } catch (e) {
      throw httpError(500, `恢复前的快照失败，已中止（不会改动任何数据）：${e.message}`);
    }

    // ③ 组装新状态
    const config = { ...st.config };
    // 口令只有一个来源：users.json。旧版本 config 里的口令字段一并丢弃，避免出现两份可用口令
    for (const k of ['passSalt', 'passHash', 'passN', 'mustChangePassword', 'usersMigratedAt']) delete config[k];
    config.version = 2; // 写下去的永远是当前布局（users 独立成文件）
    if (!config.adminUser) config.adminUser = st.users.find((u) => u.role === 'admin').username;
    if (!config.createdAt) config.createdAt = now;
    // 密钥策略：
    //   encKey 必须沿用备份里的（否则 Token 全废）
    //   jwtSecret 轮换成新的（备份期签发的会话令牌立刻失效）
    config.jwtSecret = crypto.randomBytes(32).toString('hex');
    config.sessionVersion = randomId(12);
    config.restoredAt = now;

    // 每个用户的会话版本也换掉：即便 jwtSecret 被还原，旧会话也不会复活
    const users = st.users.map((u) => ({ ...u, sessionVersion: randomId(12) }));

    // ④ 落盘并重新加载（replaceState 内部是跨文件事务：任一失败会回滚到操作前，跨文件事务回滚）
    store.replaceState({ config, users, accounts: st.accounts, alerts: st.alerts });

    // 域名 id → 域名 的反查缓存整批失效（凭据可能整批换了）
    try { zoneAccess.invalidateAll(); } catch { /* 缓存清理失败不影响恢复结果 */ }

    return {
      ok: true,
      restoredAt: now,
      from: { createdAt: payload.createdAt || null, appVersion: payload.appVersion || null },
      counts: countsOf({ users, accounts: st.accounts, alerts: st.alerts }),
      snapshot,
      rotatedSessions: users.length,
    };
  } finally {
    restoreInFlight = false;
  }
}

module.exports = {
  FORMAT, FORMAT_V, MIN_PASS, MAX_PASS, MAX_PACKAGE_BYTES,
  assertPassphrase, exportPackage, inspectPackage, restorePackage, currentCounts,
};
