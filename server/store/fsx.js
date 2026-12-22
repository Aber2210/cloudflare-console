// store/fsx.js — 数据目录、原子写、多文件事务写与损坏恢复（store 的持久化内核）
'use strict';
const clock = require('../clock');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const ACCOUNTS_FILE = path.join(DATA_DIR, 'accounts.json');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const AUDIT_FILE = path.join(DATA_DIR, 'audit.jsonl');
// 链尾锚点。哈希链只有前向引用，"删最后 N 行"不会破坏任何剩余记录，
// 因此必须有一个**独立于链本身**的"应该有多少条 / 尾哈希是什么"的记录。
const AUDIT_ANCHOR_FILE = path.join(DATA_DIR, 'audit-anchor.json');
const ALERTS_FILE = path.join(DATA_DIR, 'alerts.json');
const ALERT_HISTORY_FILE = path.join(DATA_DIR, 'alert-runs.jsonl');

function ensureDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
}

/**
 * 进程内记录「本次启动做过哪些恢复」。启动是一次性的，因此这里不需要持久化：
 * 它存在的意义是**被看见**（启动日志 + 登录后的界面横幅 + 审计），而不是被查询。
 */
const recoveries = [];
function getRecoveries() { return recoveries.slice(); }

/**
 * 读取 JSON。区分三种情况：
 *   1. 文件不存在 → 用 fallback（首次启动）
 *   2. 文件损坏且 `.bak` 可用 → 从 `.bak` 恢复，记一条 recovery，继续启动
 *   3. 文件损坏且 `.bak` 也不可用 → 备份为 .corrupt-<ts> 并抛出，调用方终止启动
 *
 * 为什么第 2 种情况值得自动恢复：原子写让"半截文件"很少见，但少见不等于不会发生
 * （磁盘满、fsync 后掉电、容器被 SIGKILL、宿主机快照回滚）。此前这种情形的表现是
 * **容器反复重启**——而重启解决不了损坏，只会在编排层刷出一片 CrashLoopBackOff，
 * 直到有人登进机器手动改文件。`.bak` 本来就是每次写入前留下的上一版，让它真的能救一次，
 * 比留一个只写不读的备份更合理。
 *
 * 注意恢复**绝不重建**：若 `.bak` 也读不到，宁可停服，也不能生成新密钥——那会让已存 Token
 * 永久解不开，还可能把管理员口令重置成默认值。
 */
function readJson(file, fallback) {
  let txt;
  try {
    txt = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw new Error(`无法读取 ${path.basename(file)}: ${e.message}`);
  }
  try {
    return JSON.parse(txt);
  } catch (e) {
    const name = path.basename(file);
    const bakFile = `${file}.bak`;
    const corrupt = `${file}.corrupt-${clock.now()}`;
    try { fs.copyFileSync(file, corrupt); fs.chmodSync(corrupt, 0o600); } catch { /* 尽力而为 */ }

    // 尝试上一版；把"没有 .bak"和".bak 也坏了"分开记，错误信息才能说得准
    let bakValue;
    let bakTxt = null;
    let bakState = 'missing';
    try {
      bakTxt = fs.readFileSync(bakFile, 'utf8');
      bakState = 'unparsable';
      bakValue = JSON.parse(bakTxt);
      bakState = 'ok';
    } catch { bakValue = undefined; }

    if (bakValue !== undefined) {
      let rebuilt = false;
      try {
        fs.writeFileSync(file, bakTxt, { mode: 0o600 });
        rebuilt = true;
      } catch { /* 重建失败不阻断：本次进程内仍然可用，只是下次启动还会再走一次恢复 */ }
      recoveries.push({
        file: name,
        at: clock.iso(),
        corrupt: path.basename(corrupt),
        fromBackup: true,
        rebuilt,
        reason: e.message,
      });
      // 必须喊出来：安静的自动恢复会让人以为"什么都没发生"，而这里确实丢了最后一次写入
      console.error(
        `[store] ${name} 已损坏（${e.message}），已从 ${name}.bak 恢复` +
        `${rebuilt ? '并重建主文件' : '（主文件重建失败，下次启动仍会恢复）'}；` +
        `损坏副本：${path.basename(corrupt)}`
      );
      return bakValue;
    }

    const bakWhy = bakState === 'missing'
      ? `同目录也没有 ${name}.bak 可回退`
      : `${name}.bak 同样无法解析`;
    // 只给**走得通**的步骤：没有 .bak 时不要让人去复制一个不存在的文件
    const steps = [];
    if (bakState !== 'missing') steps.push(`把 ${name}.bak 复制成 ${name}（会丢掉最后一次写入）；`);
    steps.push('用备份包恢复：在另一台实例上恢复 pre-restore-* 快照或 .cfbackup，再拷回数据卷；');
    steps.push(`手工修：node -e "JSON.parse(require('fs').readFileSync('${name}','utf8'))" 定位坏在哪。`);
    throw new Error(
      `数据文件 ${name} 已损坏（${e.message}），${bakWhy}。\n` +
      `  已把损坏文件另存为 ${path.basename(corrupt)}（没有覆盖任何东西）。\n` +
      `  恢复办法（任选其一，改完再重启）：\n` +
      steps.map((t, i) => `    ${i + 1}) ${t}`).join('\n') + '\n' +
      `  服务已停止，避免覆盖既有数据。`
    );
  }
}

