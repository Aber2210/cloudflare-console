// image-check.mjs — 「镜像布局」的可运行验收（不需要 Docker）
//
// 为什么需要它：本项目的交付形态是 `docker build && docker compose up`，而 Dockerfile 的 COPY
// 清单一旦漏文件，症状是「构建成功、容器起来后某个页面 404 / 某个接口 500」——本地 `npm test`
// 从源码目录跑，什么都发现不了（源码里所有文件都在）。本机没有 Docker，所以这里用最接近的方式验证：
//
//   1) 按 Dockerfile 的 COPY 指令把运行时文件复制到一个空目录（模拟镜像的 /app）
//   2) 在这棵目录树里真的把服务跑起来，走登录 / 添加凭据 / 聚合 / 静态资源 / 落盘探测
//
// 它**不能**证明的事情（只能由真实 docker build 证明）：musl 上的二进制兼容、卷的 uid/gid、
// 只读根文件系统下的运行时行为、网络策略。这些在 README 里都写明了。
//
// 用法: node scripts/image-check.mjs [--keep]   （--keep 保留临时目录便于排障）
'use strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const KEEP = process.argv.includes('--keep');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-image-'));
const APP = path.join(TMP, 'app');
const DATA = path.join(TMP, 'data'); // 模拟 compose 里的卷
const PASSPHRASE = 'image-check-pass-1';

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, detail) {
  pass += 1;
  console.log(`  ok   ${name}${detail ? `  ${detail}` : ''}`);
}
function bad(name, detail) {
  fail += 1;
  failures.push(`${name}${detail ? `: ${detail}` : ''}`);
  console.log(`  FAIL ${name}${detail ? `  ${detail}` : ''}`);
}
function check(name, cond, detail) {
  if (cond) ok(name);
  else bad(name, detail);
}

// ---------- 解析 Dockerfile ----------
function parseDockerfile(text) {
  const copies = [];
  const env = {};
  const lines = text.split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (/^COPY\s/i.test(line)) {
      const toks = line.split(/\s+/).slice(1).filter((t) => !t.startsWith('--'));
      const dest = toks[toks.length - 1];
      const srcs = toks.slice(0, -1);
      srcs.forEach((src) => copies.push({ src, dest }));
    } else if (/^ENV\s/i.test(line)) {
      // 只关心本项目实际会读的两个；ENV 可能跨行（末尾反斜杠），这里按行内 key=value 兜底
      for (const m of line.slice(4).matchAll(/([A-Z_][A-Z0-9_]*)=("[^"]*"|\S+)/g)) {
        env[m[1]] = m[2].replace(/^"|"$/g, '');
      }
    }
  }
  return { copies, env };
}

// ---------- 端口 ----------
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const children = [];

function start(args, opts) {
  const child = spawn(process.execPath, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
  child.log = '';
  child.stdout.on('data', (d) => { child.log += d; });
  child.stderr.on('data', (d) => { child.log += d; });
  children.push(child);
  return child;
}

async function waitHttp(url, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      const r = await fetch(url);
      if (r.status) return true;
    } catch { /* not up yet */ }
    await sleep(200);
  }
  return false;
}

