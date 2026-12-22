// store/backup.js — 备份 / 恢复：整卷状态导出、事务替换、覆盖前快照与字段封装
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { encryptText, decryptText } = require('../crypto');
const {
  DATA_DIR, CONFIG_FILE, USERS_FILE, ACCOUNTS_FILE, ALERTS_FILE,
  readJson, writeJson, writeJsonSet,
} = require('./fsx');
const {
  getConfig, getEncKey, resetConfigCache, bumpStateEpoch,
} = require('./config');
const { loadUsers, resetUsersCache } = require('./users');
const { loadAccounts, resetAccountsCache } = require('./accounts');
const { loadAlerts, resetAlertsCache } = require('./alerts');

// ---------- 备份 / 恢复：整卷状态（不含追加型日志） ----------
// 只导出「状态文件」：config / users / accounts / alerts。
// 审计与告警历史是流水账，塞进备份包会让体积失控，恢复它们也没有意义（那是留痕，不是配置）。

/** 深拷贝当前全部状态（原始结构，含密文与密钥——调用方负责包裹加密） */
function dumpState() {
  return {
    config: JSON.parse(JSON.stringify(getConfig())),
    users: JSON.parse(JSON.stringify(loadUsers())),
    accounts: JSON.parse(JSON.stringify(loadAccounts())),
    alerts: JSON.parse(JSON.stringify(loadAlerts())),
  };
}

/** 丢弃内存缓存后重新从磁盘读取——恢复之后必须走一遍，等于"用磁盘上的数据重启一次" */
function reloadState() {
  bumpStateEpoch();
  resetConfigCache();
  resetAccountsCache();
  resetUsersCache();
  resetAlertsCache();
  getConfig();
  loadUsers();
  loadAccounts();
  loadAlerts();
  return true;
}

/** 覆盖前快照：把当前状态文件复制到 DATA_DIR/pre-restore-<tag>/，中途出错可人工回退 */
const MAX_SNAPSHOTS = 3;

function snapshotState(tag) {
  const dir = path.join(DATA_DIR, `pre-restore-${tag}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const files = [];
  for (const f of [CONFIG_FILE, USERS_FILE, ACCOUNTS_FILE, ALERTS_FILE]) {
    if (!fs.existsSync(f)) continue;
    const dst = path.join(dir, path.basename(f));
    fs.copyFileSync(f, dst);
    try { fs.chmodSync(dst, 0o600); } catch { /* Windows 可能不支持 */ }
    files.push(path.basename(f));
  }
  // 只留最近 3 份：快照里是旧凭据的密文 + 加密主密钥，堆多了既占地方也扩大失窃面
  try {
    const mine = path.basename(dir);
    const olds = fs.readdirSync(DATA_DIR)
      .filter((f) => f.startsWith('pre-restore-') && f !== mine)
      .sort(); // 目录名自带时间戳，字典序即时间序
    while (olds.length > MAX_SNAPSHOTS - 1) {
      fs.rmSync(path.join(DATA_DIR, olds.shift()), { recursive: true, force: true });
    }
  } catch { /* 清理失败不影响本次恢复 */ }
  return { dir, files };
}

/** 用主密钥封装一个字段（AAD 绑定用途，防止密文被搬到别的字段上） */
function sealField(text, aad) { return encryptText(text, getEncKey(), aad); }
function openField(payload, aad) { return decryptText(payload, getEncKey(), aad); }

/** 读写额外的数据文件（如 autobackup.json）：复用同一套原子写、.bak 与损坏 fail-fast */
function readDataFile(name, fallback) {
  if (!/^[\w.-]+\.json$/.test(name)) throw new Error(`非法的数据文件名: ${name}`);
  return readJson(path.join(DATA_DIR, name), fallback);
}

function writeDataFile(name, obj) {
  if (!/^[\w.-]+\.json$/.test(name)) throw new Error(`非法的数据文件名: ${name}`);
  writeJson(path.join(DATA_DIR, name), obj);
  return true;
}

/**
 * 用给定状态整体替换磁盘内容。
 * 先写盘、写成功后才切换内存视图——避免"内存已是新数据、磁盘还是旧数据"的中间态。
 * 全部写完后重新从磁盘加载一遍，等于验证「写进去的东西读得回来」。
 * 跨文件事务回滚：四个文件必须作为**一个事务**落盘——旧实现是四次独立原子写，第 3 次失败会停在
 * "新 config（新 encKey）+ 旧 accounts（旧密文）"，所有 Token 永久解不开，
 * 而故障要到下次重启才爆发。
 */
function replaceState(state) {
  writeJsonSet([
    [CONFIG_FILE, state.config],
    [USERS_FILE, state.users],
    [ACCOUNTS_FILE, state.accounts],
    [ALERTS_FILE, state.alerts],
  ]);
  return reloadState();
}

module.exports = {
  dumpState, replaceState, snapshotState, reloadState, readDataFile, writeDataFile,
  sealField, openField,
};
