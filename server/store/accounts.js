// store/accounts.js — 凭据（Token 密文信封 / R2 S3 凭据）与用户-凭据/域名访问判定
'use strict';
const { encryptText, decryptText, randomId } = require('../crypto');
const { ACCOUNTS_FILE, readJson, writeJson } = require('./fsx');
const { getEncKey } = require('./config');
const { loadUsers, saveUsers } = require('./users');
const { pruneAlertAccount } = require('./alerts');

// ---------- accounts ----------
let accounts = null;

function loadAccounts() {
  if (accounts === null) {
    accounts = readJson(ACCOUNTS_FILE, []);
    if (!Array.isArray(accounts)) {
      throw new Error('accounts.json 结构异常（应为数组），服务停止以避免覆盖数据。');
    }
  }
  return accounts;
}

function saveAccounts() { writeJson(ACCOUNTS_FILE, accounts); }

function publicAccount(a) {
  const out = {
    id: a.id,
    name: a.name,
    cfAccountId: a.cfAccountId || null,
    cfAccountName: a.cfAccountName || null,
    email: a.email || null,
    verified: !!a.verified,
    verifiedAt: a.verifiedAt || null,
    createdAt: a.createdAt,
    r2: null,
  };
  if (a.r2 && a.r2.accessKeyId) {
    const ak = String(a.r2.accessKeyId);
    out.r2 = {
      configured: true,
      accessKeyIdMasked: ak.length > 10 ? `${ak.slice(0, 6)}…${ak.slice(-4)}` : ak,
      endpoint: a.r2.endpoint || null,
      addedAt: a.r2.addedAt || null,
    };
  }
  return out;
}

function listAccounts() { return loadAccounts().map(publicAccount); }

function addAccount({ name, token, cfAccountId, cfAccountName, email }) {
  const id = randomId();
  const enc = encryptText(token, getEncKey(), id); // AAD 绑定 id
  const acc = {
    id,
    name: name || cfAccountName || '未命名账户',
    cfAccountId: cfAccountId || null,
    cfAccountName: cfAccountName || null,
    email: email || null,
    token: enc,
    verified: false,
    createdAt: new Date().toISOString(),
  };
  loadAccounts().push(acc);
  saveAccounts();
  return publicAccount(acc);
}

function findRaw(id) { return loadAccounts().find((a) => a.id === id) || null; }

function updateAccount(id, patch) {
  const acc = findRaw(id);
  if (!acc) return null;
  if (typeof patch.name === 'string' && patch.name.trim()) acc.name = patch.name.trim().slice(0, 64);
  if (typeof patch.cfAccountId === 'string') {
    acc.cfAccountId = patch.cfAccountId;
    acc.cfAccountName = patch.cfAccountName || acc.cfAccountName;
  }
  if (patch.email !== undefined) acc.email = patch.email;
  saveAccounts();
  return publicAccount(acc);
}

function replaceToken(id, token) {
  const acc = findRaw(id);
  if (!acc) return null;
  acc.token = encryptText(token, getEncKey(), id);
  acc.verified = false;
  acc.verifiedAt = null;
  saveAccounts();
  return publicAccount(acc);
}

function removeAccount(id) {
  const list = loadAccounts();
  const idx = list.findIndex((a) => a.id === id);
  if (idx < 0) return false;
  list.splice(idx, 1);
  saveAccounts();

  // 清理用户授权中的悬空引用，避免删除后残留"幽灵授权"
  try {
    const us = loadUsers();
    let changed = false;
    us.forEach((u) => {
      if (u.scope && Array.isArray(u.scope.accountIds) && u.scope.accountIds.includes(id)) {
        u.scope.accountIds = u.scope.accountIds.filter((x) => x !== id);
        changed = true;
      }
    });
    if (changed) saveUsers();
  } catch { /* 迁移未完成等异常场景下跳过 */ }

  try { pruneAlertAccount(id); } catch { /* alerts.json 尚未初始化时跳过 */ }

  return true;
}

/** 细粒度授权：管理员恒可访问；只读账号按 scope 判定（all=false 且列表为空 ⇒ 无权访问任何凭据） */
function userCanAccessAccount(user, accId) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  const scope = user.scope || {};
  if (scope.all !== false) return true;
  return (scope.accountIds || []).includes(accId);
}

