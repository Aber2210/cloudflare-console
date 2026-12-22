// store/jsonl.js — 追加型 JSONL：按尺寸轮转、哈希链与审计锚点、分片读取缓存
'use strict';
const clock = require('../clock');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { ensureDir, DATA_DIR, AUDIT_FILE, AUDIT_ANCHOR_FILE } = require('./fsx');
const { envNum } = require('../util');

// ---------- 追加型 JSONL：按尺寸轮转 + 跨分片读取 ----------
/**
 * 审计与告警历史都是「只追加、只回溯最近一段」的日志。长期运行时单文件会无限增长：
 * 检索要把整文件读进内存、备份越拖越大、坏一行就毁掉全部历史。所以按大小轮转为
 * `audit.jsonl` → `audit.1.jsonl` → `audit.2.jsonl`…，保留最近 AUDIT_KEEP 份。
 * 轮转用 rename（同一分区内是原子操作），不会出现半截文件。
 */
const AUDIT_MAX_BYTES = envNum('AUDIT_MAX_MB', 8, 0, 2048) * 1024 * 1024;
const AUDIT_KEEP = Math.round(envNum('AUDIT_KEEP', 5, 1, 20));
const AUDIT_MAX_READ = Math.round(envNum('AUDIT_MAX_READ', 50000, 100, 500000)); // 单次查询最多回溯的行数
function shardPath(file, n) {
  return file.replace(/\.jsonl$/, `.${n}.jsonl`);
}

// 各文件当前字节数：避免每次 append 都 stat（这是写入频率最高的路径）
const liveSize = new Map();

function fileBytes(file) {
  if (!liveSize.has(file)) {
    let n = 0;
    try { n = fs.statSync(file).size; } catch { n = 0; }
    liveSize.set(file, n);
  }
  return liveSize.get(file);
}

function rotateJsonl(file, keep) {
  try { fs.rmSync(shardPath(file, keep), { force: true }); } catch { /* 不存在则忽略 */ }
  for (let i = keep - 1; i >= 1; i--) {
    const from = shardPath(file, i);
    if (!fs.existsSync(from)) continue;
    try { fs.renameSync(from, shardPath(file, i + 1)); } catch (e) {
      console.error(`[jsonl] 分片改名失败 ${path.basename(from)}: ${e.message}`);
    }
  }
  try { fs.renameSync(file, shardPath(file, 1)); } catch (e) {
    console.error(`[jsonl] 轮转失败 ${path.basename(file)}: ${e.message}`);
  }
  liveSize.set(file, 0);
}

/**
 * 追加型日志的防篡改链。
 *
 * JSONL 是明文追加文件：任何能写数据卷的人都能改一行、删一行，而事后看不出来。
 * 这里给每条记录加两个字段——`p`（上一条的哈希）与 `h`（sha256(p + '|' + 本条内容)）——
 * 于是"改动任意一条"必须同时重算后面全部记录才不露馅，删掉中间一条也会断链。
 *
 * 它不是密码学意义上的不可篡改（对方能整段重算），但能把"悄悄改一条"变成"必须伪造整段"，
 * 再配合定期把链尾哈希抄到别处（例如自动备份的对象名或运维记录），就足以发现篡改。
 * 链是**按分片各自独立**的：轮转出的旧分片保持原有链条，不会因为切分而失效。
 */
const chainCache = new Map(); // file → 最后一条的 h

/**
 * F-02：链尾锚点（`audit-anchor.json`）。
 *
 * 为什么必须有：`p`/`h` 只保证"改中间行会断链"，**删掉最后 N 行不会**——
 * 剩下的记录依然自洽，`verify` 会报"全部完好"。锚点把"应该有多少条、尾哈希是什么"
 * 记在链外面，于是尾部截断和整份删除都会与锚点对不上。
 *
 * 它不是不可篡改：能同时改 audit.jsonl 与锚点的人仍然能伪造。定位不变——
 * 把"悄悄删一行"抬价成"必须同时改两处"，与 README 的表述一致。
 */
