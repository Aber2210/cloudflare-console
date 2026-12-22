// store/users.js — 多用户账户、角色与细粒度 scope（凭据/域名/写区域）
'use strict';
const crypto = require('node:crypto');
const clock = require('../clock');
const {
  hashPasswordAsync, randomId, SCRYPT_N, encryptText, decryptText,
} = require('../crypto');
const { hashRecoveryCode } = require('../totp');
const { USERS_FILE, readJson, writeJson } = require('./fsx');
const { getConfig, saveConfig, getEncKey } = require('./config');
const { normalizeZonePatterns } = require('./zone-patterns');

// ---------- users（多用户 + 角色） ----------
// 从 v2.4 及更早版本升级时，config.json 里保存着唯一管理员的密码哈希。
// 首次启动会把该账号迁移为 users.json 中的 admin，并**复用同一个 sessionVersion**，
// 因此升级前签发的会话令牌继续有效；迁移完成后 config 中的密码字段被移除，避免出现两份可用的口令。
let users = null;

function loadUsers() {
  if (users !== null) return users;
  users = readJson(USERS_FILE, null);
  if (users === null) {
    const cfg = getConfig();
    if (!cfg.passHash || !cfg.passSalt) {
      throw new Error(
        'users.json 不存在，且 config.json 中没有可迁移的管理员凭据。' +
        '服务停止以避免创建出无口令的账户；请恢复数据卷或删除 data 目录后重新初始化。'
      );
    }
    users = [{
      id: randomId(),
      username: cfg.adminUser || 'admin',
      role: 'admin',
      passSalt: cfg.passSalt,
      passHash: cfg.passHash,
      passN: cfg.passN || SCRYPT_N,
      sessionVersion: cfg.sessionVersion,
      mustChangePassword: !!cfg.mustChangePassword,
      disabled: false,
      createdAt: cfg.createdAt || clock.iso(),
      lastLoginAt: null,
    }];
    writeJson(USERS_FILE, users);

    // 迁移完成：移除 config 中的口令字段，保证口令只有一个可信来源
    let changed = false;
    for (const k of ['passSalt', 'passHash', 'passN', 'mustChangePassword']) {
      if (k in cfg) { delete cfg[k]; changed = true; }
    }
    cfg.usersMigratedAt = clock.iso();
    if (changed || !cfg.usersMigratedAt) saveConfig();
    console.log(`[cf-console] 已将管理员 ${users[0].username} 迁移到多用户存储（users.json）`);
  } else if (!Array.isArray(users)) {
    throw new Error('users.json 结构异常（应为数组），服务停止以避免覆盖数据。');
  }
  return users;
}

function saveUsers() { writeJson(USERS_FILE, users); }

function publicUser(u) {
  const scope = u.scope || {};
  return {
    id: u.id,
    username: u.username,
    role: u.role,
    disabled: !!u.disabled,
    mustChangePassword: !!u.mustChangePassword,
    // 只暴露开关，绝不把密钥密文、恢复码哈希或 lastStep 带出到接口
    totpEnabled: !!u.totpSecretEnc,
    createdAt: u.createdAt,
    lastLoginAt: u.lastLoginAt || null,
    scope: {
      writeAreas: Array.isArray(scope.writeAreas) ? [...scope.writeAreas] : [...DEFAULT_WRITE_AREAS],
      all: scope.all !== false,
      accountIds: Array.isArray(scope.accountIds) ? [...scope.accountIds] : [],
      zoneMode: scope.zoneMode === 'list' ? 'list' : 'all',
      zoneIds: Array.isArray(scope.zoneIds) ? [...scope.zoneIds] : [],
      zonePatterns: Array.isArray(scope.zonePatterns) ? [...scope.zonePatterns] : [],
    },
  };
}

function listUsers() { return loadUsers().map(publicUser); }

function findUserByName(username) {
  return loadUsers().find((u) => u.username === username) || null;
}
function findUserById(id) {
  return loadUsers().find((u) => u.id === id) || null;
}
function countAdmins() {
  return loadUsers().filter((u) => u.role === 'admin' && !u.disabled).length;
}

