// store/config.js — config.json 装载/损坏恢复、密钥派生缓存与状态代数（stateEpoch）
'use strict';
const clock = require('../clock');
const fs = require('node:fs');
const crypto = require('node:crypto');
const {
  hashPassword, deriveKey, decryptText, randomId, SCRYPT_N,
} = require('../crypto');
const {
  CONFIG_FILE, USERS_FILE, ACCOUNTS_FILE, readJson, writeJson, pushRecovery,
} = require('./fsx');

// ---------- config ----------
let config = null;
let encKeyCache = null;
// b04 / N-02：整库状态代数。恢复备份会整批换掉用户与授权，进程级缓存靠它判断"该作废了"。
let stateEpoch = 0;
function getStateEpoch() { return stateEpoch; }

/**
 * 配置缺失回退：`config.json` 缺失 ≠ 首次启动。
 *
 * `readJson()` 把所有 ENOENT 都当"新装"，于是部分恢复 / 误删 / 单文件挂载漏配这类
 * **只丢一个文件**的事故，会被静默当成全新实例：生成新的 encKey，而 accounts.json 里
 * 的密文还是旧钥匙的——全部 Token 同时解不开，界面却提示"删除账户重新录入"，
 * 等于把人推向销毁唯一可恢复副本的方向。
 *
 * 判定依据只有一个：同目录是否已有 users.json / accounts.json。有，就说明这台实例
 * 曾经初始化过，此时只允许"从 .bak 恢复"或"停服"，绝不生成新密钥。
 */
function configBackupText() {
  try {
    const txt = fs.readFileSync(`${CONFIG_FILE}.bak`, 'utf8');
    const parsed = JSON.parse(txt); // 必须可解析，否则不算可用
    if (!parsed || typeof parsed.encKey !== 'string' || !parsed.encKey) return null;
    return txt;
  } catch {
    return null;
  }
}

/**
 * b03 / N-06：这条密钥能不能解开 accounts.json 里已有的密文。
 *
 * 配置缺失回退只保证"不凭空换钥匙"，但它默认 `.bak` 就是与 accounts 同代的那一份。
 * 恢复动作可能只回滚 config.json（于是拿到更早一代的钥匙），此时"能解析"不等于"能用"——
 * 启动后每个账户都会 409，而用户看到的第一句提示是"删除账户重新录入"。
 * 所以在**采用**任何非当前配置之前，先用它解一条真密文。
 * 没有可校验样本（accounts 不存在/为空/无 token）时视为通过：此时没有可损坏的东西。
 */
function keyOpensAccounts(encKeyHex) {
  let accs;
  try {
    accs = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'));
  } catch {
    return { ok: true, checked: 0 };
  }
  if (!Array.isArray(accs) || !accs.length) return { ok: true, checked: 0 };
  // token 是密文信封（对象），不是字符串——旧写法只认字符串，导致"永远没有可校验样本"
  const sample = accs.find((a) => a && a.token && typeof a.id === 'string');
  if (!sample) return { ok: true, checked: 0 };
  try {
    decryptText(sample.token, deriveKey(encKeyHex), sample.id);
    return { ok: true, checked: 1 };
  } catch {
    return { ok: false, checked: 1, account: sample.name || sample.cfAccountId || sample.id };
  }
}

function configGenerationMismatch(probe, source) {
  return new Error(
    `config.json 缺失，可用的候选配置来自 ${source}，但它的 encKey 解不开 accounts.json 里的令牌` +
    `（样本账户：${probe.account || '未知'}）。\n` +
    '  拒绝启动：这说明它与当前凭据不是同一代，继续用会得到"新密钥 + 旧密文"的组合。\n' +
    '  恢复办法（任选其一，改完再重启）：\n' +
    '    1) 用备份包恢复：在另一台实例上恢复 pre-restore-* 快照或 .cfbackup，再拷回整个数据卷；\n' +
    '    2) 确认原密钥：设置 ENCRYPTION_KEY 为保存令牌时使用的那把密钥后重启；\n' +
    '    3) 确认要放弃全部已存凭据时，手工移走 users.json 与 accounts.json 后再启动（会重新初始化）。\n' +
    '  服务已停止，避免覆盖既有数据。'
  );
}

