// autobackup.js — 定时把加密备份包推到 S3 兼容存储（R2 / AWS S3 / MinIO …）
//
// 为什么值得单独做：手动导出这件事，忘了就等于没有备份。而"拷数据卷"又要停机、还带着明文密钥。
// 这里的做法是复用 v3.1 的加密包（口令加密、可跨机器恢复），按周期 PUT 到对象存储，并按份数淘汰旧的。
//
// 三条约束：
//   · 口令与 S3 Secret 都用主密钥加密后落盘（AAD 绑定用途），接口永不回显
//   · 上传走内存 Buffer，不落临时文件（容器根文件系统是只读的）
//   · 备份失败只影响 lastRun，不影响主服务；失败原因写审计
//
// 第四条（v3.4）：口令可以**不落在数据卷里**。默认从 `autobackup.json` 读密文，
// 但那样"数据卷 + 主密钥"同时泄露就能解开远端所有备份。改用
// AUTOBACKUP_PASSPHRASE / AUTOBACKUP_PASSPHRASE_FILE 注入后，卷里没有口令，
// 拷走整卷也解不开已经推到对象存储的那些包。
'use strict';
const s3 = require('./s3');
const webdav = require('./webdav');
const store = require('./store');
const backup = require('./backup');
const { httpError, monoMs } = require('./util');
const {
  FILE, AAD_SECRET, AAD_WEBDAV, AAD_PASS, KEY_RE, PASS_ENV, PASS_FILE_ENV, CMD_ENV,
  BUCKET_RE, normalize, checkPrefix,
} = require('./autobackup-config');
const {
  cmdConfigured, loadPassCommand, externalPass, hasPassphrase, resolvePassphrase,
  setResolvedHook,
} = require('./autobackup-pass');
const { stamp, listOwn, pruneOld, webdavDirUrl, pruneWebdav } = require('./autobackup-ops');

// ---------- 持久化 ----------
let state = null;
let loadError = null;

function load() {
  if (state) return state;
  let raw = null;
  try {
    raw = store.readDataFile(FILE, null);
  } catch (e) {
    // 文件损坏：readJson 已把它备份成 .corrupt-*，这里不覆盖（保留现场），只是先停摆
    loadError = e.message;
    raw = null;
  }
  state = normalize(raw);
  return state;
}

function save() {
  store.writeDataFile(FILE, state);
}

function isWebdav(st) {
  return st.target === 'webdav';
}

function configured(st) {
  const ext = externalPass();
  // 口令命令还在跑时不能算"就绪"，但也不该报"缺口令"——那是还没解析完
  if (ext.pending) return false;
  return readiness(st).length === 0;
}

function readiness(st) {
  const missing = [];
  const ext = externalPass();
  if (isWebdav(st)) {
    if (!st.webdav.url) missing.push('WebDAV 地址');
    if (!st.webdav.username) missing.push('用户名');
    if (!st.webdav.password) missing.push('密码');
  } else {
    if (!st.s3.endpoint) missing.push('端点');
    if (!st.s3.bucket) missing.push('存储桶');
    if (!st.s3.accessKeyId || !st.s3.secret) missing.push('Access Key');
  }
  // F-03：存量配置可能是空串（旧版本允许），必须显式报缺，否则会静默按整桶淘汰
  if (!st.prefix) missing.push('对象前缀');
  if (ext.error) missing.push(`备份口令（${ext.error}）`);
  else if (!ext.pending && !hasPassphrase(st)) missing.push('备份口令');
  return missing;
}

/** WebDAV 凭据（密码解密失败要给出可照做的提示，而不是 500） */
function webdavCreds(st) {
  let password;
  try { password = store.openField(st.webdav.password, AAD_WEBDAV); }
  catch { throw httpError(400, 'WebDAV 密码无法解密（主密钥可能已更换），请重新填写'); }
  return { username: st.webdav.username, password };
}

function credsOf(st) {
  let secret;
  try { secret = store.openField(st.s3.secret, AAD_SECRET); }
  catch { throw httpError(400, 'S3 Secret 无法解密（主密钥可能已更换），请重新填写'); }
  return {
    accessKeyId: st.s3.accessKeyId,
    secretAccessKey: secret,
    endpoint: st.s3.endpoint,
    region: st.s3.region || 'auto',
  };
}

function maskAccessKey(k) {
  const s = String(k || '');
  if (!s) return '';
  return s.length > 10 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s;
}

