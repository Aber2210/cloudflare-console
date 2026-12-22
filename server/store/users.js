// store/users.js — 多用户账户、角色与细粒度 scope（凭据/域名/写区域）
'use strict';
const { hashPasswordAsync, randomId, SCRYPT_N } = require('../crypto');
const { USERS_FILE, readJson, writeJson } = require('./fsx');
const { getConfig, saveConfig } = require('./config');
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
      createdAt: cfg.createdAt || new Date().toISOString(),
      lastLoginAt: null,
    }];
    writeJson(USERS_FILE, users);

    // 迁移完成：移除 config 中的口令字段，保证口令只有一个可信来源
    let changed = false;
    for (const k of ['passSalt', 'passHash', 'passN', 'mustChangePassword']) {
      if (k in cfg) { delete cfg[k]; changed = true; }
    }
    cfg.usersMigratedAt = new Date().toISOString();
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
 * F-10：改为异步——scrypt 放在请求线程会让整个进程停摆 0.33 秒。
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
    createdAt: new Date().toISOString(),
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
    // F16：store 是唯一的写入口，必须自守。白名单缺 editor 时，admin→editor 的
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
  u.lastLoginAt = new Date().toISOString();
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

function resetUsersCache() { users = null; }


module.exports = {
  loadUsers, saveUsers, publicUser, listUsers, findUserByName, findUserById,
  countAdmins, WRITE_AREAS, DEFAULT_WRITE_AREAS, sanitizeWriteAreas, normalizeScope,
  addUser, updateUser, setUserPassword, upgradeUserPassIfNeeded, bumpUserSession, touchLogin, removeUser,
  resetUsersCache,
};
