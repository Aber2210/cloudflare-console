// ui-ci.mjs — 一条命令跑完 UI 检查（自带桩、自带实例、自带清理）
//
// 为什么要有它：UI 检查过去需要人工起三个进程、设一堆环境变量，于是"只有我记得的时候才跑"。
// 现在把编排收进脚本，CI 和本地都能一条命令复现，检查才可能变成门禁而不是仪式。
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const children = [];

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

function start(name, args, env) {
  const p = spawn(process.execPath, args, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  p.log = '';
  p.stdout.on('data', (d) => { p.log += d; });
  p.stderr.on('data', (d) => { p.log += d; });
  children.push({ name, p });
  return p;
}

async function waitFor(url, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try { if ((await fetch(url)).ok) return true; } catch { /* not ready */ }
    await sleep(200);
  }
  return false;
}

let code = 1;
try {
  const [appPort, stubPort, s3Port] = [await freePort(), await freePort(), await freePort()];
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-ui-ci-'));

  start('cf-stub', ['scripts/cf-stub.mjs'], { STUB_PORT: String(stubPort) });
  start('s3-stub', ['scripts/s3-stub.mjs'], { S3_STUB_PORT: String(s3Port) });
  const app = start('app', ['server/index.js'], {
    PORT: String(appPort),
    HOST: '127.0.0.1',
    DATA_DIR: dataDir,
    ADMIN_PASSWORD: process.env.ADMIN_PASSWORD || 'dom-test-pass-1',
    ADMIN_USER: 'admin',
    CF_API_HOST: '127.0.0.1',
    CF_API_PORT: String(stubPort),
    CF_API_PROTO: 'http',
    R2_ALLOW_INSECURE: '1', // S3 桩是 http，仅测试
    ALERT_ALLOW_HTTP: '1',
    ALERT_ALLOW_PRIVATE: '1',
  });

  const up = await waitFor(`http://127.0.0.1:${appPort}/api/health`, 20000);
  if (!up) {
    console.error('实例未就绪：\n' + app.log.slice(0, 800));
    throw new Error('startup failed');
  }

  console.log(`\nUI 检查实例: http://127.0.0.1:${appPort}/  数据目录: ${dataDir}\n`);
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts/ui-check.mjs')], {
    cwd: ROOT,
    stdio: 'inherit',
    env: {
      ...process.env,
      APP_URL: `http://127.0.0.1:${appPort}/`,
      S3_STUB_URL: `http://127.0.0.1:${s3Port}`,
      ADMIN_PASSWORD: process.env.ADMIN_PASSWORD || 'dom-test-pass-1',
      SEED_ACCOUNT: process.env.SEED_ACCOUNT || '1',
      // 角色相关的界面断言默认也跑：置灰是"权限模型在界面上的样子"，
      // 只在手动设环境变量时才检查，等于让它在 CI 里长期无人看管。
      SEED_VIEWER: process.env.SEED_VIEWER || '1',
      SEED_EDITOR: process.env.SEED_EDITOR || '1',
      EXPECT_HINTS: process.env.EXPECT_HINTS || 'off', // 默认生产语义：不显示实现细节提示
    },
  });
  code = r.status === null ? 1 : r.status;
} catch (e) {
  console.error('UI CI 异常:', e.message);
} finally {
  for (const { p } of children) { try { p.kill('SIGTERM'); } catch { /* ignore */ } }
  await sleep(400);
  for (const { p } of children) { try { if (!p.killed) p.kill('SIGKILL'); } catch { /* ignore */ } }
  process.exit(code);
}
