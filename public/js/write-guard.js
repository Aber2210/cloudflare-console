/* Cloudflare Console — 写操作守卫（纯界面层，零依赖）
 *
 * 为什么是一张表而不是每个模板里写三元：写按钮散落在 10 个视图模块、150 多个位置，
 * 逐个改成 `${canWrite('dns') ? '' : ' disabled'}` 是这类改动里最容易出错的方式
 * （三元漏个 else 就整页白屏，且 node --check 未必拦得住）。改成渲染后按表统一处理：
 *   · 模板保持干净，只在需要时声明归属；
 *   · 策略集中一处，"谁能点哪个按钮"可以一眼看完、一处修改全局生效；
 *   · 服务端仍是唯一的安全边界——这里只决定"是否置灰 + 为什么"。
 *
 * 规则语义：
 *   area = 'dns' | 'cache' | 'workers'  → 只有被授予该写区域的 editor（以及管理员）可用
 *   area = null                        → 不属于任何可授权区域，只有管理员可用
 *   area = 'self'                      → 自助操作（改自己的密码 / 退出会话），任何角色都可用
 */

/**
 * 写区域清单（key + 中文说明）：设置页「新建用户」「编辑写区域」两处共用这一份，
 * 服务端 server/store/users.js 的 WRITE_AREAS 是权限事实来源，这里只负责展示文案。
 */
export const AREA_OPTIONS = [
  ['dns', 'DNS 记录'],
  ['cache', '缓存 / 缓存规则 / 页面规则'],
  ['workers', 'Workers（含版本回滚、路由）'],
  ['kv', 'KV 存储（命名空间 / 键值 / 导入）'],
  ['r2', 'R2（桶 / 对象 / 生命周期 / 自定义域 / CORS；不含 S3 凭据）'],
  ['d1', 'D1 数据库（建库 / 删除 / SQL）'],
  ['pages', 'Pages（建项目 / 触发部署 / 回滚 / 重试 / 删除部署与项目 / 项目设置）'],
];

export const AREA_LABEL = {
  dns: 'DNS 记录',
  cache: '缓存与规则',
  workers: 'Workers',
  kv: 'KV 存储',
  r2: 'R2 存储桶与对象',
  d1: 'D1 数据库',
  pages: 'Pages 项目',
};

/** 短名（顶栏徽标用，别把一行撑爆） */
export const AREA_SHORT = {
  dns: 'DNS', cache: '缓存', workers: 'Workers', kv: 'KV', r2: 'R2', d1: 'D1', pages: 'Pages',
};

