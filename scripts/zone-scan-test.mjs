// zone-scan-test.mjs — server/zone-scan.js 的定向单测（零依赖、无需网络/浏览器）
//
// 独立运行：node scripts/zone-scan-test.mjs   （失败退出码 1）
// 也被 scripts/smoke.mjs 调用（runZoneScanTests），因此 `npm test` 同样覆盖这些用例。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { scanZonePages } = require('../server/zone-scan.js');

const mkZones = (pg, n = 50) => Array.from({ length: n }, (_, i) => `p${pg}-${i}`);

function mkPages({ totalPages = 5, delay = 15, override = {} } = {}) {
  const calls = [];
  let active = 0;
  let peak = 0;
  const fetchPage = async (pg) => {
    calls.push(pg);
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, delay));
    active -= 1;
    if (override[pg]) return typeof override[pg] === 'function' ? override[pg]() : override[pg];
    return { zones: mkZones(pg), totalPages };
  };
  return { fetchPage, calls, getPeak: () => peak };
}

/** 运行全部用例；返回 { pass, fail, details }（details 仅含失败项） */
export async function runZoneScanTests(log = null) {
  const cases = [];
  const add = (name, ok, detail = '') => cases.push({ name, ok: !!ok, detail });

  // 1) 首页后余页有界并行（5 页：首页单独，2..5 四页并发），顺序与页序一致
  {
    const { fetchPage, calls, getPeak } = mkPages({ totalPages: 5 });
    const seen = [];
    const res = await scanZonePages({
      fetchPage, concurrency: 4,
      onPage: (list, pg) => seen.push({ pg, n: list.length }),
    });
    add('5 页全部拉取且页序保持', res.pages === 5 && res.zones.length === 250
      && res.zones[0] === 'p1-0' && res.zones[50] === 'p2-0' && res.zones[200] === 'p5-0',
      JSON.stringify({ pages: res.pages, len: res.zones?.length }));
    add('余页并行度峰值 == 4（首页 1 + 账 2..5 四并发）', getPeak() === 4, `peak=${getPeak()}`);
    add('请求页号集合恰为 1..5（无重复）', calls.slice().sort().join() === '1,2,3,4,5', JSON.stringify(calls));
    add('onPage 按页序回调且每页一次', seen.map((x) => x.pg).join() === '1,2,3,4,5', JSON.stringify(seen));
    add('totalPages 原样返回', res.totalPages === 5, String(res.totalPages));
  }

  // 2) 只有 1 页时不发多余请求
  {
    const { fetchPage, calls } = mkPages({ totalPages: 1 });
    const res = await scanZonePages({ fetchPage, concurrency: 4 });
    add('total_pages=1 只请求首页', calls.join() === '1' && res.zones.length === 50 && res.pages === 1,
      JSON.stringify({ calls, len: res.zones?.length }));
  }

  // 3) total_pages 超过 maxPages：只扫到 maxPages（默认 5），不请求第 6 页
  {
    const { fetchPage, calls } = mkPages({ totalPages: 8 });
    const res = await scanZonePages({ fetchPage, concurrency: 4 });
    add('total_pages=8、maxPages=5：只请求 1..5', calls.slice().sort().join() === '1,2,3,4,5'
      && res.zones.length === 250 && res.totalPages === 8,
      JSON.stringify({ calls, pages: res.pages, totalPages: res.totalPages }));
  }

  // 4) 任意页失败：返回该页错误响应，且只保留失败页之前的页序结果
  {
    const sentinel = { status: 403, body: 'denied', headers: {} };
    const { fetchPage } = mkPages({ totalPages: 5, override: { 3: { error: sentinel } } });
    const seen = [];
    const res = await scanZonePages({ fetchPage, concurrency: 4, onPage: (l, pg) => seen.push(pg) });
    add('第 3 页失败 → 原样返回该页 error', res.error === sentinel, JSON.stringify(res));
    add('失败页之后的结果不并入（onPage 仅到 2）', seen.join() === '1,2', JSON.stringify(seen));
  }

  // 5) 第 2 页非法 JSON → badJson，不继续并入后续页
  {
    const { fetchPage } = mkPages({ totalPages: 5, override: { 2: { badJson: true } } });
    const seen = [];
    const res = await scanZonePages({ fetchPage, concurrency: 4, onPage: (l, pg) => seen.push(pg) });
    add('第 2 页非法结构 → badJson', res.badJson === true && seen.join() === '1', JSON.stringify({ res, seen }));
  }

  // 6) 中间页为空数组 → 与旧循环一致：在该页停止，不再并入更后的页
  {
    const { fetchPage, calls } = mkPages({ totalPages: 5, override: { 2: { zones: [], totalPages: 5 } } });
    const seen = [];
    const res = await scanZonePages({ fetchPage, concurrency: 4, onPage: (l, pg) => seen.push(pg) });
    add('第 2 页空 → 停止并只保留第 1 页域名',
      res.zones.length === 50 && res.pages === 2 && seen.join() === '1',
      JSON.stringify({ len: res.zones?.length, pages: res.pages, seen, calls }));
  }

  // 7) maxZones 上限：达到后停止（整页并入后判定，保持旧语义）
  {
    const { fetchPage } = mkPages({ totalPages: 5 });
    const seen = [];
    const res = await scanZonePages({ fetchPage, concurrency: 4, maxZones: 120, onPage: (l, pg) => seen.push(pg) });
    add('maxZones=120：并入第 3 页后停止（150 条）',
      res.zones.length === 150 && res.pages === 3 && seen.join() === '1,2,3',
      JSON.stringify({ len: res.zones?.length, pages: res.pages, seen }));
  }

  // 8) maxZones 小于首页长度：只请求首页
  {
    const { fetchPage, calls } = mkPages({ totalPages: 5 });
    const res = await scanZonePages({ fetchPage, maxZones: 30 });
    add('maxZones=30：只请求首页且保留整页', calls.join() === '1' && res.zones.length === 50 && res.pages === 1,
      JSON.stringify({ calls, len: res.zones?.length }));
  }

  // 9) 首页失败：原样返回 error，不触发 onPage
  {
    const sentinel = { status: 500, body: 'boom', headers: {} };
    const { fetchPage, calls } = mkPages({ override: { 1: { error: sentinel } } });
    const seen = [];
    const res = await scanZonePages({ fetchPage, onPage: (l, pg) => seen.push(pg) });
    add('首页失败 → 返回 error 且不请求其余页', res.error === sentinel && calls.join() === '1' && seen.length === 0,
      JSON.stringify({ res, calls, seen }));
  }

  // 10) 自定义 concurrency=2：5 页分两批（2..3、4..5），峰值并发 2，顺序仍为 1..5
  {
    const { fetchPage, calls, getPeak } = mkPages({ totalPages: 5 });
    const seen = [];
    const res = await scanZonePages({ fetchPage, concurrency: 2, onPage: (l, pg) => seen.push(pg) });
    add('concurrency=2：峰值 ≤2、页序 1..5 且结果完整',
      getPeak() === 2 && seen.join() === '1,2,3,4,5' && res.zones.length === 250,
      JSON.stringify({ peak: getPeak(), seen }));
    add('concurrency=2：请求页号集合仍为 1..5', calls.slice().sort().join() === '1,2,3,4,5', JSON.stringify(calls));
  }

  const failed = cases.filter((c) => !c.ok);
  if (log) for (const c of failed) log(`  FAIL ${c.name} ${c.detail}`);
  return { pass: cases.length - failed.length, fail: failed.length, details: failed };
}

const invokedDirectly = process.argv[1]
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  const r = await runZoneScanTests(console.log);
  console.log(`zone-scan 翻页编排单测：${r.pass} 通过 / ${r.fail} 失败`);
  if (r.fail) process.exit(1);
}