// ---------- 对外视图（永不回显密钥） ----------
function publicState() {
  const st = load();
  return {
    enabled: st.enabled,
    target: st.target,
    intervalHours: st.intervalHours,
    retain: st.retain,
    prefix: st.prefix,
    s3: {
      endpoint: st.s3.endpoint,
      region: st.s3.region,
      bucket: st.s3.bucket,
      accessKeyIdMasked: maskAccessKey(st.s3.accessKeyId),
      hasAccessKey: !!st.s3.accessKeyId,
      hasSecret: !!st.s3.secret,
    },
    webdav: {
      url: st.webdav.url,
      username: st.webdav.username,
      hasPassword: !!st.webdav.password,
    },
    hasPassphrase: hasPassphrase(st),
    // stored = 口令密文在数据卷里；env / file / cmd = 由环境提供，卷里没有
    passphraseSource: externalPass().value ? externalPass().source : (st.passphrase ? 'stored' : null),
    // 命令来源即使还没解析出值也算"托管"——否则界面会允许在命令之外再存一份口令
    passphraseManaged: !!externalPass().value || cmdConfigured(),
    passphrasePending: !!externalPass().pending,
    passphraseError: externalPass().error,
    ready: configured(st),
    missing: readiness(st),
    lastRun: st.lastRun,
    loadError,
    nextRunAt: nextRunAt(),
  };
}

// ---------- 配置 ----------
function updateConfig(patch) {
  // U05：先在一份深拷贝的副本上做全部校验与修改，任何一步抛 400 都不碰模块级 state
  // （旧实现边校验边改 state：后半段失败时内存里已经变了，下次保存还会把非法值落盘）。
  const st = JSON.parse(JSON.stringify(load()));
  const p = patch || {};

  if (p.intervalHours !== undefined) {
    const n = Math.round(Number(p.intervalHours));
    if (!Number.isFinite(n) || n < 1 || n > 720) throw httpError(400, '备份间隔需在 1-720 小时之间');
    st.intervalHours = n;
  }
  if (p.retain !== undefined) {
    const n = Math.round(Number(p.retain));
    if (!Number.isFinite(n) || n < 1 || n > 90) throw httpError(400, '保留份数需在 1-90 之间');
    st.retain = n;
  }
  // b03 / N-09：无论 patch 是否带 prefix，都要校验**最终生效的那个前缀**。
  // 旧实现只在 `p.prefix !== undefined` 时校验，于是存量空串可以一直留着，
  // 直到有人清了输入框才报错——而 readiness 只是"不启动"，不是"说清楚为什么"。
  const effectivePrefix = p.prefix !== undefined ? p.prefix : st.prefix;
  if (!effectivePrefix) {
    throw httpError(400, '对象前缀不能为空：请先填一个前缀（如 cf-console/）再保存，否则淘汰动作会作用到整桶');
  }
  st.prefix = checkPrefix(effectivePrefix);

  if (p.s3 && typeof p.s3 === 'object') {
    const s = p.s3;
    if (s.endpoint !== undefined) {
      const raw = String(s.endpoint || '').trim();
      // 复用 S3 客户端的端点校验：只允许 http(s)、不带凭据/路径/查询串、默认要求 https
      st.s3.endpoint = raw ? s3.normalizeEndpoint(raw) : '';
    }
    if (s.region !== undefined) {
      const r = String(s.region || '').trim();
      if (r && !/^[a-z0-9-]{2,32}$/.test(r)) throw httpError(400, '区域名格式非法（如 auto / us-east-1）');
      st.s3.region = r || 'auto';
    }
    if (s.bucket !== undefined) {
      const b = String(s.bucket || '').trim();
      if (b && !BUCKET_RE.test(b)) throw httpError(400, '存储桶名不合法（3-63 位小写字母/数字/点/连字符）');
      st.s3.bucket = b;
    }
    if (s.accessKeyId !== undefined) {
      const a = String(s.accessKeyId || '').trim();
      if (a && (a.length < 8 || a.length > 128)) throw httpError(400, 'Access Key ID 长度不合法');
      st.s3.accessKeyId = a;
    }
    if (s.secret !== undefined && String(s.secret || '') !== '') {
      const sec = String(s.secret);
      if (sec.length < 8 || sec.length > 256) throw httpError(400, 'Secret Access Key 长度不合法');
      st.s3.secret = store.sealField(sec, AAD_SECRET);
    }
  }

  if (p.target !== undefined) {
    const t = String(p.target || '').trim();
    if (t !== 's3' && t !== 'webdav') throw httpError(400, '备份目标只能是 s3 或 webdav');
    // 切换目标时**不清空**另一个目标的配置：切回去不用重填凭据
    st.target = t;
  }

  if (p.webdav && typeof p.webdav === 'object') {
    const w = p.webdav;
    if (w.url !== undefined) {
      const raw = String(w.url || '').trim();
      st.webdav.url = raw ? webdav.normalizeBaseUrl(raw) : '';
    }
    if (w.username !== undefined) {
      const u = String(w.username || '').trim();
      if (u && (u.length > 200 || /[\r\n]/.test(u))) throw httpError(400, 'WebDAV 用户名不合法');
      st.webdav.username = u;
    }
    if (w.password !== undefined && String(w.password || '') !== '') {
      const pass = String(w.password);
      if (pass.length < 4 || pass.length > 256) throw httpError(400, 'WebDAV 密码长度需在 4-256 之间');
      st.webdav.password = store.sealField(pass, AAD_WEBDAV);
    }
  }

  // 已启用时切目标：新目标必须配齐，否则会出现"看起来还在备份，其实一直失败"
  if (p.target !== undefined && st.enabled) {
    const missing = readiness(st);
    if (missing.length) throw httpError(400, `切换目标前请先补全：${missing.join(' / ')}`);
  }

  if (p.passphrase !== undefined && String(p.passphrase || '') !== '') {
    const ext = externalPass();
    if (ext.value || (cmdConfigured() && !ext.error)) {
      // 外部提供的口令是"唯一真相"，允许界面覆盖会造成两处不一致（下次重启又变回去）
      const from = ext.source === 'cmd'
        ? `命令 ${CMD_ENV}`
        : `环境变量 ${ext.source === 'file' ? PASS_FILE_ENV : PASS_ENV}`;
      throw httpError(400, `备份口令由${from}提供，不能在界面修改`);
    }
    backup.assertPassphrase(p.passphrase); // 与手动导出同一套口令规则
    st.passphrase = store.sealField(String(p.passphrase), AAD_PASS);
  }

  if (p.enabled !== undefined) {
    const want = p.enabled === true;
    if (want) {
      const missing = readiness(st);
      if (missing.length) throw httpError(400, `启用前请先补全：${missing.join(' / ')}`);
    }
    st.enabled = want;
  }

  state = st; // 全部校验通过后才整体替换
  save();
  schedule();
  return publicState();
}

