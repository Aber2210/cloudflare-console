// routes/helpers.js — 路由层通用业务助手：参数校验、审计过滤、批量动作/告警校验、受限域名列表聚合、密码策略
'use strict';
const clock = require('../clock');
const nodeCrypto = require('node:crypto');
const { httpError } = require('../util');
const store = require('../store');
const alertEngine = require('../alerts');
const zoneAccess = require('../zoneaccess');
const { cfRequest } = require('../cf');
const { scanZonePages } = require('../zone-scan');
const { json } = require('./http');

// ---------- 主入口 ----------
/** 授权范围内的凭据 ID 必须真实存在，避免写入拼错或已删除的 ID */
function sanitizeAccountIds(list) {
  if (!Array.isArray(list)) return [];
  const valid = new Set(store.listAccounts().map((a) => a.id));
  return [...new Set(list.filter((x) => typeof x === 'string' && valid.has(x)))];
}

/** `ok` 三态：1/true → 只看成功，0/false → 只看失败，其余 → 不过滤 */
function parseOk(v) {
  if (v === '1' || v === 'true') return true;
  if (v === '0' || v === 'false') return false;
  return null;
}

/** 时间过滤参数：给了但解析不出合法时间 → 400（不静默忽略，也不让 500 冒出来） */
function parseTimeFilter(name, raw) {
  if (!raw) return '';
  if (!Number.isFinite(Date.parse(raw))) throw httpError(400, `${name} 不是合法时间`);
  return raw;
}

function auditFilters(url) {
  return {
    q: url.searchParams.get('q') || '',
    action: url.searchParams.get('action') || '',
    accId: url.searchParams.get('accId') || '',
    user: url.searchParams.get('user') || '',
    from: parseTimeFilter('from', url.searchParams.get('from') || ''),
    to: parseTimeFilter('to', url.searchParams.get('to') || ''),
    ok: parseOk(url.searchParams.get('ok')),
  };
}

// 批量动作白名单：既决定前端能显示哪些按钮，也决定服务端只允许改这几个设置
const BATCH_ACTIONS = {
  purge_cache: { label: '清除缓存', values: null },
  ssl: { label: 'SSL 模式', values: ['off', 'flexible', 'full', 'strict'] },
  development_mode: { label: '开发模式', values: ['on', 'off'] },
  always_use_https: { label: '强制 HTTPS', values: ['on', 'off'] },
  security_level: {
    label: '安全级别',
    values: ['off', 'essentially_off', 'low', 'medium', 'high', 'under_attack'],
  },
};

/**
 * 把提交的表单规整成一条完整的告警规则。
 * 更新时传入 prev，未提交的字段沿用旧值——这样 PATCH 式的部分更新不会把规则清空。
 */
function normalizeAlert(form, prev = null) {
  const type = String(form.type !== undefined ? form.type : (prev ? prev.type : ''));
  const meta = alertEngine.ALERT_TYPES[type];
  if (!meta) {
    throw httpError(400, `未知规则类型「${type}」，可选：${Object.keys(alertEngine.ALERT_TYPES).join(', ')}`);
  }

  const name = String(form.name !== undefined ? form.name : (prev ? prev.name : '')).trim();
  if (!name || name.length > 48) throw httpError(400, '规则名称需为 1-48 个字符');

  const rawThreshold = form.threshold !== undefined
    ? form.threshold
    : (prev ? prev.threshold : meta.defaultThreshold);
  const threshold = Number(rawThreshold);
  if (!Number.isFinite(threshold) || threshold < meta.min || threshold > meta.max) {
    throw httpError(400, `阈值需在 ${meta.min} - ${meta.max} ${meta.unit} 之间`);
  }

  let cooldownMs = form.cooldownMs !== undefined
    ? Number(form.cooldownMs)
    : (prev ? prev.cooldownMs : 30 * 60 * 1000);
  if (!Number.isFinite(cooldownMs)) cooldownMs = 30 * 60 * 1000;
  cooldownMs = Math.min(Math.max(Math.floor(cooldownMs), 60 * 1000), 24 * 3600 * 1000);

  const rawIds = form.accountIds !== undefined
    ? form.accountIds
    : (prev ? prev.accountIds : null);
  const accountIds = Array.isArray(rawIds) ? sanitizeAccountIds(rawIds) : null;

  const enabled = form.enabled !== undefined
    ? !!form.enabled
    : (prev ? prev.enabled !== false : true);

  return { name, type, threshold, cooldownMs, accountIds, enabled };
}