// 原子写：临时文件（0600）→ fsync → 备份旧文件 → rename
function writeJson(file, obj) {
  ensureDir();
  const tmp = path.join(DATA_DIR, `.${path.basename(file)}.${crypto.randomUUID()}.tmp`);
  const data = JSON.stringify(obj, null, 2);
  let tmpLeft = false;
  try {
    const fd = fs.openSync(tmp, 'w', 0o600);
    tmpLeft = true;
    try {
      fs.writeFileSync(fd, data, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (fs.existsSync(file)) {
      try { fs.copyFileSync(file, `${file}.bak`); } catch { /* 备份失败不阻断写入 */ }
    }
    fs.renameSync(tmp, file);
    tmpLeft = false; // 已改名成功，tmp 不再存在
  } finally {
    // U40：任何一步失败（权限/磁盘满/Windows 占用）都清掉 .tmp，避免数据卷累积含密文/哈希的临时副本
    if (tmpLeft) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* 清理失败不覆盖原始错误 */ }
    }
  }
  try { fs.chmodSync(file, 0o600); } catch { /* Windows 可能不支持 */ }
}

/**
 * 回滚失败时给排障人的动作。快照目录名（pre-restore-<tag>）由 backup.restorePackage 生成，
 * writeJsonSet 不知道它，但数据目录就在手边——直接找最新的一份，比说"请自己找"有用。
 */
function preRestoreHint() {
  let tag = '';
  try {
    const dirs = fs.readdirSync(DATA_DIR).filter((n) => /^pre-restore-/.test(n)).sort();
    tag = dirs.length ? dirs[dirs.length - 1] : '';
  } catch { /* 目录读不到就用通用说法 */ }
  return tag
    ? `请立即用 ${tag} 快照还原后再重启`
    : '请立即用数据目录下的 pre-restore-* 快照还原后再重启';
}

/**
 * 多文件事务写（失败整体回滚）：先把**所有**目标写成 tmp 并 fsync，全部成功后再依次 rename；
 * 任一 rename 失败就用"操作开始前的内存快照"回滚，抛 500。
 *
 * 为什么不能靠 .bak：它只保留"上一版"，而且随时会被下一次 saveXxx 覆盖；
 * 恢复备份是跨文件操作（config 里的 encKey 与 accounts 里的密文必须同属一代），
 * 依赖 .bak 会出现"新密钥 + 旧密文"这种谁也解不开的组合。
 * 因此回滚的唯一依据是本次调用开始时读进内存的原文。
 */
