// routes/http-probe.js — 数据目录可写探测（后台每 60s 一次，/ready 读缓存；?deep=1 才同步测）
'use strict';
const clock = require('../clock');
const fs = require('node:fs');
const path = require('node:path');
const store = require('../store');

// ---------- 数据目录"真能写"探测（供 /ready 用） ----------
// 权限位检查发现不了「磁盘满」和「只读挂载」，所以需要一次真实写入；
// 但真实写入在慢盘上要秒级（实测 2.5s），绝不能放在被高频轮询的请求路径上。
// 因此：后台每 60s 测一次，结果进缓存；/ready 只读缓存（恒毫秒级）；?deep=1 才同步测。
const PROBE_INTERVAL = 60 * 1000;
let probeState = { at: 0, ok: true, error: null };
let probeInflight = null;

function runProbe() {
  if (probeInflight) return probeInflight; // 并发调用复用同一次探测，不重复落盘
  probeInflight = (async () => {
    const file = path.join(store.DATA_DIR, '.ready-probe');
    try {
      // 只覆盖写、不删除。探测要回答的是"这个目录现在能不能写"，
      // 而 unlink 失败与写权限无关——曾经"写完就删"，结果在带 safe-delete 钩子/杀毒扫描的
      // 环境里删除报错，结论就被判成"不可写"，反而比不检查更误导。
      // 固定文件名 + 覆盖写还有个好处：不会每次探测都制造一个新文件。
      await fs.promises.writeFile(file, String(clock.now()), { mode: 0o600 });
      probeState = { at: clock.now(), ok: true, error: null };
    } catch (e) {
      probeState = { at: clock.now(), ok: false, error: String(e.code || e.message) };
    }
    return probeState;
  })();
  return probeInflight.finally(() => { probeInflight = null; });
}

const probeTimer = setInterval(() => { runProbe().catch(() => {}); }, PROBE_INTERVAL);
probeTimer.unref();
runProbe().catch(() => {}); // 启动即测一次（不阻塞监听）

/** 当前缓存的写盘探测结果（副本由调用方读取；后台每 60s 刷新） */
function probeSnapshot() { return probeState; }

module.exports = { runProbe, probeSnapshot };
