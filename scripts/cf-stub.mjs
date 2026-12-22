// cf-stub.mjs — 本地 Cloudflare API 桩（开发/UI 验证用）
// 用法: PORT=18990 node scripts/cf-stub.mjs
// 配合: CF_API_HOST=127.0.0.1 CF_API_PORT=18990 CF_API_PROTO=http node server/index.js
import http from 'node:http';

const PORT = Number(process.env.STUB_PORT || 18990);
const ACCOUNT_ID = 'a'.repeat(32);
const ZONE_ID = 'c'.repeat(32);

// 可变的域名列表：创建/删除要能反映到后续的 GET /zones 上，否则 UI 只能验"请求发出去了"
let ZONES = [
  { id: ZONE_ID, name: 'example.com', status: 'active', plan: { name: 'Free' }, name_servers: ['ns1.example.net'] },
  { id: 'd'.repeat(32), name: 'demo.org', status: 'active', plan: { name: 'Pro' }, name_servers: [] },
  { id: 'e'.repeat(32), name: 'legacy.net', status: 'pending', plan: { name: 'Free' }, name_servers: [] },
];
const zoneById = (id) => ZONES.find((z) => z.id === id) || null;

// DNS 记录：按 zone 存在的可变列表（批量删除/新增都落到这里，GET 才能读回）
const DNS = new Map([[ZONE_ID, [
  { id: 'r1', type: 'A', name: 'example.com', content: '203.0.113.10', ttl: 1, proxied: true },
  { id: 'r2', type: 'CNAME', name: 'www.example.com', content: 'example.com', ttl: 300, proxied: true },
  { id: 'r3', type: 'MX', name: 'example.com', content: 'mail.example.com', ttl: 1, priority: 10 },
]]]);
let DNS_SEQ = 3;
const dnsOf = (zid) => {
  if (!DNS.has(zid)) DNS.set(zid, []);
  return DNS.get(zid);
};

// DNSSEC：状态化（启用/禁用后 GET 要读回真实状态，否则界面"切了也没变"验不出来）
const DNSSEC = new Map();
const dnssecOf = (zid) => {
  if (!DNSSEC.has(zid)) {
    const zname = (zoneById(zid) || {}).name || 'example.com';
    const digest = 'ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789';
    DNSSEC.set(zid, {
      status: 'disabled',
      algorithm: '13', digest_algorithm: '2', digest_type: '2', digest,
      ds: `${zname}. IN DS 2371 13 2 ${digest}`,
      flags: 257, key_tag: 2371, key_type: 'ECDSAP256SHA256',
      dnssec_multi_signer: false, dnssec_presigned: false, dnssec_use_nsec3: false,
      modified_on: '2026-10-01T00:00:00Z',
    });
  }
  return DNSSEC.get(zid);
};

// Zone 设置：状态化（TLS 扩展与 HSTS 嵌套对象都要能改了再读回）
const ZONE_SETTINGS = new Map();
const defaultZoneSettings = () => [
  { id: 'ssl', value: 'full', editable: true },
  { id: 'always_use_https', value: 'on', editable: true },
  { id: 'security_level', value: 'medium', editable: true },
  { id: 'automatic_https_rewrites', value: 'on', editable: true },
  { id: 'development_mode', value: 'off', editable: true },
  { id: 'min_tls_version', value: '1.2', editable: true },
  { id: 'tls_1_3', value: 'on', editable: true },
  { id: 'opportunistic_encryption', value: 'off', editable: true },
  { id: 'browser_check', value: "on", editable: true },
  { id: 'email_obfuscation', value: "on", editable: true },
  { id: 'hotlink_protection', value: "off", editable: true },
  { id: 'brotli', value: "on", editable: true },
  { id: 'http3', value: "on", editable: true },
  { id: 'websockets', value: "on", editable: true },
  { id: 'ipv6', value: "on", editable: true },
  { id: 'rocket_loader', value: "off", editable: true },
  { id: 'webp', value: "on", editable: true },
  { id: 'cache_level', value: "basic", editable: true },
  { id: 'polish', value: "off", editable: true },
  { id: 'browser_cache_ttl', value: 14400, editable: true },
  { id: 'challenge_ttl', value: 1800, editable: true },
  {
    id: 'security_header',
    value: { strict_transport_security: { enabled: false, max_age: 0, include_subdomains: false, preload: false, nosniff: false } },
    editable: true,
  },
];
const settingsOf = (zid) => {
  if (!ZONE_SETTINGS.has(zid)) ZONE_SETTINGS.set(zid, defaultZoneSettings());
  return ZONE_SETTINGS.get(zid);
};

// Worker 的定时触发器：GET 要能读到、PUT 要能改，否则界面永远显示"未配置"
const SCHEDULES = new Map([['demo-worker', [{ cron: '*/5 * * * *' }]]]);

// 域名级 Worker 路由（/zones/:id/workers/routes）：必须状态化，
// 否则验不了"只给 workers 的 editor 也能管路由"（那条规则是按端点判定的，不是按路径前缀猜的）
const WORKER_ROUTES = new Map([[ZONE_ID, [{ id: 'wr-1', pattern: 'example.com/api/*', script: 'demo-worker' }]]]);
const routesOf = (zid) => {
  if (!WORKER_ROUTES.has(zid)) WORKER_ROUTES.set(zid, []);
  return WORKER_ROUTES.get(zid);
};

// Worker 的运行配置与密钥：GET 要能读到、PUT 要能改，
// 否则"运行配置"卡片只能显示一个错误框，而"编辑明文变量"保存时会把 bindings 清空（真丢数据）
const WORKER_SETTINGS = new Map([['demo-worker', {
  compatibility_date: '2026-10-20',
  compatibility_flags: ['nodejs_compat'],
  main_module: 'worker.js',
  bindings: [
    { type: 'kv_namespace', name: 'DEMO_KV', namespace_id: 'ns-demo' },
    { type: 'plain_text', name: 'API_BASE', text: 'https://api.example.com' },
  ],
}]]);
const WORKER_SECRETS = new Map([['demo-worker', [{ name: 'DEMO_SECRET', type: 'secret_text' }]]]);
// Workers 版本与部署：回滚要能读历史、能切当前版本
const WORKER_VERSIONS = new Map([['demo-worker', [
  { id: 'ver-00000001', number: 1, created_on: '2026-10-01T08:00:00Z' },
  { id: 'ver-00000002', number: 2, created_on: '2026-10-15T08:00:00Z' },
  { id: 'ver-00000003', number: 3, created_on: '2026-10-20T08:00:00Z' },
]]]);
const WORKER_DEPLOY = new Map([['demo-worker', 'ver-00000003']]);
const deployOf = (name) => ({
  id: `deploy-${name}`,
  created_on: new Date().toISOString(),
  versions: [{ version_id: WORKER_DEPLOY.get(name) || null, percentage: 100 }],
});

// KV 命名空间 → (key → value)
const KV_DATA = new Map([
  ['ns-demo', new Map([['greeting', 'hello from kv'], ['config/theme', '{"dark":true}']])],
]);
const kvNs = (id) => {
  if (!KV_DATA.has(id)) KV_DATA.set(id, new Map());
  return KV_DATA.get(id);
};
const NAME_RE = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i;