// F12：互斥标志带租约。一次卡住（旧版 webdav 在响应体超限时永不 settle）会让
// running 永久为真，自动备份再也不跑、手动触发永远 409，只能重启。
//
// R2-5：租约带持有者令牌（leaseSeq）+ 单调时钟，写法与 alerts / logforward 一致。
// 时长按"评估间隔"推导：max(30min, 3×间隔)。自动备份的间隔可以是小时级（默认 24h），
// 直接乘 3 会得到 72 小时租约——卡住一次就三天不再备份，比原来的 10 分钟更糟。
// 因此对上限做 2 小时钳制：足够覆盖最坏的一次上传（对象超时 + WebDAV 重试），
// 又不会把 stale 释放变成"等三天"。
const LEASE_FLOOR_MS = 30 * 60 * 1000;
const LEASE_CEIL_MS = 2 * 60 * 60 * 1000;
function leaseMs(st) {
  const hours = Math.max(1, Number(st && st.intervalHours) || 24);
  return Math.min(Math.max(LEASE_FLOOR_MS, 3 * hours * 3600 * 1000), LEASE_CEIL_MS);
}
let running = false;
let runningSince = 0;   // 单调毫秒
let leaseSeq = 0;

async function runOnce(meta = {}) {
  // U07：开头对配置做一次不可变快照，全程只用快照。运行期间管理员可能在界面改了
  // 前缀/目标/桶（updateConfig 会替换 state），若后续上传/淘汰继续读 load() 会出现
  // 「前半段按旧配置加密、后半段按新前缀上传/淘汰」的错位。
  const st = JSON.parse(JSON.stringify(load()));
  const lease = leaseMs(st);
  if (running) {
    const age = monoMs() - runningSince;
    if (age < lease) throw httpError(409, '已有备份任务在进行，请稍后再试');
    console.error(
      `[autobackup] stale lease released (owner=${leaseSeq}, age=${Math.round(age / 1000)}s)，强制释放互斥锁`
    );
  }
  const mine = ++leaseSeq;
  running = true;
  runningSince = monoMs();
  const started = Date.now();
  const trigger = meta.trigger || 'manual';
  try {
    const missing = readiness(st);
    if (missing.length) throw httpError(400, `自动备份尚未配置完整：${missing.join(' / ')}`);
    const pass = (await resolvePassphrase(st)).value;

    const pkg = await backup.exportPackage(pass);
    const text = JSON.stringify(pkg);
    const name = `cf-console-backup-${stamp()}.cfbackup`;
    let key;
    let pruned;

    if (isWebdav(st)) {
      const creds = webdavCreds(st);
      // 前缀目录不存在就逐级创建：PUT 到不存在的集合上会 409
      await webdav.ensureCollection(st.webdav.url, st.prefix, creds);
      const dirUrl = webdavDirUrl(st);
      await webdav.putFile(`${dirUrl}${encodeURIComponent(name)}`, text, creds);
      key = `${st.prefix}${name}`;
      pruned = await pruneWebdav(dirUrl, st, creds, name);
    } else {
      const creds = credsOf(st);
      key = `${st.prefix}${name}`;
      await s3.putObject({
        creds, bucket: st.s3.bucket, key, body: text, contentType: 'application/json',
      });
      pruned = await pruneOld(creds, st, key);
    }

    const rec = {
      at: new Date().toISOString(), ok: true, key,
      target: st.target,
      bytes: Buffer.byteLength(text, 'utf8'), elapsedMs: Date.now() - started,
      trigger, pruned,
    };
    // lastRun 回写到当前活状态（不是快照），其余配置字段保持管理员刚刚保存的新值
    const live = load();
    live.lastRun = rec;
    save();
    store.audit({
      action: 'autobackup-run', ok: true, ip: meta.ip, user: meta.user,
      key, bytes: rec.bytes, pruned, trigger,
    });
    return { ...rec, counts: pkg.counts };
  } catch (e) {
    const rec = {
      at: new Date().toISOString(), ok: false, error: String(e.message || '').slice(0, 300),
      elapsedMs: Date.now() - started, trigger,
    };
    try {
      const live = load();
      live.lastRun = rec;
      save();
    } catch { /* 记录失败也不能影响主流程 */ }
    store.audit({
      action: 'autobackup-run', ok: false, ip: meta.ip, user: meta.user,
      error: rec.error, trigger,
    });
    // 配置类问题按 400 返回，上传/网络问题按 502
    throw Object.assign(e, { status: e.status || 502, lastRun: rec });
  } finally {
    // R2-5：只有当前持有者能解锁——被接管的旧任务结束时 leaseSeq 已经是别人的号。
    if (leaseSeq === mine) {
      running = false;
      runningSince = 0;
    }
  }
}

