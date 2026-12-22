// autobackup-ops.js — 自动备份的对象清理与命名时间戳（S3 / WebDAV 各自口径）
'use strict';
const clock = require('./clock');
const s3 = require('./s3');
const webdav = require('./webdav');
const { KEY_RE, MAX_LIST_PAGES } = require('./autobackup-config');

function stamp() {
  const d = new Date(clock.now());
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-` +
    `${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}${p(d.getUTCMilliseconds(), 3)}`;
}

/** 列出前缀下所有自动备份对象（跨页），返回 { objects } */
async function listOwn(creds, st) {
  const out = [];
  let cursor = null;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const r = await s3.listObjects({ creds, bucket: st.s3.bucket, prefix: st.prefix, cursor, maxKeys: 1000 });
    for (const o of r.objects) {
      if (KEY_RE.test(o.key)) out.push(o);
    }
    if (!r.isTruncated || !r.nextToken) break;
    cursor = r.nextToken;
  }
  return out;
}

/** 只保留最近 retain 份（key 里带 UTC 时间戳，字典序即时间序） */
async function pruneOld(creds, st, keepKey) {
  // 自动备份前缀非空：双保险。即使调用方绕过了 checkPrefix，也绝不按整桶淘汰。
  if (!st.prefix) {
    console.error('[autobackup] 前缀为空，已跳过淘汰（避免作用到整桶）');
    return 0;
  }
  const all = await listOwn(creds, st);
  // 只认**本前缀下**的对象：KEY_RE 只约束命名，不约束目录深度
  const mine = all.filter((o) => String(o.key).startsWith(st.prefix));
  const sorted = mine.map((o) => o.key).sort();
  const extra = sorted.length - st.retain;
  if (extra <= 0) return 0;
  let removed = 0;
  for (const key of sorted.slice(0, extra)) {
    if (key === keepKey) continue; // 极端情况下别把刚传的删了
    try {
      await s3.deleteObject({ creds, bucket: st.s3.bucket, key });
      removed++;
    } catch { /* 单条删除失败不影响本次备份 */ }
  }
  return removed;
}

/** 前缀对应的 WebDAV 目录 URL（url 已保证以 / 结尾） */
function webdavDirUrl(st) {
  const segs = String(st.prefix || '').split('/').filter(Boolean).map(encodeURIComponent);
  return `${st.webdav.url}${segs.length ? `${segs.join('/')}/` : ''}`;
}

/** 只保留最近 retain 份（文件名里带 UTC 时间戳，字典序即时间序） */
async function pruneWebdav(dirUrl, st, creds, keepName) {
  if (!st.prefix) {
    console.error('[autobackup] 前缀为空，已跳过 WebDAV 淘汰（避免作用到目录根）');
    return 0;
  }
  const files = await webdav.listCollection(dirUrl, creds);
  const sorted = files.filter((f) => KEY_RE.test(f.name)).map((f) => f.name).sort();
  const extra = sorted.length - st.retain;
  if (extra <= 0) return 0;
  let removed = 0;
  for (const name of sorted.slice(0, extra)) {
    if (name === keepName) continue; // 别把刚传的删了
    try {
      await webdav.deleteFile(`${dirUrl}${encodeURIComponent(name)}`, creds);
      removed++;
    } catch { /* 单条删除失败不影响本次备份 */ }
  }
  return removed;
}

module.exports = { stamp, listOwn, pruneOld, webdavDirUrl, pruneWebdav };