// Pages 项目与部署：必须状态化，否则"创建后列表要变 / 触发部署后历史里要有记录"都验不出来
const PAGES = new Map([['demo-site', {
  name: 'demo-site',
  production_branch: 'main',
  domains: ['demo.pages.dev'],
  created_on: '2026-10-01T08:00:00Z',
  canonical_deployment: { id: 'dep-demo-3', environment: 'production', url: 'https://demo-site.pages.dev' },
}]]);
// Pages 项目设置（build_config + production/preview 环境变量）：
// secret_text 的真实值单独存在内部 map，GET / 列表响应只返回脱敏占位 'secret_text'
const PAGES_CONFIG = new Map([['demo-site', {
  build_config: {
    build_command: 'npm run build',
    destination_dir: 'dist',
    root_dir: '',
    build_caching: true,
    web_analytics_tag: null,
    web_analytics_token: null,
  },
  deployment_configs: {
    production: {
      env_vars: {
        SITE_NAME: { type: 'plain_text', value: 'Demo Site' },
        API_TOKEN: { type: 'secret_text', value: 'real-secret-value-123' },
      },
    },
    preview: {
      env_vars: {
        SITE_NAME: { type: 'plain_text', value: 'Demo Site Preview' },
      },
    },
  },
}]]);
const emptyPagesConfig = () => ({
  build_config: {},
  deployment_configs: { production: { env_vars: {} }, preview: { env_vars: {} } },
});
const pagesConfigOf = (name) => {
  if (!PAGES_CONFIG.has(name)) PAGES_CONFIG.set(name, emptyPagesConfig());
  return PAGES_CONFIG.get(name);
};
const maskPagesEnvVars = (envVars) => {
  const out = {};
  for (const [k, v] of Object.entries(envVars || {})) {
    const type = (v && v.type) || 'plain_text';
    out[k] = type === 'secret_text'
      ? { type: 'secret_text', value: 'secret_text' }
      : { type: 'plain_text', value: String((v && v.value) ?? '') };
  }
  return out;
};
const pagesProjectView = (project) => {
  const cfg = pagesConfigOf(project.name);
  const envView = (envName) => ({
    ...((cfg.deployment_configs && cfg.deployment_configs[envName]) || {}),
    env_vars: maskPagesEnvVars(cfg.deployment_configs && cfg.deployment_configs[envName]
      && cfg.deployment_configs[envName].env_vars),
  });
  return {
    ...project,
    build_config: { ...(cfg.build_config || {}) },
    deployment_configs: { production: envView('production'), preview: envView('preview') },
  };
};
// 缓存规则与页面规则：必须状态化，否则"编辑后读回还是旧值"验不出来。
// （缓存规则在 rulesets 里，页面规则有显式 priority——用"删除再新建"来改会打乱顺序，这正是加编辑入口的原因）
// 规则按 **ruleset id** 存：缓存规则与防火墙规则是两个规则集，
// 若按 zone 存，两处会互相污染（编辑防火墙规则会改到缓存规则上）。
const RULESETS = new Map([
  ['rs-cache', [{
    id: 'cr1',
    action: 'set_cache_settings',
    action_parameters: { cache: true, edge_ttl: { mode: 'override_origin', default: 86400 } },
    expression: 'true',
    description: '静态资源长缓存',
    enabled: true,
  }]],
  ['rs-fw', [
    { id: 'fw1', action: 'block', expression: 'ip.src eq 203.0.113.1', description: '拦截测试 IP', enabled: true },
    { id: 'fw2', action: 'managed_challenge', expression: 'cf.client.bot', description: '质询爬虫', enabled: true },
  ]],
  ['rs-rl', [{
    id: 'rl1',
    action: 'managed_challenge',
    expression: '(http.request.uri.path eq "/login")',
    description: '登录接口限流',
    enabled: true,
    ratelimit: {
      characteristics: ['ip.src'],
      period: 60,
      requests_per_period: 30,
      mitigation_timeout: 60,
    },
  }]],
  ['rs-rd', [{
    id: 'rd1',
    action: 'redirect',
    action_parameters: {
      from_value: {
        status_code: 301,
        target_url: { value: 'https://example.com/legacy' },
        preserve_query_string: true,
      },
    },
    expression: '(http.host eq "old.example.com")',
    description: '旧域名跳转',
    enabled: true,
  }]],
  ['rs-tf', [{
    id: 'tf1',
    action: 'rewrite',
    action_parameters: { uri: { path: { value: '/marketing/' } } },
    expression: '(starts_with(http.request.uri.path, "/blog/"))',
    description: '博客路径重写',
    enabled: true,
  }]],
  ['rs-mg', [{
    id: 'mg1',
    action: 'execute',
    action_parameters: { id: 'efb7b8c949ac4650a09736fc376e9aee', version: 'latest' },
    expression: '(http.request.uri.path contains "/admin")',
    description: '管理后台启用托管规则',
    enabled: true,
  }]],
  ['rs-rq', [{
    id: 'rq1',
    action: 'rewrite',
    action_parameters: { headers: { 'X-Request-Context': { operation: 'set', value: 'cf-console' } } },
    expression: '(starts_with(http.request.uri.path, "/api/"))',
    description: '给 API 请求加请求头',
    enabled: true,
  }]],
  ['rs-rs', [{
    id: 'rs1',
    action: 'rewrite',
    action_parameters: { headers: { 'X-Content-Type-Options': { operation: 'set', value: 'nosniff' } } },
    expression: 'true',
    description: '响应加 nosniff',
    enabled: true,
  }]],
  ['rs-or', [{
    id: 'or1',
    action: 'route',
    action_parameters: {
      origin: { host: 'origin.example.net', port: 8443 },
      host_header: 'origin.example.net',
      sni: { value: 'origin.example.net' },
    },
    expression: '(starts_with(http.request.uri.path, "/api/"))',
    description: 'API 走独立源站',
    enabled: true,
  }]],
]);
// 账户级 WAF 托管规则集目录（GET /accounts/:cfAcc/rulesets）
const MANAGED_RULESETS = [
  {
    id: 'efb7b8c949ac4650a09736fc376e9aee',
    name: 'Cloudflare Managed Ruleset',
    description: 'Cloudflare 维护的托管 WAF 规则集',
    kind: 'managed',
    phase: 'http_request_firewall_managed',
    version: 'latest',
  },
  {
    id: '4814384a9e5d4991b9815dcfc25d2f1f',
    name: 'Cloudflare OWASP Core Ruleset',
    description: 'OWASP 核心规则集',
    kind: 'managed',
    phase: 'http_request_firewall_managed',
    version: 'latest',
  },
];
// phase → 规则集 id / 规则 id 前缀（POST /rulesets 建入口规则集时用）
const RU_PHASE = {
  http_request_cache_settings: 'rs-cache',
  http_request_firewall_custom: 'rs-fw',
  http_ratelimit: 'rs-rl',
  http_request_dynamic_redirect: 'rs-rd',
  http_request_transform: 'rs-tf',
  http_request_firewall_managed: 'rs-mg',
  http_request_late_transform: 'rs-rq',
  http_response_headers_transform: 'rs-rs',
  http_request_origin: 'rs-or',
};
const rulePrefix = (rsid) => (
  rsid === 'rs-rl' ? 'rl' : rsid === 'rs-fw' ? 'fw' : rsid === 'rs-rd' ? 'rd'
    : rsid === 'rs-tf' ? 'tf' : rsid === 'rs-mg' ? 'mg' : rsid === 'rs-rq' ? 'rq'
      : rsid === 'rs-rs' ? 'rs' : rsid === 'rs-or' ? 'or' : 'cr'
);
const rulesOf = (rsId) => {
  if (!RULESETS.has(rsId)) RULESETS.set(rsId, []);
  return RULESETS.get(rsId);
};
// Email Routing 状态（单 zone 足够：桩只服务一个域名）
const EMAIL = {
  enabled: true,
  rules: [
    {
      id: 'er1',
      priority: 0,
      enabled: true,
      name: 'hello',
      matchers: [{ type: 'literal', field: 'to', value: 'hello@example.com' }],
      actions: [{ type: 'forward', value: ['demo@example.com'] }],
    },
    {
      id: 'er2',
      priority: 1,
      enabled: true,
      name: 'sales',
      matchers: [{ type: 'literal', field: 'to', value: 'sales@example.com' }],
      actions: [{ type: 'forward', value: ['ops@example.com'] }],
    },
  ],
  catchAll: { enabled: false, name: 'Catch-all', matchers: [{ type: 'all' }], actions: [{ type: 'drop', value: [] }] },
};
const EMAIL_ADDRS = [
  { email: 'demo@example.com', verified: true },
  { email: 'ops@example.com', verified: true },
];

const PAGE_RULES = new Map([[ZONE_ID, [{
  id: 'pr1',
  targets: [{ target: 'url', constraint: { operator: 'matches', value: '*example.com/blog/*' } }],
  actions: [{ id: 'cache_level', value: 'bypass' }, { id: 'always_use_https', value: 'on' }],
  status: 'active',
  priority: 1,
}, {
  id: 'pr2',
  targets: [{ target: 'url', constraint: { operator: 'matches', value: '*example.com/old/*' } }],
  actions: [{ id: 'forwarding_url', value: { url: 'https://example.com/new/$1', status_code: 301 } }],
  status: 'disabled',
  priority: 2,
}]]]);
const pageRulesOf = (zid) => {
  if (!PAGE_RULES.has(zid)) PAGE_RULES.set(zid, []);
  return PAGE_RULES.get(zid);
};

// Pages 自定义域名：状态化，"添加后列表要变 / 删除后要消失"才验得出来
const PAGES_DOMAINS = new Map([['demo-site', [
  { name: 'demo.example.com', status: 'active', certificate_status: 'active', verification_data: { status: 'active' } },
  { name: 'preview.example.com', status: 'pending', certificate_status: 'pending', verification_data: { status: 'pending' } },
]]]);
const pageDomainsOf = (name) => {
  if (!PAGES_DOMAINS.has(name)) PAGES_DOMAINS.set(name, []);
  return PAGES_DOMAINS.get(name);
};