async function main() {
  console.log('镜像布局验收（按 Dockerfile 的 COPY 逐条复制，然后在副本里真的跑起来）\n');

  const dockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
  const { copies, env } = parseDockerfile(dockerfile);

  check('Dockerfile 里能解析出 COPY 指令', copies.length >= 2, `${copies.length} 条`);

  // 1) 复制：镜像里只有 COPY 进去的东西，这一点必须严格照做
  fs.mkdirSync(APP, { recursive: true });
  let copied = 0;
  let missingSrc = [];
  for (const { src, dest } of copies) {
    const from = path.join(ROOT, src);
    if (!fs.existsSync(from)) { missingSrc.push(src); continue; }
    // Docker 的语义：目标以 / 结尾（或就是 ./）表示"放进这个目录"，否则按名字落位
    const isDirDest = dest === './' || dest === '.' || dest.endsWith('/');
    const rel = dest.replace(/^\.\//, '');
    const to = path.join(APP, rel, isDirDest ? path.basename(src) : '');
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.cpSync(from, to, { recursive: true });
    copied += 1;
  }
  check('COPY 的源都存在', missingSrc.length === 0, missingSrc.join(', '));
  check('按 COPY 复制了全部条目', copied === copies.length, `${copied}/${copies.length}`);

  // 2) 启动必需文件：漏一个就是「容器起来但不干活」
  const REQUIRED = [
    'package.json',
    'server/index.js',
    'server/router.js',
    'server/store.js',
    'server/cf.js',
    'server/crypto.js',
    'server/s3.js',
    'server/alerts.js',
    'server/autobackup.js',
    'server/backup.js',
    'server/zoneaccess.js',
    'server/logforward.js',
    'server/webdav.js',
    'public/index.html',
    'public/app.js',
    'public/style.css',
    'public/js/dns-tools.js',
    'public/js/core.js',
    'public/js/shell.js',
    'public/js/views/settings.js',
    'public/js/views/audit.js',
    'public/js/views/alerts.js',
  ];
  const absent = REQUIRED.filter((f) => !fs.existsSync(path.join(APP, f)));
  check('启动必需文件齐全', absent.length === 0, absent.join(', '));

  // 3) 相对 require 与页面引用的资源都必须落在副本里
  //    （Dockerfile 若被改成"逐个文件 COPY"，新增模块就会悄悄漏掉，这类问题只在容器里发作）
  const reqMissing = [];
  const walkServerDir = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) { walkServerDir(full); continue; }
      if (!ent.name.endsWith('.js')) continue;
      const code = fs.readFileSync(full, 'utf8');
      for (const m of code.matchAll(/require\((['"])(\.[^'"]*)\1\)/g)) {
        const spec = m[2];
        const base = path.resolve(path.dirname(full), spec);
        // 与 Node 解析顺序一致：先同名文件 / .js / .json，再目录 index.js
        let ok = false;
        if (fs.existsSync(`${base}.js`) || fs.existsSync(`${base}.json`)) ok = true;
        else if (fs.existsSync(base)) {
          const st = fs.statSync(base);
          ok = st.isFile() || (st.isDirectory() && fs.existsSync(path.join(base, 'index.js')));
        }
        if (!ok) reqMissing.push(`${path.relative(APP, full)} -> ${spec}`);
      }
    }
  };
  walkServerDir(path.join(APP, 'server'));
  check('server 里的相对 require 都能解析', reqMissing.length === 0, reqMissing.join(', '));

  const html = fs.readFileSync(path.join(APP, 'public/index.html'), 'utf8');
  const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)]
    .map((m) => m[1].split('?')[0])
    .filter((u) => u && !/^(data:|https?:|\/)/.test(u));
  const refMissing = refs.filter((u) => !fs.existsSync(path.join(APP, 'public', u)));
  check('index.html 引用的本地资源都在镜像里', refMissing.length === 0, refMissing.join(', '));

  // 4) .dockerignore 的生效面：镜像里不该出现测试夹具与真实数据
  const junk = ['scripts', 'data', 'node_modules'].filter((d) => fs.existsSync(path.join(APP, d)));
  check('镜像里没有 scripts/ 与 data/（.dockerignore 生效面）', junk.length === 0, junk.join(', '));

  // 5) 真的跑起来：从副本目录启动（cwd 与源码目录无关，等价于镜像里的 WORKDIR）
  const stubPort = await freePort();
  const appPort = await freePort();
  const stub = start([path.join(ROOT, 'scripts/cf-stub.mjs')], {
    env: { ...process.env, STUB_PORT: String(stubPort) },
    cwd: ROOT,
  });
  const stubUp = await waitHttp(`http://127.0.0.1:${stubPort}/`, 10000);
  check('Cloudflare 桩已就绪', stubUp, stub.log.slice(0, 120));

  fs.mkdirSync(DATA, { recursive: true });
  const app = start(['server/index.js'], {
    cwd: APP,
    env: {
      ...process.env,
      PORT: String(appPort),
      HOST: '127.0.0.1',
      DATA_DIR: DATA,             // 镜像里是 VOLUME /app/data
      ADMIN_PASSWORD: PASSPHRASE,
      CF_API_HOST: '127.0.0.1',
      CF_API_PORT: String(stubPort),
      CF_API_PROTO: 'http',
    },
  });
  const up = await waitHttp(`http://127.0.0.1:${appPort}/`, 20000);
  check('服务在镜像布局里启动成功', up, app.log.split('\n').slice(0, 6).join(' | '));
  if (!up) return; // 起不来后面全是连锁失败，没必要继续

  const BASE = `http://127.0.0.1:${appPort}`;

  // 6) 健康语义 + 静态资源
  const t0 = Date.now();
  const h = await fetch(`${BASE}/api/health`);
  const hb = await h.json();
  const ms = Date.now() - t0;
  check('/api/health 200 且不落盘（毫秒级）', h.status === 200 && ms < 500, `${ms}ms`);
  check('/api/health 报告数据目录可写', hb.dataDir === true, JSON.stringify(hb.dataDir));
  const r = await fetch(`${BASE}/api/ready`);
  const rb = await r.json();
  check('/api/ready 200（数据卷可写）', r.status === 200 && rb.ok === true, JSON.stringify(rb.dataDir));
  const rd = await fetch(`${BASE}/api/ready?deep=1`);
  check('/api/ready?deep=1 真实落盘探测通过', rd.status === 200);
  check('探测文件确实写进了数据卷（不是源码目录）',
    fs.readdirSync(DATA).some((f) => f.startsWith('.ready-probe')));

  const idx = await fetch(`${BASE}/`);
  const idxText = await idx.text();
  check('首页可访问', idx.status === 200 && idxText.includes('src="app.js"'));
  for (const asset of ['app.js', 'style.css', 'js/dns-tools.js']) {
    const a = await fetch(`${BASE}/${asset}`);
    check(`静态资源 /${asset} 可访问`, a.status === 200, String(a.status));
  }

  // 7) 业务链路：登录 → 添加凭据（走桩）→ 聚合
  const lr = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: PASSPHRASE }),
  });
  const lb = await lr.json();
  const token = lb.token || (lb.user && lb.user.token) || '';
  check('登录成功', lr.status === 200 && !!token, `${lr.status} ${JSON.stringify(lb).slice(0, 80)}`);
  const auth = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

  const ar = await fetch(`${BASE}/api/accounts`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ name: '镜像验收', token: 'stub-token-abcdefghijklmnop' }),
  });
  const ab = await ar.json();
  const accId = ab.account && ab.account.id;
  check('添加凭据并验证通过（出站请求在镜像里正常）',
    ar.status === 200 && ab.verified === true && !!accId, `${ar.status} ${ab.verifyError || ''}`);

  const ov = await fetch(`${BASE}/api/overview?days=7`, { headers: auth });
  const ovText = await ov.text();
  check('/api/overview 聚合到域名（业务链路完整）',
    ov.status === 200 && ovText.includes('example.com'), String(ov.status));

  const au = await fetch(`${BASE}/api/audit?limit=20`, { headers: auth });
  const auText = await au.text();
  check('审计接口可用且写入数据卷',
    au.status === 200 && auText.includes('login')
    && fs.readdirSync(DATA).some((f) => f.startsWith('audit')), String(au.status));

  // 8) 数据卷里应该只有运行期产物，不该出现源码
  const dataFiles = fs.readdirSync(DATA);
  check('数据卷里只有运行期文件（没有源码被写进去）',
    dataFiles.every((f) => !f.endsWith('.js')), dataFiles.join(', '));

  // 9) 前端模块**全量**可访问：这里只查了 3 个文件，而浏览器实际要拉 20+ 个 ES 模块。
  //    Dockerfile 少 COPY 一个目录（比如 public/js/views）时，前面那 3 个文件依然 200，
  //    页面却在浏览器里白屏——这正是本脚本存在的理由，所以必须逐个文件过一遍。
  // 期望清单从**源码树**来，而不是从副本里枚举——否则"少复制一个目录"只会让待检清单变短，
  // 检查依然全绿（这是本轮变异测试抓到的、我自己写的漏洞）。
  const assets = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (/\.(js|css|html)$/.test(e.name)) {
        assets.push(path.relative(path.join(ROOT, 'public'), full).split(path.sep).join('/'));
      }
    }
  }(path.join(ROOT, 'public')));
  const badAssets = [];
  for (const rel of assets) {
    const res = await fetch(`${BASE}/${rel}`).catch(() => null);
    if (!res || res.status !== 200) badAssets.push(`${rel}:${res ? res.status : 'ERR'}`);
  }
  check(`前端资源全量可访问（${assets.length} 个 js/css/html）`,
    badAssets.length === 0, badAssets.slice(0, 6).join(', '));

  // 10) 只读根文件系统的近似：镜像里 /app 是只读的，任何"往自己目录里写"的行为都会失败。
  //     这里快照副本目录树，跑完整轮之后再比一次。
  const snapshot = () => {
    const out = [];
    (function walk(dir) {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) { out.push(`${path.relative(APP, full)}/`); walk(full); }
        else out.push(`${path.relative(APP, full)}:${fs.statSync(full).size}`);
      }
    }(APP));
    return out.sort().join('|');
  };
  const treeBefore = snapshot();

  // 11) 重启持久化（等价于"升级/重启后数据还在"）：
  //     SIGTERM → 用同一个数据卷再起一次 → 旧会话、凭据、审计都必须还在。
  const oldToken = token;
  await new Promise((resolve) => {
    app.once('exit', resolve);
    try { app.kill('SIGTERM'); } catch { resolve(); }
    setTimeout(resolve, 5000);
  });
  await sleep(400);
  const app2 = start(['server/index.js'], {
    cwd: APP,
    env: {
      ...process.env,
      PORT: String(appPort),
      HOST: '127.0.0.1',
      DATA_DIR: DATA,
      ADMIN_PASSWORD: PASSPHRASE,
      CF_API_HOST: '127.0.0.1',
      CF_API_PORT: String(stubPort),
      CF_API_PROTO: 'http',
    },
  });
  const up2 = await waitHttp(`http://127.0.0.1:${appPort}/`, 20000);
  check('同一数据卷上重启成功', up2, app2.log.split('\n').slice(0, 4).join(' | '));
  if (up2) {
    const me = await fetch(`${BASE}/api/me`, { headers: { Authorization: `Bearer ${oldToken}` } });
    check('重启前签发的会话仍然有效（jwtSecret 落在数据卷里）', me.status === 200, String(me.status));

    const acc2 = await fetch(`${BASE}/api/accounts`, { headers: { Authorization: `Bearer ${oldToken}` } });
    const acc2Text = await acc2.text();
    check('重启后凭据还在', acc2.status === 200 && acc2Text.includes(accId), String(acc2.status));

    const au2 = await fetch(`${BASE}/api/audit?limit=20`, { headers: { Authorization: `Bearer ${oldToken}` } });
    const au2Text = await au2.text();
    check('重启后审计历史还能读（且跨重启累积）', au2.status === 200 && au2Text.includes('login'));
  }

  // 12) 期间不许往镜像目录里写任何东西（对应 compose 的 read_only）
  check('整轮运行没有往 /app 副本里写文件',
    snapshot() === treeBefore);

  // 13) 配置项漂移：Dockerfile/compose 里声明的环境变量必须真的被代码读取，
  //     名字打错时不会报错、只会静默失效——这类问题只有对账才抓得到。
  const compose = fs.readFileSync(path.join(ROOT, 'docker-compose.yml'), 'utf8');
  const composeEnv = [...compose.matchAll(/^\s*-\s*([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]);
  const declared = [...new Set([...Object.keys(env || {}), ...composeEnv])];
  const serverSrcFiles = [];
  const collectServerSrc = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) collectServerSrc(full);
      else if (ent.name.endsWith('.js')) serverSrcFiles.push(full);
    }
  };
  collectServerSrc(path.join(ROOT, 'server'));
  const srcText = serverSrcFiles.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  // 由 Node/Docker 自身消费、不需要应用读取的
  const passthrough = new Set(['NODE_ENV', 'PORT', 'DATA_DIR', 'HOSTNAME', 'TZ', 'PATH', 'HOME', 'LANG']);
  // 两种读取方式都算：process.env.X 与 envInt('X') / envNum('X') 这类"按名字取"的写法
  const isUsed = (k) => new RegExp(`process\\.env\\.${k}\\b`).test(srcText)
    || new RegExp(`['"\`]${k}['"\`]`).test(srcText);
  const dead = declared.filter((k) => !passthrough.has(k) && !isUsed(k));
  check(`声明的环境变量都被代码使用（${declared.length} 个）`,
    dead.length === 0, dead.length ? `未被读取：${dead.join(', ')}` : '');
}

main()
  .catch((e) => { bad('脚本异常', e && e.message); })
  .finally(async () => {
    // 优雅收尾：先 SIGTERM（应用会等在途请求），再兜底 kill
    for (const c of children) {
      try { c.kill('SIGTERM'); } catch { /* ignore */ }
    }
    await sleep(400);
    for (const c of children) {
      try { if (!c.killed) c.kill('SIGKILL'); } catch { /* ignore */ }
    }
    if (KEEP) {
      console.log(`\n保留临时目录：${TMP}`);
    } else {
      try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* Windows 偶发占用，忽略 */ }
    }
    console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
    if (fail) console.log('失败项:\n- ' + failures.join('\n- '));
    process.exit(fail ? 1 : 0);
  });
