// routes/users.js — 用户管理（仅管理员）：列表/新建/修改/删除
'use strict';
const {
  clientIp, json, readJsonBody,
} = require('./http');
const {
  sanitizeAccountIds, validatePassword,
} = require('./helpers');
const store = require('../store');

async function handle(ctx) {
  const { req, res, url, p, method, auth } = ctx;
  let m;

    // ===== 用户管理（仅管理员） =====
    if (p === '/users' || /^\/users\/[\w-]+(?:\/reset-2fa)?$/.test(p)) {
      if (auth.role !== 'admin') {
        return json(res, 403, { error: '只有管理员可以管理用户' });
      }
    }

    if (p === '/users' && method === 'GET') {
      return json(res, 200, { users: store.listUsers() });
    }

    if (p === '/users' && method === 'POST') {
      const body = await readJsonBody(req, 64 * 1024);
      const username = String(body.username || '').trim();
      if (!/^[A-Za-z0-9._-]{3,32}$/.test(username)) {
        return json(res, 400, { error: '用户名需为 3-32 位字母、数字、点、下划线或连字符' });
      }
      const password = String(body.password || '');
      const weak = validatePassword(password, username, null);
      if (weak) return json(res, 400, { error: weak });
      // 角色必须显式合法：旧实现把任何非 viewer/editor 的值（包括拼错的 'Admin'、null）静默当成 admin，
      // 一次笔误就创建出管理员账号。缺省仍按 admin 兼容既有调用方；显式给出非法值则 400。
      let role = 'admin';
      if (body.role !== undefined) {
        if (!['viewer', 'editor', 'admin'].includes(body.role)) {
          return json(res, 400, { error: '未知角色' });
        }
        role = body.role;
      }
      const accountIds = body.accountIds === undefined ? undefined : sanitizeAccountIds(body.accountIds);
      // 只带上客户端显式给出的字段，避免 `all:false` 之类的默认值把凭据范围清零
      const scopeArg = {};
      if (typeof body.all === 'boolean') scopeArg.all = body.all;
      if (body.zoneMode !== undefined) scopeArg.zoneMode = body.zoneMode === 'list' ? 'list' : 'all';
      if (Array.isArray(body.zoneIds)) scopeArg.zoneIds = body.zoneIds;
      if (Array.isArray(body.zonePatterns)) scopeArg.zonePatterns = body.zonePatterns;
      // 写区域：既接受 { scope: { writeAreas } }（界面用），也接受顶层 writeAreas（脚本用）。
      // 注意空数组是合法值（= 一个都不能写），不能用真值判断跳过它。
      if (body.scope && Array.isArray(body.scope.writeAreas)) scopeArg.writeAreas = body.scope.writeAreas;
      if (Array.isArray(body.writeAreas)) scopeArg.writeAreas = body.writeAreas;
      const scope = Object.keys(scopeArg).length ? scopeArg : undefined;
      let created;
      try {
        created = await store.addUser({ username, password, role, accountIds, scope });
      } catch (e) {
        return json(res, e.status || 500, { error: e.message });
      }
      store.audit({
        action: 'user-add', ip: clientIp(req), user: auth.user.username, target: username, role,
      });
      return json(res, 200, { user: created });
    }

    // ===== 管理员重置其他用户的两步验证（丢失验证器/恢复码时的唯一救援入口） =====
    m = /^\/users\/([\w-]+)\/reset-2fa$/.exec(p);
    if (m) {
      if (method !== 'DELETE') return json(res, 405, { error: '不支持的方法' }, { Allow: 'DELETE' });
      const target = store.findUserById(m[1]);
      if (!target) return json(res, 404, { error: '用户不存在' });
      if (!target.totpSecretEnc && !target.totpPendingEnc) {
        return json(res, 400, { error: '该用户未启用两步验证' });
      }
      store.resetTotp(target.id);
      // 非本人时轮换其会话版本（被重置者需重新登录；管理员重置自己不清掉当前会话）
      if (target.id !== auth.user.id) store.bumpUserSession(target.id);
      store.audit({
        action: 'user-reset-2fa', ip: clientIp(req), user: auth.user.username, target: target.username,
      });
      return json(res, 200, { ok: true });
    }

    m = /^\/users\/([\w-]+)$/.exec(p);
    if (m) {
      const id = m[1];
      if (method === 'PUT') {
        const body = await readJsonBody(req, 64 * 1024);
        // 角色写入口校验：非法角色必须显式 400。静默忽略会返回 200 + 旧的权限，调用方以为改成功了。
        if (body.role !== undefined && !['viewer', 'editor', 'admin'].includes(body.role)) {
          return json(res, 400, { error: '未知角色' });
        }
        if (id === auth.user.id && (body.role !== undefined || body.disabled !== undefined)) {
          return json(res, 400, { error: '不能修改自己的角色或禁用状态，请由其他管理员操作' });
        }
        try {
          if (body.password !== undefined) {
            const target = store.findUserById(id);
            if (!target) return json(res, 404, { error: '用户不存在' });
            const weak = validatePassword(String(body.password), target.username, null);
            if (weak) return json(res, 400, { error: weak });
            await store.setUserPassword(id, String(body.password));
            store.audit({
              action: 'user-reset-password', ip: clientIp(req),
              user: auth.user.username, target: target.username,
            });
          }
          if (body.role !== undefined || body.disabled !== undefined
            || body.accountIds !== undefined || body.all !== undefined
            || body.zoneMode !== undefined || body.zoneIds !== undefined
            || body.zonePatterns !== undefined || body.writeAreas !== undefined) {
            // 只在 role 合法时才写进 patch：写成 undefined 会把角色清空
            const patch = { disabled: body.disabled };
            if (['viewer', 'editor', 'admin'].includes(body.role)) patch.role = body.role;
            // 在当前 scope 上做增量修改：只发 zoneMode 不会把凭据范围悄悄放开为「全部」
            const current = store.findUserById(id);
            const scopePatch = { ...((current && current.scope) || {}) };
            if (body.all === true) {
              scopePatch.all = true;
              scopePatch.accountIds = [];
            } else if (body.accountIds !== undefined) {
              scopePatch.all = false;
              scopePatch.accountIds = sanitizeAccountIds(body.accountIds);
            } else if (body.all === false) {
              // 单独发 {all:false} 就是「收回全部凭据范围」（fail-closed）；旧实现静默忽略还回 200
              scopePatch.all = false;
              scopePatch.accountIds = [];
            }
            if (body.zoneMode !== undefined) {
              scopePatch.zoneMode = body.zoneMode === 'list' ? 'list' : 'all';
            }
            if (body.zoneIds !== undefined) {
              scopePatch.zoneIds = Array.isArray(body.zoneIds) ? body.zoneIds : [];
            }
            if (body.zonePatterns !== undefined) {
              scopePatch.zonePatterns = Array.isArray(body.zonePatterns) ? body.zonePatterns : [];
            }
            if (body.writeAreas !== undefined) {
              // 只保留已知区域；传空数组表示「一个都不能写」，不是「全部」
              scopePatch.writeAreas = store.sanitizeWriteAreas(body.writeAreas);
            }
            patch.scope = scopePatch;
            const u = store.updateUser(id, patch);
            if (!u) return json(res, 404, { error: '用户不存在' });
            // 授权变了，域名名字缓存不必清（它只缓存 id→域名，不含权限），但旧会话要立刻按新范围生效：
            // scope 每次请求都从 store 读取，因此这里无需额外动作。
            store.audit({
              action: 'user-update', ip: clientIp(req),
              user: auth.user.username, target: u.username,
              role: u.role, disabled: u.disabled,
              scopeAll: u.scope.all, scopeCount: u.scope.accountIds.length,
              zoneMode: u.scope.zoneMode, zoneCount: u.scope.zoneIds.length,
              zonePatternCount: u.scope.zonePatterns.length,
            });
          }
        } catch (e) {
          return json(res, e.status || 500, { error: e.message });
        }
        const fresh = store.listUsers().find((u) => u.id === id);
        return json(res, 200, { user: fresh });
      }
      if (method === 'DELETE') {
        if (id === auth.user.id) return json(res, 400, { error: '不能删除自己的账号' });
        try {
          const ok = store.removeUser(id);
          if (!ok) return json(res, 404, { error: '用户不存在' });
        } catch (e) {
          return json(res, e.status || 500, { error: e.message });
        }
        store.audit({ action: 'user-delete', ip: clientIp(req), user: auth.user.username, target: id });
        return json(res, 200, { ok: true });
      }
      return json(res, 405, { error: '不支持的方法' }, { Allow: 'PUT, DELETE' });
    }

  return false;
}

module.exports = { handle };
