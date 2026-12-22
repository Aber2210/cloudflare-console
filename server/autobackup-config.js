// autobackup-config.js — 自动备份的常量、配置规范化与前缀校验（纯函数，无状态）
'use strict';
const { httpError, clampInt } = require('./util');

const FILE = 'autobackup.json';
const AAD_SECRET = 'autobackup:s3';
const AAD_WEBDAV = 'autobackup:webdav';
const AAD_PASS = 'autobackup:pass';
const KEY_RE = /(?:^|\/)cf-console-backup-[0-9A-Za-z-]+\.cfbackup$/;
const MAX_LIST_PAGES = 10;
const PASS_ENV = 'AUTOBACKUP_PASSPHRASE';
const PASS_FILE_ENV = 'AUTOBACKUP_PASSPHRASE_FILE';

function defaults() {
  return {
    version: 1,
    enabled: false,
    // 备份目标：s3（S3 兼容协议）或 webdav（Nextcloud / NAS / mod_dav）
    target: 's3',
    intervalHours: 24,
    retain: 7,
    prefix: 'cf-console/',
    s3: { endpoint: '', region: 'auto', bucket: '', accessKeyId: '', secret: null },
    webdav: { url: '', username: '', password: null },
    passphrase: null,
    lastRun: null,
  };
}

function normalize(raw) {
  const d = defaults();
  if (!raw || typeof raw !== 'object') return d;
  const out = { ...d };
  out.enabled = raw.enabled === true;
  out.intervalHours = clampInt(raw.intervalHours, 1, 720, d.intervalHours);
  out.retain = clampInt(raw.retain, 1, 90, d.retain);
  out.prefix = typeof raw.prefix === 'string' ? raw.prefix : d.prefix;
  const rs = raw.s3 || {};
  out.s3 = {
    endpoint: typeof rs.endpoint === 'string' ? rs.endpoint : '',
    region: typeof rs.region === 'string' && rs.region ? rs.region : 'auto',
    bucket: typeof rs.bucket === 'string' ? rs.bucket : '',
    accessKeyId: typeof rs.accessKeyId === 'string' ? rs.accessKeyId : '',
    secret: rs.secret || null,
  };
  // v4.9 之前没有 target 字段：老配置一律按 s3 处理（升级不能把已有的自动备份弄停）
  out.target = raw.target === 'webdav' ? 'webdav' : 's3';
  const rw = raw.webdav || {};
  out.webdav = {
    url: typeof rw.url === 'string' ? rw.url : '',
    username: typeof rw.username === 'string' ? rw.username : '',
    password: rw.password || null,
  };
  out.passphrase = raw.passphrase || null;
  out.lastRun = raw.lastRun && typeof raw.lastRun === 'object' ? raw.lastRun : null;
  return out;
}

const BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;

/**
 * 自动备份前缀非空：前缀**不能为空**。
 *
 * 旧实现把空串当合法值 `return ''`，于是 `listObjects({prefix:''})` 列出整桶，
 * `KEY_RE` 又允许任意目录深度——retain 淘汰时会把别的实例/租户前缀下的备份一起删掉。
 * README 边界 9 早已披露这个后果，但"披露"不等于"该允许"：一次清空输入框就能造成
 * 不可逆的跨前缀删除。
 */
function checkPrefix(p) {
  const s = String(p || '');
  if (!s) throw httpError(400, '对象前缀不能为空（空前缀会让淘汰动作作用到整桶）');
  if (s.length > 200) throw httpError(400, '对象前缀不能超过 200 字符');
  if (s.startsWith('/')) throw httpError(400, '对象前缀不要以 / 开头');
  if (s.includes('..')) throw httpError(400, '对象前缀不能包含 ..');
  if (!/^[\w./-]+$/.test(s)) throw httpError(400, '对象前缀只能包含字母、数字、- _ . /');
  return s.endsWith('/') ? s : `${s}/`;
}

const CMD_ENV = 'AUTOBACKUP_PASSPHRASE_CMD';
const CMD_TIMEOUT_MS = 30000;

module.exports = {
  FILE, AAD_SECRET, AAD_WEBDAV, AAD_PASS, KEY_RE, MAX_LIST_PAGES, PASS_ENV, PASS_FILE_ENV,
  CMD_ENV, CMD_TIMEOUT_MS, BUCKET_RE, defaults, clampInt, normalize, checkPrefix,
};