/**
 * 某用户在某凭据下可见的域名集合。
 * 返回 null 表示「不限域名」，返回空 Set 表示「id 白名单为空」——调用方必须区分这两者。
 * 注意：空 Set 不一定等于「零可见」，因为还可能有通配模式（见 zonePatterns / matchZonePattern），
 * 最终判定请用 server/zoneaccess.js 的 allows()。
 */
function zoneAllowList(user, accId) {
  if (!user) return new Set();
  if (user.role === 'admin') return null;
  if (!userCanAccessAccount(user, accId)) return new Set();
  const scope = user.scope || {};
  if (scope.zoneMode !== 'list') return null;
  return new Set(scope.zoneIds || []);
}

/** 该用户在该凭据下声明的通配模式（不含 id 白名单）；与 zoneAllowList 配合使用 */
function zonePatterns(user, accId) {
  if (!user || user.role === 'admin') return [];
  if (!userCanAccessAccount(user, accId)) return [];
  const scope = user.scope || {};
  if (scope.zoneMode !== 'list') return [];
  return Array.isArray(scope.zonePatterns) ? scope.zonePatterns : [];
}
function userCanAccessZone(user, accId, zoneId) {
  const allow = zoneAllowList(user, accId);
  return allow === null || allow.has(String(zoneId || '').toLowerCase());
}
function setVerified(id, verified) {
  const acc = findRaw(id);
  if (!acc) return null;
  acc.verified = !!verified;
  acc.verifiedAt = verified ? new Date().toISOString() : null;
  saveAccounts();
  return acc.verified;
}

// ---------- R2（S3 兼容凭据） ----------
// R2 的 S3 API 使用独立的 Access Key / Secret，不能复用 Cloudflare API Token，
// 因此单独存一份，Secret 用 AAD = `<id>:r2` 绑定到该账户记录。

function setR2Creds(id, { accessKeyId, secretAccessKey, endpoint }) {
  const acc = findRaw(id);
  if (!acc) return null;
  acc.r2 = {
    accessKeyId,
    secret: encryptText(secretAccessKey, getEncKey(), `${id}:r2`),
    endpoint: endpoint || null,
    addedAt: new Date().toISOString(),
  };
  saveAccounts();
  return publicAccount(acc);
}

function getR2Creds(id) {
  const acc = findRaw(id);
  if (!acc) {
    const e = new Error('账户不存在');
    e.code = 'E_ACCOUNT_NOT_FOUND';
    e.status = 404;
    throw e;
  }
  if (!acc.r2 || !acc.r2.accessKeyId) {
    const e = new Error('该凭据尚未配置 R2 的 S3 Access Key，无法浏览对象。');
    e.code = 'E_R2_NOT_CONFIGURED';
    e.status = 400;
    throw e;
  }
  let secretAccessKey;
  try {
    secretAccessKey = decryptText(acc.r2.secret, getEncKey(), `${id}:r2`);
  } catch {
    const e = new Error('R2 密钥解密失败：ENCRYPTION_KEY 与保存时不一致。');
    e.code = 'E_DECRYPT';
    e.status = 409;
    throw e;
  }
  return {
    accessKeyId: acc.r2.accessKeyId,
    secretAccessKey,
    endpoint: acc.r2.endpoint || null,
    accountId: acc.cfAccountId || null,
  };
}

function clearR2Creds(id) {
  const acc = findRaw(id);
  if (!acc) return false;
  delete acc.r2;
  saveAccounts();
  return true;
}

/** 返回 {token} 或抛出带 code 的错误，用于区分「账户不存在」与「密钥不匹配」 */
function getAccountToken(id) {
  const acc = findRaw(id);
  if (!acc) {
    const e = new Error('账户不存在');
    e.code = 'E_ACCOUNT_NOT_FOUND';
    e.status = 404;
    throw e;
  }
  try {
    return decryptText(acc.token, getEncKey(), id);
  } catch {
    const e = new Error(
      '令牌解密失败：ENCRYPTION_KEY 与保存令牌时不一致。请使用原密钥启动，或删除该账户后重新录入 Token。'
    );
    e.code = 'E_DECRYPT';
    e.status = 409;
    throw e;
  }
}

function resetAccountsCache() { accounts = null; }


module.exports = {
  loadAccounts, saveAccounts, publicAccount, listAccounts, addAccount, findRaw,
  updateAccount, replaceToken, removeAccount, setVerified, setR2Creds, getR2Creds,
  clearR2Creds, getAccountToken, userCanAccessAccount, zoneAllowList, zonePatterns,
  userCanAccessZone, resetAccountsCache,
};