let auditAnchor = null;
// b05：锚点节流状态。见 appendJsonl 里的说明。
let anchorDirty = false;
let anchorTimer = null;
const ANCHOR_FLUSH_MS = (() => {
  const n = Number(process.env.AUDIT_ANCHOR_FLUSH_MS);
  return Number.isFinite(n) && n >= 0 && n <= 5000 ? n : 500;
})();

function countLinesAndTail(file) {
  const txt = fs.readFileSync(file, 'utf8');
  const lines = txt.split('\n').filter(Boolean);
  let tail = '';
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const e = JSON.parse(lines[i]);
      if (typeof e.h === 'string') { tail = e.h; break; }
    } catch { /* 半行：继续往前找 */ }
  }
  return { entries: lines.length, tail };
}

/** 读锚点；缺失时用现有文件回填一次（升级场景不能把老数据判成"被篡改"）。 */
function getAuditAnchor() {
  if (auditAnchor) {
    if (anchorDirty) writeAuditAnchor(); // verify/对账前必须先落盘，否则读到落后的锚点
    return auditAnchor;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(AUDIT_ANCHOR_FILE, 'utf8'));
    if (raw && Number.isFinite(raw.entries)) {
      auditAnchor = { entries: Number(raw.entries), tail: String(raw.tail || ''), at: raw.at || null };
      return auditAnchor;
    }
  } catch { /* 缺失或损坏：下面回填 */ }
  if (fs.existsSync(AUDIT_FILE)) {
    try {
      const { entries, tail } = countLinesAndTail(AUDIT_FILE);
      auditAnchor = { entries, tail, at: clock.iso() };
      writeAuditAnchor();
      console.error(`[store] 审计锚点缺失，已按现有 audit.jsonl 回填（${entries} 条）——此前是否被截断无从判断`);
      return auditAnchor;
    } catch { /* 读不到就当作空 */ }
  }
  auditAnchor = { entries: 0, tail: '', at: null };
  return auditAnchor;
}

// b05：启动时主动物化锚点（幂等）。升级后的实例若等到第一次写审计才回填，
// 运维在数据目录里看不到任何证据，无法确认升级是否已接上。
function initAuditAnchor() { return getAuditAnchor(); }

function scheduleAnchorFlush() {
  if (ANCHOR_FLUSH_MS === 0) { writeAuditAnchor(); return; }
  if (anchorTimer) return;
  anchorTimer = setTimeout(() => {
    anchorTimer = null;
    if (anchorDirty) writeAuditAnchor();
  }, ANCHOR_FLUSH_MS);
  if (anchorTimer.unref) anchorTimer.unref();
}

