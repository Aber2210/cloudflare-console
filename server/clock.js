// clock.js — 集中时间源（可注入，便于测试控制时间；生产默认走系统时钟）
// 所有业务时间判定（租约、会话过期、限流窗口、缓存 TTL、告警冷却、自动备份调度、记录时间戳等）
// 应经这里读取：默认实现与直接 Date.now()/new Date().toISOString() 完全等价，不改变线上行为。
// 测试可 setClock({ now, monoMs }) 固定/推进时间，结束时 resetClock() 还原。
'use strict';

const realNow = () => Date.now();
// 每次调用动态读 process.hrtime.bigint()：现有测试（m17）替换 process.hrtime.bigint 仍生效
const realMono = () => Number(process.hrtime.bigint() / 1000000n);

let nowFn = realNow;
let monoFn = realMono;

/** 当前墙钟毫秒（默认 Date.now()） */
function now() {
  return nowFn();
}

/** 单调毫秒（默认 process.hrtime.bigint() / 1e6，不受墙钟回拨影响） */
function monoMs() {
  return monoFn();
}

/** 当前（或指定毫秒）的 ISO 时间戳（默认 new Date(...).toISOString()） */
function iso(ms) {
  return new Date(ms === undefined ? nowFn() : ms).toISOString();
}

/** 注入时钟（测试用）：只需提供 now / monoMs 之一，未提供的保持系统实现 */
function setClock(clock = {}) {
  nowFn = clock && typeof clock.now === 'function' ? clock.now : realNow;
  monoFn = clock && typeof clock.monoMs === 'function' ? clock.monoMs : realMono;
}

/** 还原系统时钟 */
function resetClock() {
  nowFn = realNow;
  monoFn = realMono;
}

module.exports = { now, monoMs, iso, setClock, resetClock };