// 细粒度写权限：editor 角色能写哪些「区域」。其余（凭据、用户、告警、备份、R2 密钥…）一律不允许。
// DEFAULT 刻意**保持只有最初的三块**：区域一旦变多，如果默认值跟着放大，升级就等于给所有新 editor
// 自动加权限——新增区域必须由管理员显式勾选（"升级不改变既有授权"）。
const WRITE_AREAS = ['dns', 'cache', 'workers', 'kv', 'r2', 'd1', 'pages'];
const DEFAULT_WRITE_AREAS = ['dns', 'cache', 'workers'];

function sanitizeWriteAreas(list) {
  if (!Array.isArray(list)) return [...DEFAULT_WRITE_AREAS];
  const picked = [...new Set(list.filter((x) => typeof x === 'string' && WRITE_AREAS.includes(x)))];
  return picked;
}

function normalizeScope(scope, accountIds) {
  const src = (scope && typeof scope === 'object' && !Array.isArray(scope)) ? scope : {};
  let base;
  if (Array.isArray(accountIds)) {
    base = { all: false, accountIds: [...new Set(accountIds.filter((s) => typeof s === 'string' && s))] };
  } else if (src.all === true) {
    base = { all: true, accountIds: [] };
  } else if (Array.isArray(src.accountIds)) {
    base = { all: false, accountIds: [...new Set(src.accountIds.filter((s) => typeof s === 'string' && s))] };
  } else if (src.all === false) {
    // 显式的 all:false 但没给列表 ⇒ 零可见（fail-closed），不能回落到「全部」
    base = { all: false, accountIds: [] };
  } else {
    base = { all: true, accountIds: [] };
  }

  // 域名级限制与凭据级相互独立：可以「全部凭据 + 只看 3 个域名」
  const zoneMode = src.zoneMode === 'list' ? 'list' : 'all';
  const zoneIds = zoneMode === 'list' && Array.isArray(src.zoneIds)
    ? [...new Set(src.zoneIds
      .filter((s) => typeof s === 'string' && /^[a-f0-9]{32}$/i.test(s))
      .map((s) => s.toLowerCase()))]
    : [];
  // 通配模式与 id 白名单并存：模式覆盖「以后新建的子域」，id 覆盖「手工挑的几个」
  const zonePatterns = normalizeZonePatterns(src.zonePatterns, zoneMode);
  // 只对 editor 有意义；admin/viewer 忽略（一个全都能写，一个全都不能写）
  const writeAreas = sanitizeWriteAreas(src.writeAreas);
  return { ...base, zoneMode, zoneIds, zonePatterns, writeAreas };
}

/**
 * 异步 scrypt：改为异步——scrypt 放在请求线程会让整个进程停摆 0.33 秒。
 * 注意重名检查必须在 await **之后**再做一次：await 期间另一个请求可能已经建了同名用户。
 */
async function addUser({ username, password, role, accountIds, scope }) {
  if (findUserByName(username)) {
    const e = new Error('用户名已存在');
    e.status = 409;
    throw e;
  }
  const { salt, hash } = await hashPasswordAsync(password);
  if (findUserByName(username)) {
    const e = new Error('用户名已存在');
    e.status = 409;
    throw e;
  }
  const u = {
    id: randomId(),
    username,
    role: role === 'viewer' ? 'viewer' : (role === 'editor' ? 'editor' : 'admin'),
    passSalt: salt,
    passHash: hash,
    passN: SCRYPT_N,
    sessionVersion: randomId(12),
    mustChangePassword: true, // 新账号首次登录必须改密
    disabled: false,
    scope: normalizeScope(scope, accountIds),
    createdAt: clock.iso(),
    lastLoginAt: null,
  };
  loadUsers().push(u);
  saveUsers();
  return publicUser(u);
}

