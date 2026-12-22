// routes/backup.js — 备份导出/检查/恢复与定时自动备份（仅管理员）
'use strict';
const clock = require('../clock');
const {
  clientIp, json, readJsonBody,
} = require('./http');
const store = require('../store');
const backup = require('../backup');
const autobackup = require('../autobackup');

async function handle(ctx) {
  const { req, res, url, p, method, auth } = ctx;

    // ===== 备份与恢复（仅管理员：备份包里是全部凭据的密文 + 加密主密钥） =====
    if (p === '/backup/export' && method === 'POST') {
      if (auth.role !== 'admin') {
        return json(res, 403, { error: '只有管理员可以导出备份' });
      }
      const body = await readJsonBody(req, 64 * 1024);
      let pkg;
      try { pkg = await backup.exportPackage(body.passphrase); }
      catch (e) { return json(res, e.status || 400, { error: e.message }); }
      const text = JSON.stringify(pkg, null, 2);
      const stamp = clock.iso().slice(0, 16).replace(/[:T]/g, '');
      store.audit({
        action: 'backup-export', ip: clientIp(req), user: auth.user.username,
        users: pkg.counts.users, accounts: pkg.counts.accounts, alerts: pkg.counts.alerts,
      });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="cf-console-backup-${stamp}.cfbackup"`,
        'Content-Length': Buffer.byteLength(text),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      return res.end(text);
    }

    if (p === '/backup/inspect' && method === 'POST') {
      if (auth.role !== 'admin') {
        return json(res, 403, { error: '只有管理员可以检查备份包' });
      }
      const body = await readJsonBody(req, backup.MAX_PACKAGE_BYTES);
      try {
        return json(res, 200, await backup.inspectPackage(body.package, body.passphrase));
      } catch (e) {
        return json(res, e.status || 400, { error: e.message });
      }
    }

    if (p === '/backup/restore' && method === 'POST') {
      if (auth.role !== 'admin') {
        return json(res, 403, { error: '只有管理员可以从备份恢复' });
      }
      const body = await readJsonBody(req, backup.MAX_PACKAGE_BYTES);
      let result;
      try {
        result = await backup.restorePackage(body.package, body.passphrase);
      } catch (e) {
        store.audit({
          action: 'backup-restore-failed', ip: clientIp(req), user: auth.user.username,
          error: String(e.message || '').slice(0, 200),
        });
        return json(res, e.status || 500, { error: e.message });
      }
      store.audit({
        action: 'backup-restore', ip: clientIp(req), user: auth.user.username,
        users: result.counts.users, accounts: result.counts.accounts,
        alerts: result.counts.alerts, from: result.from.createdAt,
        rotated: result.rotatedSessions,
      });
      return json(res, 200, result);
    }

    // ===== 定时自动备份（S3 兼容存储）=====
    if (p === '/autobackup' && (method === 'GET' || method === 'PUT')) {
      if (auth.role !== 'admin') {
        return json(res, 403, { error: '只有管理员可以管理自动备份' });
      }
      if (method === 'GET') return json(res, 200, autobackup.publicState());
      const body = await readJsonBody(req, 64 * 1024);
      let out;
      try { out = autobackup.updateConfig(body); }
      catch (e) { return json(res, e.status || 400, { error: e.message }); }
      store.audit({
        action: 'autobackup-config', ip: clientIp(req), user: auth.user.username,
        enabled: out.enabled, intervalHours: out.intervalHours, retain: out.retain,
      });
      return json(res, 200, out);
    }

    if (p === '/autobackup/test' && method === 'POST') {
      if (auth.role !== 'admin') {
        return json(res, 403, { error: '只有管理员可以测试自动备份' });
      }
      try {
        return json(res, 200, await autobackup.testConnection());
      } catch (e) {
        return json(res, e.status || 502, { error: e.message });
      }
    }

    if (p === '/autobackup/run' && method === 'POST') {
      if (auth.role !== 'admin') {
        return json(res, 403, { error: '只有管理员可以触发自动备份' });
      }
      try {
        const r = await autobackup.runOnce({
          trigger: 'manual', user: auth.user.username, ip: clientIp(req),
        });
        return json(res, 200, r);
      } catch (e) {
        return json(res, e.status || 502, { error: e.message, lastRun: e.lastRun || null });
      }
    }

  return false;
}

module.exports = { handle };
