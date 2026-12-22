// deploy-check.mjs — 部署面一致性自检（零依赖，无需 Docker）
//
// 为什么需要它：本项目的主交付形态是 `docker compose up`，但"镜像构建成功"和"容器能跑起来"
// 是两件不同的事，而 Dockerfile / compose / .env.example / README / 代码这五处描述同一件事：
// 该有哪些环境变量、数据写到哪、健康检查打哪个路径。它们一旦漂移，表现是"构建通过、容器反复重启"。
// 本机无法 docker build 时（或 CI 里想在最便宜的一步就拦下），用这个脚本做静态对齐 + 少量运行时检查。
//
// 设计原则：**只做能真判定的检查**。凡是需要静态分析才能猜的（例如写盘路径来自变量），
// 一律跳过并计入"跳过数"，绝不输出可能误导的绿勾。
//
// 用法: node scripts/deploy-check.mjs [--base http://127.0.0.1:8080]
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const exists = (p) => fs.existsSync(path.join(ROOT, p));

let failed = 0;
let skipped = 0;
const out = [];

function ok(name, extra = '') {
  out.push({ kind: 'ok', name, extra });
}
function fail(name, extra = '') {
  failed++;
  out.push({ kind: 'FAIL', name, extra });
}
function skip(name, why) {
  skipped++;
  out.push({ kind: 'skip', name, extra: why });
}

