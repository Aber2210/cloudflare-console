// lease.js — 带所有者令牌 + 单调时钟的进程内互斥租约（alerts / autobackup / logforward 共用）
'use strict';
const clock = require('./clock');

/**
 * 防挂死兜底/R2-5：纯布尔锁遇到卡住的运行会永久锁死，三处原本各自抄了一份
 * 「布尔 + 单调毫秒 + 令牌」的实现，行为容易漂移。这里收口成单一原语：
 *  - 未超租约：返回 busy（不并发，也不死锁）
 *  - 超租约：视为上一轮已死，打印 stale 日志后由当前调用者接管（新令牌）
 *  - 释放：只有当前令牌持有者能解锁——被接管的旧任务结束时不得清掉新持有者的锁
 *
 * @param {string} label 日志前缀（alerts / autobackup / logforward）
 * @param {{ staleNote?: string }} [opts] stale 日志后缀文案
 */
function createLease(label, { staleNote = '强制释放互斥锁' } = {}) {
  let held = false;
  let since = 0;       // 单调毫秒（只用于租约判定）
  let startedAt = 0;   // 墙钟毫秒（只用于告诉用户"已经等了多久"）
  let seq = 0;

  return {
    get held() { return held; },

    /** 尝试获取租约；busy 时返回当前持有者的 startedAt 与已持有时长，便于调用方提示/判 409 */
    tryAcquire(leaseMs) {
      if (held) {
        const age = clock.monoMs() - since;
        if (age < leaseMs) return { busy: true, age, startedAt };
        console.error(
          `[${label}] stale lease released (owner=${seq}, age=${Math.round(age / 1000)}s)，${staleNote}`
        );
      }
      const token = ++seq;
      held = true;
      since = clock.monoMs();
      startedAt = clock.now();
      return { busy: false, token, startedAt };
    },

    /** 释放租约：仅当前持有者生效（返回是否实际释放） */
    release(token) {
      if (seq !== token) return false;
      held = false;
      since = 0;
      startedAt = 0;
      return true;
    },
  };
}

module.exports = { createLease };