function updateUser(id, patch) {
  const u = findUserById(id);
  if (!u) return null;
  if (patch.role !== undefined) {
    // 角色写入口校验：store 是唯一的写入口，必须自守。白名单缺 editor 时，admin→editor 的
    // "降权"会静默无效（200 + 仍然持有全部管理员权限）；非法值也必须显式报错，
    // 而不是悄悄跳过——"权限回收失败"不能伪装成成功。
    if (!['admin', 'editor', 'viewer'].includes(patch.role)) {
      const e = new Error('未知角色');
      e.status = 400;
      throw e;
    }
    if (u.role === 'admin' && patch.role !== 'admin' && countAdmins() <= 1) {
      const e = new Error('至少要保留一个启用的管理员');
      e.status = 400;
      throw e;
    }
    u.role = patch.role;
  }
  if (patch.disabled !== undefined) {
    if (patch.disabled && u.role === 'admin' && countAdmins() <= 1) {
      const e = new Error('至少要保留一个启用的管理员');
      e.status = 400;
      throw e;
    }
    u.disabled = !!patch.disabled;
    if (u.disabled) u.sessionVersion = randomId(12); // 立即踢下线
  }
  if (patch.scope !== undefined || patch.accountIds !== undefined) {
    u.scope = normalizeScope(patch.scope, patch.accountIds);
  }
  saveUsers();
  return publicUser(u);
}

async function setUserPassword(id, password) {
  const u = findUserById(id);
  if (!u) return null;
  const { salt, hash } = await hashPasswordAsync(password);
  u.passSalt = salt;
  u.passHash = hash;
  u.passN = SCRYPT_N;
  u.mustChangePassword = false;
  u.sessionVersion = randomId(12); // 该账号所有会话失效
  saveUsers();
  return { ...publicUser(u), sessionVersion: u.sessionVersion };
}

/**
 * U11：登录成功后若账号的 passN 与当前 SCRYPT_N 不同，用当前参数重算并落盘（透明升级）。
 * 不轮换 sessionVersion（登录刚签发的新会话保持有效）。
 */
async function upgradeUserPassIfNeeded(id, password) {
  const u = findUserById(id);
  if (!u || Number(u.passN) === SCRYPT_N) return false;
  const { salt, hash } = await hashPasswordAsync(password);
  u.passSalt = salt;
  u.passHash = hash;
  u.passN = SCRYPT_N;
  saveUsers();
  return true;
}

function bumpUserSession(id) {
  const u = findUserById(id);
  if (!u) return null;
  u.sessionVersion = randomId(12);
  saveUsers();
  return u.sessionVersion;
}

function touchLogin(id) {
  const u = findUserById(id);
  if (!u) return;
  u.lastLoginAt = clock.iso();
  saveUsers();
}

function removeUser(id) {
  const list = loadUsers();
  const idx = list.findIndex((u) => u.id === id);
  if (idx < 0) return false;
  const target = list[idx];
  if (target.role === 'admin' && !target.disabled && countAdmins() <= 1) {
    const e = new Error('不能删除唯一的管理员');
    e.status = 400;
    throw e;
  }
  list.splice(idx, 1);
  saveUsers();
  return true;
}

// ---------- TOTP 两步验证 ----------
// 存储约定：secret 用卷内 encKey 做 AES-256-GCM 加密（AAD 绑定 user.id，防密文跨用户搬运）；
// 恢复码只存 SHA-256 哈希与 usedAt（明文只在启用响应里出现一次）；lastStep 用于 RFC 6238 防重放。
// 当前只依赖 encKey + config 的备份包恢复链路会随包带走 encKey，因此恢复后密钥仍可解密；
// 旧 users.json 没有这些字段即视为未启用，完全兼容。
const totpAad = (u) => `${u.id}:totp`;

function setTotpPending(id, secret) {
  const u = findUserById(id);
  if (!u) return false;
  u.totpPendingEnc = encryptText(secret, getEncKey(), totpAad(u));
  saveUsers();
  return true;
}

function getTotpPendingSecret(id) {
  const u = findUserById(id);
  if (!u || !u.totpPendingEnc) return null;
  try { return decryptText(u.totpPendingEnc, getEncKey(), totpAad(u)); } catch { return null; }
}

