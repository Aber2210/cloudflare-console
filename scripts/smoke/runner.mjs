// scripts/smoke/runner.mjs — 冒烟测试编排：启动桩与主实例 → 按注册顺序执行分域模块 → 汇总/清理
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { S, stats, setGrep, grepInfo, grepMatcher } from './harness.mjs';
import { SECTION_MODULES } from './sections/index.mjs';

const SECTION_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'sections');

/** 模块源码里 check() 的断言名是否可能命中 grep（字符串/模板字面量首参；动态首参保守按整段源码判定） */
function moduleMayMatch(src, re) {
  let literal = 0;
  let matched = false;
  const rx = /\bcheck\(\s*(?:'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"|`((?:\\.|[^`\\])*)`)/g;
  let m;
  while ((m = rx.exec(src))) {
    literal += 1;
    const name = (m[1] ?? m[2] ?? m[3] ?? '').replace(/\\(.)/g, '$1');
    if (re.test(name)) matched = true;
  }
  const total = (src.match(/\bcheck\(/g) || []).length;
  if (!matched && literal < total && re.test(src)) matched = true;
  return matched;
}

/** 返回最后一个可能包含匹配断言的分域模块下标（-1 表示无匹配） */
function lastMatchingModule(re) {
  let last = -1;
  SECTION_MODULES.forEach((mod, i) => {
    let src = '';
    try { src = fs.readFileSync(path.join(SECTION_DIR, `${mod.name}.mjs`), 'utf8'); } catch { src = ''; }
    if (moduleMayMatch(src, re)) last = i;
  });
  return last;
}

export async function run({ grep = null } = {}) {
  setGrep(grep);
  const g0 = grepInfo();
  let mods = SECTION_MODULES;
  if (g0.active) {
    const last = lastMatchingModule(grepMatcher());
    if (last < 0) {
      console.error(`--grep /${g0.text}/ 没有匹配任何断言（未启动夹具）`);
      process.exitCode = 1;
      return;
    }
    // 线性状态依赖：保留匹配模块之前的全部分域模块（前置夹具/状态），只跳过尾部不会再有匹配断言的模块
    mods = SECTION_MODULES.slice(0, last + 1);
  }
  const {
    stub, s3Stub, hookServer, STUB_PORT, S3_PORT, WEBHOOK_PORT, startServer, extraServers,
  } = S;
  try {
    await new Promise((r) => stub.listen(STUB_PORT, '127.0.0.1', r));
    await new Promise((r) => s3Stub.listen(S3_PORT, '127.0.0.1', r));
    await new Promise((r) => hookServer.listen(WEBHOOK_PORT, '127.0.0.1', r));
    S.server = startServer();
    for (const mod of mods) await mod.run();

    const info = grepInfo();
    if (info.active) {
      console.log(`\n结果(grep=/${info.text}/): ${stats.passed} 通过, ${stats.failed} 失败` +
        `（匹配 ${stats.matched} 条断言；执行 ${mods.length}/${SECTION_MODULES.length} 个分域模块，` +
        `其余 ${SECTION_MODULES.length - mods.length} 个模块已在最后一个匹配模块之后被跳过）`);
      if (stats.matched === 0) console.error(`--grep /${info.text}/ 没有匹配任何断言`);
      process.exitCode = (stats.failed || stats.matched === 0) ? 1 : 0;
    } else {
      console.log(`\n结果: ${stats.passed} 通过, ${stats.failed} 失败`);
      process.exitCode = stats.failed ? 1 : 0;
    }
  } catch (e) {
    console.error('测试异常:', e);
    process.exitCode = 1;
  } finally {
    const server = S.server;
    if (server && !server.killed) server.kill();
    for (const s of extraServers) { try { s.kill(); } catch { /* 已退出 */ } }
    stub.close();
    s3Stub.close();
    hookServer.close();
  }
}