/** 只读探测：能不能列出该前缀（验证端点 / 凭据 / 桶 / 权限） */
async function testConnection() {
  const st = JSON.parse(JSON.stringify(load()));
  // 只读探测用不到口令：口令坏了不该连"测试连接"都做不了
  const missing = readiness(st).filter((m) => !m.startsWith('备份口令'));
  if (missing.length) throw httpError(400, `请先补全：${missing.join(' / ')}`);

  if (isWebdav(st)) {
    const creds = webdavCreds(st);
    try {
      await webdav.testCollection(st.webdav.url, creds);
      // 前缀目录可能还不存在（第一次备份才创建），这里不算失败，只报 0 份
      let existing = 0;
      try {
        existing = (await webdav.listCollection(webdavDirUrl(st), creds)).filter((f) => KEY_RE.test(f.name)).length;
      } catch { existing = 0; }
      return { ok: true, existing, url: st.webdav.url, prefix: st.prefix, target: 'webdav' };
    } catch (e) {
      throw Object.assign(new Error(`连接失败：${e.message}`), { status: 502 });
    }
  }

  const creds = credsOf(st);
  let objects;
  try {
    objects = await listOwn(creds, st);
  } catch (e) {
    throw Object.assign(new Error(`连接失败：${e.message}`), { status: 502 });
  }
  return { ok: true, existing: objects.length, bucket: st.s3.bucket, prefix: st.prefix, target: 's3' };
}