const PAGES_DEPS = new Map([['demo-site', [
  {
    id: 'dep-demo-3',
    environment: 'production',
    url: 'https://demo-site.pages.dev',
    created_on: '2026-10-22T08:00:00Z',
    modified_on: '2026-10-22T08:05:00Z',
    deployment_trigger: { type: 'github:push', metadata: { branch: 'main', commit_hash: 'abc1234', commit_message: 'Update hero' } },
    latest_stage: { name: 'deploy', status: 'success' },
    stages: [
      { name: 'queued', status: 'success' },
      { name: 'initialize', status: 'success' },
      { name: 'build', status: 'success' },
      { name: 'deploy', status: 'success' },
    ],
    build_config: { build_command: 'npm run build', destination_dir: 'dist', root_dir: '' },
  },
  {
    id: 'dep-demo-2',
    environment: 'preview',
    url: 'https://feat-login.demo-site.pages.dev',
    created_on: '2026-10-21T09:00:00Z',
    modified_on: '2026-10-21T09:01:00Z',
    deployment_trigger: { type: 'github:push', metadata: { branch: 'feat-login', commit_hash: 'def5678', commit_message: 'Add login' } },
    latest_stage: { name: 'build', status: 'failure' },
    stages: [
      { name: 'queued', status: 'success' },
      { name: 'initialize', status: 'success' },
      { name: 'build', status: 'failure' },
    ],
    build_config: { build_command: 'npm run build', destination_dir: 'dist', root_dir: '' },
  },
  {
    id: 'dep-demo-1',
    environment: 'production',
    url: 'https://demo-site.pages.dev',
    created_on: '2026-10-20T08:00:00Z',
    modified_on: '2026-10-20T08:05:00Z',
    deployment_trigger: { type: 'github:push', metadata: { branch: 'main', commit_hash: '0011223', commit_message: 'Initial release' } },
    latest_stage: { name: 'deploy', status: 'success' },
    stages: [
      { name: 'queued', status: 'success' },
      { name: 'initialize', status: 'success' },
      { name: 'build', status: 'success' },
      { name: 'deploy', status: 'success' },
    ],
    build_config: { build_command: 'npm run build', destination_dir: 'dist', root_dir: '' },
  },
]]]);
const PAGES_LOGS = new Map([
  ['dep-demo-3', { data: [
    { line: 'Cloning repository...', ts: '2026-10-22T08:00:01Z' },
    { line: 'npm run build', ts: '2026-10-22T08:01:12Z' },
    { line: 'Deployment complete', ts: '2026-10-22T08:05:00Z' },
  ], includes_container_logs: false, total: 3 }],
  ['dep-demo-2', { data: [
    { line: 'Cloning repository...', ts: '2026-10-21T09:00:01Z' },
    { line: 'Error: build failed', ts: '2026-10-21T09:01:00Z' },
  ], includes_container_logs: false, total: 2 }],
  ['dep-demo-1', { data: [
    { line: 'Cloning repository...', ts: '2026-10-20T08:00:01Z' },
    { line: 'Deployment complete', ts: '2026-10-20T08:05:00Z' },
  ], includes_container_logs: false, total: 2 }],
]);
const createPageDeployment = (name, project, deps, branch) => {
  let n = deps.length + 1;
  while (deps.some((d) => d.id === `dep-${name}-${n}` || d.id === `dep-${n}`)) n++;
  const dep = {
    id: `dep-${name}-${n}`,
    environment: branch === project.production_branch ? 'production' : 'preview',
    url: `https://${branch === project.production_branch ? name : `${branch}.${name}`}.pages.dev`,
    created_on: new Date().toISOString(),
    deployment_trigger: { type: 'ad_hoc', metadata: { branch } },
    latest_stage: { name: 'queued', status: 'queued' },
    stages: [{ name: 'queued', status: 'queued' }],
  };
  deps.unshift(dep);
  PAGES_LOGS.set(dep.id, {
    data: [{ line: 'Cloning repository...', ts: dep.created_on }],
    includes_container_logs: false,
    total: 1,
  });
  return dep;
};

// R2 桶配置：生命周期规则（整体替换语义）与自定义域（增删改）
// 必须状态化：PUT 之后 GET 要能读回，「添加一条不会删掉另一条」才验得出来
const LIFECYCLE = new Map([['demo-bucket', [{
  id: 'lc-existing',
  enabled: true,
  conditions: { prefix: 'logs/' },
  deleteObjectsTransition: { condition: { type: 'Age', maxAge: 7 * 86400 } },
}]]]);
const R2_DOMAINS = new Map([['demo-bucket', [
  { domain: 'cdn.example.com', zoneId: ZONE_ID, enabled: true, minTLS: '1.2' },
]]]);
const R2_MANAGED = new Set(['demo-bucket']);
const R2_CORS = new Map([['demo-bucket', [{
  id: 'cors1',
  allowed: { origins: ['https://app.example.com'], methods: ['GET', 'HEAD'], headers: ['content-type'] },
  exposeHeaders: ['Content-Encoding', 'cf-cache-status'],
  maxAgeSeconds: 3600,
}]]]);
const r2CorsOf = (bucket) => {
  if (!R2_CORS.has(bucket)) R2_CORS.set(bucket, []);
  return R2_CORS.get(bucket);
};
const r2Domains = (bucket) => {
  if (!R2_DOMAINS.has(bucket)) R2_DOMAINS.set(bucket, []);
  return R2_DOMAINS.get(bucket);
};

