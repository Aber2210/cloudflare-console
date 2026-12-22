// scripts/smoke/cf-stub.mjs — Cloudflare API 本地桩（由 smoke.mjs 拆出）
import http from 'node:http';

// ---------------- Cloudflare API 桩 ----------------
const ACCOUNT_ID = 'a'.repeat(32);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x10, 0x20]);
const seen = [];
// DNSSEC 状态（按 zone id）：启用/禁用后要能读回
const DNSSEC = new Map();
// Zone 设置状态（按 zone id）：TLS 扩展字段与 HSTS 嵌套对象都要能改了再读回
const SETTINGS_STATE = new Map();
const settingsOf = (zid) => {
  if (!SETTINGS_STATE.has(zid)) {
    SETTINGS_STATE.set(zid, [
      { id: 'ssl', value: 'full' },
      { id: 'always_use_https', value: 'on' },
      { id: 'security_level', value: 'medium' },
      { id: 'automatic_https_rewrites', value: 'on' },
      { id: 'development_mode', value: 'off' },
      { id: 'min_tls_version', value: '1.2' },
      { id: 'tls_1_3', value: 'on' },
      { id: 'opportunistic_encryption', value: 'off' },
      { id: 'browser_check', value: "on" },
      { id: 'email_obfuscation', value: "on" },
      { id: 'hotlink_protection', value: "off" },
      { id: 'brotli', value: "on" },
      { id: 'http3', value: "on" },
      { id: 'websockets', value: "on" },
      { id: 'ipv6', value: "on" },
      { id: 'rocket_loader', value: "off" },
      { id: 'webp', value: "on" },
      { id: 'cache_level', value: "basic" },
      { id: 'polish', value: "off" },
      { id: 'browser_cache_ttl', value: 14400 },
      { id: 'challenge_ttl', value: 1800 },
      {
        id: 'security_header',
        value: { strict_transport_security: { enabled: false, max_age: 0, include_subdomains: false, preload: false, nosniff: false } },
      },
    ]);
  }
  return SETTINGS_STATE.get(zid);
};

