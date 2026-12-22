// check-syntax.mjs — 遍历 server/ public/ scripts/ 全部 JS 做语法检查
// 为什么不继续在 package.json 里手工枚举文件：新增模块忘记登记就会永久绕过语法门禁。
import { readdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIRS = ['server', 'public', 'scripts'];
const SKIP = new Set(['node_modules', '.git', '.audit']);
const EXT = new Set(['.js', '.mjs', '.cjs']);

function walk(dir, acc) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full, acc);
    else if (EXT.has(path.extname(ent.name))) acc.push(full);
  }
  return acc;
}

const files = [];
for (const d of DIRS) walk(path.join(ROOT, d), files);
files.sort();

let failed = 0;
// Node 18 的 `node --check file.js` 按 CJS 解析（无 package.json type:module），前端 ESM 会被误报
// "Cannot use import statement outside a module"；Node 22 因默认模块探测才放过。检测到顶层
// import/export 的 .js 复制成临时 .mjs 再 check，让 Node 18–22 口径一致。
const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'cf-check-'));
try {
  for (const f of files) {
    let target = f;
    if (f.endsWith('.js')) {
      const src = readFileSync(f, 'utf8');
      if (/^\s*(?:import\s|export\s)/m.test(src)) {
        target = path.join(tmpDir, `${path.basename(f, '.js')}-${Math.random().toString(36).slice(2)}.mjs`);
        writeFileSync(target, src);
      }
    }
    const r = spawnSync(process.execPath, ['--check', target], { encoding: 'utf8' });
    if (r.status !== 0) {
      failed += 1;
      console.error(`[check] 语法错误：${path.relative(ROOT, f)}\n${r.stderr || r.stdout || ''}`);
    }
  }
} finally {
  try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 清临时目录失败不影响结果 */ }
}
if (failed) {
  console.error(`[check] ${failed}/${files.length} 个 JS 文件语法检查失败`);
  process.exit(1);
}
console.log(`[check] ${files.length} 个 JS 文件语法检查通过`);