function getTotpSecret(id) {
  const u = findUserById(id);
  if (!u || !u.totpSecretEnc) return null;
  try { return decryptText(u.totpSecretEnc, getEncKey(), totpAad(u)); } catch { return null; }
}

/** 确认启用：pending 密文转正（不重新加密，密文与 AAD 不变）、写入恢复码哈希与 lastStep */
function enableTotp(id, recoveryHashes, lastStep) {
  const u = findUserById(id);
  if (!u || !u.totpPendingEnc) return false;
  u.totpSecretEnc = u.totpPendingEnc;
  delete u.totpPendingEnc;
  u.totpRecovery = (Array.isArray(recoveryHashes) ? recoveryHashes : [])
    .map((hash) => ({ hash, usedAt: null }));
  u.totpLastStep = Number.isInteger(lastStep) && lastStep >= 0 ? lastStep : 0;
  saveUsers();
  return true;
}

function clearTotpFields(u) {
  delete u.totpSecretEnc;
  delete u.totpPendingEnc;
  delete u.totpRecovery;
  delete u.totpLastStep;
}

function disableTotp(id) {
  const u = findUserById(id);
  if (!u) return false;
  clearTotpFields(u);
  saveUsers();
  return true;
}

// 管理员重置（清掉 active 与 pending 两态）
const resetTotp = disableTotp;

function getTotpLastStep(id) {
  const u = findUserById(id);
  return u && Number.isInteger(u.totpLastStep) ? u.totpLastStep : 0;
}

function setTotpLastStep(id, step) {
  const u = findUserById(id);
  if (!u || !Number.isInteger(step) || step < 0) return false;
  u.totpLastStep = step;
  saveUsers();
  return true;
}

/** 消费一个未使用的恢复码：遍历全部未用项并恒定时间比较，命中才标记 usedAt */
function consumeRecoveryCode(id, code) {
  const u = findUserById(id);
  if (!u || !Array.isArray(u.totpRecovery) || !u.totpRecovery.length) return false;
  const normalized = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!normalized) return false;
  const want = Buffer.from(hashRecoveryCode(normalized), 'hex');
  let hit = -1;
  for (let i = 0; i < u.totpRecovery.length; i++) {
    const item = u.totpRecovery[i];
    if (!item || item.usedAt) continue;
    const got = Buffer.from(String(item.hash || ''), 'hex');
    const same = got.length === want.length && got.length > 0 && crypto.timingSafeEqual(got, want);
    if (same && hit < 0) hit = i;
  }
  if (hit < 0) return false;
  u.totpRecovery[hit].usedAt = clock.iso();
  saveUsers();
  return true;
}

function totpRecoveryRemaining(user) {
  if (!user || !Array.isArray(user.totpRecovery)) return 0;
  return user.totpRecovery.filter((x) => x && !x.usedAt).length;
}

/** 重新生成恢复码：覆盖全部旧哈希（旧码立即失效），重置 usedAt */
function replaceTotpRecovery(id, recoveryHashes) {
  const u = findUserById(id);
  if (!u || !u.totpSecretEnc) return false;
  u.totpRecovery = (Array.isArray(recoveryHashes) ? recoveryHashes : [])
    .map((hash) => ({ hash, usedAt: null }));
  saveUsers();
  return true;
}

function resetUsersCache() { users = null; }


module.exports = {
  loadUsers, saveUsers, publicUser, listUsers, findUserByName, findUserById,
  countAdmins, WRITE_AREAS, DEFAULT_WRITE_AREAS, sanitizeWriteAreas, normalizeScope,
  addUser, updateUser, setUserPassword, upgradeUserPassIfNeeded, bumpUserSession, touchLogin, removeUser,
  setTotpPending, getTotpPendingSecret, getTotpSecret, enableTotp, disableTotp, resetTotp,
  getTotpLastStep, setTotpLastStep, consumeRecoveryCode, totpRecoveryRemaining, replaceTotpRecovery,
  resetUsersCache,
};
