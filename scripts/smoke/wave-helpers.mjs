// scripts/smoke/wave-helpers.mjs — Wave 1 回归段共用的临时实例/登录/子进程助手
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export function makeWaveHelpers({ startServer, extraServers }) {
  const tmpDir = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `cf-w1-${tag}-`));
  const start = async (port, dir, env = {}) => {
    const proc = startServer({ PORT: String(port), DATA_DIR: dir, WRITE_RATE_PER_MIN: '100000', ...env });
    extraServers.push(proc);
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 80; i++) {
      try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not ready */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    return { base, proc };
  };
  const login = async (base, username = 'tester', password = 'str0ng-pass-9', extraHeaders = {}) => (
    await (await fetch(`${base}/api/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...extraHeaders },
      body: JSON.stringify({ username, password }),
    })).json()
  );
  const JH = (tok) => ({ Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' });
  const runNode = (code, env = {}) => {
    const r = spawnSync(process.execPath, ['-e', code], {
      env: { ...process.env, ...env }, encoding: 'utf8', timeout: 40000,
    });
    const line = (r.stdout || '').split('\n').find((l) => l.startsWith('RESULT ')) || '';
    let out = null;
    try { out = JSON.parse(line.slice(7)); } catch { out = { parseError: `${r.stdout}\n${r.stderr}`.slice(-400) }; }
    return out;
  };
  return { tmpDir, start, login, JH, runNode };
}
