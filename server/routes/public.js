// routes/public.js — 公开端点：健康/就绪、登录、R2 下载票据、匿名指标（鉴权前）
'use strict';
const clock = require('../clock');
const {
  APP_ENV, GLOBAL_MAX_FAILS, GLOBAL_WINDOW_MS, HINTS_ENABLED, LOCK_MS, MAX_FAILS, SESSION_TTL, USER_FAILS_MAX, USER_WINDOW_MS, attempts, clientIp, getAuth, globalFails, globalKeyOf, json, markRecoveriesAudited, metricsBody, probeSnapshot, readJsonBody, runProbe, safeEqual, userFails, wasRecoveriesAudited,
} = require('./http');
const {
  BUCKET_RE, checkTicket, streamR2Object, validObjectKey,
} = require('./r2-shared');
const store = require('../store');
const fs = require('node:fs');
const { burnPasswordCheck, randomId, signSession, verifyPasswordAsync } = require('../crypto');
const totp = require('../totp');
const { APP_VERSION } = require('../util');

async function handle(ctx) {
  const { req, res, url, p, method, auth } = ctx;

    // ===== 公开端点 =====
    //
    // 健康检查按语义拆成两个，混用会直接伤到部署：
    //   · /health  liveness —— 只回答「进程还能不能处理请求」。**绝不落盘**。
    //     曾经在这里 writeFileSync 一个探针文件来"验证数据目录可写"：在带实时扫描或慢盘的宿主机上
    //     单次要 2.5s（实测 p50 2271ms / p95 3807ms / max 4741ms），而 Docker HEALTHCHECK 的超时是 5s
    //     —— 容器会被周期性判成不健康；探针偶发失败（文件正被杀毒/索引进程占用）还会返回 503，
    //     等于用一个与进程存活毫无关系的原因触发重启。改成只读检查后是 0.04ms。
    //   · /ready   readiness —— 真正检查依赖（数据目录可写），供反向代理 / 编排决定"要不要接流量"。
    //     真实落盘探测由后台每 60s 跑一次，请求路径只读缓存（恒毫秒级）；?deep=1 才会同步测一次。
    if (p === '/health' && method === 'GET') {
      let writable = true;
      try {
        fs.accessSync(store.DATA_DIR, fs.constants.R_OK | fs.constants.W_OK);
      } catch { writable = false; }
      return json(res, 200, {
        ok: true,            // 进程健康与否只看这一项，与数据目录无关
        dataDir: writable,   // 如实报告，但不据此改状态码
        version: 2,
        uptimeSec: Math.round(process.uptime()),
        time: clock.iso(),
      });
    }

    // 公开配置：不含任何敏感信息，只告诉前端"要不要显示实现细节类提示"。
    // 放在鉴权之前是刻意的——登录页自己也要用到它。
    if (p === '/public-config' && method === 'GET') {
      return json(res, 200, { appEnv: APP_ENV, hints: HINTS_ENABLED });
    }

    if (p === '/ready' && method === 'GET') {
      let permOk = true;
      let permErr = null;
      try {
        fs.accessSync(store.DATA_DIR, fs.constants.R_OK | fs.constants.W_OK);
      } catch (e) {
        permOk = false;
        permErr = String(e.code || e.message);
      }
      // deep 探测鉴权：deep=1 会真实落盘（慢盘上是秒级写），不能让匿名请求按需驱动。
      // 只对已鉴权且 admin 生效；其余一律读缓存（后台每 60s 已经在测）。
      const wantsDeep = url.searchParams.get('deep') === '1';
      const deepAuth = wantsDeep ? getAuth(req) : null;
      const deep = !!(deepAuth && deepAuth.role === 'admin');
      // deep=1 强制同步测一次（排障用）；否则只读缓存——启动首测还没完成时才等它
      const curProbe = probeSnapshot();
      const probe = deep ? await runProbe() : (curProbe.at ? curProbe : await runProbe());
      const ok = permOk && probe.ok;
      return json(res, ok ? 200 : 503, {
        ok,
        dataDir: {
          access: permOk,
          writable: probe.ok,
          mode: deep ? 'probe' : 'cached',
          error: permErr || probe.error,
          checkedAt: new Date(probe.at || clock.now()).toISOString(),
        },
        uptimeSec: Math.round(process.uptime()),
        time: clock.iso(),
      });
    }

    if (p === '/login' && method === 'POST') {
      const body = await readJsonBody(req, 64 * 1024);
      const username = String(body.username || '');
      const password = String(body.password || '');
      const ip = clientIp(req);
      const key = `${ip}|${username.slice(0, 64)}`;

      // 全局兜底：防止分布式爆破。**它只决定"失败响应回什么"**——判定必须在口令校验
      // 之后（见下面的 g.fails 分支），否则正确口令也会被一起拒掉，等于谁都能用 40 次
      // 失败锁死全体用户的登录入口（全局失败按网段兜底）。
      const now = clock.now();
      const gkey = globalKeyOf(ip);
      let g = globalFails.get(gkey);
      if (!g || now - g.windowStart > GLOBAL_WINDOW_MS) {
        g = { fails: 0, windowStart: now };
        globalFails.set(gkey, g);
      }
      const rec = attempts.get(key) || { fails: 0, lockedUntil: 0, last: now };
      if (rec.lockedUntil > now) {
        return json(res, 429, { error: '失败次数过多，请稍后再试' }, {
          'Retry-After': String(Math.ceil((rec.lockedUntil - now) / 1000)),
        });
      }
      // R2-9：用户维度。只在本分支里"读 + 记"，**不参与**上面的早退判定——
      // 阈值超了也不拦正确口令（见 USER_FAILS_MAX 的注释）。
      const ukey = `u|${username.slice(0, 64)}`;
      let urec = userFails.get(ukey);
      if (!urec || now - urec.windowStart > USER_WINDOW_MS) {
        urec = { fails: 0, windowStart: now, last: now };
        userFails.set(ukey, urec);
      }

      const cfg = store.getConfig();
      const user = store.findUserByName(username);
      const active = !!user && !user.disabled;
      // 用户名不存在/被禁用时也执行等量 scrypt，消除时序侧信道
      const passOk = active
        ? await verifyPasswordAsync(password, user.passSalt, user.passHash, user.passN)
        : await burnPasswordCheck(password);

      if (active && passOk) {
        // 两步验证：口令正确但缺少验证码时不签发令牌（也不计失败，避免正常两步登录被自己锁住）；
        // 验证码错误/重放/恢复码无效与密码错误共用同一套失败计数与限流。
        if (user.totpSecretEnc) {
          const code = String(body.totpCode ?? body.code ?? '').trim();
          if (!code) {
            return json(res, 401, { error: '请输入两步验证码', totpRequired: true });
          }
          let secondOk = false;
          let stepUsed = null;
          const secret = store.getTotpSecret(user.id);
          if (secret) {
            const v = totp.verify(secret, code);
            // RFC 6238 防重放：同一时间步（或更早）的动态码不能再次使用
            if (v.ok && v.step > store.getTotpLastStep(user.id)) {
              secondOk = true;
              stepUsed = v.step;
            }
          }
          if (!secondOk) secondOk = store.consumeRecoveryCode(user.id, code);
          if (!secondOk) {
            rec.fails += 1;
            rec.last = now;
            if (rec.fails >= MAX_FAILS) { rec.lockedUntil = now + LOCK_MS; rec.fails = 0; }
            attempts.set(key, rec);
            g.fails += 1;
            urec.fails += 1;
            urec.last = now;
            store.audit({ action: 'login', ip, ok: false, user: user.username });
            if (urec.fails > USER_FAILS_MAX) {
              const wait = Math.max(1, Math.ceil((urec.windowStart + USER_WINDOW_MS - now) / 1000));
              return json(res, 429, {
                error: '该账号的登录失败次数过多，请稍后再试（换 IP 不会解除）',
              }, { 'Retry-After': String(wait) });
            }
            if (g.fails > GLOBAL_MAX_FAILS) {
              return json(res, 429, { error: '登录尝试过于频繁，请稍后再试' }, { 'Retry-After': '300' });
            }
            return json(res, 401, { error: '两步验证码不正确', totpRequired: true });
          }
          if (stepUsed != null) store.setTotpLastStep(user.id, stepUsed);
        }
        // U11：口令校验成功后，若账号保存的 passN 与当前 SCRYPT_N 不同，后台透明升级为新参数
        try { await store.upgradeUserPassIfNeeded(user.id, password); } catch { /* 升级失败不影响登录 */ }
        attempts.delete(key);
        userFails.delete(ukey); // R2-9：成功登录清掉用户维度
        g.fails = 0;
        const token = signSession(
          { u: user.username, sv: user.sessionVersion, jti: randomId() },
          cfg.jwtSecret, SESSION_TTL
        );
        store.touchLogin(user.id);
        store.audit({ action: 'login', ip, ok: true, user: user.username });
        // 启动时从 .bak 恢复过数据：登录成功就把这件事写进审计并回给前端，
        // 否则"少了一次写入"这件事只存在于容器日志里，而日志多半没人翻。
        const recoveries = store.getRecoveries();
        if (recoveries.length && !wasRecoveriesAudited()) {
          markRecoveriesAudited();
          store.audit({
            action: 'recovered-from-backup',
            ip,
            user: user.username,
            ok: true,
            files: recoveries.map((r) => r.file).join(','),
          });
        }
        return json(res, 200, {
          token,
          expiresIn: SESSION_TTL,
          user: user.username,
          role: user.role,
          totpEnabled: !!user.totpSecretEnc,
          writeAreas: store.sanitizeWriteAreas(user.scope && user.scope.writeAreas),
          mustChangePassword: !!user.mustChangePassword,
          version: APP_VERSION,
          recovered: recoveries.length > 0,
          // 恢复明细权限：恢复明细（内部文件名 + 时间戳）只对管理员可见，普通账号只知道"发生过一次恢复"。
          // 否则 viewer 也能看出数据卷曾被回滚/损坏、哪些文件、什么时候。
          ...(user.role === 'admin'
            ? { recoveries: recoveries.map((r) => ({ file: r.file, corrupt: r.corrupt, at: r.at })) }
            : {}),
        });
      }

      rec.fails += 1;
      rec.last = now;
      if (rec.fails >= MAX_FAILS) { rec.lockedUntil = now + LOCK_MS; rec.fails = 0; }
      attempts.set(key, rec);
      g.fails += 1;
      urec.fails += 1;
      urec.last = now;
      store.audit({ action: 'login', ip, ok: false, user: username.slice(0, 64) });
      // 到这一步 scrypt 已经跑完（时序与成功路径一致），只是不再把"用户名/口令哪个错"
      // 逐条告诉爆破脚本：超阈值时对**失败**回 429。正确口令在上面已经放行。
      //
      // R2-9：用户维度先判——换 XFF 也甩不掉它。第 21 次失败起 429
      //（前 20 次仍是普通 401，避免正常用户打错几次就被打断）。
      if (urec.fails > USER_FAILS_MAX) {
        const wait = Math.max(1, Math.ceil((urec.windowStart + USER_WINDOW_MS - now) / 1000));
        return json(res, 429, {
          error: '该账号的登录失败次数过多，请稍后再试（换 IP 不会解除）',
        }, { 'Retry-After': String(wait) });
      }
      if (g.fails > GLOBAL_MAX_FAILS) {
        return json(res, 429, { error: '登录尝试过于频繁，请稍后再试' }, { 'Retry-After': '300' });
      }
      return json(res, 401, { error: '用户名或密码错误' });
    }

    // ===== 公开端点：R2 对象下载（短时效票据，绑定到唯一对象） =====
    let tm = /^\/r2\/([\w-]+)\/object$/.exec(p);
    if (tm && method === 'GET') {
      const bucket = String(url.searchParams.get('bucket') || '');
      const key = String(url.searchParams.get('key') || '');
      const ticket = url.searchParams.get('ticket') || '';
      if (ticket && BUCKET_RE.test(bucket) && validObjectKey(key)
        && checkTicket(tm[1], bucket, key, ticket)) {
        try {
          return await streamR2Object(res, tm[1], bucket, key);
        } catch (e) {
          return json(res, e.status || 502, { error: e.message });
        }
      }
      // 票据缺失或失效时落到下面的鉴权路径（Bearer 会话可用）
    }

    // 抓取端点：设了 METRICS_TOKEN 时允许「带该 token 匿名抓取」（Prometheus 的 bearer_token_file），
    // 否则落到下面的鉴权路径、只允许管理员会话访问。
    // 指标本身只有聚合值（无域名/凭据名/用户列表），泄漏面可控，但仍不该默认公开。
    if (p === '/metrics' && method === 'GET') {
      const mtoken = process.env.METRICS_TOKEN || '';
      if (mtoken) {
        const h = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
        if (h && safeEqual(h[1], mtoken)) {
          return res.writeHead(200, {
            'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
            'Cache-Control': 'no-store',
          }).end(metricsBody());
        }
        // 认证头不匹配（可能带的是管理员会话令牌，或压根没带）：不在这里直接 401，
        // 落回下面的会话鉴权路径 —— 管理员会话仍可访问，匿名/错误凭据由 requireAuth 回 401。
      }
    }


  return false;
}

module.exports = { handle };
