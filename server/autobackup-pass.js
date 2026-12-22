// autobackup-pass.js — 备份口令解析：外部注入（env/文件/命令）优先于落盘密文
//
// 从 autobackup.js 拆出：状态机（idle→loading→ready|failed）、命令超时分类、与外部来源互斥
// 都在这里；命令解析完成后通过 setResolvedHook 通知调度器重排。
'use strict';
const fs = require('node:fs');
const { exec } = require('node:child_process');
const backup = require('./backup');
const store = require('./store');
const { httpError } = require('./util');
const {
  AAD_PASS, PASS_ENV, PASS_FILE_ENV, CMD_ENV, CMD_TIMEOUT_MS,
} = require('./autobackup-config');

let onResolved = null;
function setResolvedHook(fn) { onResolved = fn; }


// idle → loading → ready | failed（一次解析，进程内复用；换命令要重启）
let cmdState = { status: 'idle', value: null, error: null };
let cmdPromise = null;

function cmdConfigured() {
  return !!String(process.env.AUTOBACKUP_PASSPHRASE_CMD || '').trim();
}

/** 执行一次口令命令（异步：同步执行会把整个服务卡住最多 10 秒） */
function loadPassCommand() {
  if (cmdPromise) return cmdPromise;
  cmdState = { status: 'loading', value: null, error: null };
  const raw = String(process.env.AUTOBACKUP_PASSPHRASE_CMD || '').trim();
  cmdPromise = new Promise((resolve) => {
    exec(raw, {
      timeout: CMD_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
      windowsHide: true,
      // 不传 shell 选项：exec 本来就经 shell 执行，操作方常用 `aws kms decrypt … | jq -r`
    }, (err, stdout, stderr) => {
      if (err) {
        // err.code 可能是 null（被信号/超时杀死时），不能直接拼进文案变成「执行失败（null）」
        let code;
        if (err.code !== undefined && err.code !== null && err.code !== '') code = err.code;
        else if (err.killed || err.signal === 'SIGTERM') code = '超时';
        else if (err.signal) code = `信号 ${err.signal}`;
        else code = '未知';
        const tail = String(stderr || '').trim().split('\n')[0].slice(0, 200);
        cmdState = {
          status: 'failed',
          value: null,
          error: `${CMD_ENV} 执行失败（${code}）${tail ? `：${tail}` : ''}`,
        };
        return resolve(cmdState);
      }
      // 只取第一行：脚本顺手多打印一行提示时不该把口令拼坏
      const value = String(stdout || '').split('\n')[0].trim();
      if (!value) {
        cmdState = { status: 'failed', value: null, error: `${CMD_ENV} 没有输出任何内容` };
        return resolve(cmdState);
      }
      try {
        backup.assertPassphrase(value); // 与界面/环境注入同一套策略
      } catch (e) {
        cmdState = { status: 'failed', value: null, error: `命令返回的备份口令不合格：${e.message}` };
        return resolve(cmdState);
      }
      cmdState = { status: 'ready', value, error: null };
      resolve(cmdState);
    });
  });
  // 解析完要重排一次调度：首次 schedule() 可能发生在还没解析出来的时候
  cmdPromise.then(() => { try { if (onResolved) onResolved(); } catch { /* 调度失败不影响进程 */ } });
  return cmdPromise;
}

let extPass; // undefined = 尚未解析（env 在进程生命周期内不会变，解析一次即可）
function externalPass() {
  // 命令优先：它是最"外部"的来源。但**不允许与其他来源并存**——
  // 两个来源给出不同口令时，备份会被另一把钥匙加密，等于悄悄作废。
  if (cmdConfigured()) {
    loadPassCommand();
    const other = process.env.AUTOBACKUP_PASSPHRASE_FILE || process.env.AUTOBACKUP_PASSPHRASE;
    if (other) {
      return {
        value: null,
        source: 'cmd',
        error: `${CMD_ENV} 与 AUTOBACKUP_PASSPHRASE(_FILE) 只能设置一个（同时设置会让备份用哪把钥匙变得不可预测）`,
        pending: false,
      };
    }
    return {
      value: cmdState.status === 'ready' ? cmdState.value : null,
      source: 'cmd',
      error: cmdState.status === 'failed' ? cmdState.error : null,
      pending: cmdState.status === 'loading' || cmdState.status === 'idle',
    };
  }

  if (extPass !== undefined) return extPass;
  // 刻意写全 process.env.<变量名> 而不是 process.env[PASS_ENV]：后者是动态下标，
  // 让 scripts/deploy-check.mjs 这类静态检查识别不到（会被误判成"compose 里的死配置"）。
  const filePath = process.env.AUTOBACKUP_PASSPHRASE_FILE;
  let value = null;
  let source = null;
  let error = null;

  if (filePath) {
    source = 'file';
    try {
      value = fs.readFileSync(filePath, 'utf8').trim();
      if (!value) error = `${PASS_FILE_ENV} 指向的文件是空的`;
    } catch (e) {
      error = `读取口令文件失败：${e.code || e.message}`;
    }
  } else {
    const raw = process.env.AUTOBACKUP_PASSPHRASE;
    if (raw !== undefined && raw !== '') {
      source = 'env';
      value = raw;
    }
  }

  if (value && !error) {
    try {
      backup.assertPassphrase(value); // 与界面设置同一套规则，避免"外部注入绕过了策略"
    } catch (e) {
      error = `注入的备份口令不合格：${e.message}`;
    }
  }

  extPass = { value: error ? null : value, source, error, pending: false };
  return extPass;
}

function hasPassphrase(st) {
  return !!(externalPass().value || st.passphrase);
}

/** 取实际用于加密的口令；外部注入 → 落盘密文 → 报错 */
async function resolvePassphrase(st) {
  // 命令是异步的（不能阻塞事件循环），这里等它一次
  if (cmdConfigured()) await loadPassCommand();
  const ext = externalPass();
  if (ext.error) throw httpError(400, ext.error);
  if (ext.value) return { value: ext.value, source: ext.source };
  if (!st.passphrase) {
    throw httpError(400, `尚未设置备份口令（可在界面设置，或用 ${PASS_ENV} 注入）`);
  }
  try {
    return { value: store.openField(st.passphrase, AAD_PASS), source: 'stored' };
  } catch {
    throw httpError(400, '备份口令无法解密（主密钥可能已更换），请重新设置');
  }
}

module.exports = {
  cmdConfigured, loadPassCommand, externalPass, hasPassphrase, resolvePassphrase,
  setResolvedHook, CMD_ENV, PASS_ENV, PASS_FILE_ENV,
};