const GROUPS = [
  {
    dimensions: { date: '2026-10-24' },
    sum: {
      requests: 12000, pageViews: 9000, cachedRequests: 9000, bytes: 3145728, cachedBytes: 2097152, threats: 3,
      responseStatusMap: [
        { edgeResponseStatus: 200, requests: 11880 },
        { edgeResponseStatus: 502, requests: 120 },
      ],
    },
    uniq: { uniques: 1200 },
  },
  {
    dimensions: { date: '2026-10-25' },
    sum: {
      requests: 18000, pageViews: 14000, cachedRequests: 15000, bytes: 5242880, cachedBytes: 3145728, threats: 5,
      responseStatusMap: [
        { edgeResponseStatus: 200, requests: 17100 },
        { edgeResponseStatus: 502, requests: 900 },
      ],
    },
    uniq: { uniques: 1800 },
  },
];

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://stub');
  const send = (status, obj, ct = 'application/json') => {
    res.writeHead(status, { 'Content-Type': ct });
    res.end(typeof obj === 'string' ? obj : JSON.stringify(obj));
  };

  // ---- 方法白名单 ----
  // 真实 API 对错误方法返回 405；桩以前对**任何方法**都回 200（实测 11 个探测里 9 个如此），
  // 于是"面板用错方法"这类 bug 在测试里会被当成成功——v5.15 的"删桶"bug 就是这样躲过前几轮的。
  // 这里集中声明一次，端点新增时补一行即可。
  const Z32 = '[a-f0-9]{32}';
  const METHOD_RULES = [
    [new RegExp(`^/client/v4/zones/${Z32}/dns_records$`), ['GET', 'POST']],
    [new RegExp(`^/client/v4/zones/${Z32}/dns_records/batch$`), ['POST']],
    [new RegExp(`^/client/v4/zones/${Z32}/dns_records/[^/]+$`), ['GET', 'PATCH', 'PUT', 'DELETE']],
    [new RegExp(`^/client/v4/zones/${Z32}/dnssec$`), ['GET', 'PATCH', 'DELETE']],
    [new RegExp(`^/client/v4/zones/${Z32}/pagerules$`), ['GET', 'POST']],
    [new RegExp(`^/client/v4/zones/${Z32}/pagerules/[^/]+$`), ['GET', 'PUT', 'PATCH', 'DELETE']],
    [new RegExp(`^/client/v4/zones/${Z32}/email/routing/rules$`), ['GET', 'POST']],
    [new RegExp(`^/client/v4/zones/${Z32}/email/routing/rules/catch_all$`), ['GET', 'PUT']],
    [new RegExp(`^/client/v4/zones/${Z32}/settings$`), ['GET']],
    [new RegExp(`^/client/v4/zones/${Z32}/settings/[a-z0-9_]+$`), ['GET', 'PATCH']],
    [new RegExp(`^/client/v4/accounts/[a-f0-9]{32}/storage/kv/namespaces$`), ['GET', 'POST']],
    [new RegExp(`^/client/v4/accounts/[a-f0-9]{32}/queues$`), ['GET']],
    [new RegExp(`^/client/v4/accounts/[a-f0-9]{32}/email/routing/addresses$`), ['GET', 'POST']],
    [new RegExp(`^/client/v4/accounts/[a-f0-9]{32}/email/routing/addresses/[^/]+$`), ['GET', 'DELETE']],
    [new RegExp(`^/client/v4/accounts/[a-f0-9]{32}/pages/projects$`), ['GET', 'POST']],
    [new RegExp(`^/client/v4/accounts/[a-f0-9]{32}/pages/projects/[^/]+$`), ['GET', 'PATCH', 'DELETE']],
    [new RegExp(`^/client/v4/accounts/[a-f0-9]{32}/pages/projects/[^/]+/domains$`), ['GET', 'POST']],
    [new RegExp(`^/client/v4/accounts/[a-f0-9]{32}/pages/projects/[^/]+/domains/[^/]+$`), ['GET', 'PATCH', 'DELETE']],
    [new RegExp(`^/client/v4/accounts/[a-f0-9]{32}/pages/projects/[^/]+/deployments$`), ['GET', 'POST']],
    [new RegExp(`^/client/v4/accounts/[a-f0-9]{32}/pages/projects/[^/]+/deployments/[^/]+$`), ['GET', 'DELETE']],
    [new RegExp(`^/client/v4/accounts/[a-f0-9]{32}/pages/projects/[^/]+/deployments/[^/]+/retry$`), ['POST']],
    [new RegExp(`^/client/v4/accounts/[a-f0-9]{32}/pages/projects/[^/]+/deployments/[^/]+/rollback$`), ['POST']],
    [new RegExp(`^/client/v4/accounts/[a-f0-9]{32}/pages/projects/[^/]+/deployments/[^/]+/history/logs$`), ['GET']],
    [new RegExp(`^/client/v4/accounts/[a-f0-9]{32}/r2/buckets$`), ['GET']],
    [new RegExp(`^/client/v4/accounts/[a-f0-9]{32}/r2/buckets/[^/]+/cors$`), ['GET', 'PUT', 'DELETE']],
    [new RegExp(`^/client/v4/accounts/[a-f0-9]{32}/rulesets$`), ['GET']],
    [new RegExp(`^/client/v4/zones/${Z32}/rulesets$`), ['GET', 'POST']],
    [new RegExp(`^/client/v4/zones/${Z32}/rulesets/phases/[a-z_]+/entrypoint$`), ['GET', 'PUT']],
    [new RegExp(`^/client/v4/zones/${Z32}/rulesets/[^/]+/rules(?:/[^/]+)?$`), ['GET', 'POST', 'PATCH', 'DELETE']],
  ];
  for (const [re, allowed] of METHOD_RULES) {
    if (!re.test(url.pathname)) continue;
    if (!allowed.includes(req.method)) {
      return send(405, {
        success: false,
        errors: [{ code: 1040, message: `method ${req.method} not allowed for ${url.pathname}` }],
      });
    }
    // 首个匹配的规则说了算：`/dns_records/:id` 会同时匹配 `/dns_records/batch`，
    // 不 break 的话后一条规则会把 batch 也拦掉（干跑时就是这么发现的）
    break;
  }

  if (url.pathname === '/client/v4/user/tokens/verify') {
    return send(200, { success: true, result: { status: 'active' } });
  }
  if (url.pathname === '/client/v4/accounts') {
    return send(200, { success: true, result: [{ id: ACCOUNT_ID, name: '示例账户' }] });
  }
  if (url.pathname === '/client/v4/user') {
    return send(200, { success: true, result: { email: 'demo@example.com' } });
  }
  if (url.pathname === '/client/v4/zones' && req.method === 'GET') {
    const name = url.searchParams.get('name') || '';
    const list = name ? ZONES.filter((z) => z.name.includes(name)) : ZONES.slice();
    return send(200, {
      success: true,
      result: list,
      result_info: { page: 1, per_page: 50, total_pages: 1, total_count: list.length },
    });
  }
  if (url.pathname === '/client/v4/zones' && req.method === 'POST') {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch { /* 下面按非法处理 */ }
      const name = String(body.name || '').trim().toLowerCase();
      if (!NAME_RE.test(name)) {
        return send(400, { success: false, errors: [{ code: 1049, message: '域名格式不正确' }] });
      }
      if (ZONES.some((z) => z.name === name)) {
        return send(409, { success: false, errors: [{ code: 1061, message: '该域名已存在' }] });
      }
      const zone = {
        id: Math.random().toString(16).slice(2).padEnd(32, '0').slice(0, 32),
        name,
        status: 'pending',
        plan: { name: 'Free' },
        name_servers: ['ns1.example.net', 'ns2.example.net'],
        account: { id: ACCOUNT_ID },
      };
      ZONES.push(zone);
      return send(200, { success: true, result: zone });
    });
    return;
  }
  if (/^\/client\/v4\/zones\/[a-f0-9]{32}$/.test(url.pathname)) {
    // 单域名详情：通配授权需要把 zone id 反查成域名
    const zid = url.pathname.split('/').pop();
    const z = zoneById(zid);
    if (req.method === 'DELETE') {
      if (!z) return send(404, { success: false, errors: [{ code: 1049, message: '域名不存在' }] });
      ZONES = ZONES.filter((x) => x.id !== zid);
      return send(200, { success: true, result: { id: zid } });
    }
    return send(200, {
      success: true,
      result: z || { id: zid, name: 'unknown.example', status: 'active' },
    });
  }
  if (url.pathname === '/client/v4/graphql') {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      // Worker 异常率走的是账户级数据集（workersInvocationsAdaptive），不是 zone 数据集。
      // 桩里必须真的区分，否则「查询发错了数据集」这种 bug 永远测不出来。
      if (/workersInvocationsAdaptive/.test(raw)) {
        return send(200, {
          data: {
            viewer: {
              accounts: [{
                workersInvocationsAdaptive: [
                  // 5.1% —— 阈值 5 时命中、阈值 10 时不命中（用来验边界）
                  { dimensions: { scriptName: 'demo-worker' }, sum: { requests: 1000, errors: 51 } },
                  // 20% —— 最糟的那个，Webhook 里必须排在最前
                  { dimensions: { scriptName: 'broken-worker' }, sum: { requests: 200, errors: 40 } },
                  // 80% 但只有 5 次调用 —— 低于最小样本量，必须被跳过
                  { dimensions: { scriptName: 'tiny-worker' }, sum: { requests: 5, errors: 4 } },
                  // 0 次调用：不能除零
                  { dimensions: { scriptName: 'idle-worker' }, sum: { requests: 0, errors: 0 } },
                ],
              }],
            },
          },
        });
      }
      return send(200, {
        data: { viewer: { zones: [{ httpRequests1dGroups: GROUPS }] } },
      });
    });
    return;
  }
  if (/\/zones\/[a-f0-9]{32}\/purge_cache$/.test(url.pathname) && req.method === 'POST') {
    return send(200, { success: true, result: { id: url.pathname.split('/')[4] } });
  }
  if (/\/zones\/[a-f0-9]{32}\/ssl\/certificate_packs$/.test(url.pathname)) {
    const in20Days = new Date(Date.now() + 20 * 86400000).toISOString();
    return send(200, {
      success: true,
      result: [{ id: 'pack1', status: 'active', certificates: [{ expires_on: in20Days }] }],
    });
  }
  // DNSSEC：状态化（启用/禁用后 GET 要读回），写守卫/写区域与 UI 检查依赖
  if (/\/zones\/[a-f0-9]{32}\/dnssec$/.test(url.pathname)) {
    const zid = url.pathname.split('/')[4];
    if (req.method === 'GET') return send(200, { success: true, result: dnssecOf(zid) });
    if (req.method === 'DELETE') {
      const st = dnssecOf(zid);
      st.status = 'disabled';
      st.modified_on = new Date().toISOString();
      return send(200, { success: true, result: {} });
    }
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch { /* 下面按非法处理 */ }
      if (!['active', 'disabled'].includes(body.status)) {
        return send(400, { success: false, errors: [{ code: 1004, message: 'invalid dnssec status' }] });
      }
      const st = dnssecOf(zid);
      st.status = body.status;
      st.modified_on = new Date().toISOString();
      return send(200, { success: true, result: st });
    });
    return;
  }
  // DNS 记录必须状态化：批量删除之后要能读回"确实少了那几条"，
  // 否则界面上的"删除成功"和"列表没变"可以同时成立（这正是要抓的假成功）。
  if (/\/zones\/[a-f0-9]{32}\/dns_records\/batch$/.test(url.pathname) && req.method === 'POST') {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch { /* 下面按非法处理 */ }
      const zid = url.pathname.split('/')[4];
      const list = dnsOf(zid);
      const deletes = Array.isArray(body.deletes) ? body.deletes : [];
      const posts = Array.isArray(body.posts) ? body.posts : [];
      const patches = Array.isArray(body.patches) ? body.patches : [];
      if (!deletes.length && !posts.length && !patches.length) {
        return send(400, { success: false, errors: [{ code: 9000, message: 'no operations' }] });
      }
      const removed = [];
      for (const d of deletes) {
        const id = d && (d.id || d);
        const at = list.findIndex((r) => r.id === id);
        if (at < 0) continue; // 与 CF 一致：未知 id 不报错，只是不在结果里
        removed.push(list[at]);
        list.splice(at, 1);
      }
      const created = posts.map((p) => {
        const rec = { id: `r${++DNS_SEQ}`, ttl: 1, ...p };
        list.push(rec);
        return rec;
      });
      // patches：就地改字段（ttl / proxied / content…），id 不变，未知 id 不入结果
      const applied = [];
      for (const p of patches) {
        const at = list.findIndex((r) => r.id === (p && p.id));
        if (at < 0) continue;
        list[at] = { ...list[at], ...p, id: list[at].id };
        applied.push(list[at]);
      }
      return send(200, {
        success: true,
        result: { deletes: removed, patches: applied, posts: created },
      });
    });
    return;
  }
  const dnsOne = /^\/client\/v4\/zones\/([a-f0-9]{32})\/dns_records\/([^/]+)$/.exec(url.pathname);
  if (dnsOne) {
    const list = dnsOf(dnsOne[1]);
    const at = list.findIndex((r) => r.id === decodeURIComponent(dnsOne[2]));
    if (at < 0) return send(404, { success: false, errors: [{ code: 81044, message: 'record not found' }] });
    if (req.method === 'GET') {
      return send(200, { success: true, result: list[at] });
    }
    if (req.method === 'DELETE') {
      const [gone] = list.splice(at, 1);
      return send(200, { success: true, result: { id: gone.id } });
    }
    if (req.method === 'PATCH') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch { /* 下面按非法处理 */ }
        list[at] = { ...list[at], ...body, id: list[at].id };
        return send(200, { success: true, result: list[at] });
      });
      return;
    }
    return send(405, { success: false, errors: [{ code: 1040, message: 'method not allowed' }] });
  }
  if (/\/zones\/[a-f0-9]{32}\/dns_records$/.test(url.pathname)) {
    const zid = url.pathname.split('/')[4];
    const list = dnsOf(zid);
    if (req.method === 'POST') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch { /* 下面按非法处理 */ }
        const rec = { id: `r${++DNS_SEQ}`, ttl: 1, proxied: false, ...body };
        list.push(rec);
        return send(200, { success: true, result: rec });
      });
      return;
    }
    // 支持 type / name 查询参数（CF 的 dns_records 就支持这两个；
    // name 是**精确匹配**，这里照做，否则界面筛出 1 条会被误认为"接口在模糊搜索"）
    const qType = url.searchParams.get('type');
    const qName = url.searchParams.get('name');
    let out = list;
    if (qType) out = out.filter((r) => r.type === qType);
    if (qName) out = out.filter((r) => String(r.name).toLowerCase() === qName.toLowerCase());
    // 分页：与 CF 一致（page 从 1 起，per_page 上限 1000），否则界面翻到第 2 页会拿到同一批数据
    const perPage = Math.min(Math.max(Number(url.searchParams.get('per_page')) || 100, 1), 1000);
    const page = Math.max(Number(url.searchParams.get('page')) || 1, 1);
    const total = out.length;
    const totalPages = Math.max(Math.ceil(total / perPage), 1);
    const slice = out.slice((page - 1) * perPage, page * perPage);
    return send(200, {
      success: true,
      result: slice,
      result_info: { page, per_page: perPage, total_pages: totalPages, total_count: total },
    });
  }
  if (/\/zones\/[a-f0-9]{32}$/.test(url.pathname)) {
    return send(200, { success: true, result: { id: ZONE_ID, name: 'example.com', status: 'active' } });
  }
  const wv = /^\/client\/v4\/accounts\/[a-f0-9]{32}\/workers\/scripts\/([^/]+)\/(versions|deployments)$/
    .exec(url.pathname);
  if (wv) {
    const name = decodeURIComponent(wv[1]);
    const kind = wv[2];
    if (kind === 'versions' && req.method === 'GET') {
      return send(200, {
        success: true,
        result: { items: WORKER_VERSIONS.get(name) || [] },
        result_info: { count: (WORKER_VERSIONS.get(name) || []).length },
      });
    }
    if (kind === 'deployments' && req.method === 'GET') {
      if (!WORKER_DEPLOY.has(name)) {
        return send(404, { success: false, errors: [{ code: 10007, message: 'script not found' }] });
      }
      return send(200, { success: true, result: deployOf(name) });
    }
    if (kind === 'deployments' && req.method === 'POST') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch { /* 下面按非法处理 */ }
        const versions = Array.isArray(body.versions) ? body.versions : [];
        const target = versions[0] && String(versions[0].version_id || '');
        const known = (WORKER_VERSIONS.get(name) || []).some((v) => v.id === target);
        if (!target || !known) {
          return send(400, { success: false, errors: [{ code: 10021, message: 'unknown version id' }] });
        }
        WORKER_DEPLOY.set(name, target);
        return send(200, { success: true, result: deployOf(name) });
      });
      return;
    }
    return send(405, { success: false, errors: [{ code: 1040, message: 'method not allowed' }] });
  }
  if (url.pathname === `/client/v4/accounts/${ACCOUNT_ID}/workers/scripts`) {
    return send(200, { success: true, result: [{ id: 'demo-worker', modified_on: '2026-10-20T08:00:00Z' }] });
  }
  if (/^\/client\/v4\/accounts\/[a-f0-9]{32}\/queues$/.test(url.pathname)) {
    return send(200, {
      success: true,
      result: [
        { queue_id: 'q-demo-1', queue_name: 'demo-queue' },
        { queue_id: 'q-demo-2', queue_name: 'emails-queue' },
      ],
    });
  }
  // 域名级 Worker 路由：增删都落到内存，GET 才能反映"真的加上了"
  const wr = /^\/client\/v4\/zones\/([a-f0-9]{32})\/workers\/routes(?:\/([^/]+))?$/.exec(url.pathname);
  if (wr) {
    const list = routesOf(wr[1]);
    const id = wr[2];
    if (!id && req.method === 'GET') return send(200, { success: true, result: list });
    if (!id && req.method === 'POST') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch { /* 下面按非法处理 */ }
        if (!body.pattern || !body.script) {
          return send(400, { success: false, errors: [{ code: 10000, message: 'pattern and script required' }] });
        }
        const route = { id: `wr-${list.length + 10}`, pattern: String(body.pattern), script: String(body.script) };
        list.push(route);
        return send(200, { success: true, result: route });
      });
      return;
    }
    if (id && req.method === 'DELETE') {
      const at = list.findIndex((r) => r.id === id);
      if (at < 0) return send(404, { success: false, errors: [{ code: 10004, message: 'route not found' }] });
      list.splice(at, 1);
      return send(200, { success: true, result: { id } });
    }
    return send(405, { success: false, errors: [{ code: 1040, message: 'method not allowed' }] });
  }
  if (url.pathname === `/client/v4/accounts/${ACCOUNT_ID}/r2/buckets`) {
    if (req.method === 'POST') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => send(200, { success: true, result: JSON.parse(raw || '{}') }));
      return;
    }
    return send(200, {
      success: true,
      result: { buckets: [{ name: 'demo-bucket', creation_date: '2026-10-01T00:00:00Z', location: 'APAC' }] },
    });
  }
  const r2Cors = /^\/client\/v4\/accounts\/[a-f0-9]{32}\/r2\/buckets\/([^/]+)\/cors$/.exec(url.pathname);
  if (r2Cors) {
    const bucket = decodeURIComponent(r2Cors[1]);
    if (req.method === 'GET') return send(200, { success: true, result: { rules: r2CorsOf(bucket) } });
    if (req.method === 'DELETE') {
      R2_CORS.set(bucket, []);
      return send(200, { success: true, result: { rules: [] } });
    }
    if (req.method === 'PUT') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch { /* 非法 JSON 按空处理 */ }
        if (!Array.isArray(body.rules)) {
          return send(400, { success: false, errors: [{ code: 1000, message: 'rules 必须是数组' }] });
        }
        R2_CORS.set(bucket, body.rules);
        return send(200, { success: true, result: { rules: body.rules } });
      });
      return;
    }
    return send(405, { success: false, errors: [{ code: 1040, message: 'method not allowed' }] });
  }
  // R2 桶配置：/r2/buckets/<bucket>/lifecycle 与 /r2/buckets/<bucket>/domains/{custom,managed}
  const r2Cfg = /^\/client\/v4\/accounts\/[a-f0-9]{32}\/r2\/buckets\/([^/]+)\/(lifecycle|domains\/(?:custom|managed)(?:\/[^/]+)?)$/
    .exec(url.pathname);
  if (r2Cfg) {
    const bucket = decodeURIComponent(r2Cfg[1]);
    const rest = r2Cfg[2];
    const readJson = (fn) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch { /* 非法 JSON 交给下面判空 */ }
        fn(body);
      });
    };

    if (rest === 'lifecycle') {
      if (req.method === 'GET') {
        return send(200, { success: true, result: { rules: LIFECYCLE.get(bucket) || [] } });
      }
      if (req.method === 'PUT') {
        return readJson((body) => {
          if (!Array.isArray(body.rules)) {
            return send(400, { success: false, errors: [{ code: 1000, message: 'rules 必须是数组' }] });
          }
          LIFECYCLE.set(bucket, body.rules);
          return send(200, { success: true, result: { rules: body.rules } });
        });
      }
      return send(405, { success: false, errors: [{ code: 1040, message: 'method not allowed' }] });
    }

    if (rest === 'domains/managed') {
      return send(200, {
        success: true,
        result: { domain: `pub-${bucket.replace(/-/g, '')}.r2.dev`, enabled: R2_MANAGED.has(bucket) },
      });
    }
    if (rest === 'domains/custom') {
      if (req.method === 'GET') {
        return send(200, { success: true, result: { domains: r2Domains(bucket) } });
      }
      if (req.method === 'POST') {
        return readJson((body) => {
          const domain = String(body.domain || '').toLowerCase();
          if (!domain || !String(body.zoneId || '').match(/^[a-f0-9]{32}$/i)) {
            return send(400, { success: false, errors: [{ code: 1000, message: 'domain 与 zoneId 都必须提供' }] });
          }
          const list = r2Domains(bucket);
          if (list.some((d) => d.domain === domain)) {
            return send(409, { success: false, errors: [{ code: 1004, message: '该域名已绑定到这个桶' }] });
          }
          const created = {
            domain, zoneId: body.zoneId, enabled: body.enabled !== false, minTLS: body.minTLS || '1.2',
          };
          list.push(created);
          return send(200, { success: true, result: created });
        });
      }
      return send(405, { success: false, errors: [{ code: 1040, message: 'method not allowed' }] });
    }

    const domain = decodeURIComponent(rest.slice('domains/custom/'.length)).toLowerCase();
    const list = r2Domains(bucket);
    const idx = list.findIndex((d) => d.domain === domain);
    if (idx < 0) return send(404, { success: false, errors: [{ code: 1004, message: '域名未绑定' }] });
    if (req.method === 'PATCH') {
      return readJson((body) => {
        if (body.enabled !== undefined) list[idx].enabled = !!body.enabled;
        if (body.minTLS) list[idx].minTLS = String(body.minTLS);
        return send(200, { success: true, result: list[idx] });
      });
    }
    if (req.method === 'DELETE') {
      list.splice(idx, 1);
      return send(200, { success: true, result: { domain } });
    }
    return send(405, { success: false, errors: [{ code: 1040, message: 'method not allowed' }] });
  }
  if (/^\/client\/v4\/accounts\/[a-f0-9]{32}\/r2\/buckets\/[^/]+$/.test(url.pathname)) {
    return send(200, { success: true, result: {} });
  }
  if (url.pathname === `/client/v4/accounts/${ACCOUNT_ID}/storage/kv/namespaces`) {
    if (req.method === 'POST') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => send(200, { success: true, result: { id: 'ns-new', ...JSON.parse(raw || '{}') } }));
      return;
    }
    return send(200, { success: true, result: [{ id: 'ns-demo', title: 'DEMO_KV' }] });
  }
  // KV 必须是状态化的：导出/导入要能读出刚写进去的值，否则只能验"请求成功了"
  if (/\/storage\/kv\/namespaces\/[^/]+\/keys$/.test(url.pathname)) {
    const nsId = url.pathname.split('/')[8];
    const store = kvNs(nsId);
    const prefix = url.searchParams.get('prefix') || '';
    const names = [...store.keys()].filter((n) => n.startsWith(prefix)).sort();
    return send(200, {
      success: true,
      result: names.map((name) => ({ name })),
      result_info: { count: names.length, cursor: '' },
    });
  }
  if (/\/storage\/kv\/namespaces\/[^/]+\/values\//.test(url.pathname)) {
    const parts = url.pathname.split('/');
    const nsId = parts[8];
    const key = decodeURIComponent(parts.slice(10).join('/'));
    const store = kvNs(nsId);
    if (req.method === 'GET') {
      if (!store.has(key)) return send(404, { success: false, errors: [{ code: 10009, message: 'key not found' }] });
      return send(200, store.get(key), 'text/plain');
    }
    if (req.method === 'PUT') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        store.set(key, raw);
        return send(200, { success: true, result: null });
      });
      return;
    }
    if (req.method === 'DELETE') {
      // 必须真的从 map 里删掉：否则"删除成功"与"键还在"可以同时成立
      if (!store.delete(key)) return send(404, { success: false, errors: [{ code: 10009, message: 'key not found' }] });
      return send(200, { success: true, result: null });
    }
    return send(200, { success: true, result: null });
  }
  if (url.pathname === `/client/v4/accounts/${ACCOUNT_ID}/d1/database`) {
    if (req.method === 'POST') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch { /* 下面按非法处理 */ }
        return send(200, {
          success: true,
          result: { uuid: `d1-${String(body.name || 'new').slice(0, 12)}`, name: String(body.name || 'new') },
        });
      });
      return;
    }
    return send(200, { success: true, result: [{ uuid: 'd1-demo', name: 'demo-db', version: 'production' }] });
  }
  if (url.pathname === `/client/v4/accounts/${ACCOUNT_ID}/pages/projects`) {
    if (req.method === 'POST') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch { /* 下面按非法处理 */ }
        const name = String(body.name || '').toLowerCase();
        // CF 的规则：小写字母/数字/连字符，且不允许重名。桩照做，否则"重复创建 409"验不出来。
        if (!/^[a-z0-9][a-z0-9-]{0,57}$/.test(name) || !body.production_branch) {
          return send(400, { success: false, errors: [{ code: 8000000, message: 'invalid project name or missing production_branch' }] });
        }
        if (PAGES.has(name)) {
          return send(409, { success: false, errors: [{ code: 8000001, message: 'project already exists' }] });
        }
        const project = {
          name,
          production_branch: String(body.production_branch),
          domains: [`${name}.pages.dev`],
          created_on: new Date().toISOString(),
        };
        PAGES.set(name, project);
        PAGES_DEPS.set(name, []);
        PAGES_CONFIG.set(name, emptyPagesConfig());
        return send(200, { success: true, result: project });
      });
      return;
    }
    return send(200, { success: true, result: [...PAGES.values()] });
  }
  const pg = /^\/client\/v4\/accounts\/[a-f0-9]{32}\/pages\/projects\/([^/]+)(?:\/(.*))?$/.exec(url.pathname);
  if (pg) {
    const name = decodeURIComponent(pg[1]);
    const rest = pg[2] || '';
    const segs = rest ? rest.split('/') : [];
    const project = PAGES.get(name);
    if (!project) return send(404, { success: false, errors: [{ code: 8000002, message: 'project not found' }] });
    if (!rest && req.method === 'DELETE') {
      PAGES.delete(name);
      for (const d of PAGES_DEPS.get(name) || []) PAGES_LOGS.delete(d.id);
      PAGES_DEPS.delete(name);
      PAGES_DOMAINS.delete(name);
      PAGES_CONFIG.delete(name);
      return send(200, { success: true, result: null });
    }
    if (!rest && req.method === 'GET') {
      return send(200, { success: true, result: pagesProjectView(project) });
    }
    if (!rest && req.method === 'PATCH') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch {
          return send(400, { success: false, errors: [{ code: 8000040, message: 'invalid JSON body' }] });
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return send(400, { success: false, errors: [{ code: 8000040, message: 'invalid project settings' }] });
        }
        const bad = (msg) => send(400, { success: false, errors: [{ code: 8000041, message: msg }] });
        if (body.production_branch !== undefined) {
          if (typeof body.production_branch !== 'string' || !body.production_branch.trim()
            || /\s/.test(body.production_branch)) {
            return bad('invalid production_branch');
          }
        }
        if (body.build_config !== undefined) {
          const bc = body.build_config;
          if (!bc || typeof bc !== 'object' || Array.isArray(bc)) return bad('invalid build_config');
          for (const k of ['build_command', 'destination_dir', 'root_dir']) {
            if (bc[k] !== undefined && typeof bc[k] !== 'string') return bad(`invalid build_config.${k}`);
          }
          if (bc.build_caching !== undefined && typeof bc.build_caching !== 'boolean') return bad('invalid build_config.build_caching');
        }
        const dc = body.deployment_configs;
        if (dc !== undefined && (!dc || typeof dc !== 'object' || Array.isArray(dc))) return bad('invalid deployment_configs');
        for (const envName of ['production', 'preview']) {
          const envCfg = dc && dc[envName];
          if (envCfg === undefined) continue;
          if (!envCfg || typeof envCfg !== 'object' || Array.isArray(envCfg)) return bad(`invalid deployment_configs.${envName}`);
          const ev = envCfg.env_vars;
          if (ev === undefined) continue;
          if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return bad(`invalid deployment_configs.${envName}.env_vars`);
          for (const [k, v] of Object.entries(ev)) {
            if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k)) return bad(`invalid env var name: ${k}`);
            if (v === null) continue;
            if (!v || typeof v !== 'object' || Array.isArray(v)) return bad(`invalid env var ${k}`);
            if (v.type !== 'plain_text' && v.type !== 'secret_text') return bad(`invalid env var type: ${k}`);
            if (typeof v.value !== 'string') return bad(`invalid env var value: ${k}`);
            if (v.type === 'secret_text' && !v.value) return bad(`empty secret value: ${k}`);
          }
        }
        // 校验全部通过后才应用（避免部分写入）
        const cfg = pagesConfigOf(name);
        if (body.production_branch !== undefined) project.production_branch = body.production_branch;
        if (body.build_config !== undefined) {
          cfg.build_config = { ...(cfg.build_config || {}), ...body.build_config };
        }
        if (dc) {
          cfg.deployment_configs = cfg.deployment_configs || { production: { env_vars: {} }, preview: { env_vars: {} } };
          for (const envName of ['production', 'preview']) {
            const envCfg = dc[envName];
            if (!envCfg) continue;
            const cur = cfg.deployment_configs[envName] || { env_vars: {} };
            const { env_vars: ev, ...restEnv } = envCfg;
            cfg.deployment_configs[envName] = { ...cur, ...restEnv };
            if (ev) {
              const curVars = { ...(cur.env_vars || {}) };
              for (const [k, v] of Object.entries(ev)) {
                if (v === null) delete curVars[k];
                else curVars[k] = { type: v.type, value: v.value };
              }
              cfg.deployment_configs[envName].env_vars = curVars;
            }
          }
        }
        return send(200, { success: true, result: pagesProjectView(project) });
      });
      return;
    }
    // ---- 自定义域名 ----
    if (segs[0] === 'domains') {
      const list = pageDomainsOf(name);
      const domainName = segs[1] ? decodeURIComponent(segs[1]) : null;
      if (!domainName) {
        if (req.method === 'POST') {
          let raw = '';
          req.on('data', (c) => { raw += c; });
          req.on('end', () => {
            let body = {};
            try { body = JSON.parse(raw || '{}'); } catch { /* 下面按非法处理 */ }
            const dn = String(body.name || '').trim().toLowerCase();
            if (!/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/.test(dn)) {
              return send(400, { success: false, errors: [{ code: 8000010, message: 'invalid domain name' }] });
            }
            if (list.some((d) => d.name === dn)) {
              return send(409, { success: false, errors: [{ code: 8000011, message: 'domain already exists' }] });
            }
            const item = { name: dn, status: 'pending', certificate_status: 'pending', verification_data: { status: 'pending' } };
            list.push(item);
            return send(200, { success: true, result: item });
          });
          return;
        }
        return send(200, { success: true, result: list });
      }
      const at = list.findIndex((d) => d.name === domainName);
      if (at < 0) return send(404, { success: false, errors: [{ code: 8000012, message: 'domain not found' }] });
      if (req.method === 'DELETE') {
        list.splice(at, 1);
        return send(200, { success: true, result: null });
      }
      if (req.method === 'PATCH') {
        // 模拟"重新校验"：pending → active
        list[at] = { ...list[at], status: 'active', certificate_status: 'active', verification_data: { status: 'active' } };
        return send(200, { success: true, result: list[at] });
      }
      return send(200, { success: true, result: list[at] });
    }
    // ---- 部署（列表 / 触发 / 详情 / 删除 / 重试 / 回滚 / 构建日志）----
    if (segs[0] === 'deployments') {
      const deps = PAGES_DEPS.get(name) || [];
      if (segs.length === 1) {
        if (req.method === 'GET') return send(200, { success: true, result: deps });
        if (req.method === 'POST') {
          let raw = '';
          req.on('data', (c) => { raw += c; });
          req.on('end', () => {
            let body = {};
            try { body = JSON.parse(raw || '{}'); } catch { /* 下面按非法处理 */ }
            const dep = createPageDeployment(name, project, deps, String(body.branch || project.production_branch));
            return send(200, { success: true, result: dep });
          });
          return;
        }
        return send(405, { success: false, errors: [{ code: 1040, message: 'method not allowed' }] });
      }
      const depId = decodeURIComponent(segs[1]);
      const action = segs.slice(2).join('/');
      const at = deps.findIndex((d) => d.id === depId);
      if (at < 0) return send(404, { success: false, errors: [{ code: 8000020, message: 'deployment not found' }] });
      const dep = deps[at];
      if (!action) {
        if (req.method === 'GET') return send(200, { success: true, result: dep });
        if (req.method === 'DELETE') {
          if (dep.environment === 'production') {
            return send(400, { success: false, errors: [{ code: 8000021, message: 'cannot delete a production deployment' }] });
          }
          const branch = dep.deployment_trigger?.metadata?.branch;
          const latestSameBranch = deps.find((d) => (d.deployment_trigger?.metadata?.branch || null) === (branch || null));
          if (latestSameBranch && latestSameBranch.id === dep.id) {
            return send(400, { success: false, errors: [{ code: 8000022, message: 'cannot delete the latest deployment for a branch' }] });
          }
          deps.splice(at, 1);
          PAGES_LOGS.delete(depId);
          return send(200, { success: true, result: null });
        }
        return send(405, { success: false, errors: [{ code: 1040, message: 'method not allowed' }] });
      }
      if (action === 'history/logs' && req.method === 'GET') {
        return send(200, {
          success: true,
          result: PAGES_LOGS.get(depId) || { data: [], includes_container_logs: false, total: 0 },
        });
      }
      if (action === 'rollback' && req.method === 'POST') {
        if (dep.environment !== 'production' || dep.latest_stage?.status !== 'success') {
          return send(400, {
            success: false,
            errors: [{ code: 8000030, message: 'only a previous successful production deployment can be rolled back to' }],
          });
        }
        const cur = project.canonical_deployment?.id
          || (deps.find((d) => d.environment === 'production' && d.latest_stage?.status === 'success') || {}).id;
        if (dep.id === cur) {
          return send(400, { success: false, errors: [{ code: 8000031, message: 'deployment is already the active production deployment' }] });
        }
        project.canonical_deployment = { id: dep.id, environment: dep.environment, url: dep.url };
        return send(200, { success: true, result: dep });
      }
      if (action === 'retry' && req.method === 'POST') {
        if (!['failure', 'canceled'].includes(dep.latest_stage?.status)) {
          return send(400, { success: false, errors: [{ code: 8000032, message: 'only failed or canceled deployments can be retried' }] });
        }
        const branch = dep.deployment_trigger?.metadata?.branch || project.production_branch;
        return send(200, { success: true, result: createPageDeployment(name, project, deps, branch) });
      }
      return send(405, { success: false, errors: [{ code: 1040, message: 'method not allowed' }] });
    }
    return send(405, { success: false, errors: [{ code: 1040, message: 'method not allowed' }] });
  }
  if (/^\/client\/v4\/zones\/[a-f0-9]{32}\/pagerules$/.test(url.pathname)) {
    const zid = url.pathname.split('/')[4];
    const list = pageRulesOf(zid);
    if (req.method === 'POST') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch { /* 下面按空处理 */ }
        const rule = { id: `pr${list.length + 1}`, status: 'active', priority: 1, ...body };
        list.push(rule);
        return send(200, { success: true, result: rule });
      });
      return;
    }
    return send(200, { success: true, result: list });
  }
  {
    const prm = /^\/client\/v4\/zones\/[a-f0-9]{32}\/pagerules\/([^/]+)$/.exec(url.pathname);
    if (prm) {
      const zid = url.pathname.split('/')[4];
      const list = pageRulesOf(zid);
      const ruleId = decodeURIComponent(prm[1]);
      const at = list.findIndex((r) => r.id === ruleId);
      if (at < 0) return send(404, { success: false, errors: [{ code: 1003, message: 'rule not found' }] });
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch { /* 下面按空处理 */ }
        // 就地更新：id 与 priority 不被请求体以外的因素改变（编辑不该把规则挪到最前面）
        list[at] = { ...list[at], ...body, id: ruleId, priority: body.priority ?? list[at].priority };
        return send(200, { success: true, result: list[at] });
      });
      return;
    }
  }
  if (/\/zones\/[a-f0-9]{32}\/settings(\/[a-z0-9_]+)?$/.test(url.pathname)) {
    const zid = url.pathname.split('/')[4];
    const list = settingsOf(zid);
    const sid = (/\/settings\/([a-z0-9_]+)$/.exec(url.pathname) || [])[1] || null;
    if (req.method === 'PATCH') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch { /* 按非法处理 */ }
        const item = sid ? list.find((x) => x.id === sid) : null;
        if (!item) return send(404, { success: false, errors: [{ code: 1004, message: 'setting not found' }] });
        if (!body || !('value' in body)) {
          return send(400, { success: false, errors: [{ code: 1004, message: 'missing value' }] });
        }
        item.value = body.value;
        return send(200, { success: true, result: { ...item, modified_on: new Date().toISOString() } });
      });
      return;
    }
    // 集合端点返回数组，单项端点返回对象（与官方 API 一致）
    if (sid) {
      const item = list.find((x) => x.id === sid);
      if (!item) return send(404, { success: false, errors: [{ code: 1004, message: 'setting not found' }] });
      return send(200, { success: true, result: item });
    }
    return send(200, { success: true, result: list });
  }
  // Email Routing 必须是状态化的：规则/兜底/目标地址都要能"改了再读回"，
  // 否则界面上的"已更新"与"列表没变"可以同时成立（这个桩以前只回一个固定对象，
  // 结果 email 页的规则列表从来没被真正验证过）。
  // 只接管 zones 下的路由配置；accounts 下的 addresses 由下面的分支处理
  // （曾用宽松的 /email\/routing/ 判定，结果把 addresses 也吞了，返回了一个配置对象而不是数组）
  if (/^\/client\/v4\/zones\/[a-f0-9]{32}\/email\/routing/.test(url.pathname)) {
    const em = /^\/client\/v4\/zones\/[a-f0-9]{32}\/email\/routing(.*)$/.exec(url.pathname);
    const rest = em ? em[1] : '';
    const readJson = (fn) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch { /* 下面按空处理 */ }
        fn(body);
      });
    };
    if (rest === '') {
      return send(200, {
        success: true,
        result: {
          enabled: EMAIL.enabled,
          name: 'example.com',
          status: EMAIL.enabled ? 'ready' : 'unconfigured',
        },
      });
    }
    if (rest === '/enable' && req.method === 'POST') {
      EMAIL.enabled = true;
      return send(200, { success: true, result: { enabled: true, status: 'ready' } });
    }
    if (rest === '/disable' && req.method === 'POST') {
      EMAIL.enabled = false;
      return send(200, { success: true, result: { enabled: false, status: 'unconfigured' } });
    }
    // catch_all 必须在 /rules/:id 之前匹配，否则会被当成一条规则
    if (rest === '/rules/catch_all') {
      if (req.method === 'PUT') {
        readJson((body) => {
          EMAIL.catchAll = { ...EMAIL.catchAll, ...body };
          send(200, { success: true, result: EMAIL.catchAll });
        });
        return;
      }
      return send(200, { success: true, result: EMAIL.catchAll });
    }
    if (rest === '/rules') {
      if (req.method === 'POST') {
        readJson((body) => {
          const rule = {
            id: `er${EMAIL.rules.length + 1}`,
            priority: EMAIL.rules.length,
            enabled: body.enabled !== false,
            ...body,
          };
          EMAIL.rules.push(rule);
          send(200, { success: true, result: rule });
        });
        return;
      }
      return send(200, { success: true, result: EMAIL.rules });
    }
    const one = /^\/rules\/([^/]+)$/.exec(rest);
    if (one) {
      const id = decodeURIComponent(one[1]);
      const at = EMAIL.rules.findIndex((r) => r.id === id);
      if (at < 0) return send(404, { success: false, errors: [{ code: 2004, message: 'rule not found' }] });
      if (req.method === 'DELETE') {
        EMAIL.rules.splice(at, 1);
        return send(200, { success: true, result: null });
      }
      if (req.method === 'PUT' || req.method === 'PATCH') {
        readJson((body) => {
          // 就地更新：priority 不被改写（编辑不该让规则插队）
          EMAIL.rules[at] = {
            ...EMAIL.rules[at], ...body, id, priority: EMAIL.rules[at].priority,
          };
          send(200, { success: true, result: EMAIL.rules[at] });
        });
        return;
      }
      return send(200, { success: true, result: EMAIL.rules[at] });
    }
    return send(404, { success: false, errors: [{ code: 1000, message: 'unknown email routing path' }] });
  }
  {
    const am = /^\/client\/v4\/accounts\/[a-f0-9]{32}\/email\/routing\/addresses(?:\/([^/]+))?$/.exec(url.pathname);
    if (am && am[1]) {
      // CF 的 identifier 允许是邮箱本身；这里照做，未知地址返回 404
      const target = decodeURIComponent(am[1]).toLowerCase();
      const at = EMAIL_ADDRS.findIndex((a) => String(a.email).toLowerCase() === target);
      if (at < 0) return send(404, { success: false, errors: [{ code: 2020, message: 'address not found' }] });
      if (req.method === 'DELETE') {
        EMAIL_ADDRS.splice(at, 1);
        return send(200, { success: true, result: null });
      }
      return send(200, { success: true, result: EMAIL_ADDRS[at] });
    }
  }
  if (/\/accounts\/[a-f0-9]{32}\/email\/routing\/addresses$/.test(url.pathname)) {
    if (req.method === 'POST') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch { /* 下面按空处理 */ }
        const addr = { email: String(body.email || 'unknown@example.com'), verified: false };
        EMAIL_ADDRS.push(addr);
        return send(200, { success: true, result: addr });
      });
      return;
    }
    return send(200, { success: true, result: EMAIL_ADDRS });
  }
  if (/\/zones\/[a-f0-9]{32}\/rulesets\/phases\/http_request_cache_settings\/entrypoint$/.test(url.pathname)) {
    return send(200, { success: true, result: { id: 'rs-cache', rules: rulesOf('rs-cache') } });
  }
  if (/\/zones\/[a-f0-9]{32}\/rulesets\/phases\/http_request_firewall_custom\/entrypoint$/.test(url.pathname)) {
    return send(200, { success: true, result: { id: 'rs-fw', rules: rulesOf('rs-fw') } });
  }
  if (/\/zones\/[a-f0-9]{32}\/rulesets\/phases\/http_ratelimit\/entrypoint$/.test(url.pathname)) {
    return send(200, { success: true, result: { id: 'rs-rl', rules: rulesOf('rs-rl') } });
  }
  if (/\/zones\/[a-f0-9]{32}\/rulesets\/phases\/http_request_dynamic_redirect\/entrypoint$/.test(url.pathname)) {
    return send(200, { success: true, result: { id: 'rs-rd', phase: 'http_request_dynamic_redirect', rules: rulesOf('rs-rd') } });
  }
  if (/\/zones\/[a-f0-9]{32}\/rulesets\/phases\/http_request_transform\/entrypoint$/.test(url.pathname)) {
    return send(200, { success: true, result: { id: 'rs-tf', phase: 'http_request_transform', rules: rulesOf('rs-tf') } });
  }
  if (/\/zones\/[a-f0-9]{32}\/rulesets\/phases\/http_request_firewall_managed\/entrypoint$/.test(url.pathname)) {
    return send(200, { success: true, result: { id: 'rs-mg', phase: 'http_request_firewall_managed', rules: rulesOf('rs-mg') } });
  }
  if (/\/zones\/[a-f0-9]{32}\/rulesets\/phases\/http_request_late_transform\/entrypoint$/.test(url.pathname)) {
    return send(200, { success: true, result: { id: 'rs-rq', phase: 'http_request_late_transform', rules: rulesOf('rs-rq') } });
  }
  if (/\/zones\/[a-f0-9]{32}\/rulesets\/phases\/http_response_headers_transform\/entrypoint$/.test(url.pathname)) {
    return send(200, { success: true, result: { id: 'rs-rs', phase: 'http_response_headers_transform', rules: rulesOf('rs-rs') } });
  }
  if (/\/zones\/[a-f0-9]{32}\/rulesets\/phases\/http_request_origin\/entrypoint$/.test(url.pathname)) {
    return send(200, { success: true, result: { id: 'rs-or', phase: 'http_request_origin', rules: rulesOf('rs-or') } });
  }
  if (/^\/client\/v4\/accounts\/[a-f0-9]{32}\/rulesets$/.test(url.pathname) && req.method === 'GET') {
    return send(200, { success: true, result: MANAGED_RULESETS, result_info: { page: 1, per_page: 20, count: MANAGED_RULESETS.length, total_count: MANAGED_RULESETS.length } });
  }
  {
    const m = /^\/client\/v4\/zones\/[a-f0-9]{32}\/rulesets$/.exec(url.pathname);
    if (m && req.method === 'POST') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch { /* 下面按空处理 */ }
        const rsid = RU_PHASE[body.phase];
        if (!rsid) return send(200, { success: true, result: { id: 'rs-new', ...body } });
        const prefix = rulePrefix(rsid);
        const list = (Array.isArray(body.rules) ? body.rules : []).map((r, i) => ({
          ...r, id: r.id || `${prefix}${i + 1}`, enabled: r.enabled !== false,
        }));
        RULESETS.set(rsid, list);
        return send(200, {
          success: true,
          result: { id: rsid, name: body.name || '', kind: body.kind || 'zone', phase: body.phase, rules: list },
        });
      });
      return;
    }
  }
  {
    const rm = /^\/client\/v4\/zones\/([a-f0-9]{32})\/rulesets\/[^/]+\/rules(?:\/([^/]+))?$/.exec(url.pathname);
    if (rm) {
      const rsid = url.pathname.split('/')[6];
      const list = rulesOf(rsid);
      const ruleId = rm[2] ? decodeURIComponent(rm[2]) : null;
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch { /* 下面按空处理 */ }
        if (ruleId && req.method === 'PATCH') {
          // 就地更新：id 不变，其余字段整体替换（CF 的 PATCH 语义是"提交完整规则"）
          const at = list.findIndex((r) => r.id === ruleId);
          if (at < 0) return send(404, { success: false, errors: [{ code: 1002, message: 'rule not found' }] });
          list[at] = { ...body, id: ruleId };
          return send(200, { success: true, result: list[at] });
        }
        if (ruleId && req.method === 'DELETE') {
          const at = list.findIndex((r) => r.id === ruleId);
          if (at < 0) return send(404, { success: false, errors: [{ code: 1002, message: 'rule not found' }] });
          list.splice(at, 1);
          return send(200, { success: true, result: null });
        }
        if (!ruleId && req.method === 'POST') {
          const prefix = rulePrefix(rsid);
          const rule = { id: `${prefix}${list.length + 1}`, ...body, enabled: body.enabled !== false };
          list.push(rule);
          return send(200, { success: true, result: rule });
        }
        return send(200, { success: true, result: { id: 'r-new', ...body } });
      });
      return;
    }
  }
  {
    const m = /^\/client\/v4\/accounts\/[a-f0-9]{32}\/workers\/scripts\/([^/]+)\/(settings|secrets)$/.exec(url.pathname);
    if (m) {
      const name = decodeURIComponent(m[1]);
      if (m[2] === 'secrets') {
        return send(200, { success: true, result: WORKER_SECRETS.get(name) || [] });
      }
      if (req.method === 'GET') {
        return send(200, { success: true, result: WORKER_SETTINGS.get(name) || { bindings: [] } });
      }
      if (req.method === 'PUT') {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
          let body = {};
          try { body = JSON.parse(raw || '{}'); } catch { /* 下面按空处理 */ }
          const cur = WORKER_SETTINGS.get(name) || { bindings: [] };
          // CF 的语义是"整体替换"：客户端必须提交完整的 bindings 数组，否则资源绑定会被清掉
          const next = {
            ...cur,
            ...(body.compatibility_date ? { compatibility_date: body.compatibility_date } : {}),
            ...(Array.isArray(body.compatibility_flags) ? { compatibility_flags: body.compatibility_flags } : {}),
            ...(Array.isArray(body.bindings) ? { bindings: body.bindings } : {}),
          };
          WORKER_SETTINGS.set(name, next);
          return send(200, { success: true, result: next });
        });
        return;
      }
    }
  }
  {
    const m = /^\/client\/v4\/accounts\/[a-f0-9]{32}\/workers\/scripts\/([^/]+)\/schedules$/.exec(url.pathname);
    if (m) {
      const name = decodeURIComponent(m[1]);
      if (req.method === 'GET') {
        return send(200, { success: true, result: { schedules: SCHEDULES.get(name) || [] } });
      }
      if (req.method === 'PUT') {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
          let body = {};
          try { body = JSON.parse(raw || '{}'); } catch { /* 下面按非法处理 */ }
          const list = Array.isArray(body.schedules) ? body.schedules : [];
          const crons = list.map((x) => String((x && x.cron) || '').trim()).filter(Boolean);
          // CF 只接受 5 段表达式；桩也照这个校验，否则界面上的前端校验形同虚设
          const bad = crons.find((c) => c.split(/\s+/).length !== 5);
          if (bad !== undefined) {
            return send(400, { success: false, errors: [{ code: 10021, message: `cron 表达式需为 5 段: ${bad}` }] });
          }
          SCHEDULES.set(name, crons.map((cron) => ({ cron })));
          return send(200, { success: true, result: { schedules: SCHEDULES.get(name) } });
        });
        return;
      }
    }
  }
  send(404, { success: false, errors: [{ code: 7003, message: `stub 未实现: ${req.method} ${url.pathname}` }] });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[cf-stub] listening on http://127.0.0.1:${PORT}`);
});