function assertConfigPresentOrRecoverable() {
  if (fs.existsSync(CONFIG_FILE)) return;
  const hasUsers = fs.existsSync(USERS_FILE);
  const hasAccounts = fs.existsSync(ACCOUNTS_FILE);
  if (!hasUsers && !hasAccounts) return; // 真正的首次启动

  const envKey = process.env.ENCRYPTION_KEY || '';
  const bakTxt = configBackupText();
  const bakCfg = bakTxt ? JSON.parse(bakTxt) : null;

  // ① 环境变量提供了密钥：钥匙不随数据卷走，重建配置不会换钥匙。
  //    b03 修正：这种部署下配置缺失回退的"一律拒启"是过度反应（会把可用的实例拦在门外），
  //    但仍要证明这把环境密钥真的能解开现有密文。
  if (envKey) {
    const probe = keyOpensAccounts(envKey);
    if (!probe.ok) throw configGenerationMismatch(probe, 'ENCRYPTION_KEY（环境变量）');
    // U12：有 .bak 就沿用其中的 jwtSecret 等，但 encKey 必须用**通过探测的环境密钥**。
    // 旧实现直接写回 bakCfg：.bak 若是更早一代（encKey 不同），环境密钥会被静默丢弃，
    // 随后所有 Token 解密失败——与本分支"密钥由环境提供则 continue"的前提自相矛盾。
    if (bakCfg) writeJson(CONFIG_FILE, { ...bakCfg, encKey: envKey });
    console.error(
      '[store] config.json 缺失，但 ENCRYPTION_KEY 由环境提供且能解开现有令牌，继续启动' +
      `${bakCfg ? '（已用 .bak 重建配置文件）' : '（将按环境变量重建配置文件）'}。`
    );
    return;
  }

  // ② 没有环境密钥：只能采用 .bak，且先用它解一条真密文证明代数一致
  if (bakCfg) {
    const probe = keyOpensAccounts(bakCfg.encKey);
    if (!probe.ok) throw configGenerationMismatch(probe, 'config.json.bak');
    writeJson(CONFIG_FILE, bakCfg);
    pushRecovery({
      file: 'config.json',
      at: clock.iso(),
      corrupt: null,
      fromBackup: true,
      rebuilt: true,
      reason: '主文件缺失（非损坏），已用 config.json.bak 重建，encKey 保持不变',
    });
    console.error(
      '[store] config.json 缺失，已用 config.json.bak 重建（encKey 未变，已存 Token 仍可解密）；' +
      '若这不是你预期的操作，请检查数据卷挂载或最近的恢复动作。'
    );
    return;
  }

  const others = [hasUsers ? 'users.json' : null, hasAccounts ? 'accounts.json' : null].filter(Boolean);
  throw new Error(
    `数据文件 config.json 缺失，但同目录仍有 ${others.join(' / ')}，说明本实例曾经初始化过。\n` +
    '  拒绝启动：生成新密钥会让已存 Token 与 R2 Secret 永久解不开（不可恢复）。\n' +
    '  恢复办法（任选其一，改完再重启）：\n' +
    `    1) 把 config.json.bak 复制成 config.json —— 前提是它属于同一代数据；\n` +
    '    2) 用备份包恢复：在另一台实例上恢复 pre-restore-* 快照或 .cfbackup，再拷回整个数据卷；\n' +
    '    3) 若密钥由环境变量提供（ENCRYPTION_KEY），直接设置后重启即可，不需要 config.json；\n' +
    '    4) 确认确实要放弃全部已存凭据时，手工移走 users.json 与 accounts.json 后再启动（会重新初始化）。\n' +
    '  服务已停止，避免覆盖既有数据。'
  );
}

function loadConfig() {
  assertConfigPresentOrRecoverable();
  config = readJson(CONFIG_FILE, null);
  if (!config) {
    const adminUser = process.env.ADMIN_USER || 'admin';
    const envPass = process.env.ADMIN_PASSWORD || '';
    // 未显式提供密码时生成随机强口令，仅打印一次，并强制首登改密
    const generated = !envPass;
    const adminPass = envPass || crypto.randomBytes(15).toString('base64url');
    const { salt, hash } = hashPassword(adminPass);
    config = {
      version: 2,
      adminUser,
      passSalt: salt,
      passHash: hash,
      passN: SCRYPT_N,
      jwtSecret: process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex'),
      encKey: process.env.ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex'),
      sessionVersion: randomId(12),
      mustChangePassword: generated,
      createdAt: clock.iso(),
    };
    writeJson(CONFIG_FILE, config);
    if (generated) {
      console.log('\n' + '='.repeat(66));
      console.log('  已生成初始管理员账号（首次登录后请立即修改密码）');
      console.log(`  用户名: ${adminUser}`);
      console.log(`  密码  : ${adminPass}`);
      console.log('  该密码仅显示这一次；也可通过 ADMIN_PASSWORD 环境变量预先指定。');
      console.log('='.repeat(66) + '\n');
    }
  } else {
    let changed = false;
    if (!config.version) { config.version = 2; changed = true; }
    if (!config.sessionVersion) { config.sessionVersion = randomId(12); changed = true; }
    if (config.mustChangePassword === undefined) { config.mustChangePassword = false; changed = true; }
    if (changed) writeJson(CONFIG_FILE, config);
    try { fs.chmodSync(CONFIG_FILE, 0o600); } catch { /* noop */ }
  }
  return config;
}

function getConfig() {
  if (!config) loadConfig();
  return config;
}

function saveConfig() { writeJson(CONFIG_FILE, config); }

// 密钥派生结果缓存：避免每个请求都做一次 KDF
function getEncKey() {
  const cfg = getConfig();
  if (!encKeyCache || encKeyCache.src !== cfg.encKey) {
    encKeyCache = { src: cfg.encKey, key: deriveKey(cfg.encKey) };
  }
  return encKeyCache.key;
}

function resetConfigCache() {
  config = null;
  encKeyCache = null;
}

function bumpStateEpoch() {
  stateEpoch += 1;
  return stateEpoch;
}

module.exports = {
  getStateEpoch, bumpStateEpoch, loadConfig, getConfig, saveConfig, getEncKey,
  resetConfigCache,
};
