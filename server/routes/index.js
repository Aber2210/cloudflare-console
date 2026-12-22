// routes/index.js — 路由注册表（保护域模块按原 if 链顺序分发；公共端点在鉴权前单独处理）
'use strict';
const publicRoutes = require('./public');
const session = require('./session');
const twofactor = require('./twofactor');
const users = require('./users');
const accounts = require('./accounts');
const auditKv = require('./audit-kv');
const backupRoutes = require('./backup');
const ops = require('./ops');
const r2 = require('./r2');
const transform = require('./transform');
const proxy = require('./proxy');

const PROTECTED_ROUTES = [
  { handle: session.handle },
  { handle: twofactor.handle },
  { handle: users.handle },
  { handle: accounts.handle },
  { handle: auditKv.handle },
  { handle: backupRoutes.handle },
  { handle: ops.handle },
  { handle: r2.handle },
  { handle: transform.handle },
  { handle: proxy.handle },
];

module.exports = { publicRoutes, PROTECTED_ROUTES };