// ---------- 调度 ----------
let timer = null;

function nextRunAt() {
  const st = state;
  if (!st || !st.enabled || !configured(st) || !timer) return null;
  const ms = st.intervalHours * 3600 * 1000;
  const lastAt = st.lastRun && st.lastRun.at ? Date.parse(st.lastRun.at) : NaN;
  // 与 schedule() 保持同一套口径：到点即触发时，"下次"就是从此刻起算
  const at = Number.isFinite(lastAt) ? Math.max(lastAt + ms, Date.now()) : Date.now() + ms;
  return new Date(at).toISOString();
}

let schedSeq = 0; // 调度世代号：重排/停止都会让旧回调的续排逻辑失效

function schedule() {
  if (timer) { clearTimeout(timer); timer = null; }
  const seq = ++schedSeq;
  const st = load();
  if (!st.enabled || !configured(st)) return;
  const ms = st.intervalHours * 3600 * 1000;
  // 关键：剩余的等待时间要按「上次运行 + 周期」算，而不是每次启动都重新等一个完整周期。
  // 否则一个每天重启一次的容器 + 24 小时间隔，会永远等不到第一次备份。
  const lastAt = st.lastRun && st.lastRun.at ? Date.parse(st.lastRun.at) : NaN;
  const wait = Number.isFinite(lastAt) ? Math.max(0, lastAt + ms - Date.now()) : ms;

  const arm = (delay) => {
    timer = setTimeout(async () => {
      if (seq !== schedSeq) return; // 已被 updateConfig/stop 重排：旧链不得再续排
      try {
        await runOnce({ trigger: 'schedule' });
      } catch (e) {
        console.error(`[cf-console] 自动备份失败: ${e.message}`);
      }
      // U06：runOnce 在途期间若 schedule() 重排过，本次回调属于旧世代，直接退出，
      // 否则会再 arm 一条定时链覆盖新 timer 的引用，造成两条链并存、备份周期翻倍。
      if (seq !== schedSeq) return;
      if (timer) arm(ms); // 之后按完整周期走
    }, delay);
    if (timer.unref) timer.unref();
  };
  arm(wait);
}

function targetLabel(st) {
  return isWebdav(st)
    ? `${st.webdav.url}${st.prefix || ''}`
    : `${st.s3.bucket}${st.prefix ? `/${st.prefix}` : ''}`;
}

function start() {
  const st = load();
  if (loadError) {
    console.error(`[cf-console] 自动备份配置损坏，已停用：${loadError}`);
    return;
  }

  const finish = () => {
    const ext = externalPass();
    if (ext.error) {
      console.error(`[cf-console] ${ext.error}（自动备份在口令修好之前不会执行）`);
    } else if (ext.value) {
      // 只说来源，绝不打印口令本身
      const from = ext.source === 'cmd'
        ? `命令 ${CMD_ENV}`
        : (ext.source === 'file' ? `文件 ${PASS_FILE_ENV}` : `环境变量 ${PASS_ENV}`);
      console.log(`[cf-console] 自动备份口令来自${from}：数据卷内不保存明文，整卷泄露也解不开已上传的备份。`);
    }
    schedule();
    if (st.enabled && configured(st)) {
      console.log(`[cf-console] 自动备份已启用：每 ${st.intervalHours} 小时 → ${targetLabel(st)}（保留 ${st.retain} 份）`);
    } else if (st.enabled && !ext.pending) {
      console.warn('[cf-console] 自动备份已启用但配置不完整，已跳过调度');
    }
  };

  if (cmdConfigured()) {
    // 先等口令命令跑完再判断就绪：否则启动日志会误报"配置不完整"
    loadPassCommand().then(finish);
    console.log(`[cf-console] 自动备份口令由命令提供（${CMD_ENV}），正在解析…`);
    return;
  }
  finish();
}

setResolvedHook(() => schedule());

function stop() {
  schedSeq += 1; // 让已触发的回调在 await 返回后不再续排
  if (timer) { clearTimeout(timer); timer = null; }
}

module.exports = {
  FILE, PASS_ENV, PASS_FILE_ENV,
  start, stop, schedule, publicState, updateConfig, runOnce, testConnection,
  load, readiness, configured, externalPass, resolvePassphrase,
};
// 仅供断言使用（F-03 的前缀淘汰面必须在 base/fixed 上可复跑）
module.exports.__internals = { checkPrefix, pruneOld };
