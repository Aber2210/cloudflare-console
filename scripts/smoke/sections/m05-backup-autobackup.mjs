// scripts/smoke/sections/m05-backup-autobackup.mjs — 加密备份/检查/恢复、定时自动备份到 S3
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
    R2A, Z1, ZID, accId, actions, addBody, audit, authH, bin, certEval, certRule, content, created, health, hook, hookUrl, list, me, missing, mkRule, storeMod, zones,
  } = S;

  console.log('\n== 19. 备份与恢复（加密包 / 检查 / 覆盖恢复） ==');
  const BK_PASS = 'backup-pass-9876';
  // 前面「改密」段落已把管理员口令换成 N3w-strong-pass：先确认一次，
  // 否则下面"恢复后能否登录"失败时会分不清是口令对不上还是恢复坏了。
  const BK_ADMIN_PASS = 'N3w-strong-pass';
  const preLogin = await (await fetch(`${BASE}/api/login`, {
    method: 'POST', body: JSON.stringify({ username: 'tester', password: BK_ADMIN_PASS }),
  })).json();
  check('恢复前管理员口令可用', typeof preLogin.token === 'string', JSON.stringify(preLogin));
  const mkAccB = await (await fetch(`${BASE}/api/accounts`, {
    method: 'POST', headers: authH,
    body: JSON.stringify({ name: '备份验证凭据', token: 'restore-proof-token-42' }),
  })).json();
  const accBId = mkAccB.account?.id;
  check('准备备份用凭据', !!accBId);

  const mkViewB = await (await fetch(`${BASE}/api/users`, {
    method: 'POST', headers: authH,
    body: JSON.stringify({ username: 'bkviewer', password: 'Bk-viewer-pass-7', role: 'viewer', all: true }),
  })).json();
  check('准备备份用只读用户', mkViewB.user?.role === 'viewer');
  await settlePassword(BASE, authH, 'bkviewer', 'Bk-viewer-pass-7');

  const bkCounts = async () => {
    const u = await (await fetch(`${BASE}/api/users`, { headers: authH })).json();
    const a = await (await fetch(`${BASE}/api/accounts`, { headers: authH })).json();
    return { users: u.users.length, accounts: a.accounts.length };
  };
  const before = await bkCounts();

  const exportWith = (pass, headers = authH) => fetch(`${BASE}/api/backup/export`, {
    method: 'POST', headers, body: JSON.stringify({ passphrase: pass }),
  });
  check('备份口令过短被拒', (await exportWith('short')).status === 400);
  check('备份口令不能是纯数字', (await exportWith('1234567890123')).status === 400);

  const vB = await (await fetch(`${BASE}/api/login`, {
    method: 'POST', body: JSON.stringify({ username: 'bkviewer', password: 'Bk-viewer-pass-7' }),
  })).json();
  check('只读账号不能导出备份', (await exportWith(BK_PASS, {
    'Content-Type': 'application/json', Authorization: `Bearer ${vB.token}`,
  })).status === 403);

  const exRes = await exportWith(BK_PASS);
  const exText = await exRes.text();
  const pkg = JSON.parse(exText);
  check('导出返回下载文件名',
    /attachment; filename="cf-console-backup-/.test(exRes.headers.get('content-disposition') || ''));
  check('备份包带 format 标识与加密信封',
    pkg.format === 'cf-console-backup' && !!pkg.kdf?.salt && !!pkg.iv && !!pkg.tag && !!pkg.data);
  check('备份包内不含明文 Token', !exText.includes('restore-proof-token-42'));
  {
    // 解出明文再验一次：外层 JSON 可能"看起来"没有，但真正的风险在 payload 里
    const plain = cryptoMod.unwrapWithPassphrase(pkg, BK_PASS, 'cf-console-backup:v1');
    check('备份包明文里也没有明文 Token', !plain.includes('restore-proof-token-42'));
    check('备份包不带 jwtSecret（恢复时轮换）', !plain.includes('jwtSecret'));
    check('备份包带上 encKey（否则 Token 无法解密）', plain.includes('"encKey"'));
  }
  check('备份内统计与实例一致',
    pkg.counts.users === before.users && pkg.counts.accounts === before.accounts,
    JSON.stringify(pkg.counts) + ' vs ' + JSON.stringify(before));

  // N2（WP4c）：导出端与导入端同一 8MB 口径——不会产出"能导出却无法再导入"的包
  {
    const storeRef = require('../server/store.js');
    const backupMod = require('../server/backup.js');
    const realDump = storeRef.dumpState;
    const probe = async (padBytes) => {
      storeRef.dumpState = () => ({
        config: { version: 2, encKey: 'e'.repeat(64) },
        users: [], accounts: [], alerts: [], pad: 'x'.repeat(padBytes),
      });
      try { await backupMod.exportPackage(BK_PASS); return ''; }
      catch (e) { return e.message; }
      finally { storeRef.dumpState = realDump; }
    };
    const msgPlain = await probe(9 * 1024 * 1024);
    check('导出端拒绝明文超 8MB 的包（与导入同口径）', /上限/.test(msgPlain), msgPlain);
    const msgEnvelope = await probe(6 * 1024 * 1024);
    check('导出端拒绝加密信封超出可再导入上限的包', /上限/.test(msgEnvelope), msgEnvelope);
    check('导出上限探测后 store.dumpState 已还原', storeRef.dumpState === realDump);
  }

  const insp = async (p, pass) => {
    const r = await fetch(`${BASE}/api/backup/inspect`, {
      method: 'POST', headers: authH, body: JSON.stringify({ package: p, passphrase: pass }),
    });
    return { status: r.status, body: await r.json() };
  };
  const ins1 = await insp(pkg, BK_PASS);
  check('检查备份包返回规模对照',
    ins1.status === 200 && ins1.body.counts.accounts === before.accounts && ins1.body.current.users === before.users);
  check('错误口令无法检查备份包', (await insp(pkg, 'wrong-pass-9876')).status === 400);

  const pkgTampered = JSON.parse(JSON.stringify(pkg));
  const tamperedBytes = Buffer.from(pkgTampered.data, 'base64');
  tamperedBytes[0] ^= 0xff;
  pkgTampered.data = tamperedBytes.toString('base64');
  check('密文被改动一个字节即被拒', (await insp(pkgTampered, BK_PASS)).status === 400);
  check('非本应用格式被拒', (await insp({ format: 'other', v: 1 }, BK_PASS)).status === 400);

  // 自造一个"没有启用管理员"的合法加密包：校验必须在写盘之前拦住它
  {
    const payload = {
      format: 'cf-console-backup',
      v: 1,
      createdAt: new Date().toISOString(),
      state: {
        config: { version: 2, encKey: 'x'.repeat(64) },
        users: [{ id: 'only1', username: 'onlyviewer', role: 'viewer', passSalt: 's', passHash: 'h' }],
        accounts: [],
        alerts: [],
      },
    };
    const plain = JSON.stringify(payload);
    const wrapped = cryptoMod.wrapWithPassphrase(plain, BK_PASS, 'cf-console-backup:v1');
    const fake = {
      format: 'cf-console-backup', v: 1,
      checksum: crypto.createHash('sha256').update(plain, 'utf8').digest('hex'),
      ...wrapped,
    };
    const r = await fetch(`${BASE}/api/backup/restore`, {
      method: 'POST', headers: authH, body: JSON.stringify({ package: fake, passphrase: BK_PASS }),
    });
    const j = await r.json();
    check('没有启用管理员的包被拒', r.status === 400 && /管理员/.test(j.error || ''), JSON.stringify(j));
    check('被拒的包没有写盘', (await bkCounts()).users === before.users);
  }

  // 制造"丢失"：删掉刚建的凭据与只读用户
  await fetch(`${BASE}/api/accounts/${accBId}`, { method: 'DELETE', headers: authH });
  await fetch(`${BASE}/api/users/${mkViewB.user.id}`, { method: 'DELETE', headers: authH });
  const afterDel = await bkCounts();
  check('删除后规模变小',
    afterDel.accounts === before.accounts - 1 && afterDel.users === before.users - 1,
    JSON.stringify(afterDel));

  const badRestore = await fetch(`${BASE}/api/backup/restore`, {
    method: 'POST', headers: authH, body: JSON.stringify({ package: pkg, passphrase: 'wrong-pass-9876' }),
  });
  check('错误口令无法恢复', badRestore.status === 400);
  check('错误口令没有改动数据', (await bkCounts()).accounts === afterDel.accounts);
  check('错误口令没有产生 pre-restore 快照',
    !fs.readdirSync(DATA).some((f) => f.startsWith('pre-restore-')));

  // N2（WP1）：异步口令派生让 restore 在 await 处让出事件循环，必须互斥——并发第二个恢复得 409。
  // 两个请求必须同时发出（handler 在第一个 await 前同步置锁）：固定 sleep 不可靠——快机上 scrypt
  // 可能在 sleep 结束前就完成并轮换会话，第二次请求会先得到 401 而非 409（GitHub Actions Node 18 捕获）。
  const restoreReq = () => fetch(`${BASE}/api/backup/restore`, {
    method: 'POST', headers: authH, body: JSON.stringify({ package: pkg, passphrase: BK_PASS }),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
  const [ra, rb] = await Promise.all([restoreReq(), restoreReq()]);
  const doneOnes = [ra, rb].filter((x) => x.status === 200);
  const rejected = [ra, rb].find((x) => x.status === 409 && /正在进行/.test(x.body.error || ''));
  check('并发第二个恢复请求被 409 拒绝（互斥生效）',
    doneOnes.length === 1 && !!rejected, JSON.stringify([ra, rb]).slice(0, 400));
  const rs1 = doneOnes[0] || { status: 0, body: {} };
  const rs = rs1.body;
  check('并发中的首个恢复仍正常完成', rs1.status === 200 && rs.ok === true, `${rs1.status} ${JSON.stringify(rs).slice(0, 120)}`);
  check('恢复成功并返回规模',
    rs.ok === true && rs.counts.accounts === before.accounts && rs.counts.users === before.users,
    JSON.stringify(rs));
  check('覆盖前生成了快照目录',
    !!rs.snapshot && fs.readdirSync(DATA).includes(path.basename(rs.snapshot.dir)));
  check('快照里含 config/users/accounts', (rs.snapshot.files || []).length >= 3);
  check('恢复后所有会话版本被轮换', rs.rotatedSessions === before.users);

  // 恢复后 jwtSecret 已换：旧会话必须立刻失效
  check('恢复后旧会话立即失效', (await fetch(`${BASE}/api/me`, { headers: authH })).status === 401);
  const reLogin = await (await fetch(`${BASE}/api/login`, {
    method: 'POST', body: JSON.stringify({ username: 'tester', password: BK_ADMIN_PASS }),
  })).json();
  check('恢复后可用备份时的密码重新登录', typeof reLogin.token === 'string', JSON.stringify(reLogin));
  authH.Authorization = `Bearer ${reLogin.token}`;

  const usersBack = (await (await fetch(`${BASE}/api/users`, { headers: authH })).json()).users;
  check('恢复后用户回来了',
    usersBack.length === before.users && usersBack.some((u) => u.username === 'bkviewer'));

  // 最硬的一条：恢复后的密文必须解密回**原来那个 Token**（桩会记录上游 Authorization）
  const seenFrom = seen.length;
  const zr = await fetch(`${BASE}/api/cf/${accBId}/zones`, { headers: authH });
  const usedToken = seen.slice(seenFrom).map((x) => x.headers.authorization).find(Boolean);
  check('恢复后凭据可访问上游', zr.status === 200, `status=${zr.status}`);
  check('恢复后的密文仍解出原 Token', usedToken === 'Bearer restore-proof-token-42', String(usedToken));

  const bkAudit = (await (await fetch(`${BASE}/api/audit?limit=100`, { headers: authH })).json()).entries;
  check('导出与恢复都写入了审计',
    bkAudit.some((e) => e.action === 'backup-export') && bkAudit.some((e) => e.action === 'backup-restore'));

  // ===== 换一台机器：全新实例（自己随机生成的 encKey）恢复同一个包 =====
  // 这是整个功能的核心保证：备份包自带 encKey，所以目标实例原来的密钥是什么都不影响。
  const keyA = JSON.parse(fs.readFileSync(path.join(DATA, 'config.json'), 'utf8')).encKey;
  const migData = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-console-migrate-'));
  // 与 m04 轮转实例的 PORT+7 错开：Linux 上 SIGTERM 尚未退完时新实例绑同一端口会失败，
  // 健康检查会误命中旧实例，随后读 migData/config.json 报 ENOENT（GitHub Actions 捕获）。
  const migPort = PORT + 82;
  const mig = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    env: { ...ENV, PORT: String(migPort), DATA_DIR: migData }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  extraServers.push(mig);
  mig.stdout.on('data', (d) => process.stdout.write(`    [mig] ${d}`));
  mig.stderr.on('data', (d) => process.stderr.write(`    [mig:err] ${d}`));
  const MIG = `http://127.0.0.1:${migPort}`;

  let migReady = false;
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`${MIG}/api/health`)).ok) { migReady = true; break; } } catch { /* not ready */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  check('新实例就绪（独立数据目录）', migReady);
  const keyM = JSON.parse(fs.readFileSync(path.join(migData, 'config.json'), 'utf8')).encKey;
  check('两个实例原本用的是不同的 encKey', keyA !== keyM);

  const migLogin = await (await fetch(`${MIG}/api/login`, {
    method: 'POST', body: JSON.stringify({ username: 'tester', password: 'str0ng-pass-9' }),
  })).json();
  check('新实例用初始口令登录', typeof migLogin.token === 'string', JSON.stringify(migLogin));
  const migH = { 'Content-Type': 'application/json', Authorization: `Bearer ${migLogin.token}` };
  const migEmpty = await (await fetch(`${MIG}/api/accounts`, { headers: migH })).json();
  check('新实例初始没有凭据', (migEmpty.accounts || []).length === 0);

  const migRs = await (await fetch(`${MIG}/api/backup/restore`, {
    method: 'POST', headers: migH, body: JSON.stringify({ package: pkg, passphrase: BK_PASS }),
  })).json();
  check('新实例恢复成功', migRs.ok === true, JSON.stringify(migRs).slice(0, 120));
  check('新实例沿用备份里的 encKey',
    JSON.parse(fs.readFileSync(path.join(migData, 'config.json'), 'utf8')).encKey === keyA);

  const migLogin2 = await (await fetch(`${MIG}/api/login`, {
    method: 'POST', body: JSON.stringify({ username: 'tester', password: BK_ADMIN_PASS }),
  })).json();
  check('新实例恢复后改用备份里的口令', typeof migLogin2.token === 'string', JSON.stringify(migLogin2));
  const migH2 = { 'Content-Type': 'application/json', Authorization: `Bearer ${migLogin2.token}` };
  const seenMig = seen.length;
  const migZones = await fetch(`${MIG}/api/cf/${accBId}/zones`, { headers: migH2 });
  check('新实例用恢复出的 Token 访问上游成功', migZones.status === 200, `status=${migZones.status}`);
  const migUsed = seen.slice(seenMig).map((x) => x.headers.authorization).find(Boolean);
  check('新实例解出的 Token 与原值一致', migUsed === 'Bearer restore-proof-token-42', String(migUsed));
  mig.kill();


  console.log('\n== 20. 定时自动备份（推到 S3 兼容存储） ==');
  const AB_PASS = 'auto-backup-pass-1';
  const AB_ENDPOINT = `http://127.0.0.1:${S3_PORT}`;
  const abPut = (body, headers = authH) => fetch(`${BASE}/api/autobackup`, {
    method: 'PUT', headers, body: JSON.stringify(body),
  });

  const ab0 = await (await fetch(`${BASE}/api/autobackup`, { headers: authH })).json();
  check('默认未启用且提示缺什么',
    ab0.enabled === false && ab0.ready === false && ab0.missing.length === 4, JSON.stringify(ab0.missing));

  check('配置不全时拒绝启用', (await abPut({ enabled: true })).status === 400);
  check('间隔越界被拒', (await abPut({ intervalHours: 0 })).status === 400);
  check('保留份数越界被拒', (await abPut({ retain: 999 })).status === 400);
  check('非法桶名被拒', (await abPut({ s3: { bucket: 'Bad_Bucket' } })).status === 400);
  check('前缀含 .. 被拒', (await abPut({ prefix: '../escape/' })).status === 400);
  check('自动备份口令过短被拒', (await abPut({ passphrase: '123' })).status === 400);

  const abCfg = await abPut({
    intervalHours: 6,
    retain: 2,
    prefix: 'cf-auto',
    s3: {
      endpoint: AB_ENDPOINT, region: 'auto', bucket: 'backup-bucket',
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secret: 'wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY',
    },
    passphrase: AB_PASS,
  });
  const abCfgBody = await abCfg.json();
  check('保存完整配置后 ready', abCfg.status === 200 && abCfgBody.ready === true, JSON.stringify(abCfgBody).slice(0, 120));
  check('对象前缀自动补尾斜杠', abCfgBody.prefix === 'cf-auto/', abCfgBody.prefix);
  check('Secret 只报告存在性、不回显',
    abCfgBody.s3.hasSecret === true && abCfgBody.s3.secret === undefined);
  check('Access Key 脱敏返回', /…/.test(abCfgBody.s3.accessKeyIdMasked || ''), abCfgBody.s3.accessKeyIdMasked);

  const abTest = await fetch(`${BASE}/api/autobackup/test`, { method: 'POST', headers: authH });
  const abTestBody = await abTest.json();
  check('测试连接可列出目标前缀', abTest.status === 200 && abTestBody.ok === true && abTestBody.bucket === 'backup-bucket');

  const abRun1 = await (await fetch(`${BASE}/api/autobackup/run`, { method: 'POST', headers: authH })).json();
  check('立即备份成功', abRun1.ok === true && /^cf-auto\/cf-console-backup-.+\.cfbackup$/.test(abRun1.key || ''),
    JSON.stringify(abRun1).slice(0, 140));

  const remote = s3Store.get(abRun1.key);
  check('对象已写入目标桶', !!remote && remote.length > 0);
  {
    const pkgRemote = JSON.parse(remote.toString('utf8'));
    check('远端对象是合法备份包', pkgRemote.format === 'cf-console-backup' && pkgRemote.counts.accounts === before.accounts);
    const plainRemote = cryptoMod.unwrapWithPassphrase(pkgRemote, AB_PASS, 'cf-console-backup:v1');
    check('远端包能用自动备份口令解开', plainRemote.includes('"encKey"'));
    check('远端包里没有明文 Token', !plainRemote.includes('restore-proof-token-42'));
  }

  // 再跑两次：retain=2 应把最旧的那份淘汰掉
  const abRun2 = await (await fetch(`${BASE}/api/autobackup/run`, { method: 'POST', headers: authH })).json();
  await new Promise((r) => setTimeout(r, 15));
  const abRun3 = await (await fetch(`${BASE}/api/autobackup/run`, { method: 'POST', headers: authH })).json();
  check('第三次备份触发淘汰', abRun3.ok === true && abRun3.pruned >= 1, JSON.stringify(abRun3).slice(0, 140));
  const abKeys = [...s3Store.keys()].filter((k) => k.startsWith('cf-auto/')).sort();
  check('远端只剩保留份数', abKeys.length === 2, abKeys.join(', '));
  check('被淘汰的是最旧的那份', !abKeys.includes(abRun1.key));
  check('最新的一份还在', abKeys.includes(abRun3.key || ''));
  void abRun2;

  const abOn = await (await abPut({ enabled: true })).json();
  check('启用后给出下次运行时间', abOn.enabled === true && !!abOn.nextRunAt, String(abOn.nextRunAt));
  // 下次运行必须锚定在「上次运行 + 周期」上，而不是"从现在起再等一个周期"：
  // 否则一个每天重启一次的容器配 24 小时间隔，会永远等不到备份
  {
    const gap = Date.parse(abOn.nextRunAt) - Date.parse(abOn.lastRun && abOn.lastRun.at);
    check('下次运行时间锚定在上次运行上', Math.abs(gap - 6 * 3600 * 1000) < 5000, `gap=${gap}ms`);
  }

  // U05：失败的配置更新不得污染内存态（先在副本上校验，全部通过才替换 state）
  {
    const beforeBad = await (await fetch(`${BASE}/api/autobackup`, { headers: authH })).json();
    const badRes = await abPut({ intervalHours: 1, prefix: '' });
    const afterBad = await (await fetch(`${BASE}/api/autobackup`, { headers: authH })).json();
    check('非法配置更新返回 400 且不改动内存态（intervalHours/prefix 保持原值）',
      badRes.status === 400 && afterBad.intervalHours === beforeBad.intervalHours
        && beforeBad.intervalHours === 6 && afterBad.prefix === beforeBad.prefix,
      JSON.stringify({ s: badRes.status, before: beforeBad.intervalHours, after: afterBad.intervalHours, p: afterBad.prefix }));
  }

  // 端点不可达：只影响 lastRun，不影响主服务
  await abPut({ s3: { endpoint: 'http://127.0.0.1:18999' } });
  const abFail = await fetch(`${BASE}/api/autobackup/run`, { method: 'POST', headers: authH });
  check('端点不可达时返回 502', abFail.status === 502, String(abFail.status));
  const abAfter = await (await fetch(`${BASE}/api/autobackup`, { headers: authH })).json();
  check('失败被记进 lastRun', abAfter.lastRun && abAfter.lastRun.ok === false, JSON.stringify(abAfter.lastRun));
  check('失败后主服务仍然健康', (await fetch(`${BASE}/api/health`)).ok);

  const abAudit = (await (await fetch(`${BASE}/api/audit?limit=100`, { headers: authH })).json()).entries;
  check('自动备份的配置与运行都写入审计',
    abAudit.some((e) => e.action === 'autobackup-config') && abAudit.some((e) => e.action === 'autobackup-run'));

  // 恢复备份已经把所有会话版本轮换掉了，这里重新登一次只读账号
  const abV = await (await fetch(`${BASE}/api/login`, {
    method: 'POST', body: JSON.stringify({ username: 'bkviewer', password: 'Bk-viewer-pass-7' }),
  })).json();
  const abVH = { 'Content-Type': 'application/json', Authorization: `Bearer ${abV.token}` };
  check('只读账号不能读取自动备份配置',
    (await fetch(`${BASE}/api/autobackup`, { headers: abVH })).status === 403);
  check('只读账号不能触发备份',
    (await fetch(`${BASE}/api/autobackup/run`, { method: 'POST', headers: abVH })).status === 403);

  Object.assign(S, { before, exText, pkg, rs });
}