export const WRITE_RULES = [
  // ---- 凭据（账户级资源，不做按区域授权）----
  ['#acc-add', null],
  ['[data-act]', null],

  // ---- 域名列表 ----
  ['#zone-add', null],
  ['[data-zone-del]', null],
  ['[data-zone-cache]', 'cache'],
  // 批量操作混着"清缓存"与"改 SSL / 开发模式"，跨区域 ⇒ 整体按管理员专属处理
  ['[data-batch]', null],

  // ---- DNS ----
  ['#d-add', 'dns'],
  ['[data-dns-edit]', 'dns'],
  ['[data-dns-del]', 'dns'],
  ['#d-del-sel', 'dns'],
  ['#d-ttl-sel', 'dns'],
  ['#d-import-run', 'dns'],
  ['#d-dnssec-enable', 'dns'],
  ['#d-dnssec-disable', 'dns'],

  // ---- Workers（含路由、密钥、Cron、明文变量、版本回滚）----
  ['#w-new', 'workers'],
  ['[data-w-edit]', 'workers'],
  ['[data-w-del]', 'workers'],
  ['#w-upload', 'workers'],
  ['[data-w-rollback]', 'workers'],
  ['#w-secret-add', 'workers'],
  ['[data-sec-del]', 'workers'],
  ['#w-vars', 'workers'],
  ['#w-bindings', 'workers'],
  ['#wb-add', 'workers'],
  ['[data-wb-del]', 'workers'],
  ['#wb-save', 'workers'],
  ['#v-save', 'workers'],
  ['#w-crons', 'workers'],
  ['#cron-save', 'workers'],
  ['#r-add', 'workers'],
  ['[data-r-del]', 'workers'],

  // ---- 缓存 / 缓存规则 / 页面规则 ----
  ['#c-purge-all', 'cache'],
  ['#c-purge-files', 'cache'],
  ['#cr-add', 'cache'],
  ['[data-cr-edit]', 'cache'],
  ['[data-cr-toggle]', 'cache'],
  ['[data-cr-del]', 'cache'],
  ['#pr-add', 'cache'],
  ['[data-pr-edit]', 'cache'],
  ['[data-pr-toggle]', 'cache'],
  ['[data-pr-del]', 'cache'],

  // ---- KV ----
  ['#kv-create', 'kv'],
  ['[data-kv-import]', 'kv'],
  ['[data-kv-del]', 'kv'],
  ['#kv-put', 'kv'],
  ['[data-k-del]', 'kv'],
  ['#kv-del-sel', 'kv'],

  // ---- R2（桶 / 生命周期 / 自定义域 / 对象）----
  // 凭据（#r2-save / #r2-clear）不在 r2 区域内：那把 S3 密钥指向哪个端点属于账户级信任
  ['#r2-save', null],
  ['#r2-clear', null],
  ['#r2-create', 'r2'],
  ['[data-r2-del]', 'r2'],
  ['#r2-pick', 'r2'],
  ['[data-rm]', 'r2'],
  ['[data-r2-copy]', 'r2'],
  ['[data-r2-move]', 'r2'],
  ['#r2-del-sel', 'r2'],
  ['#lc-add', 'r2'],
  ['[data-lc-toggle]', 'r2'],
  ['[data-lc-del]', 'r2'],
  ['#dm-add', 'r2'],
  ['[data-dm-toggle]', 'r2'],
  ['[data-dm-del]', 'r2'],
  ['[data-r2-cors]', 'r2'],
  ['#cors-add', 'r2'],
  ['#cors-cancel', 'r2'],
  ['#cors-clear', 'r2'],
  ['[data-cors-edit]', 'r2'],
  ['[data-cors-del]', 'r2'],

  // ---- D1 ----
  ['#d1-create', 'd1'],
  ['[data-d1-del]', 'd1'],
  ['#d1-run', 'd1'],

  // ---- Pages（建项目 / 触发部署 / 删除；部署日志、详情、刷新与「部署历史」是只读入口，不登记）----
  ['#pg-create', 'pages'],
  ['[data-pg-deploy]', 'pages'],
  ['[data-pg-del]', 'pages'],
  ['#pg-dom-add', 'pages'],
  ['[data-pgd-del]', 'pages'],
  ['[data-pgd-retry]', 'pages'],
  ['[data-pg-dep-rollback]', 'pages'],
  ['[data-pg-dep-retry]', 'pages'],
  ['[data-pg-dep-del]', 'pages'],
  ['#pgs-save', 'pages'],
  ['#pgs-add', 'pages'],
  ['[data-pgs-del]', 'pages'],

  // ---- SSL / 设置 / 防火墙 / Email 路由 ----
  ['[data-set]', null],
  ['[data-toggle]', null],
  ['#hsts-enabled', null],
  ['#hsts-sub', null],
  ['#hsts-preload', null],
  ['#hsts-nosniff', null],
  ['#hsts-age', null],
  ['#set-hsts-save', null],
  ['[data-num]', null],
  ['#set-cache-level', null],
  ['#set-polish', null],
  ['#set-browser-cache-ttl', null],
  ['#set-challenge-ttl', null],
  ['#f-add', null],
  ['[data-fw-edit]', null],
  ['[data-fw-del]', null],
  ['#e-enable', null],
  ['#e-disable', null],
  ['[data-e-edit]', null],
  ['[data-e-toggle]', null],
  ['[data-e-addr-del]', null],
  ['#e-addr-add', null],
  ['#e-rule-add', null],
  ['[data-e-del]', null],
  ['#e-catch-all', null],
  // 速率限制规则（http_ratelimit）：管理员专属写端点
  ['#rl-add', null],
  ['#rl-cancel', null],
  ['[data-rl-edit]', null],
  ['[data-rl-toggle]', null],
  ['[data-rl-del]', null],
  // 重定向 / URL 重写规则（Rulesets 写端点未登记写区域，管理员专属）
  ['#rd-add', null],
  ['#rd-cancel', null],
  ['[data-rd-edit]', null],
  ['[data-rd-toggle]', null],
  ['[data-rd-del]', null],
  ['#tf-add', null],
  ['#tf-cancel', null],
  ['[data-tf-edit]', null],
  ['[data-tf-toggle]', null],
  ['[data-tf-del]', null],
  // Transform 请求/响应头修改（Rulesets 写端点未登记写区域，管理员专属）
  ['#rq-row-add', null],
  ['#rq-save', null],
  ['#rq-cancel', null],
  ['[data-rq-edit]', null],
  ['[data-rq-toggle]', null],
  ['[data-rq-del]', null],
  ['[data-rq-hdel]', null],
  ['#rs-row-add', null],
  ['#rs-save', null],
  ['#rs-cancel', null],
  ['[data-rs-edit]', null],
  ['[data-rs-toggle]', null],
  ['[data-rs-del]', null],
  ['[data-rs-hdel]', null],
  // Origin Rules（http_request_origin；管理员专属）
  ['#or-save', null],
  ['#or-cancel', null],
  ['[data-or-edit]', null],
  ['[data-or-toggle]', null],
  ['[data-or-del]', null],
  // WAF 托管规则集（Rulesets http_request_firewall_managed；写端点未登记写区域，管理员专属）
  ['#mg-deploy', null],
  ['#mg-cancel', null],
  ['[data-mg-edit]', null],
  ['[data-mg-toggle]', null],
  ['[data-mg-del]', null],

  // ---- 设置页：全局资源（对非管理员本来就不渲染，登记上作为兜底）----
  ['#bk-export', null],
  ['#bk-restore', null],
  ['#ab-save', null],
  ['#ab-test', null],
  ['#ab-run', null],
  ['#nu-add', null],
  ['[data-u-pw]', null],
  ['[data-u-scope]', null],
  ['[data-u-zone]', null],
  ['[data-u-role]', null],
  ['[data-u-areas]', null],
  ['[data-u-dis]', null],
  ['[data-u-del]', null],
  ['[data-u-reset2fa]', null],
  // 自助：改自己的密码、管理自己的两步验证、注销自己的会话，任何角色都允许
  ['#pw-save', 'self'],
  ['#totp-start-btn', 'self'],
  ['#totp-enable-btn', 'self'],
  ['#totp-cancel-btn', 'self'],
  ['#totp-recovery-ok', 'self'],
  ['#totp-disable-btn', 'self'],
  ['#totp-regen-btn', 'self'],
  ['#logout-all', 'self'],

  // 刻意不登记：#k-send（通用 API 控制台）。同一个按钮既可能发 GET（任何角色都允许），
  // 也可能发写请求（区域取决于路径，只有服务端能判定）。置灰它会把只读浏览也一起废掉，
  // 所以这里保留可点，由服务端逐请求判定并在错误框里给出具体原因。
];