const stub = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://stub');
  seen.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers });

  const sendJson = (status, obj) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };

  if (url.pathname === '/client/v4/user/tokens/verify') {
    return sendJson(200, { success: true, result: { status: 'active' } });
  }
  if (url.pathname === '/client/v4/accounts') {
    return sendJson(200, { success: true, result: [{ id: ACCOUNT_ID, name: '测试账户' }] });
  }
  if (url.pathname === '/client/v4/user') {
    return sendJson(200, { success: true, result: { email: 'tester@example.com' } });
  }
  if (url.pathname === '/client/v4/zones') {
    // 用 Token 区分"多域名账户"：只给 zone-scope 测试用的那个凭据返回 3 个域名，
    // 这样默认账户的既有断言（1 个域名、3000 请求）不受影响。
    const authz = String(req.headers.authorization || '');
    // == 55 == F13：120 个域名，严格按 page/per_page 分页（验证服务端聚合与过滤）
    if (authz.includes('paged-token')) {
      const all = Array.from({ length: 120 }, (_, i) => ({
        id: (i + 1).toString(16).padStart(32, '0'),
        name: `z${String(i + 1).padStart(3, '0')}.paged.example`,
        status: 'active',
        plan: { name: 'Free' },
      }));
      const page = Math.max(Number(url.searchParams.get('page')) || 1, 1);
      const per = Math.max(Number(url.searchParams.get('per_page')) || 50, 1);
      return sendJson(200, {
        success: true,
        result: all.slice((page - 1) * per, page * per),
        result_info: {
          page, per_page: per,
          total_pages: Math.ceil(all.length / per), total_count: all.length,
        },
      });
    }
    // == 56 == R2-10：360 个域名，用来验证"扫描被截断"（250 上限）会如实标注 scan_capped
    if (authz.includes('capped-token')) {
      const all = Array.from({ length: 360 }, (_, i) => ({
        id: (i + 1).toString(16).padStart(32, '0'),
        name: `c${String(i + 1).padStart(3, '0')}.capped.example`,
        status: 'active',
        plan: { name: 'Free' },
      }));
      const page = Math.max(Number(url.searchParams.get('page')) || 1, 1);
      const per = Math.max(Number(url.searchParams.get('per_page')) || 50, 1);
      return sendJson(200, {
        success: true,
        result: all.slice((page - 1) * per, page * per),
        result_info: {
          page, per_page: per,
          total_pages: Math.ceil(all.length / per), total_count: all.length,
        },
      });
    }
    // == 55 == F4：模拟"上游返回 200 但不是 JSON"（CDN 错误页 / 代理插入的 HTML）
    if (authz.includes('html-zones-token')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html><html><body>upstream proxy error page</body></html>');
    }
    if (authz.includes('zone-scope-token')) {
      return sendJson(200, {
        success: true,
        result: [
          { id: 'e'.repeat(32), name: 'a.example.com', status: 'active', plan: { name: 'Pro' } },
          { id: 'f'.repeat(32), name: 'b.example.com', status: 'active', plan: { name: 'Pro' } },
          { id: 'ab'.repeat(16), name: 'c.example.com', status: 'pending', plan: { name: 'Free' } },
        ],
        result_info: { page: 1, per_page: 50, total_pages: 1, total_count: 3 },
      });
    }
    // 通配授权测试需要一个"恰好是 apex"的域名。注意 zone id 必须是十六进制——
    // 代理层的域名守卫用 /zones/([a-f0-9]{32})/ 定位，'zzz…' 这种 id 根本不会被识别。
    if (authz.includes('apex-token')) {
      return sendJson(200, {
        success: true,
        result: [{ id: '1'.repeat(32), name: 'example.com', status: 'active', plan: { name: 'Free' } }],
        result_info: { page: 1, per_page: 50, total_pages: 1, total_count: 1 },
      });
    }
    return sendJson(200, {
      success: true,
      result: [{ id: 'z'.repeat(32), name: 'example.com', status: 'active', plan: { name: 'Free' } }],
      result_info: { page: 1, per_page: 50, total_pages: 1, total_count: 1 },
    });
  }
  // ---- 单个域名详情（通配授权要把 zone id 反查成域名）----
  if (/^\/client\/v4\/zones\/[a-f0-9]{32}$/.test(url.pathname)) {
    const zid = url.pathname.split('/').pop();
    if (req.method === 'GET') seen.push({ method: 'ZONE-GET', path: url.pathname });
    const nameById = {
      ['z'.repeat(32)]: 'example.com',
      ['e'.repeat(32)]: 'a.example.com',
      ['f'.repeat(32)]: 'b.example.com',
      [`${'ab'.repeat(16)}`]: 'c.example.com',
      ['d'.repeat(32)]: 'demo.org',
      ['1'.repeat(32)]: 'example.com',
    };
    if (nameById[zid]) {
      return sendJson(200, { success: true, result: { id: zid, name: nameById[zid], status: 'active' } });
    }
    return sendJson(404, { success: false, errors: [{ code: 1049, message: 'zone not found' }] });
  }
  if (/^\/client\/v4\/accounts\/[a-f0-9]{32}\/workers\/scripts$/.test(url.pathname)) {
    return sendJson(200, { success: true, result: [{ id: 'demo', modified_on: '2026-10-01T10:00:00Z' }] });
  }
  if (/\/workers\/scripts\/demo\/content$/.test(url.pathname)) {
    res.writeHead(200, { 'Content-Type': 'application/javascript' });
    return res.end('export default { async fetch(){ return new Response("hi") } }');
  }
  if (/\/workers\/scripts\/demo\/settings$/.test(url.pathname)) {
    if (req.method === 'PUT') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const parsed = JSON.parse(raw || '{}');
        seen.push({ method: 'PUT-SETTINGS', path: url.pathname, body: parsed });
        sendJson(200, { success: true, result: { bindings: parsed.bindings } });
      });
      return;
    }
    return sendJson(200, {
      success: true,
      result: {
        compatibility_date: '2026-01-01',
        compatibility_flags: [],
        main_module: 'worker.js',
        bindings: [
          { name: 'KV', type: 'kv_namespace', namespace_id: 'ns1' },
          { name: 'API_BASE', type: 'plain_text', text: 'https://old.example.com' },
        ],
      },
    });
  }
  if (/\/workers\/scripts\/demo\/secrets$/.test(url.pathname)) {
    if (req.method === 'PUT') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        seen.push({ method: 'PUT-SECRET', path: url.pathname, body: JSON.parse(raw || '{}') });
        sendJson(200, { success: true, result: {} });
      });
      return;
    }
    return sendJson(200, { success: true, result: [{ name: 'API_KEY', type: 'secret_text' }] });
  }
  if (/\/workers\/scripts\/demo\/secrets\/[^/]+$/.test(url.pathname) && req.method === 'DELETE') {
    seen.push({ method: 'DELETE-SECRET', path: url.pathname });
    return sendJson(200, { success: true, result: {} });
  }
  if (/\/zones\/[a-f0-9]{32}\/rulesets\/phases\/http_request_cache_settings\/entrypoint$/.test(url.pathname)) {
    return sendJson(200, {
      success: true,
      result: {
        id: 'rs-cache',
        rules: [{
          id: 'cr1',
          action: 'set_cache_settings',
          action_parameters: { cache: true, edge_ttl: { mode: 'override_origin', default: 86400 } },
          expression: 'true',
          description: '静态资源长缓存',
          enabled: true,
        }],
      },
    });
  }
  if (/\/zones\/[a-f0-9]{32}\/rulesets\/rs-cache\/rules(\/[^/]+)?$/.test(url.pathname)) {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      seen.push({ method: 'CACHE-RULE-' + req.method, path: url.pathname, body });
      sendJson(200, { success: true, result: { id: 'cr2', ...body } });
    });
    return;
  }
  if (/^\/client\/v4\/zones\/[a-f0-9]{32}\/pagerules$/.test(url.pathname)) {
    if (req.method === 'POST') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const body = JSON.parse(raw || '{}');
        seen.push({ method: 'PAGE-RULE-POST', path: url.pathname, body });
        sendJson(200, { success: true, result: { id: 'pr2', ...body } });
      });
      return;
    }
    return sendJson(200, {
      success: true,
      result: [{
        id: 'pr1',
        targets: [{ target: 'url', constraint: { operator: 'matches', value: '*example.com/blog/*' } }],
        actions: [{ id: 'cache_level', value: 'bypass' }],
        status: 'active',
        priority: 1,
      }],
    });
  }
  if (/^\/client\/v4\/zones\/[a-f0-9]{32}\/pagerules\/[^/]+$/.test(url.pathname)) {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      seen.push({ method: 'PAGE-RULE-' + req.method, path: url.pathname, body });
      sendJson(200, { success: true, result: { id: 'pr1', ...body } });
    });
    return;
  }
  // ---- DNS 记录列表（域名级授权测试用）----
  if (/\/zones\/[a-f0-9]{32}\/dns_records$/.test(url.pathname) && req.method === 'GET') {
    return sendJson(200, {
      success: true,
      result: [{ id: 'rec1', type: 'A', name: 'www.example.com', content: '203.0.113.7', ttl: 1, proxied: true }],
      result_info: { page: 1, per_page: 100, total_pages: 1, total_count: 1 },
    });
  }
  // ---- DNSSEC（状态化：启用/禁用后读回）----
  if (/^\/client\/v4\/zones\/[a-f0-9]{32}\/dnssec$/.test(url.pathname)) {
    const zid = url.pathname.split('/')[4];
    if (!DNSSEC.has(zid)) {
      DNSSEC.set(zid, {
        status: 'disabled',
        algorithm: '13', digest_algorithm: '2', digest_type: '2',
        digest: 'ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789',
        ds: `example.com. IN DS 2371 13 2 ${'ABCDEF0123456789'.repeat(4)}`,
        flags: 257, key_tag: 2371, key_type: 'ECDSAP256SHA256',
        dnssec_multi_signer: false, dnssec_presigned: false, dnssec_use_nsec3: false,
        modified_on: '2026-10-01T00:00:00Z',
      });
    }
    const st = DNSSEC.get(zid);
    if (req.method === 'GET') return sendJson(200, { success: true, result: st });
    if (req.method === 'DELETE') {
      st.status = 'disabled';
      st.modified_on = new Date().toISOString();
      return sendJson(200, { success: true, result: {} });
    }
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch { /* 按非法处理 */ }
      if (!['active', 'disabled'].includes(body.status)) {
        return sendJson(400, { success: false, errors: [{ code: 1004, message: 'invalid dnssec status' }] });
      }
      st.status = body.status;
      st.modified_on = new Date().toISOString();
      return sendJson(200, { success: true, result: st });
    });
    return;
  }
  // ---- 批量操作：清除缓存 ----
  if (/^\/client\/v4\/zones\/[a-f0-9]{32}\/purge_cache$/.test(url.pathname) && req.method === 'POST') {
    const zid = url.pathname.split('/')[4];
    seen.push({ method: 'PURGE', path: url.pathname });
    // 固定一个「不存在」的 zone，用来验证逐项失败不会拖垮整批
    if (zid === '9'.repeat(32)) {
      return sendJson(404, { success: false, errors: [{ code: 1049, message: 'zone not found' }] });
    }
    return sendJson(200, { success: true, result: { id: zid } });
  }
  // ---- Zone 设置（批量改 SSL / 开发模式 / TLS 扩展 / HSTS 嵌套对象；状态化）----
  {
    const sm = /^\/client\/v4\/zones\/([a-f0-9]{32})\/settings(?:\/([a-z0-9_]+))?$/.exec(url.pathname);
    if (sm) {
      const list = settingsOf(sm[1]);
      const setting = sm[2] || null;
      if (req.method === 'PATCH') {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
          let body = {};
          try { body = JSON.parse(raw || '{}'); } catch { /* 按非法处理 */ }
          seen.push({ method: 'SETTING-PATCH', path: url.pathname, body });
          const item = setting ? list.find((x) => x.id === setting) : null;
          if (!item) return sendJson(404, { success: false, errors: [{ code: 1004, message: 'setting not found' }] });
          if (!body || !('value' in body)) {
            return sendJson(400, { success: false, errors: [{ code: 1004, message: 'missing value' }] });
          }
          item.value = body.value;
          return sendJson(200, { success: true, result: { ...item, modified_on: new Date().toISOString() } });
        });
        return;
      }
      if (setting) {
        const item = list.find((x) => x.id === setting);
        if (!item) return sendJson(404, { success: false, errors: [{ code: 1004, message: 'setting not found' }] });
        return sendJson(200, { success: true, result: item });
      }
      return sendJson(200, { success: true, result: list });
    }
  }
  // ---- 证书包（告警：证书到期）----
  if (/^\/client\/v4\/zones\/[a-z0-9]{32}\/ssl\/certificate_packs$/.test(url.pathname)) {
    const in10Days = new Date(Date.now() + 10 * 86400000).toISOString();
    return sendJson(200, {
      success: true,
      result: [{ id: 'pack1', status: 'active', certificates: [{ expires_on: in10Days }] }],
    });
  }
  if (url.pathname === '/client/v4/binary') {
    res.writeHead(200, { 'Content-Type': 'image/png' });
    return res.end(PNG);
  }
  if (url.pathname === '/client/v4/graphql') {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const parsed = JSON.parse(raw || '{}');
      seen.push({ method: 'GRAPHQL', path: '/graphql', queryText: parsed.query });
      const out = {
        data: {
          viewer: {
            zones: [{
              httpRequests1dGroups: [
                {
                  dimensions: { date: '2026-10-24' },
                  sum: {
                    requests: 1000, pageViews: 800, cachedRequests: 600, bytes: 1048576, cachedBytes: 524288, threats: 3,
                    responseStatusMap: [
                      { edgeResponseStatus: 200, requests: 990 },
                      { edgeResponseStatus: 502, requests: 10 },
                    ],
                  },
                  uniq: { uniques: 120 },
                },
                {
                  dimensions: { date: '2026-10-25' },
                  // 请求量翻倍（触发流量突增），其中 5xx 占 10%（触发错误率）
                  sum: {
                    requests: 2000, pageViews: 1500, cachedRequests: 1400, bytes: 2097152, cachedBytes: 1048576, threats: 1,
                    responseStatusMap: [
                      { edgeResponseStatus: 200, requests: 1800 },
                      { edgeResponseStatus: 502, requests: 200 },
                    ],
                  },
                  uniq: { uniques: 260 },
                },
              ],
            }],
          },
        },
      };
      // == 55 == F15：让"慢账户"的 GraphQL 延迟，制造并发评估窗口
      if (String(req.headers.authorization || '').includes('slow-alert-token')) {
        setTimeout(() => sendJson(200, out), 700);
      } else {
        sendJson(200, out);
      }
    });
    return;
  }
  if (url.pathname === '/client/v4/forbidden') {
    return sendJson(403, { success: false, errors: [{ code: 10000, message: 'Authentication error' }] });
  }
  // 未登录测试用：EF 对无效 Token 返回 401
  if (url.pathname === '/client/v4/unauth') {
    return sendJson(401, { success: false, errors: [{ code: 9109, message: 'Invalid access token' }] });
  }
  return sendJson(404, { success: false, errors: [{ code: 7003, message: 'Could not route to ' + url.pathname }] });
});

export { stub, seen, ACCOUNT_ID, PNG };