/**
 * R2-10：受限域名列表的短缓存。
 *
 * 为什么要缓存：受限账号每翻一页要串行扫 5 页上游（250 个域名的上限），
 * 一个只读账号每分钟刷 48 次列表就能吃满该凭据 1200 次/5 分钟的上游配额，
 * 顺带让"同一账户下的所有正常操作"开始收到上游 429。读侧之前完全没有任何预算。
 *
 * 键必须包含**规范化后的 query**：`page=1` 与 `page=02` 解析出来是同一个请求，
 * 必须命中同一格（否则缓存对正常的翻页毫无作用）；反过来 `page=1` 与 `page=2`
 * 返回的切片不同，绝不能共享（那会让第 2 页显示第 1 页的内容）。
 */
const ZONE_LIST_CACHE_TTL = 30 * 1000;
const ZONE_LIST_CACHE_MAX = 500;
const zoneListCache = new Map(); // `${userId}|${accId}|${query}` → { at, payload }

function zoneListCacheKey(user, accId, url, page, perPage) {
  const pairs = [];
  const seen = new Set();
  for (const [rawKey] of url.searchParams.entries()) {
    const k = rawKey.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    if (k === 'page') { pairs.push(['page', String(page)]); continue; }
    if (k === 'per_page') { pairs.push(['per_page', String(perPage)]); continue; }
    pairs.push([k, String(url.searchParams.get(rawKey) ?? '')]);
  }
  // 默认值也要进键：`/zones` 与 `/zones?page=1&per_page=50` 是同一个请求，不该各扫一遍
  if (!seen.has('page')) pairs.push(['page', String(page)]);
  if (!seen.has('per_page')) pairs.push(['per_page', String(perPage)]);
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : (a[0] > b[0] ? 1 : 0)));
  return `${user.id}|${accId}|${pairs.map(([k, v]) => `${k}=${v}`).join('&')}`;
}

/** 超过上限时淘汰最旧（Map 的插入序就是最旧→最新）；过期项由读取侧按 TTL 判定，不在每次插入时全扫 */
function zoneListCacheSet(key, payload) {
  const now = clock.now();
  while (zoneListCache.size >= ZONE_LIST_CACHE_MAX) {
    const oldest = zoneListCache.keys().next().value;
    if (oldest === undefined) break;
    zoneListCache.delete(oldest);
  }
  zoneListCache.set(key, { at: now, payload, epoch: store.getStateEpoch() });
}

/**
 * 受限域名列表聚合：受限账号的域名列表由服务端聚合分页后过滤。
 *
 * 旧实现只过滤"上游当前页"并把 total_pages 钉成 1——上游分页与"过滤后的可见集合"
 * 根本不是同一个坐标系，于是凭据下超过 50 个域名时，授权域名只要不在第 1 页，
 * 界面上就彻底不存在（连"下一页"按钮都不会渲染）。
 * 这里按客户端请求的 page/per_page 循环取上游页（最多 5 页 / 250 个域名），
 * 过滤后本地切片，并如实返回 total_count / total_pages / scan_capped。
 *
 * 受限域名非 JSON 处理：过滤依赖可解析的 JSON；上游回了 HTML 之类的 200 时直接 502，
 * 绝不把未过滤的原始响应体透给受限账号（fail-open 就是把授权过滤交给上游的 content-type）。
 */