/**
 * 判定某个区域当前角色能否写。与服务端的写区域语义逐条对应：
 * 管理员全放行；editor 只放行被授予的区域且**未登记区域一律拒绝**（fail-closed）；
 * viewer（及其它未知角色）一律不行。
 *
 * perm.known === false 是"服务端没下发写区域"的情况（例如只回滚了静态文件、或者对着老服务端）：
 * 这时**不猜**——宁可让按钮可点、由服务端 403 兜底，也不要因为拿不到数据就把所有写操作锁死。
 * 注意这和"拿到了空数组"不同：空数组是"一个区域都没授权"，那就是应当全灰。
 */
export function canWriteArea(perm, area) {
  if (!perm) return false;
  if (perm.role === 'admin') return true;
  if (area === 'self') return true;
  if (perm.role !== 'editor') return false;
  if (perm.known === false) return true;
  if (!area) return false;
  return (perm.writeAreas || []).includes(area);
}

/** 置灰原因（作为 title，用户悬停能看到"为什么点不了"） */
export function deniedReason(perm, area) {
  if (!perm || perm.role === 'viewer' || !perm.role) {
    return '只读角色：所有写操作都会被服务端拒绝';
  }
  const can = (perm.writeAreas || []).map((a) => AREA_SHORT[a] || a).join(' / ') || '无';
  if (!area) return `该操作不属于任何可授权区域，只有管理员可以执行（当前可写：${can}）`;
  return `当前账号未被授权修改「${AREA_LABEL[area] || area}」（当前可写：${can}）`;
}

function lock(el, reason) {
  if (el.dataset.writeLocked === '1') return;
  el.dataset.writeLocked = '1';
  el.classList.add('is-locked');
  // 已经有 title 的（例如"请先配置 S3 凭据"）保留原提示，别覆盖掉真正的原因
  const orig = el.getAttribute('title');
  el.setAttribute('title', orig ? `${reason}；${orig}` : reason);
  if (el.tagName === 'BUTTON' || el.tagName === 'INPUT' || el.tagName === 'SELECT'
    || el.tagName === 'TEXTAREA') {
    el.disabled = true;
  } else {
    el.setAttribute('aria-disabled', 'true');
  }
}

/**
 * 按规则表把 root 内"当前角色改不了"的控件置灰。幂等：重复调用不会叠加 title。
 * 返回被锁定的控件数量（测试与自检用）。
 */
export function applyWriteGuards(root, perm) {
  if (!root || !perm) return 0;
  if (perm.role === 'admin') return 0; // 管理员不需要置灰
  let n = 0;
  for (const [sel, area] of WRITE_RULES) {
    if (canWriteArea(perm, area)) continue;
    let list;
    try { list = root.querySelectorAll(sel); } catch { continue; }
    const reason = deniedReason(perm, area);
    list.forEach((el) => { lock(el, reason); n++; });
  }
  return n;
}
