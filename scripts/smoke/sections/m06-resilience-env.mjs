// scripts/smoke/sections/m06-resilience-env.mjs — 损坏拒启、环境变量健壮性、存活/就绪、口令外部注入、自动恢复、APP_ENV/提示开关
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { S } from '../harness.mjs';

export async function run() {
  const {
    BASE, DATA, ENV, ROOT, PORT, STUB_PORT, S3_PORT, WEBHOOK_PORT, ACCOUNT_ID, PNG,
    check, startServer, waitReady, settlePassword,
    stub, s3Stub, hookServer, seen, s3Seen, s3Store, mpuStore, hookSeen, extraServers,
    require, DNSTools, s3mod, cryptoMod, server,
    R2A, Z1, ZID, accId, actions, addBody, audit, authH, before, bin, certEval, certRule, content, created, exText, health, hook, hookUrl, list, me, missing, mkRule, pkg, rs, storeMod, zones,
  } = S;

  console.log('\n== 21. 数据文件损坏时拒绝启动（不覆盖数据） ==');
  server.kill();
  await new Promise((r) => setTimeout(r, 400));
  const badData = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-console-corrupt-'));
  fs.writeFileSync(path.join(badData, 'config.json'), '{ broken json');
  const badEnv = { ...ENV, PORT: String(PORT + 5), DATA_DIR: badData };
  const badServer = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    env: badEnv, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exitCode = await new Promise((resolve) => {
    const t = setTimeout(() => { badServer.kill(); resolve('timeout'); }, 8000);
    badServer.on('exit', (c) => { clearTimeout(t); resolve(c); });
  });
  check('配置损坏时进程以非零码退出', exitCode !== 0 && exitCode !== 'timeout', `exit=${exitCode}`);
  check('损坏文件已备份为 .corrupt-*',
    fs.readdirSync(badData).some((f) => f.includes('.corrupt-')));
  check('原配置未被默认值覆盖', fs.readFileSync(path.join(badData, 'config.json'), 'utf8') === '{ broken json');


  console.log('\n== 22. 环境变量解析的健壮性（写错不能让护栏静默失效） ==');
  {
    // CF_MAX_BYTES 曾经是裸 Number(...)：写成 "32MB" 得到 NaN，而 `size > NaN` 恒为 false
    // —— 上游响应体上限会**静默失效**。cf.js 在模块加载时读 env，所以清缓存后换值重载来验证钳制。
    const loadCf = (val) => {
      const p = require.resolve('../server/cf.js');
      delete require.cache[p];
      if (val === undefined) delete process.env.CF_MAX_BYTES;
      else process.env.CF_MAX_BYTES = val;
      const mod = require(p);
      delete require.cache[p];
      delete process.env.CF_MAX_BYTES;
      return mod.MAX_BYTES;
    };
    const MB = 1024 * 1024;
    const def = loadCf(undefined);
    check('CF_MAX_BYTES 未设置时取 32MB', def === 32 * MB, String(def));
    const junky = loadCf('32MB');
    check('CF_MAX_BYTES 写成 32MB 不会退化成 NaN', Number.isFinite(junky) && junky === 32 * MB, String(junky));
    const tiny = loadCf('1024');
    check('CF_MAX_BYTES 过小时抬到 1MB 下限', tiny === 1 * MB, String(tiny));
    const ok8 = loadCf(String(8 * MB));
    check('CF_MAX_BYTES 正常值生效', ok8 === 8 * MB, String(ok8));
    const huge = loadCf(String(4 * 1024 * MB));
    check('CF_MAX_BYTES 超过 1GB 时截断', huge === 1024 * MB, String(huge));
  }


  console.log('\n== 23. 数据目录故障时的存活 / 就绪语义 ==');
  {
    const deadData = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-console-deaddir-'));
    const dp = PORT + 8;
    const s = startServer({ PORT: String(dp), DATA_DIR: deadData });
    extraServers.push(s);
    const dbase = `http://127.0.0.1:${dp}`;
    let up = false;
    for (let i = 0; i < 60; i++) {
      try { if ((await fetch(`${dbase}/api/health`)).ok) { up = true; break; } } catch { /* not ready */ }
      await new Promise((r) => setTimeout(r, 250));
    }
    check('演练实例就绪', up);
    fs.rmSync(deadData, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); // 模拟卷丢失/挂载消失
    check('演练前数据目录确实不存在了', !fs.existsSync(deadData));

    const h = await fetch(`${dbase}/api/health`);
    const hb = await h.json();
    check('数据目录消失时 liveness 仍为 200（不该触发重启）',
      h.status === 200 && hb.ok === true, String(h.status));
    check('liveness 如实报告数据目录不可用', hb.dataDir === false, JSON.stringify(hb));

    const r = await fetch(`${dbase}/api/ready`);
    const rb = await r.json();
    check('数据目录消失时 readiness 返回 503（该摘流量）', r.status === 503, String(r.status));
    check('readiness 说明了原因', rb.ok === false && !!rb.dataDir && rb.dataDir.access === false,
      JSON.stringify(rb.dataDir));
    s.kill();
  }


  console.log('\n== 24. 自动备份口令的外部注入（让整卷泄露也解不开远端备份） ==');
  {
    const AB_S3 = `http://127.0.0.1:${S3_PORT}`;
    const S3_CFG = {
      endpoint: AB_S3, region: 'auto', bucket: 'backup-bucket',
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secret: 'wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY',
    };
    let portSeq = PORT + 9;

    // 起一个只做本次实验的实例，返回 { base, dir, H, kill }
    const mkInst = async (extra, tag) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `cf-abpass-${tag}-`));
      const port = portSeq++;
      const s = startServer({ ...extra, PORT: String(port), DATA_DIR: dir });
      extraServers.push(s);
      const base = `http://127.0.0.1:${port}`;
      let up = false;
      for (let i = 0; i < 300; i++) {
        try { if ((await fetch(`${base}/api/health`)).ok) { up = true; break; } } catch { /* not ready */ }
        await new Promise((r) => setTimeout(r, 200));
      }
      if (!up) throw new Error(`实例未就绪：${tag}`);
      // 全新数据目录 → 用 ENV 里的初始管理员口令
      const lg = await (await fetch(`${base}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'tester', password: 'str0ng-pass-9' }),
      })).json();
      return {
        base, dir,
        H: { 'Content-Type': 'application/json', Authorization: `Bearer ${lg.token}` },
      };
    };

    // ---------- A. 环境变量注入 ----------
    const PASS_A = 'env-injected-pass-1';
    const A = await mkInst({ AUTOBACKUP_PASSPHRASE: PASS_A }, 'env');

    const a0 = await (await fetch(`${A.base}/api/autobackup`, { headers: A.H })).json();
    check('注入口令后源标记为 env', a0.passphraseSource === 'env', String(a0.passphraseSource));
    check('注入口令后界面标记为不可改', a0.passphraseManaged === true);
    check('注入口令后 hasPassphrase 为真', a0.hasPassphrase === true);
    check('未配 S3 时仍未就绪（口令不是唯一条件）', a0.ready === false && a0.missing.length === 3,
      JSON.stringify(a0.missing));

    const aPut = await fetch(`${A.base}/api/autobackup`, {
      method: 'PUT', headers: A.H,
      body: JSON.stringify({ prefix: 'env-a', retain: 3, intervalHours: 6, s3: S3_CFG }),
    });
    const aCfg = await aPut.json();
    check('配好 S3 后不需要在界面设口令就 ready', aPut.status === 200 && aCfg.ready === true,
      JSON.stringify(aCfg.missing));

    const aTryPass = await fetch(`${A.base}/api/autobackup`, {
      method: 'PUT', headers: A.H,
      body: JSON.stringify({ passphrase: 'another-pass-123' }),
    });
    const aTryBody = await aTryPass.json();
    check('注入模式下不允许从界面改口令', aTryPass.status === 400 && /环境变量/.test(aTryBody.error || ''),
      JSON.stringify(aTryBody));

    const aRun = await fetch(`${A.base}/api/autobackup/run`, { method: 'POST', headers: A.H });
    const aRunBody = await aRun.json();
    check('注入模式下能直接跑一次备份', aRun.status === 200 && aRunBody.ok === true,
      JSON.stringify(aRunBody).slice(0, 140));

    {
      const obj = s3Store.get(aRunBody.key);
      check('对象已上传', !!obj && obj.length > 0);
      const pkg = JSON.parse(obj.toString('utf8'));
      const plain = cryptoMod.unwrapWithPassphrase(pkg, PASS_A, 'cf-console-backup:v1');
      check('包是用注入的口令加密的', plain.includes('"encKey"'));
      let wrongOk = true;
      try { cryptoMod.unwrapWithPassphrase(pkg, 'not-the-injected-pass', 'cf-console-backup:v1'); } catch { wrongOk = false; }
      check('换个口令解不开这个包（确认用的确实是注入值）', wrongOk === false);

      // 关键性质：数据卷里没有任何能解开远端备份的东西
      const st = JSON.parse(fs.readFileSync(path.join(A.dir, 'autobackup.json'), 'utf8'));
      check('数据卷里没有注入口令的明文', !fs.readFileSync(path.join(A.dir, 'autobackup.json'), 'utf8').includes(PASS_A));
      check('数据卷里也没有口令密文（passphrase 为空）', st.passphrase === null, String(st.passphrase));
    }

    // ---------- B. 文件注入 ----------
    const PASS_B = 'file-injected-pass-2';
    const passFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cf-abpass-file-')), 'pass.txt');
    fs.writeFileSync(passFile, `${PASS_B}\n`, { mode: 0o600 }); // 末尾换行应被 trim 掉
    const B = await mkInst({ AUTOBACKUP_PASSPHRASE_FILE: passFile }, 'file');
    const b0 = await (await fetch(`${B.base}/api/autobackup`, { headers: B.H })).json();
    check('文件注入时源标记为 file', b0.passphraseSource === 'file', String(b0.passphraseSource));
    await fetch(`${B.base}/api/autobackup`, {
      method: 'PUT', headers: B.H,
      body: JSON.stringify({ prefix: 'file-b', retain: 2, intervalHours: 6, s3: S3_CFG }),
    });
    const bRun = await fetch(`${B.base}/api/autobackup/run`, { method: 'POST', headers: B.H });
    const bRunBody = await bRun.json();
    check('文件注入也能备份成功', bRun.status === 200 && bRunBody.ok === true,
      JSON.stringify(bRunBody).slice(0, 140));
    {
      const pkg = JSON.parse(s3Store.get(bRunBody.key).toString('utf8'));
      let okTrim = true;
      try { cryptoMod.unwrapWithPassphrase(pkg, PASS_B, 'cf-console-backup:v1'); } catch { okTrim = false; }
      check('文件末尾的换行被去掉（口令可用）', okTrim === true);
    }

    // ---------- C. 口令文件指向不存在的路径 ----------
    const C = await mkInst({ AUTOBACKUP_PASSPHRASE_FILE: path.join(os.tmpdir(), 'no-such-pass-file-xyz') }, 'missing');
    const c0 = await (await fetch(`${C.base}/api/autobackup`, { headers: C.H })).json();
    check('口令文件读不到时给出明确错误', !!c0.passphraseError && /读取口令文件失败/.test(c0.passphraseError),
      String(c0.passphraseError));
    check('口令不可用时不算 ready', c0.ready === false);
    check('缺项里点明是备份口令', (c0.missing || []).some((m) => m.startsWith('备份口令')),
      JSON.stringify(c0.missing));
    const cRun = await fetch(`${C.base}/api/autobackup/run`, { method: 'POST', headers: C.H });
    const cRunBody = await cRun.json();
    check('口令不可用时备份返回 400 并说明原因',
      cRun.status === 400 && /读取口令文件失败/.test(cRunBody.error || ''), JSON.stringify(cRunBody).slice(0, 140));
    check('口令出问题不影响主服务', (await fetch(`${C.base}/api/health`)).ok);

    // ---------- D. 注入的口令不合格 ----------
    const D = await mkInst({ AUTOBACKUP_PASSPHRASE: '1234567890' }, 'weak'); // 纯数字
    const d0 = await (await fetch(`${D.base}/api/autobackup`, { headers: D.H })).json();
    check('注入口令不合格时明确报错（不静默当没配）',
      !!d0.passphraseError && /不合格/.test(d0.passphraseError), String(d0.passphraseError));
    check('注入口令不合格时仍不阻塞主服务', (await fetch(`${D.base}/api/health`)).ok);
  }


  console.log('\n== 25. 数据文件损坏但留有上一版：自动恢复，而不是重启循环 ==');
  {
    // 场景：磁盘满 / 被 SIGKILL / 宿主快照回滚导致 config.json 半截。
    // 此前的行为是"拒绝启动"，症状是容器反复重启（CrashLoopBackOff）——重启修不好损坏的文件，
    // 只能等人登机器手改。每次写入前都会留一份 .bak，让它真的能救一次才对得起这份备份。
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-recover-'));
    const cfg = path.join(dir, 'config.json');
    const bak = `${cfg}.bak`;
    const portSeq = PORT + 30;

    // 起一个实例并把它念出来的话都收集起来（要断言"恢复必须喊出来"）
    const boot = (port) => {
      const proc = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
        env: { ...ENV, PORT: String(port), DATA_DIR: dir }, stdio: ['ignore', 'pipe', 'pipe'],
      });
      const out = { text: '' };
      proc.stdout.on('data', (d) => { out.text += d; });
      proc.stderr.on('data', (d) => { out.text += d; });
      return { proc, out };
    };
    const waitBase = async (base) => {
      for (let i = 0; i < 300; i++) {
        try { if ((await fetch(`${base}/api/health`)).ok) return true; } catch { /* not ready */ }
        await new Promise((r) => setTimeout(r, 200));
      }
      return false;
    };
    const waitExit = (proc, ms = 10000) => new Promise((res) => {
      const t = setTimeout(() => res('timeout'), ms);
      proc.once('exit', (c) => { clearTimeout(t); res(c); });
    });
    const stop = async (proc) => { try { proc.kill('SIGTERM'); } catch { /* 已退出 */ } await waitExit(proc, 6000); };

    // A) 先正常跑一次，得到一份合法的 config.json
    const baseA = `http://127.0.0.1:${portSeq}`;
    const A = boot(portSeq);
    const upA = await waitBase(baseA);
    check('恢复用例：基准实例就绪', upA, A.out.text.slice(0, 120));
    await stop(A.proc);

    // B) 造出「上一版可读、主文件是半截」的局面
    fs.copyFileSync(cfg, bak);
    fs.writeFileSync(cfg, '{"version":2,"adminUser":"tester","passSalt":"');
    const brokenSize = fs.statSync(cfg).size;

    // C) 再启动：应该恢复并继续服务
    const baseC = `http://127.0.0.1:${portSeq + 1}`;
    const C = boot(portSeq + 1);
    const upC = await waitBase(baseC);
    check('主文件损坏但 .bak 可用时仍能启动（不再重启循环）', upC, C.out.text.slice(0, 200));
    if (upC) {
      const lg = await fetch(`${baseC}/api/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'tester', password: 'str0ng-pass-9' }),
      });
      const lb = await lg.json();
      check('恢复后原管理员口令仍可登录（用的是上一版的密钥，没有重建配置）',
        lg.status === 200 && !!lb.token, `${lg.status} ${JSON.stringify(lb).slice(0, 100)}`);
      check('登录响应里带回恢复信息（界面才能提示）',
        Array.isArray(lb.recoveries) && lb.recoveries.length === 1 && lb.recoveries[0].file === 'config.json',
        JSON.stringify(lb.recoveries));
      let parsed = false;
      try { JSON.parse(fs.readFileSync(cfg, 'utf8')); parsed = true; } catch { /* 仍是坏的 */ }
      check('主文件已被重建为可解析的 JSON（下次启动不必再恢复）', parsed);
      check('损坏副本留在数据卷里（.corrupt-*）',
        fs.readdirSync(dir).some((f) => f.includes('.corrupt-')));
      check('启动日志明确喊出「已从 .bak 恢复」', /已从 config\.json\.bak 恢复/.test(C.out.text),
        C.out.text.split('\n').filter((l) => l.includes('store')).join(' | ').slice(0, 200));
      const au = await (await fetch(`${baseC}/api/audit?action=recovered-from-backup`, {
        headers: { Authorization: `Bearer ${lb.token}` },
      })).json();
      check('审计里留下一条「数据文件损坏恢复」', au.matched >= 1, JSON.stringify(au.matched));
      await stop(C.proc);
    } else {
      await stop(C.proc);
    }

    // D) 连 .bak 也没了 —— 必须 fail-fast，并且错误信息要能照着做
    fs.rmSync(bak, { force: true });
    fs.writeFileSync(cfg, '{"version":2,');
    const D = boot(portSeq + 2);
    const code = await waitExit(D.proc, 12000);
    check('没有可用 .bak 时仍拒绝启动（fail-fast，不静默重建）',
      code !== 0 && code !== 'timeout', `exit=${code}`);
    check('错误信息给出可照做的恢复步骤（而不是只说"请修复"）',
      /已损坏/.test(D.out.text) && /恢复办法/.test(D.out.text) && /pre-restore-\*/.test(D.out.text)
      && /没有 config\.json\.bak 可回退/.test(D.out.text),
      D.out.text.split('\n').slice(-8).join(' | ').slice(0, 260));
    check('没有 .bak 时不会让人去复制一个不存在的文件',
      !/把 config\.json\.bak 复制成/.test(D.out.text));
    check('拒绝启动时原损坏文件不被覆盖',
      fs.readFileSync(cfg, 'utf8') === '{"version":2,', `${brokenSize} bytes 的半截文件仍在`);
  }


  console.log('\n== 26. 运行环境与界面提示语开关（APP_ENV / DEV_HINTS） ==');
  {
    // 同一份代码要能在自建联调时把话说明白，也要能在生产里不把容器命令、内部路径、
    // 环境变量名暴露给使用者。开关语义集中在这里验证，清单见 docs/HINTS.md。
    const probe = async (env, tag) => {
      const port = PORT + 70 + probeSeq++;
      const s = startServer({ ...env, PORT: String(port), DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), `cf-env-${tag}-`)) });
      extraServers.push(s);
      const base = `http://127.0.0.1:${port}`;
      for (let i = 0; i < 300; i++) {
        try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not ready */ }
        await new Promise((r) => setTimeout(r, 200));
      }
      const res = await fetch(`${base}/api/public-config`); // 故意不带 token
      return { status: res.status, body: await res.json() };
    };
    let probeSeq = 0;
    const baseEnv = { APP_ENV: '', DEV_HINTS: '' };

    const a = await probe({ ...baseEnv }, 'default');
    check('未设置 APP_ENV 时按生产处理（默认不显示实现细节提示）',
      a.status === 200 && a.body.hints === false && a.body.appEnv === 'production',
      JSON.stringify(a.body));
    check('公开配置不需要鉴权（登录页自己要用）', a.status === 200);
    check('公开配置只回环境与开关，不含任何敏感字段',
      JSON.stringify(Object.keys(a.body).sort()) === '["appEnv","hints"]', JSON.stringify(Object.keys(a.body)));

    const b = await probe({ ...baseEnv, APP_ENV: 'preview' }, 'preview');
    check('APP_ENV=preview 时显示提示', b.body.hints === true && b.body.appEnv === 'preview', JSON.stringify(b.body));

    const c = await probe({ ...baseEnv, APP_ENV: 'local' }, 'local');
    check('APP_ENV=local 时显示提示', c.body.hints === true, JSON.stringify(c.body));

    const d = await probe({ ...baseEnv, APP_ENV: 'production', DEV_HINTS: 'on' }, 'override-on');
    check('DEV_HINTS=on 能覆盖 production（临时排障）', d.body.hints === true, JSON.stringify(d.body));

    const e = await probe({ ...baseEnv, APP_ENV: 'preview', DEV_HINTS: 'off' }, 'override-off');
    check('DEV_HINTS=off 能覆盖 preview（强制隐藏）', e.body.hints === false, JSON.stringify(e.body));

    // 认不出的取值必须回落到 APP_ENV，而不是被当成 off —— 否则 preview 里一个手滑的拼写
    // 就能把提示全关掉，且没有任何提示告诉你为什么
    const f = await probe({ ...baseEnv, APP_ENV: 'preview', DEV_HINTS: '不太像开关的值' }, 'garbage');
    check('DEV_HINTS 取值非法时回落到 APP_ENV（不静默当成 off）', f.body.hints === true, JSON.stringify(f.body));
  }

  Object.assign(S, { exitCode });
}