// ---------------- 1. 环境变量：代码 / README / compose / .env.example 四处 -----------------
// 代码里读取 env 有几种写法，缺一种就会被漏掉（历史 numEnv 就曾被漏掉，现已统一为 util.envNum）：
//   process.env.NAME 、 envInt('NAME') / envNum('NAME') / envStr('NAME') / envBool('NAME') 、 process.env[name]（动态）
function codeEnvVars() {
  const dir = path.join(ROOT, 'server');
  const vars = new Set();
  // 递归收集 server/ 下的全部 .js（含按域拆出的子目录，如 server/store/*.js）
  const files = [];
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.endsWith('.js')) files.push(full);
    }
  };
  walk(dir);
  let all = '';
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    all += `${src}\n`;
    for (const m of src.matchAll(/process\.env\.([A-Z_][A-Z0-9_]*)/g)) vars.add(m[1]);
    for (const m of src.matchAll(/\b(?:envInt|envNum|numEnv|envStr|envBool|env)\s*\(\s*'([A-Z_][A-Z0-9_]*)'/g)) {
      vars.add(m[1]);
    }
  }
  // 注释里写示例（process.env.XXX）会被上面的正则抓成"变量"，这里剔掉明显是占位符的名字
  const PLACEHOLDER = /^(?:X+|XXX+|NAME|VAR|EXAMPLE|PLACEHOLDER|FOO|BAR|ENV)$/;
  for (const v of [...vars]) if (PLACEHOLDER.test(v)) vars.delete(v);

  const dynamic = files.some((f) =>
    /process\.env\[(?!\s*['"])/.test(fs.readFileSync(f, 'utf8')));
  return { vars, dynamic, all };
}

// 变量名在源码里必然以字符串字面量出现（哪怕是通过 process.env[NAME] 动态读取），
// 所以"源码里提到过这个名字"足以排除"compose 里的死配置"这类误判。
function mentionedInCode(allSrc, name) {
  return allSrc.includes(`'${name}'`) || allSrc.includes(`"${name}"`) || allSrc.includes(`\`${name}\``);
}

function sectionOf(text, heading, nextHeadingRe) {
  const start = text.indexOf(heading);
  if (start < 0) return '';
  const rest = text.slice(start + heading.length);
  const end = rest.search(nextHeadingRe);
  return end < 0 ? rest : rest.slice(0, end);
}

function readmeEnvVars() {
  const doc = read('README.md');
  const sec = sectionOf(doc, '## 七、环境变量', /\n## /);
  const vars = new Set();
  for (const m of sec.matchAll(/`([A-Z][A-Z0-9_]{2,})`/g)) vars.add(m[1]);
  return vars;
}

function composeEnv() {
  const yml = read('docker-compose.yml');
  const vars = new Set();
  for (const m of yml.matchAll(/^\s+-\s+([A-Z_][A-Z0-9_]*)=/gm)) vars.add(m[1]);
  return vars;
}

function envExampleVars() {
  const txt = read('.env.example');
  const vars = new Set();
  for (const m of txt.matchAll(/^([A-Z_][A-Z0-9_]*)=/gm)) vars.add(m[1]);
  // 注释里的 `NAME=` 示例不算
  return vars;
}

const { vars: codeVars, dynamic, all: allSrc } = codeEnvVars();
const readmeVars = readmeEnvVars();
const composeVars = composeEnv();
const exampleVars = envExampleVars();

const missingInReadme = [...codeVars].filter((v) => !readmeVars.has(v)).sort();
if (missingInReadme.length) fail('代码读取的环境变量都在 README 里有说明', missingInReadme.join(', '));
else ok(`代码读取的 ${codeVars.size} 个环境变量都在 README 里有说明`);

// 死配置 = compose 里写了，但代码既不静态读取、源码里也没提到这个名字
const deadInCompose = [...composeVars]
  .filter((v) => !codeVars.has(v) && !mentionedInCode(allSrc, v))
  .sort();
if (deadInCompose.length) fail('compose 里没有代码根本不读的变量', deadInCompose.join(', '));
else ok('compose 里的环境变量都被代码读取（无死配置）');

const exampleComposeDiff = [
  ...[...composeVars].filter((v) => !exampleVars.has(v)).map((v) => `${v}（.env.example 缺）`),
  ...[...exampleVars].filter((v) => !composeVars.has(v)).map((v) => `${v}（compose 缺）`),
];
if (exampleComposeDiff.length) fail('compose 与 .env.example 的变量集合一致', exampleComposeDiff.join(', '));
else ok('compose 与 .env.example 的变量集合一致');

if (dynamic) skip('动态 process.env[name] 访问', '存在无法静态解析的读取，变量清单以静态部分为准');

// ---------------- 2. Dockerfile：COPY 源、DATA_DIR、USER、HEALTHCHECK、Node 版本 -------------
const dockerfile = read('Dockerfile');

const copySources = [];
for (const line of dockerfile.split('\n')) {
  const m = line.match(/^\s*COPY\s+(?:--\S+\s+)*(\S+)\s+\S+\s*$/);
  if (m) copySources.push(m[1]);
}
const missingSrc = copySources.filter((s) => !s.includes('*') && !exists(s));
if (missingSrc.length) fail('Dockerfile COPY 的源都存在', missingSrc.join(', '));
else ok(`Dockerfile COPY 的 ${copySources.length} 个源都存在`);

// 启动必需文件必须被某个 COPY 覆盖（否则镜像里少了东西，容器一启动就 ENOENT）
// 真实验证入口必须一直在：它是"桩一致"与"线上一致"之间唯一的桥，
// 被误删或没登记成 npm 脚本时，README 里那张"尚未验证的假设"表就没人能兑现了。
{
  const pkg = JSON.parse(read('package.json'));
  const hasLive = !!(pkg.scripts && pkg.scripts['live:check']);
  const hasFile = fs.existsSync(path.join(ROOT, 'scripts', 'live-check.mjs'));
  if (!hasLive || !hasFile) fail('真实验证入口可用（npm run live:check）', `${hasLive ? '' : '缺脚本 '}${hasFile ? '' : '缺 scripts/live-check.mjs'}`);
  else ok('真实验证入口可用（npm run live:check）');
}

const mustHave = ['server/index.js', 'server/router.js', 'public/index.html', 'package.json'];
const uncovered = mustHave.filter((f) => !copySources.some((s) => f === s || f.startsWith(`${s}/`)));
if (uncovered.length) fail('启动必需文件都会被 COPY 进镜像', uncovered.join(', '));
else ok('启动必需文件都会被 COPY 进镜像');

const ddMatch = dockerfile.match(/\bDATA_DIR=(\S+)/);
const imageDataDir = ddMatch ? ddMatch[1].replace(/\\$/, '') : null;
const composeVol = read('docker-compose.yml').match(/^\s+-\s+[\w.-]+:(\/[^\s:]+)\s*$/m);
if (!imageDataDir) fail('Dockerfile 里声明了 DATA_DIR');
else if (!composeVol) fail('compose 把数据目录挂成了卷（否则重启即丢数据）');
else if (composeVol[1] !== imageDataDir) {
  fail('镜像的 DATA_DIR 与 compose 的卷挂载点一致', `镜像 ${imageDataDir} ≠ 卷 ${composeVol[1]}`);
} else ok(`镜像 DATA_DIR 与卷挂载点一致（${imageDataDir}）`);

const userLine = dockerfile.match(/^\s*USER\s+(\S+)/m);
if (!userLine) fail('Dockerfile 指定了非 root 用户');
else if (['root', '0', '0:0'].includes(userLine[1])) fail('Dockerfile 不用 root 运行', userLine[1]);
else ok(`容器以非 root 用户运行（${userLine[1]}）`);

// HEALTHCHECK 打的路径必须是代码里真实存在的端点
const hcMatch = dockerfile.match(/HEALTHCHECK[\s\S]*?\/api\/([\w/-]+)/);
if (!hcMatch) fail('Dockerfile 声明了 HEALTHCHECK');
else {
  const seg = hcMatch[1];
  const router = read('server/router.js') + read('server/routes/public.js');
  if (router.includes(`'/${seg}'`)) ok(`HEALTHCHECK 打的 /api/${seg} 在路由里存在`);
  else fail('HEALTHCHECK 打的端点真实存在', `/api/${seg} 在 router.js 里找不到`);
}

const fromMatch = dockerfile.match(/^\s*FROM\s+node:(\d+)/m);
const engines = (JSON.parse(read('package.json')).engines || {}).node || '';
const minNode = (engines.match(/(\d+)/) || [])[1];
if (fromMatch && minNode) {
  if (Number(fromMatch[1]) < Number(minNode)) {
    fail('基础镜像 Node 版本满足 engines', `镜像 ${fromMatch[1]} < 要求 ${minNode}`);
  } else ok(`基础镜像 Node ${fromMatch[1]} 满足 engines >=${minNode}`);
} else skip('Node 版本匹配', '未同时找到 FROM node:N 与 engines');

// ---------------- 3. compose：容器加固与默认安全值 -------------
const compose = read('docker-compose.yml');
const hardening = [
  ['read_only: true', /^\s+read_only:\s*true\s*$/m, '根文件系统只读'],
  ['cap_drop ALL', /^\s+cap_drop:\s*\n\s+-\s*ALL\s*$/m, '丢弃全部 capability'],
  ['no-new-privileges', /no-new-privileges:true/, '禁止提权'],
  ['tmpfs /tmp', /^\s+tmpfs:\s*\n\s+-\s*\/tmp\s*$/m, '给只读根文件系统留可写 /tmp'],
];
for (const [label, re, desc] of hardening) {
  if (re.test(compose)) ok(`compose 加固：${desc}`);
  else fail(`compose 加固：${desc}（找不到 ${label}）`);
}

if (/ADMIN_PASSWORD=\$\{ADMIN_PASSWORD:\?/.test(compose)) ok('compose 强制要求设置 ADMIN_PASSWORD（不会用默认口令上线）');
else fail('compose 强制要求设置 ADMIN_PASSWORD', '缺少 ${ADMIN_PASSWORD:?…} 必填语法');

if (/^\s+-\s+"127\.0\.0\.1:/m.test(compose)) ok('compose 默认只绑定回环地址（须经反向代理暴露）');
else fail('compose 默认只绑定回环地址', '端口没有绑定 127.0.0.1');

// ---------------- 4. 进程级防护：两类异常各自要有明确策略 -------------
{
  const idx = read('server/index.js');
  // 同步异常无法安全恢复 → 退出（交给编排重启）；未处理的 Promise 拒绝则可恢复 → 只记录。
  // 缺了后者时 Node 会把任何漏 catch 的异步错误升级成 uncaughtException，等于把
  // "一个请求出错"放大成"整站退出"；能稳定复现的话就是重启循环。
  if (/process\.on\('uncaughtException'/.test(idx)) ok('同步异常有兜底（记录后优雅退出）');
  else fail('同步异常有兜底', "index.js 里没有 process.on('uncaughtException')");

  if (/process\.on\('unhandledRejection'/.test(idx)) ok('未处理的 Promise 拒绝只记录、不退出');
  else fail('未处理的 Promise 拒绝有独立处理',
    "缺少 process.on('unhandledRejection')——任何漏 catch 的异步错误都会让整站退出");
}

// ---------------- 5. 写入面：根文件系统只读，写盘必须落在数据卷里 ----------------
// 只检查**字面量**路径的写入。路径来自变量的一律跳过（静态分析不了，猜错了比不查更糟）。
const WRITE_RE = /fs\.(?:writeFileSync|writeFile|appendFileSync|appendFile|mkdirSync|renameSync|rmSync|unlinkSync|createWriteStream|openSync)\s*\(\s*(['"])([^'"]+)\1/g;
const literalWrites = [];
for (const f of fs.readdirSync(path.join(ROOT, 'server')).filter((x) => x.endsWith('.js'))) {
  const src = fs.readFileSync(path.join(ROOT, 'server', f), 'utf8');
  for (const m of src.matchAll(WRITE_RE)) literalWrites.push({ file: f, p: m[2] });
}
const outside = literalWrites.filter(({ p }) => {
  const isAbs = /^([a-zA-Z]:[\\/]|[\\/])/.test(p);
  return isAbs && imageDataDir && !p.startsWith(imageDataDir);
});
if (literalWrites.length === 0) ok('没有写死路径的文件写入（都在数据卷内）');
else if (outside.length) fail('没有写到数据卷之外的字面量路径', outside.map((o) => `${o.file}:${o.p}`).join(', '));
else ok(`字面量写入路径都在数据卷/相对范围内（${literalWrites.length} 处）`);
skip('变量路径的写入', '由 store.js 的 DATA_DIR 派生，静态无法逐条判定');

// ---------------- 6. 版本号单一来源：package.json → 服务端下发 → 前端渲染 ----------------
// 版本号是"用户在报 bug 时唯一能给的信息"。过去页脚与设置卡片各写一份字面量，靠人记得一起改；
// 现在只认 package.json：服务端读取后经 /login 与 /me 下发，前端用 versionShort() 渲染。
{
  const pkg = JSON.parse(read('package.json'));
  const short = `v${String(pkg.version).split('.').slice(0, 2).join('.')}`; // 3.6.0 → v3.6
  const utilJs = read('server/util.js');
  const routerJs = read('server/router.js') + read('server/routes/public.js') + read('server/routes/session.js');
  const backupJs = read('server/backup.js');
  const coreJs = read('public/js/core.js');
  const coreBaseJs = read('public/js/lib/core-base.js');
  const shellJs = read('public/js/shell.js');
  const settingsJs = read('public/js/views/settings.js');
  const readme = read('README.md');
  const coreExports = coreJs.slice(coreJs.lastIndexOf('export {'));
  const spots = [
    ['服务端读取 package.json（util.js APP_VERSION）',
      utilJs.includes("require('../package.json')") && /APP_VERSION/.test(utilJs)],
    ['backup.js 复用 util 的 APP_VERSION（不另读一份）',
      backupJs.includes('APP_VERSION') && !backupJs.includes("require('../package.json')")],
    ['/login 与 /me 响应下发 version',
      (routerJs.match(/version: APP_VERSION/g) || []).length >= 2],
    ['前端 versionShort 助手（lib/core-base.js 定义、core.js 导出）',
      /function versionShort\(/.test(coreBaseJs) && /versionShort,/.test(coreExports)],
    ['前端页脚由 versionShort() 渲染（不再写死字面量）',
      shellJs.includes('${versionShort()} · 自托管') && !shellJs.includes(`>${short} · 自托管<`)],
    ['设置页版本卡片由 versionShort() 渲染（不再写死字面量）',
      settingsJs.includes('<b>${esc(versionShort())}</b>') && !settingsJs.includes(`<b>${short}</b>`)],
    ['README 标题', new RegExp(`^# Cloudflare Console ${short.replace('.', '\\.')}$`, 'm').test(readme)],
    ['README 路线图（已完成项）', new RegExp(`^- ${short.replace('.', '\\.')} `, 'm').test(readme)],
  ];
  for (const [where, found] of spots) {
    if (found) ok(`版本号一致：${where}（${short}）`);
    else fail(`版本号一致：${where}`, `package.json 是 ${pkg.version}（${short}），这里对不上`);
  }
  // 缓存策略唯一：静态资源响应 Cache-Control: no-cache + 含 mtime 的 ETag；index.html 不再手写 ?v= 缓存戳
  // （旧口径依赖人工递增数字，易漏改且只覆盖入口文件）
  const idxHtml = read('public/index.html');
  const legacyStamp = /\?v=\d+/.test(idxHtml);
  const appRef = /<script type="module" src="app\.js"><\/script>/.test(idxHtml);
  if (!legacyStamp && appRef) ok('index.html 无手写 ?v= 缓存戳（统一 ETag + no-cache 重验证）');
  else fail('index.html 缓存策略（ETag + no-cache）', legacyStamp ? '仍存在 ?v=N 手写缓存戳' : 'app.js 模块引用缺失或格式变化');
}

// ---------------- 8. 前端模块边界：全量对账 ----------------
// 拆分之后最容易发生的退化是"被依赖的模块改了导出名、调用方没跟上"——这种错误 node --check
// 看不出来（它不解析 import），只在浏览器里炸成 ReferenceError / 白屏。这里逐个模块对账。
{
  const MODULES = ['public/app.js', 'public/js/core.js', 'public/js/shell.js',
    'public/js/write-guard.js', 'public/js/batch.js'];
  const viewsDir = 'public/js/views';
  if (fs.existsSync(path.join(ROOT, viewsDir))) {
    for (const f of fs.readdirSync(path.join(ROOT, viewsDir)).sort()) {
      if (f.endsWith('.js')) MODULES.push(`${viewsDir}/${f}`);
    }
  }

  const exportNames = (src) => {
    const out = new Set();
    const block = /export\s*\{([^}]+)\}/.exec(src);
    if (block) block[1].split(',').map((x) => x.trim()).filter(Boolean).forEach((n) => out.add(n));
    const re = /export\s+(?:async\s+)?(?:function|const|let|var)\s+([A-Za-z_$][\w$]*)/g;
    let m;
    while ((m = re.exec(src))) out.add(m[1]);
    return out;
  };

  const cache = new Map();
  const exportsOf = (rel) => {
    if (!cache.has(rel)) cache.set(rel, exportNames(read(rel)));
    return cache.get(rel);
  };

  let checked = 0;
  const missingAll = [];
  const badTargets = [];
  for (const rel of MODULES) {
    const src = read(rel);
    const re = /import\s*\{([^}]+)\}\s*from\s*'([^']+)'/g;
    let m;
    while ((m = re.exec(src))) {
      // 处理 `import { a as b }`：对账要看的是**导出一侧**的名字（a），不是本地别名（b）
      const names = m[1].split(',').map((x) => x.trim()).filter(Boolean)
        .map((x) => x.replace(/\s+as\s+[\w$]+$/, ''));
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[2]));
      if (!fs.existsSync(path.join(ROOT, target))) {
        badTargets.push(`${rel} → ${m[2]}`);
        continue;
      }
      const have = exportsOf(target);
      names.forEach((n) => {
        if (!have.has(n)) missingAll.push(`${rel} 需要 ${n}（${target} 没有导出）`);
      });
      checked += names.length;
    }
  }

  if (badTargets.length) fail('前端 import 指向的模块都存在', badTargets.join(', '));
  else ok('前端模块的 import 路径都能解析');
  if (missingAll.length) fail('前端模块导入的符号都被导出', missingAll.slice(0, 4).join('；'));
  else ok(`前端模块边界一致（${MODULES.length} 个模块 / ${checked} 个导入符号）`);

  // node --check 对 .js 会按 CJS 解析（本项目 package.json 没有 type:module），
  // 带 import 的文件它可能直接放过——真实案例：一个缺 else 的三元 `${a ? \`x\`}`
  // 在 node --check 下"通过"，浏览器里整页白屏。这里把内容抄成 .mjs 再 check 一次。
  {
    const tmp = path.join(os.tmpdir(), `cf-esm-check-${process.pid}`);
    fs.mkdirSync(tmp, { recursive: true });
    const bad = [];
    for (const rel of MODULES) {
      const dst = path.join(tmp, `${rel.replace(/[\\/]/g, '_')}.mjs`);
      fs.writeFileSync(dst, read(rel), 'utf8');
      const r = spawnSync(process.execPath, ['--check', dst], { encoding: 'utf8' });
      if (r.status !== 0) bad.push(`${rel}: ${(r.stderr || '').split('\n').find((l) => /Error/.test(l)) || '语法错误'}`);
    }
    fs.rmSync(tmp, { recursive: true, force: true });
    if (bad.length) fail('前端模块按 ES Module 解析无误', bad.slice(0, 3).join('；'));
    else ok(`前端模块按 ES Module 解析无误（${MODULES.length} 个文件）`);
  }

  // 反向依赖会让模块图变成环：core 不该出现布局/视图函数，views 不该 import app.js
  const coreJs = read('public/js/core.js');
  const backRefs = ['layout(', 'setView(', 'viewDashboard('].filter((k) => coreJs.includes(k));
  if (backRefs.length) fail('core.js 不反向依赖视图层', backRefs.join(', '));
  else ok('core.js 不反向依赖视图层（模块图无环）');

  // 模块图环检测：上面那条只是 3 个字面量 grep，core↔shell 互引、两个 view 互引这类真环抓不到。
  // 解析所有前端模块的相对 import 建图，跑 DFS 找环（环存在时打印完整路径）。
  {
    const graph = new Map();
    for (const rel of MODULES) {
      // 先去注释再扫 import：注释里写着 `import './x.js'` 的示例不该被当成真依赖。
      const src = read(rel)
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
      const deps = [];
      const pushDep = (spec) => {
        if (!spec.startsWith('.')) return; // 只关心项目内相对依赖
        deps.push(path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec)));
      };
      for (const m of src.matchAll(/import\s+[^;]*?from\s*['"]([^'"]+)['"]/g)) pushDep(m[1]);
      // 副作用导入 `import './x.js';` 没有 from 子句，上一版正则漏了它——
      // 用它造的环检测不出来，等于检查本身留了一个「写法盲区」。
      for (const m of src.matchAll(/(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g)) pushDep(m[1]);
      graph.set(rel, deps);
    }
    const state = new Map(); // 0=未访问 1=在栈上 2=已完成
    const stack = [];
    const cycles = [];
    const visit = (n) => {
      state.set(n, 1);
      stack.push(n);
      for (const d of graph.get(n) || []) {
        if (!graph.has(d)) continue;
        const s = state.get(d) || 0;
        if (s === 1) {
          const i = stack.indexOf(d);
          cycles.push([...stack.slice(i), d].join(' → '));
        } else if (s === 0) {
          visit(d);
        }
      }
      stack.pop();
      state.set(n, 2);
    };
    for (const n of graph.keys()) if (!state.get(n)) visit(n);
    const uniqCycles = [...new Set(cycles)];
    const edges = [...graph.values()].reduce((a, b) => a + b.length, 0);
    if (uniqCycles.length) fail('前端模块图无环（import 图 DFS）', uniqCycles.slice(0, 2).join('；'));
    else ok(`前端模块图无环（${graph.size} 个模块 / ${edges} 条相对 import）`);
  }

  const viewFiles = MODULES.filter((f) => f.startsWith('public/js/views/'));
  const badViews = viewFiles.filter((f) => /from\s*'\.\.\/\.\.\/app\.js'/.test(read(f)));
  if (badViews.length) fail('视图模块不反向依赖入口', badViews.join(', '));
  else ok('视图模块只依赖 core / shell（不反向 import app.js）');

  // 写守卫规则表是"界面置灰"的唯一事实来源：选择器一旦改名（data-zone-del → data-zone-remove），
  // 规则会静默失效——按钮重新变成"点了才 403"，而这种退化在界面上看不出来。这里逐个对账。
  {    const guard = read('public/js/write-guard.js');
    const body = guard.slice(guard.indexOf('export const WRITE_RULES'), guard.indexOf('/**', guard.indexOf('export const WRITE_RULES')));
    const sels = [...body.matchAll(/^\s*\['([^']+)',/gm)].map((m) => m[1]);
    const allUi = MODULES.filter((f) => f.startsWith('public/')).map((f) => read(f)).join('\n');
    const orphan = [];
    for (const sel of sels) {
      // 选择器里的标识片段（#zone-add → zone-add，[data-zone-del] → data-zone-del）
      const needle = (/[A-Za-z][\w-]{2,}/.exec(sel) || [])[0];
      if (!needle || !allUi.includes(needle)) orphan.push(`${sel}（源码里找不到 ${needle || '?'}）`);
    }
    if (!sels.length) fail('写守卫规则表非空', '没解析到任何规则，置灰会整体失效');
    else if (orphan.length) fail('写守卫规则的选择器都在源码中存在', orphan.slice(0, 3).join('；'));
    else ok(`写守卫规则表与源码对账（${sels.length} 条规则）`);
  }

  // dns-tools.js 是普通 <script>（UMD 挂到 globalThis），views/dns.js 依赖它。
  // 顺序写反不会有语法错，也过得了 ui:ci 的绝大多数路由（只有 DNS 页的导入导出会 ReferenceError）。
  {
    const html = read('public/index.html');
    const iTools = html.indexOf('js/dns-tools.js');
    const iApp = html.indexOf('src="app.js"');
    if (iTools < 0) fail('index.html 引入 js/dns-tools.js', '没找到引用；DNS 导入导出会缺工具函数');
    else if (iApp < 0) skip('dns-tools 的加载顺序', 'index.html 里找不到 app.js 引用');
    else if (iTools > iApp) fail('js/dns-tools.js 在 app.js 之前加载', '顺序反了只会在点导入/导出时才 ReferenceError');
    else ok('js/dns-tools.js 在 app.js 之前加载（DNS 导入导出依赖的全局工具）');
  }

  // 写区域的定义散在三处：服务端白名单（真正判定的地方）、守卫表的标签、设置页的勾选框。
  // 任何一处漏加，表现都是"新区域在界面上根本勾不到"或"勾了也不生效"——且不会有任何报错。
  {
    const storeSrc = read('server/store/users.js');
    const areaBlock = /const WRITE_AREAS = \[([^\]]+)\]/.exec(storeSrc);
    const guardSrc = read('public/js/write-guard.js');
    const gStart = guardSrc.indexOf('export const AREA_LABEL');
    const gBlock = guardSrc.slice(gStart, guardSrc.indexOf('};', gStart));
    // 勾选框在拆分后的用户管理卡片模块（N27：settings.js → settings-users.js）
    const settingsSrc = read('public/js/views/settings.js') + read('public/js/views/settings-users.js');
    // 写区域勾选项拆到独立模块后由 AREA_OPTIONS 渲染（N54）：从单一来源表格提取 key，
    // 并断言设置页确实使用该表而不是又抄了一份字面量清单。
    const optBlock = /export const AREA_OPTIONS = \[([\s\S]*?)\];/.exec(guardSrc);

    const uniq = (arr) => [...new Set(arr)].sort();
    const serverAreas = areaBlock ? uniq([...areaBlock[1].matchAll(/'([a-z0-9]+)'/g)].map((m) => m[1])) : [];
    const guardAreas = uniq([...gBlock.matchAll(/^\s{2}([a-z0-9]+):/gm)].map((m) => m[1]));
    const uiAreas = uniq([...((optBlock && optBlock[1]) || '').matchAll(/'([a-z0-9]+)'/g)].map((m) => m[1]));
    const uiUsesOptions = /data-nu-area="\$\{k\}"/.test(settingsSrc) && /const areas = AREA_OPTIONS;/.test(settingsSrc);
    const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

    if (!serverAreas.length) fail('写区域白名单可解析', 'server/store/users.js 里找不到 WRITE_AREAS');
    else {
      if (!same(serverAreas, guardAreas)) {
        fail('写区域三处一致：守卫表', `服务端 ${serverAreas.join('/')} vs 守卫表 ${guardAreas.join('/')}`);
      }
      if (!uiUsesOptions) {
        fail('设置页写区域由 AREA_OPTIONS 渲染（单一来源）', 'settings-users.js 里找不到 AREA_OPTIONS 渲染/编辑入口');
      }
      if (!same(serverAreas, uiAreas)) {
        fail('写区域一致：AREA_OPTIONS', `服务端 ${serverAreas.join('/')} vs AREA_OPTIONS ${uiAreas.join('/')}`);
      }
      if (same(serverAreas, guardAreas) && same(serverAreas, uiAreas) && uiUsesOptions) {
        ok(`写区域三处一致（服务端 / 守卫表 / AREA_OPTIONS：${serverAreas.join(' / ')}）`);
      }
    }
  }
}

// ---------------- 7. 运行时（可选）：健康检查端点真的回 200 ----------------
const baseArg = process.argv.indexOf('--base');
const base = baseArg > 0 ? process.argv[baseArg + 1] : null;
if (!base) {
  skip('运行时健康检查', '未提供 --base http://host:port');
} else {
  try {
    const t0 = Date.now();
    const r = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(5000) });
    const ms = Date.now() - t0;
    if (r.ok) ok(`/api/health 回 200（${ms}ms）`);
    else fail('/api/health 回 200', `实际 ${r.status}`);
    if (ms > 1000) fail('健康检查是毫秒级', `${ms}ms —— 探活超时会导致容器被判不健康，检查是否在请求路径里落盘`);
    else ok('健康检查是毫秒级（不落盘）');

    const rr = await fetch(`${base}/api/ready`);
    if (rr.status === 200) ok('/api/ready 回 200（数据目录可写）');
    else fail('/api/ready 回 200', `实际 ${rr.status}`);
  } catch (e) {
    fail('运行时健康检查', `连不上 ${base}：${e.message}`);
  }
}

// ---------------- 提示语文档与实现是否对得上 ----------------
// b04 / N-05：docs/HINTS.md 的位置列曾经整片指向 public/app.js，而实现早已拆到 js/views/*.js。
// 这种漂移不会让任何测试变红，只会在有人照着改提示语时改错文件。这里把它变成部署面自检。
{
  const hints = read('docs/HINTS.md');
  const rows = hints.split('\n').filter((l) => /^\|\s*H[1-5]\s*\|/.test(l));
  if (!rows.length) {
    skip('HINTS 位置列的文件真实存在', 'docs/HINTS.md 里没有 H1–H5 行（改名了？）');
  } else {
    const bad = [];
    for (const line of rows) {
      const id = line.match(/H[1-5]/)[0];
      const cell = line.split('|')[2] || '';
      const m = /(public\/[\w./-]+\.(?:js|html|css))/.exec(cell);
      if (!m) { bad.push(`${id}: 位置列没有可解析的文件路径`); continue; }
      if (m[1] === 'public/app.js') { bad.push(`${id}: 仍指向 public/app.js（拆分后只剩路由）`); continue; }
      if (!fs.existsSync(path.join(ROOT, m[1]))) bad.push(`${id}: ${m[1]} 不存在`);
    }
    if (bad.length) fail('HINTS 位置列的文件真实存在', bad.join('；'));
    else ok(`HINTS 位置列的文件真实存在（${rows.length} 行）`);
  }
}

// ---------------- 审计归因：server 内每个 store.audit({...}) 调用都要写 user ----------------
// 多用户下写操作审计缺 user 会导致事后无法归因（审计页显示 '-'、按用户查不到）。
{
  const serverFiles = [];
  const walkJs = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) walkJs(full);
      else if (ent.name.endsWith('.js')) serverFiles.push(full);
    }
  };
  walkJs(path.join(ROOT, 'server'));
  const missing = [];
  let count = 0;
  for (const f of serverFiles) {
    const lines = fs.readFileSync(f, 'utf8').split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (!/store\.audit\(\{/.test(lines[i])) continue;
      count++;
      let depth = 0;
      let blk = '';
      for (let j = i; j < lines.length; j++) {
        const l = lines[j];
        blk += `${l}\n`;
        for (const ch of l) {
          if (ch === '{') depth++;
          else if (ch === '}') depth--;
        }
        if (depth <= 0) break;
      }
      if (!/\buser\s*:/.test(blk)) missing.push(`${path.relative(ROOT, f)}:${i + 1}`);
    }
  }
  if (missing.length) fail('写操作审计均带 user 归因', missing.join(', '));
  else ok(`写操作审计均带 user 归因（${count} 处）`);
}

// ---------------- 审计外发解耦（store 不直接依赖 logforward，由入口注入 sink）----------------
{
  const auditSrc = read('server/store/audit.js');
  const indexSrc = read('server/index.js');
  const storeSrc = read('server/store.js');
  // 只看代码部分（去掉行/块注释，避免说明文字里提到旧依赖就误判
  const code = auditSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const direct = code.includes("require('../logforward')") || code.includes('require("./logforward")');
  const wired = /setAuditSink/.test(indexSrc) && /logForward\.emit/.test(indexSrc)
    && storeSrc.includes('setAuditSink: audit.setAuditSink');
  if (direct) fail('store 不直接依赖 logforward（入口注入 sink）', 'server/store/audit.js 仍 require logforward');
  else if (!wired) fail('审计外发 sink 已由入口注入', 'server/index.js / store.js 未见 setAuditSink 装配');
  else ok('审计外发经入口注入 logforward sink（持久层不反向依赖出站模块）');
}

// ---------------- 输出 ----------------
console.log('\n部署面自检（Dockerfile / compose / .env.example / README / 代码）\n');
for (const r of out) {
  const mark = r.kind === 'ok' ? '  ok  ' : r.kind === 'FAIL' ? '  FAIL' : '  --  ';
  console.log(`${mark} ${r.name}${r.extra ? `  ${r.kind === 'ok' ? '' : '→ '}${r.extra}` : ''}`);
}
const passed = out.filter((r) => r.kind === 'ok').length;
console.log(`\n结果: ${passed} 通过, ${failed} 失败, ${skipped} 跳过`);
process.exitCode = failed ? 1 : 0;
