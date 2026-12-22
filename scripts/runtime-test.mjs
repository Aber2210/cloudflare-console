// scripts/runtime-test.mjs — 运行时自检（零依赖、不需要外部桩）：
// 验证 server/index.js 可导入（导入不自动监听/不退出进程）、port:0 随机端口启动返回实际端口、
// /api/health 可访问、close() 可重复调用并释放；由 npm run check 在每个 Node 版本上运行。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-console-rt-'));
process.env.DATA_DIR = tmp;
process.env.PORT = '0';
process.env.ADMIN_USER = 'runtime';
process.env.ADMIN_PASSWORD = 'Runtime-test-pass-123';

let failed = 0;
const check = (name, ok, extra = '') => {
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${name}${ok ? '' : `  ${extra}`}`);
  if (!ok) failed += 1;
};

let mod = null;
let importErr = '';
try { mod = require('../server/index.js'); } catch (e) { importErr = e.message; }
check('导入 server/index.js 成功且提供 start()', !!mod && typeof mod.start === 'function', importErr);
if (!mod) {
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(1);
}

let inst = null;
try {
  inst = await mod.start({ port: 0, host: '127.0.0.1' });
  check('port:0 启动返回实际绑定端口（>0）', Number.isInteger(inst.port) && inst.port > 0, String(inst.port));
  const r = await fetch(`http://127.0.0.1:${inst.port}/api/health`);
  const j = await r.json();
  check('随机端口上 /api/health 返回 ok:true', r.status === 200 && j.ok === true && j.version === 2, JSON.stringify(j));
  const page = await fetch(`http://127.0.0.1:${inst.port}/`);
  check('随机端口上静态首页可访问（text/html）', page.status === 200 && /text\/html/.test(page.headers.get('content-type') || ''));
} catch (e) {
  check('随机端口启动与访问', false, (e && e.stack) || String(e));
} finally {
  if (inst) {
    try { await inst.close(); } catch { /* 下面再次 close 验证幂等 */ }
  }
}
if (inst) {
  let second = true;
  try { await inst.close(); } catch { second = false; }
  check('close() 可重复调用（幂等）', second);
}

fs.rmSync(tmp, { recursive: true, force: true });
if (failed) {
  console.error(`RUNTIME CHECK: FAIL (${failed})`);
  process.exit(1);
}
console.log('RUNTIME CHECK: PASS');