async function sendRestrictedZoneList(res, { user, accId, apiPath, token, url }) {
  const perPage = Math.min(Math.max(Number(url.searchParams.get('per_page')) || 50, 1), 50);
  const wantPage = Math.min(Math.max(Number(url.searchParams.get('page')) || 1, 1), 1000);
  const MAX_SCAN_PAGES = 5;
  const MAX_SCAN_ZONES = 250;

  const writePayload = (payload) => {
    const buf = Buffer.from(JSON.stringify(payload), 'utf8');
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Upstream': 'cloudflare',
      'Content-Length': buf.length,
    });
    return res.end(buf);
  };

  // R2-10：30 秒内同一 (用户, 凭据, 规范化 query, **授权签名**) 直接复用上次的聚合结果。
  // 授权签名不能省：管理员刚把某个域名加进这个用户的白名单，如果键里只有 user|acc|query，
  // 用户会在最长 30 秒内继续看到旧结果（"我明明授权了却看不到"）——缓存必须随权限失效。
  const allowIds = [...(store.zoneAllowList(user, accId) || [])].sort();
  const pats = store.zonePatterns(user, accId).slice().sort();
  const scopeSig = nodeCrypto.createHash('sha1')
    .update(JSON.stringify([allowIds, pats, (user.scope && user.scope.accountIds) || null]))
    .digest('hex')
    .slice(0, 16);
  const cacheKey = `${zoneListCacheKey(user, accId, url, wantPage, perPage)}|${scopeSig}`;
  const hit = zoneListCache.get(cacheKey);
  // b04 / N-02：恢复备份会整库换掉用户与授权（store.reloadState 递增 stateEpoch），
  // 但这份缓存是 process 级的、不知道状态已经换代——旧实现会在 30 秒内继续回放旧授权视图。
  if (hit && hit.epoch === store.getStateEpoch() && clock.now() - hit.at <= ZONE_LIST_CACHE_TTL) {
    return writePayload(hit.payload);
  }
  if (hit && hit.epoch !== store.getStateEpoch()) zoneListCache.delete(cacheKey);

  const fetchPage = async (pg) => {
    const q = new URLSearchParams(url.searchParams);
    q.set('page', String(pg));
    q.set('per_page', '50');
    const r = await cfRequest({
      token, method: 'GET', path: apiPath, query: q,
      headers: { accept: 'application/json' },
    });
    if (r.status < 200 || r.status >= 300) return { error: r };
    if (!r.json || !Array.isArray(r.json.result)) return { badJson: true };
    return {
      zones: r.json.result,
      totalPages: Number((r.json.result_info || {}).total_pages) || 1,
    };
  };
  // 首页拿 total_pages 后余页有界并行（页序保持、首错优先、空页/上限提前终止语义不变，见 zone-scan.js）
  const scan = await scanZonePages({
    fetchPage,
    maxPages: MAX_SCAN_PAGES,
    maxZones: MAX_SCAN_ZONES,
    concurrency: 4,
    // 顺手把 id→域名 填进缓存：受限账号后面逐个访问域名时就不用再反查上游
    onPage: (list) => zoneAccess.prime(accId, list),
  });
  if (scan.error) {
    const r = scan.error;
    res.writeHead(r.status, {
      'Content-Type': r.headers['content-type'] || 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Upstream': 'cloudflare',
    });
    return res.end(r.body);
  }
  if (scan.badJson) return json(res, 502, { error: '上游响应无法解析，已拒绝返回未过滤的域名列表' });
  const all = scan.zones;
  const totalPages = scan.totalPages;
  const filtered = all.filter((z) => zoneAccess.allowsZoneObject(user, accId, z));
  const start = (wantPage - 1) * perPage;
  const payload = {
    success: true,
    result: filtered.slice(start, start + perPage),
    result_info: {
      page: wantPage,
      per_page: perPage,
      total_count: filtered.length,
      total_pages: Math.max(1, Math.ceil(filtered.length / perPage)),
      // 前端可据此提示"仅显示授权域名"
      filtered: true,
      // 超过扫描上限时如实标注：不假装列表完整
      ...(totalPages > MAX_SCAN_PAGES ? { scan_capped: true } : {}),
      // 前端据此把空态从"该账户下没有域名"改成"未在已扫描范围内找到"
      ...(totalPages > MAX_SCAN_PAGES ? { scan_pages: MAX_SCAN_PAGES, scan_zones: MAX_SCAN_ZONES } : {}),
    },
  };
  // 只有"过滤结果 + 元数据都算成功"才进缓存：上游报错 / 非 JSON 的响应不写入，
  // 否则一次抖动会被缓存成 30 秒的"该账户没有域名"。
  zoneListCacheSet(cacheKey, payload);
  return writePayload(payload);
}

// ---------- 密码策略 ----------
const COMMON_WEAK = new Set([
  '123456', '12345678', '123456789', 'password', 'admin123', 'qwerty', '111111',
  'abc123', 'admin', 'letmein', 'welcome', 'passw0rd', '1q2w3e4r', 'iloveyou',
]);

function validatePassword(pw, username, oldPw) {
  if (pw.length < 10) return '密码至少 10 位';
  if (pw.length > 128) return '密码不得超过 128 位';
  if (pw === oldPw) return '新密码不能与旧密码相同';
  if (pw.toLowerCase().includes(String(username).toLowerCase())) return '密码不得包含用户名';
  if (COMMON_WEAK.has(pw.toLowerCase())) return '该密码过于常见，请更换';
  if (!/[A-Za-z]/.test(pw) || !/[0-9]/.test(pw)) return '密码需同时包含字母与数字';
  return null;
}

module.exports = {
  sanitizeAccountIds, parseOk, auditFilters, BATCH_ACTIONS, normalizeAlert,
  sendRestrictedZoneList, validatePassword,
};