function writeAuditAnchor() {
  if (!auditAnchor) return;
  try {
    ensureDir();
    const tmp = path.join(DATA_DIR, `.audit-anchor.${crypto.randomUUID()}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(auditAnchor, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, AUDIT_ANCHOR_FILE);
    anchorDirty = false;
  } catch (e) {
    // 锚点写不进去不该拖垮审计本身，但必须留痕：否则下一次校验会把正常写入报成截断
    console.error(`[store] 审计锚点写入失败（下次 verify 可能误报截断）：${e.message}`);
  }
}


function chainOf(prev, body) {
  return crypto.createHash('sha256').update(`${prev}|${body}`).digest('hex');
}

/**
 * 从文件末尾按窗口向前找一个可解析的末行并取它的 h（不整文件读：审计文件可以到 8 MB）。
 * U21：窗口从 8 KB 起按 2 倍扩大（上限 1 MB）——旧实现固定读末尾 8 KB，单条审计 >8 KB 时
 * 窗口切在该行中间，JSON.parse 失败得到 h=''；重启后下一条记录以 prev='' 接链，verify 会误报
 * 断链（安全告警假阳性）。窗口左侧若不是文件开头，丢弃被截断的首行（行首必在换行之后）。
 */
function readLastChainHash(file, st) {
  let window = 8192;
  for (;;) {
    const len = Math.min(st.size, window);
    const fd = fs.openSync(file, 'r');
    let text = '';
    try {
      const buf = Buffer.allocUnsafe(len);
      fs.readSync(fd, buf, 0, len, st.size - len);
      text = buf.toString('utf8');
    } finally { fs.closeSync(fd); }
    if (st.size > len) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
    const lines = text.split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const e = JSON.parse(lines[i]);
        return typeof e.h === 'string' ? e.h : '';
      } catch { /* 半行/损坏：继续往前一行 */ }
    }
    if (len >= st.size || window >= 1024 * 1024) return '';
    window *= 2;
  }
}

function lastChainHash(file) {
  let st = null;
  try {
    st = fs.statSync(file);
  } catch {
    chainCache.delete(file); // 文件没了：链从头开始，缓存也必须跟着丢
    return '';
  }
  const cached = chainCache.get(file);
  // b04 / N-01：缓存必须带"文件指纹"。旧实现只记 h，于是运行中外部删掉 / 重写 audit.jsonl 后，
  // 下一条记录仍会挂上旧链尾，verify 立刻报 brokenAt=1——被删的是别人的操作痕迹，
  // 报出来的却是"你自己刚写的那条坏了"（假阳性）。
  if (cached && cached.size <= st.size && cached.mtimeMs === st.mtimeMs) return cached.h;
  let h = '';
  try {
    if (st.size > 0) h = readLastChainHash(file, st);
  } catch { h = ''; }
  chainCache.set(file, { h, size: st.size, mtimeMs: st.mtimeMs });
  return h;
}

function appendJsonl(file, rec, { maxBytes, keep, tag }) {
  try {
    ensureDir();
    const body = JSON.stringify(rec);
    // 键序必须稳定：写入时把 p/h 放在末尾，校验时删除同样两个键再重新序列化即可还原 body
    const build = (prev) => {
      const h = chainOf(prev, body);
      return { h, line: JSON.stringify({ ...rec, p: prev, h }) + '\n' };
    };
    let prev = lastChainHash(file);
    let built = build(prev);
    let bytes = Buffer.byteLength(built.line);
    let size = fileBytes(file);
    const isAudit = file === AUDIT_FILE;
    // 必须在 append 之前取锚点：首次回填时它看到的必须是"写之前"的文件，
    // 否则回填已经数进这一条、下面又加一，锚点会比实际多 1（表现为假截断）
    // 注意：这里不能调 getAuditAnchor()——它发现脏数据会立刻落盘，节流就形同虚设。
    // 已经加载过就直接用内存里的对象；首次才走 getAuditAnchor()（可能触发回填）。
    const anchor = isAudit ? (auditAnchor || getAuditAnchor()) : null;
    // size > 0 才轮转：单条记录本身超过阈值时不至于每写一条就轮一次
    if (maxBytes > 0 && size > 0 && size + bytes > maxBytes) {
      rotateJsonl(file, keep);
      size = 0;
      chainCache.delete(file); // 新分片从空链开始
      // b05：旋转后必须**重新**计算链尾。原先 prev 在旋转前算好，于是新分片的第一条
      // 会挂上一分片的尾哈希，而 verify 按"每片独立"从空链起校验 → 每片都报 brokenAt=1。
      prev = '';
      built = build(prev);
      bytes = Buffer.byteLength(built.line);
      if (isAudit) {
        // 轮转出的旧分片尾部就此冻结；锚点跟着新分片从 0 起算
        anchor.entries = 0;
        anchor.tail = '';
        anchorDirty = true;
        writeAuditAnchor(); // 轮转是"代际切换"，必须立即落盘

      }
    }
    fs.appendFileSync(file, built.line, { encoding: 'utf8', mode: 0o600 });
    liveSize.set(file, size + bytes);
    // 缓存条目要带写后指纹，否则下一次调用会因 mtime 变化而每次都重读尾部
    try {
      const st = fs.statSync(file);
      chainCache.set(file, { h: built.h, size: st.size, mtimeMs: st.mtimeMs });
    } catch { chainCache.delete(file); }
    if (isAudit) {
      // F-02 的锚点，b05 演练后改为**节流落盘**：原先每条审计都 tmp+rename 一次，
      // 3000 条实测 77 秒（约 39 条/秒）——Windows 上每次 rename 都要过一遍杀软。
      // 现在只在内存里推进，最多每 AUDIT_ANCHOR_FLUSH_MS 落一次盘；
      // 掉电最多丢"最后 0.5 秒内的条数"，而 verify 只对"实际少于锚点"告警，
      // 锚点暂时落后不会造成假阳性（只会让极短窗口内的截断暂时看不见）。
      anchor.entries += 1;
      anchor.tail = built.h;
      anchor.at = clock.iso();
      anchorDirty = true;
      scheduleAnchorFlush();
    }
  } catch (e) {
    console.error(`[${tag}] 写入失败:`, e.message);
  }
}

/**
 * 校验审计链。返回每个分片的结果：
 *   { file, entries, chained, legacy, brokenAt }
 * legacy 是"没有链字段"的老记录数量——它们无法校验，但不该被判成失败。
 */
function verifyAuditChain() {
  const files = [];
  if (fs.existsSync(AUDIT_FILE)) files.push(AUDIT_FILE);
  for (let i = 1; i <= AUDIT_KEEP; i++) {
    const p = shardPath(AUDIT_FILE, i);
    if (!fs.existsSync(p)) break;
    files.push(p);
  }
  const out = [];
  let liveTail = '';
  for (const file of files) {
    let txt = '';
    try { txt = fs.readFileSync(file, 'utf8'); } catch { continue; }
    let prev = '';
    let entries = 0;
    let legacy = 0;
    let brokenAt = null;
    const lines = txt.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i]) continue;
      entries += 1;
      let e;
      try { e = JSON.parse(lines[i]); } catch { if (brokenAt === null) brokenAt = entries; continue; }
      if (typeof e.h !== 'string') { legacy += 1; continue; }
      const { h, p, ...rest } = e;
      const expect = chainOf(typeof p === 'string' ? p : '', JSON.stringify(rest));
      if (expect !== h || (typeof p === 'string' && p !== prev)) {
        if (brokenAt === null) brokenAt = entries;
      }
      prev = h;
    }
    if (file === AUDIT_FILE) liveTail = prev;
    out.push({ file: path.basename(file), entries, chained: entries - legacy, legacy, brokenAt });
  }

  // F-02：与链尾锚点对账。链本身只能发现"中间被改/被删"，发现不了尾部截断与整份删除。
  const anchor = getAuditAnchor();
  const live = out.find((r) => r.file === path.basename(AUDIT_FILE));
  const liveEntries = live ? live.entries : 0;
  let tailProblem = null;
  if (anchor.entries > 0) {
    if (!live) {
      tailProblem = 'file-missing';
    } else if (liveEntries < anchor.entries) {
      tailProblem = 'truncated';
    } else if (liveEntries === anchor.entries && anchor.tail) {
      // U41：循环里已经算出末条记录的 h（liveTail），不再整文件重读+再解析一遍
      if (liveTail && liveTail !== anchor.tail) tailProblem = 'tail-mismatch';
    }
  }
  return {
    ok: out.every((r) => r.brokenAt === null) && tailProblem === null,
    shards: out,
    anchor: { expected: anchor.entries, actual: liveEntries, tailProblem },
  };
}

/**
 * 分片解析缓存。
 *
 * 为什么要缓存：一次查询要扫最多 AUDIT_MAX_READ 行，而成本几乎全在 JSON.parse
 * （实测 5 万行 / 8.1 MB：读盘 11 ms、解析 128 ms、字段过滤 5 ms、含 JSON.stringify 的关键词过滤 81 ms）。
 * 翻页、改筛选条件都会重扫一遍，等于把最贵的那一步重复做。
 *
 * 关键点：**活跃实例每写一条审计都会改变文件**，所以不能只按 mtime 全量重来——那样等于没有缓存。
 * 这里按「文件指纹」判定：文件只是变长（追加上去）就只解析新增的尾部；文件变小或换了文件
 * （轮转）才整块重读。
 */
const shardCache = new Map(); // path → { size, mtimeMs, birthtimeMs, entries }

/** 从字节偏移处增量解析。偏移一定落在行首（上次读到的地方），所以多字节字符不会被切断 */
function parseAppended(file, from) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (size <= from) return [];
    const buf = Buffer.allocUnsafe(size - from);
    const n = fs.readSync(fd, buf, 0, buf.length, from);
    const out = [];
    for (const line of buf.subarray(0, n).toString('utf8').split('\n')) {
      if (!line) continue;
      try {
        const e = JSON.parse(line);
        if (e && typeof e === 'object') out.push(e);
      } catch { /* 正在写入的半行：这次忽略，下次再读 */ }
    }
    return out;
  } finally {
    fs.closeSync(fd);
  }
}

function readShardEntries(file) {
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  const hit = shardCache.get(file);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.entries;

  // 同一个文件只是变长 → 只解析新增部分；否则（变小 / 被替换）整块重读
  const sameFile = hit && hit.birthtimeMs === st.birthtimeMs;
  if (sameFile && st.size > hit.size) {
    hit.entries.push(...parseAppended(file, hit.size));
    hit.size = st.size;
    hit.mtimeMs = st.mtimeMs;
    return hit.entries;
  }

  let txt;
  try { txt = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const entries = [];
  for (const line of txt.split('\n')) {
    if (!line) continue;
    try {
      const e = JSON.parse(line);
      if (e && typeof e === 'object') entries.push(e); // 坏行跳过，不让一行毁掉整次查询
    } catch { /* 坏行 */ }
  }
  shardCache.set(file, {
    size: st.size, mtimeMs: st.mtimeMs, birthtimeMs: st.birthtimeMs, entries,
  });
  // 只留最近两个分片：轮转后的旧分片几乎不会再被查，留着纯占内存
  if (shardCache.size > 2) shardCache.delete(shardCache.keys().next().value);
  return entries;
}

/**
 * 从新到旧读取分片，最多取 maxLines 条（已解析）。
 * truncated 的含义是「窗口之外还有更早的数据」（可能是行数上限，也可能是还有没打开的分片），
 * 因此不能把它当成「总行数超过上限」的同义词。
 */
function readJsonlEntries(file, { keep, maxLines }) {
  const files = [];
  if (fs.existsSync(file)) files.push(file);
  for (let i = 1; i <= keep; i++) {
    const p = shardPath(file, i);
    if (!fs.existsSync(p)) break; // 分片序号连续，断档即停止（避免探测无意义的路径）
    files.push(p);
  }

  const entries = [];
  let truncated = false;
  for (let fi = 0; fi < files.length; fi++) {
    const list = readShardEntries(files[fi]);
    if (!list) continue;
    for (let i = list.length - 1; i >= 0; i--) {
      if (entries.length >= maxLines) { truncated = true; break; }
      entries.push(list[i]);
    }
    if (entries.length >= maxLines) {
      if (fi < files.length - 1) truncated = true;
      break;
    }
  }
  return { entries, shards: files.length, truncated, bytes: fileBytes(file) };
}

function flushAuditAnchorOnExit() {
  if (anchorDirty) { try { writeAuditAnchor(); } catch { /* 退出阶段尽力而为 */ } }
}

module.exports = {
  AUDIT_MAX_BYTES, AUDIT_KEEP, AUDIT_MAX_READ, shardPath, fileBytes, rotateJsonl,
  getAuditAnchor, initAuditAnchor, writeAuditAnchor, appendJsonl, verifyAuditChain,
  readJsonlEntries, flushAuditAnchorOnExit,
};