function writeJsonSet(entries) {
  ensureDir();
  const snapshots = entries.map(([file]) => {
    try {
      return { file, existed: true, text: fs.readFileSync(file, 'utf8') };
    } catch (e) {
      if (e.code === 'ENOENT') return { file, existed: false, text: null };
      throw new Error(`无法为 ${path.basename(file)} 建立回滚快照：${e.message}`);
    }
  });

  // ① 全部写 tmp + fsync：这一步失败时磁盘上还没有任何文件被替换，直接放弃即可
  const staged = [];
  try {
    for (const [file, obj] of entries) {
      const tmp = path.join(DATA_DIR, `.${path.basename(file)}.${crypto.randomUUID()}.tmp`);
      // R2-7：**先登记再写**。旧实现只在写成功后 push，于是"第 1 个 tmp 就写失败"
      // 时 catch 里没有任何可清理的项，磁盘上留下一个 0600 的半截临时文件。
      staged.push({ file, tmp });
      const fd = fs.openSync(tmp, 'w', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(obj, null, 2), 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch (e) {
    for (const s of staged) { try { fs.rmSync(s.tmp, { force: true }); } catch { /* 尽力而为 */ } }
    // 此时一个文件都还没被替换，磁盘仍是操作前状态——把它明确说出来，
    // 让调用方（和排障的人）看到的都是同一句"已回滚"，而不是两种口径。
    e.message = `恢复失败，已回滚到操作前状态（未写入任何文件：${e.message}）`;
    e.status = e.status || 500;
    throw e;
  }

  // ② 依次 rename（同一分区内是原子的，但四个文件之间不是——所以需要 ③）
  const renamed = [];
  try {
    for (const s of staged) {
      fs.renameSync(s.tmp, s.file);
      try { fs.chmodSync(s.file, 0o600); } catch { /* Windows 可能不支持 */ }
      renamed.push(s.file);
    }
  } catch (e) {
    // ③ 回滚：逐个尝试，单个失败也继续（能救回三个就不要只救回两个）
    let rollbackFailed = 0;
    const rollbackTmps = [];
    try {
      for (const s of snapshots) {
        try {
          if (s.existed) {
            const tmp = path.join(DATA_DIR, `.${path.basename(s.file)}.${crypto.randomUUID()}.tmp`);
            rollbackTmps.push(tmp); // 回滚前登记临时文件：先登记再写，回滚自身失败时才清得掉
            fs.writeFileSync(tmp, s.text, { mode: 0o600 });
            fs.renameSync(tmp, s.file);
          } else {
            fs.rmSync(s.file, { force: true });
          }
        } catch (err) {
          rollbackFailed += 1;
          console.error(
            `[store] 回滚 ${path.basename(s.file)} 失败（请用 pre-restore-* 快照人工恢复）：${err.message}`
          );
        }
      }
    } finally {
      // 回滚成功的 tmp 已被 rename 消费；失败的会留下一个 0600 且含上一版明文元数据的文件
      for (const t of rollbackTmps) { try { fs.rmSync(t, { force: true }); } catch { /* 尽力而为 */ } }
      for (const s of staged) { try { fs.rmSync(s.tmp, { force: true }); } catch { /* 尽力而为 */ } }
    }
    // R2-6：回滚**自身**失败时，磁盘可能停在"新 encKey + 旧密文"这种混合态。
    // 此时再说"已回滚到操作前状态"就是事实错误——排障的人会就此收工，
    // 直到下次重启发现所有 Token 都解不开。这是诚信问题：宁可怕人，不可骗人。
    const err = rollbackFailed
      ? new Error(
        `恢复失败，且回滚未完全成功（${rollbackFailed} 个文件）。磁盘可能处于混合状态，` +
        `${preRestoreHint()}（${e.message}）`
      )
      : new Error(`恢复失败，已回滚到操作前状态（${e.message}）`);
    err.status = 500;
    err.rollbackFailed = rollbackFailed;
    throw err;
  }

  // ④ .bak 跟着更新成**同一代**：单文件损坏时的自动恢复不能把两代数据拼在一起
  for (const [file] of entries) {
    try {
      fs.copyFileSync(file, `${file}.bak`);
    } catch (e) {
      // R2-8：.bak 是"单文件损坏"这条路上唯一的兜底，静默失败会让它停在上一代，
      // 于是"新密钥 + 旧密文"的老缺陷会在两次故障串联后复活。
      // 主流程（rename）已经成功，这里不能 throw，但必须留一条带文件名的日志。
      console.error(
        `[store] 更新 ${path.basename(file)}.bak 失败（该文件一旦损坏，自动恢复会回落到上一代）：${e.message}`
      );
    }
  }
}

function pushRecovery(rec) { recoveries.push(rec); }

module.exports = {
  DATA_DIR, CONFIG_FILE, ACCOUNTS_FILE, USERS_FILE, AUDIT_FILE, AUDIT_ANCHOR_FILE,
  ALERTS_FILE, ALERT_HISTORY_FILE,
  ensureDir, readJson, writeJson, writeJsonSet, getRecoveries, pushRecovery,
};
