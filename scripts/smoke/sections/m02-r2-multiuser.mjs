// scripts/smoke/sections/m02-r2-multiuser.mjs — R2 对象与分片上传、多用户/只读角色、细粒度授权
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
    ZID, accId, actions, addBody, audit, authH, bin, content, health, list, me, missing, zones,
  } = S;

  console.log('\n== 10B. R2 对象（S3 SigV4 手写签名） ==');
  // 上一段的登出已使旧令牌失效，这里重新登录取得有效会话
  const relogin = await (await fetch(`${BASE}/api/login`, {
    method: 'POST', body: JSON.stringify({ username: 'tester', password: 'N3w-strong-pass' }),
  })).json();
  authH.Authorization = `Bearer ${relogin.token}`;
  // 1) 用 AWS 官方测试向量校验签名算法（S3 文档版示例密钥使用 /bPx）
  const vec = s3mod.sign({
    method: 'GET',
    host: 'examplebucket.s3.amazonaws.com',
    canonicalUri: '/test.txt',
    queryString: '',
    extraHeaders: { range: 'bytes=0-9' },
    payloadHash: s3mod.EMPTY_SHA256,
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    region: 'us-east-1',
    service: 's3',
    amzDate: '20130524T000000Z',
  });
  check('SigV4 签名与 AWS 官方测试向量一致',
    vec.signature === 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
    vec.signature);
  check('规范请求与官方文档逐字一致',
    vec.canonicalRequest === 'GET\n/test.txt\n\n' +
      'host:examplebucket.s3.amazonaws.com\nrange:bytes=0-9\n' +
      'x-amz-content-sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855\n' +
      'x-amz-date:20130524T000000Z\n\n' +
      'host;range;x-amz-content-sha256;x-amz-date\n' +
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');

  const R2A = `${BASE}/api/r2/${accId}`;
  const R2_AK = 'AKIDR2TEST0000000001';
  const R2_SK = 'r2secretkey000000000000000000000000000000000000000000000000000000';
  const R2_EP = `http://127.0.0.1:${S3_PORT}`;

  const noCreds = await fetch(`${R2A}/objects?bucket=mybucket`, { headers: authH });
  check('未配置 R2 凭据时给出可操作错误',
    noCreds.status === 400 && /尚未配置/.test((await noCreds.json()).error));

  const badEp = await fetch(`${R2A}/creds`, {
    method: 'PUT', headers: authH,
    body: JSON.stringify({ accessKeyId: R2_AK, secretAccessKey: R2_SK, endpoint: 'https://x.r2.cloudflarestorage.com/path' }),
  });
  check('R2 端点含路径被拒绝', badEp.status === 400);

  const setCreds = await fetch(`${R2A}/creds`, {
    method: 'PUT', headers: authH,
    body: JSON.stringify({ accessKeyId: R2_AK, secretAccessKey: R2_SK, endpoint: R2_EP }),
  });
  const credsBody = await setCreds.json();
  check('保存 R2 凭据成功', setCreds.status === 200 && credsBody.account?.r2?.configured === true);
  check('响应不回传 Secret，Access Key 打码',
    !JSON.stringify(credsBody).includes(R2_SK) && credsBody.account.r2.accessKeyIdMasked !== R2_AK);

  // 列表：第一页
  const list1 = await (await fetch(`${R2A}/objects?bucket=mybucket&prefix=`, { headers: authH })).json();
  check('列对象返回对象与目录前缀',
    list1.objects?.length === 1 && list1.objects[0].key === 'a.txt' &&
    list1.prefixes?.[0] === 'dir/');
  check('分页标记正确返回', list1.isTruncated === true && list1.nextToken === 'p2');

  // 列表：第二页（含 XML 实体反转义）
  const list2 = await (await fetch(`${R2A}/objects?bucket=mybucket&cursor=p2`, { headers: authH })).json();
  check('游标翻页返回剩余对象', list2.objects?.length === 2 && list2.isTruncated === false);
  check('XML 实体正确反转义', list2.objects[1].key === 'dir/c&d.txt', list2.objects[1]?.key);
  const listUpstream = s3Seen.filter((s) => s.method === 'GET' && !s.key).pop();
  check('list-type=2 与 delimiter 传给上游',
    listUpstream?.query['list-type'] === '2' && listUpstream?.query.delimiter === '/');
  check('continuation-token 透传',
    (s3Seen.filter((s) => s.method === 'GET' && !s.key).pop()?.query['continuation-token']) === 'p2');

  // 上传
  const putText = 'payload-bytes';
  const putRes = await fetch(`${R2A}/object?bucket=mybucket&key=${encodeURIComponent('dir/new.txt')}`, {
    method: 'PUT', headers: { ...authH, 'Content-Type': 'text/plain' }, body: putText,
  });
  const putSeen = s3Seen.filter((s) => s.method === 'PUT').pop();
  check('上传对象成功', putRes.status === 200 && (await putRes.json()).size === putText.length);
  check('上传内容完整送达上游', putSeen?.body?.toString() === putText);
  check('按请求体计算 x-amz-content-sha256',
    putSeen?.headers['x-amz-content-sha256'] === s3mod.sha256Hex(Buffer.from(putText)));
  check('Authorization 为 SigV4 且携带 Access Key',
    /^AWS4-HMAC-SHA256 Credential=/.test(putSeen?.headers.authorization || '') &&
    (putSeen?.headers.authorization || '').includes(R2_AK));
  check('签名头包含 x-amz-content-sha256',
    /SignedHeaders=[^,]*x-amz-content-sha256/.test(putSeen?.headers.authorization || ''));
  check('有请求体与无请求体签名不同',
    putSeen?.headers.authorization !== listUpstream?.headers.authorization);

  // 下载（Bearer）
  const dl = await fetch(`${R2A}/object?bucket=mybucket&key=a.txt`, { headers: authH });
  check('下载对象返回原始字节', dl.status === 200 && (await dl.text()) === 'hello world');
  check('下载设置 Content-Disposition',
    /attachment/.test(dl.headers.get('content-disposition') || ''));

  // 下载（票据，无需会话令牌）
  const tk = await (await fetch(`${R2A}/ticket`, {
    method: 'POST', headers: authH, body: JSON.stringify({ bucket: 'mybucket', key: 'a.txt' }),
  })).json();
  const dlTicket = await fetch(`${R2A}/object?bucket=mybucket&key=a.txt&ticket=${encodeURIComponent(tk.ticket)}`);
  check('票据下载无需会话令牌', dlTicket.status === 200 && (await dlTicket.text()) === 'hello world');
  check('票据不能用于其它对象', (await fetch(
    `${R2A}/object?bucket=mybucket&key=b.txt&ticket=${encodeURIComponent(tk.ticket)}`)).status === 401);
  const tampered = tk.ticket.slice(0, -2) + 'zz';
  check('篡改票据被拒绝', (await fetch(
    `${R2A}/object?bucket=mybucket&key=a.txt&ticket=${encodeURIComponent(tampered)}`)).status === 401);

  // 删除
  const delRes = await fetch(`${R2A}/object?bucket=mybucket&key=${encodeURIComponent('dir/new.txt')}`, {
    method: 'DELETE', headers: authH,
  });
  check('删除对象成功', delRes.status === 200 && s3Seen.some((s) => s.method === 'DELETE'));

  // 输入校验
  check('非法桶名被拒绝', (await fetch(`${R2A}/objects?bucket=Bad_Bucket`, { headers: authH })).status === 400);
  check('含控制字符的对象键被拒绝', (await fetch(
    `${R2A}/object?bucket=mybucket&key=${encodeURIComponent('a\nb')}`, { headers: authH })).status === 400);
  check('未登录访问 R2 → 401', (await fetch(`${R2A}/objects?bucket=mybucket`)).status === 401);

  // —— 分片上传（S3 Multipart）——
  const mpuInit = await fetch(`${R2A}/multipart/init`, {
    method: 'POST', headers: authH,
    body: JSON.stringify({ bucket: 'mybucket', key: 'big.bin', contentType: 'application/octet-stream' }),
  });
  const mpuInitBody = await mpuInit.json();
  check('初始化分片上传', mpuInit.status === 200 && mpuInitBody.uploadId === 'up-1234567890abcdef');
  check('Init 使用 ?uploads 子资源',
    (s3Seen.filter((s) => s.method === 'MPU-INIT').pop()?.query || {}).uploads === '');

  const up1 = await (await fetch(
    `${R2A}/multipart/part?bucket=mybucket&key=big.bin&uploadId=up-1234567890abcdef&partNumber=1`, {
      method: 'PUT', headers: { ...authH, 'Content-Type': 'application/octet-stream' }, body: 'AAAA',
    })).json();
  const up2 = await (await fetch(
    `${R2A}/multipart/part?bucket=mybucket&key=big.bin&uploadId=up-1234567890abcdef&partNumber=2`, {
      method: 'PUT', headers: { ...authH, 'Content-Type': 'application/octet-stream' }, body: 'BBBB',
    })).json();
  check('上传分片返回 ETag', up1.etag === 'part-1' && up2.etag === 'part-2' && up1.size === 4);

  const comp = await fetch(`${R2A}/multipart/complete`, {
    method: 'POST', headers: authH,
    body: JSON.stringify({
      bucket: 'mybucket', key: 'big.bin', uploadId: 'up-1234567890abcdef',
      parts: [{ partNumber: 1, etag: up1.etag }, { partNumber: 2, etag: up2.etag }],
    }),
  });
  const compXml = s3Seen.filter((s) => s.method === 'MPU-COMPLETE').pop()?.body?.toString() || '';
  check('完成分片上传', comp.status === 200);
  check('Complete 携带全部分片且 ETag 带引号',
    compXml.includes('<Part><PartNumber>1</PartNumber><ETag>"part-1"</ETag></Part>')
    && compXml.includes('<Part><PartNumber>2</PartNumber><ETag>"part-2"</ETag></Part>'));
  check('分片内容按序合并', s3Store.get('big.bin')?.toString() === 'AAAABBBB');

  const abortRes = await fetch(`${R2A}/multipart?bucket=mybucket&key=big.bin&uploadId=up-1234567890abcdef`, {
    method: 'DELETE', headers: authH,
  });
  check('终止分片上传', abortRes.status === 200 && s3Seen.some((s) => s.method === 'MPU-ABORT'));

  check('非法 uploadId 被拒绝', (await fetch(
    `${R2A}/multipart/part?bucket=mybucket&key=big.bin&uploadId=x&partNumber=1`,
    { method: 'PUT', headers: authH, body: 'x' })).status === 400);
  check('非法 partNumber 被拒绝', (await fetch(
    `${R2A}/multipart/part?bucket=mybucket&key=big.bin&uploadId=up-1234567890abcdef&partNumber=0`,
    { method: 'PUT', headers: authH, body: 'x' })).status === 400);
  check('分片描述非法被拒绝', (await fetch(`${R2A}/multipart/complete`, {
    method: 'POST', headers: authH,
    body: JSON.stringify({
      bucket: 'mybucket', key: 'big.bin', uploadId: 'up-1234567890abcdef',
      parts: [{ partNumber: 1, etag: 'x"<inject>' }],
    }),
  })).status === 400);

  // ---- 批量删除：一次请求多个 key，逐条回报（删"目录"不再变成几百次往返）----
  {
    const put = (k) => fetch(
      `${R2A}/object?bucket=mybucket&key=${encodeURIComponent(k)}`,
      { method: 'PUT', headers: authH, body: 'x' });
    const batch = (body) => fetch(`${R2A}/objects/batch-delete`, {
      method: 'POST', headers: authH, body: JSON.stringify(body),
    });
    const listPrefix = async (p) => {
      const j = await (await fetch(`${R2A}/objects?bucket=mybucket&prefix=${encodeURIComponent(p)}`,
        { headers: authH })).json();
      return (j.objects || []).map((o) => o.key);
    };

    await put('bulk/a.txt');
    await put('bulk/b.txt');
    const ok1 = await batch({ bucket: 'mybucket', keys: ['bulk/a.txt', 'bulk/b.txt'] });
    const ok1Body = await ok1.json();
    check('批量删除两个对象：返回逐条结果且全部成功',
      ok1.status === 200 && ok1Body.deleted === 2 && ok1Body.failed.length === 0,
      JSON.stringify(ok1Body));
    const afterOk = await listPrefix('bulk/');
    check('批量删除后列表里确实没有了（不是只回 200）',
      afterOk.length === 0, JSON.stringify(afterOk));

    // 部分失败：存在的一个 + 不存在的一个 —— 成功的不被回滚，失败的要说清是哪个 key
    await put('bulk/c.txt');
    const part = await batch({ bucket: 'mybucket', keys: ['bulk/c.txt', 'bulk/missing.txt'] });
    const partBody = await part.json();
    check('部分失败逐条返回，成功部分不回滚',
      part.status === 200 && partBody.deleted === 1 && partBody.failed.length === 1
        && partBody.failed[0].key === 'bulk/missing.txt',
      JSON.stringify(partBody));
    check('部分失败后，成功的那个确实被删掉',
      (await listPrefix('bulk/')).length === 0, 'bulk/ 仍残留对象');

    check('空 keys 被拒绝（400）',
      (await batch({ bucket: 'mybucket', keys: [] })).status === 400);
    check('超过单次上限被拒绝（400，提示分批）',
      (await batch({ bucket: 'mybucket', keys: Array.from({ length: 201 }, (_, i) => `k${i}`) })).status === 400);
    check('含控制字符的 key 被拒绝（400，不会把它拼进签名路径）',
      (await batch({ bucket: 'mybucket', keys: ['bad\nkey'] })).status === 400);
    check('非法桶名被拒绝（400）',
      (await batch({ bucket: 'Bad_Bucket', keys: ['a.txt'] })).status === 400);

    const auBulk = await (await fetch(`${BASE}/api/audit?q=r2-&limit=60`, { headers: authH })).json();
    const bulkActs = (auBulk.entries || []).map((e) => e.action);
    check('批量删除写进审计（一次一条，带数量）',
      bulkActs.includes('r2-delete-batch'), JSON.stringify(bulkActs.slice(0, 6)));
  }

  const clearCreds = await fetch(`${R2A}/creds`, { method: 'DELETE', headers: authH });
  const afterClear = await (await fetch(`${R2A}/creds`, { headers: authH })).json();
  check('清除凭据后回到未配置', clearCreds.status === 200 && afterClear.r2 === null);


  console.log('\n== 10C. 多用户与只读角色 ==');
  const cfgAfter = JSON.parse(fs.readFileSync(path.join(DATA, 'config.json'), 'utf8'));
  check('迁移后 config 中不再保存密码哈希',
    !('passHash' in cfgAfter) && !('passSalt' in cfgAfter));
  check('users.json 已生成', fs.existsSync(path.join(DATA, 'users.json')));

  const uList = await (await fetch(`${BASE}/api/users`, { headers: authH })).json();
  const selfUser = (uList.users || []).find((u) => u.username === 'tester');
  check('用户列表含管理员自身', !!selfUser && selfUser.role === 'admin');
  check('用户列表不泄露密码哈希', !JSON.stringify(uList).includes('passHash'));

  const mk = await fetch(`${BASE}/api/users`, {
    method: 'POST', headers: authH,
    body: JSON.stringify({ username: 'reader', password: 'Zx7-quiet-harbor', role: 'viewer' }),
  });
  const mkBody = await mk.json();
  check('创建只读用户成功', mk.status === 200 && mkBody.user?.role === 'viewer');
  check('新用户首次登录需改密', mkBody.user?.mustChangePassword === true);

  check('创建用户时套用密码策略', (await fetch(`${BASE}/api/users`, {
    method: 'POST', headers: authH,
    body: JSON.stringify({ username: 'weakuser', password: '123456', role: 'viewer' }),
  })).status === 400);
  check('创建用户显式非法 role → 400（不静默变成 admin）', (await fetch(`${BASE}/api/users`, {
    method: 'POST', headers: authH,
    body: JSON.stringify({ username: 'badrole', password: 'Zx7-quiet-harbor', role: 'Admin' }),
  })).status === 400);
  check('非法 role 被拒后没有创建出账号',
    !((await (await fetch(`${BASE}/api/users`, { headers: authH })).json()).users || [])
      .some((u) => u.username === 'badrole'));
  check('重复用户名被拒绝', (await fetch(`${BASE}/api/users`, {
    method: 'POST', headers: authH,
    body: JSON.stringify({ username: 'reader', password: 'Zx7-quiet-harbor', role: 'viewer' }),
  })).status === 409);
  await settlePassword(BASE, authH, 'reader', 'Zx7-quiet-harbor');

  const vLogin = await (await fetch(`${BASE}/api/login`, {
    method: 'POST', body: JSON.stringify({ username: 'reader', password: 'Zx7-quiet-harbor' }),
  })).json();
  check('只读用户可登录且返回角色', vLogin.role === 'viewer' && typeof vLogin.token === 'string');
  const vH = { Authorization: `Bearer ${vLogin.token}` };

  check('只读用户可执行查询', (await fetch(`${BASE}/api/accounts`, { headers: vH })).status === 200);
  check('只读用户可经代理读取',
    (await fetch(`${BASE}/api/cf/${accId}/zones`, { headers: vH })).status === 200);
  check('只读用户新增凭据被拒绝 → 403', (await fetch(`${BASE}/api/accounts`, {
    method: 'POST', headers: vH, body: JSON.stringify({ token: 'x'.repeat(30) }),
  })).status === 403);
  check('只读用户经代理写入被拒绝 → 403', (await fetch(
    `${BASE}/api/cf/${accId}/zones/${ZID}/purge_cache`, {
      method: 'POST', headers: vH, body: JSON.stringify({ purge_everything: true }),
    })).status === 403);
  check('只读用户不能管理用户', (await fetch(`${BASE}/api/users`, { headers: vH })).status === 403);

  const vPw = await fetch(`${BASE}/api/password`, {
    method: 'POST', headers: vH,
    body: JSON.stringify({ oldPassword: 'Zx7-quiet-harbor', newPassword: 'Zx7-quiet-harbor-9' }),
  });
  const vPwBody = await vPw.json();
  check('只读用户可修改自己的密码', vPw.status === 200 && typeof vPwBody.token === 'string');
  check('改密后其旧会话失效',
    (await fetch(`${BASE}/api/me`, { headers: vH })).status === 401);

  const promote = await fetch(`${BASE}/api/users/${mkBody.user.id}`, {
    method: 'PUT', headers: authH, body: JSON.stringify({ role: 'admin' }),
  });
  check('管理员可提升用户角色', promote.status === 200 && (await promote.json()).user?.role === 'admin');

  check('不能修改自己的角色/禁用状态', (await fetch(`${BASE}/api/users/${selfUser.id}`, {
    method: 'PUT', headers: authH, body: JSON.stringify({ role: 'viewer' }),
  })).status === 400);
  check('不能删除自己', (await fetch(`${BASE}/api/users/${selfUser.id}`, {
    method: 'DELETE', headers: authH,
  })).status === 400);

  const disable = await fetch(`${BASE}/api/users/${mkBody.user.id}`, {
    method: 'PUT', headers: authH, body: JSON.stringify({ disabled: true }),
  });
  check('管理员可禁用用户', disable.status === 200);
  check('被禁用用户的新会话令牌立即失效',
    (await fetch(`${BASE}/api/me`, {
      headers: { Authorization: `Bearer ${vPwBody.token}` },
    })).status === 401);
  check('禁用后无法登录', (await fetch(`${BASE}/api/login`, {
    method: 'POST', body: JSON.stringify({ username: 'reader', password: 'Zx7-quiet-harbor-9' }),
  })).status === 401);

  check('删除用户', (await fetch(`${BASE}/api/users/${mkBody.user.id}`, {
    method: 'DELETE', headers: authH,
  })).status === 200);
  check('删除后不再出现在列表',
    !((await (await fetch(`${BASE}/api/users`, { headers: authH })).json()).users || [])
      .some((u) => u.username === 'reader'));


  console.log('\n== 10D. 细粒度授权（按凭据范围） ==');
  const acc2Res = await fetch(`${BASE}/api/accounts`, {
    method: 'POST', headers: authH,
    body: JSON.stringify({ name: '第二个凭据', token: 'second-token-abcdefghijkl' }),
  });
  const acc2 = (await acc2Res.json()).account;
  const accList = (await (await fetch(`${BASE}/api/accounts`, { headers: authH })).json()).accounts;
  check('管理员可看到全部凭据', accList.length === 2);
  const firstId = accList.find((a) => a.id !== acc2.id).id;

  const mkLim = await fetch(`${BASE}/api/users`, {
    method: 'POST', headers: authH,
    body: JSON.stringify({
      username: 'limited', password: 'Zx7-quiet-harbor', role: 'viewer', accountIds: [firstId],
    }),
  });
  const limUser = (await mkLim.json()).user;
  check('创建时可直接指定授权凭据',
    mkLim.status === 200 && limUser.scope?.all === false && limUser.scope.accountIds.length === 1);
  await settlePassword(BASE, authH, 'limited', 'Zx7-quiet-harbor');

  // 只发 {all:false}：必须真的收回全部凭据范围（旧实现返回 200 但范围没变）
  const svRes = await fetch(`${BASE}/api/users`, {
    method: 'POST', headers: authH,
    body: JSON.stringify({ username: 'scopeview', password: 'Zx7-quiet-harbor', role: 'viewer', all: true }),
  });
  const sv = (await svRes.json()).user;
  const svRevoke = await fetch(`${BASE}/api/users/${sv.id}`, {
    method: 'PUT', headers: authH, body: JSON.stringify({ all: false }),
  });
  const svRevoked = (await svRevoke.json()).user;
  check('PUT {all:false} 收回全部凭据范围',
    svRes.status === 200 && sv.scope?.all === true
      && svRevoke.status === 200 && svRevoked?.scope?.all === false
      && Array.isArray(svRevoked?.scope?.accountIds) && svRevoked.scope.accountIds.length === 0);
  await fetch(`${BASE}/api/users/${sv.id}`, { method: 'DELETE', headers: authH });

  const limLogin = await (await fetch(`${BASE}/api/login`, {
    method: 'POST', body: JSON.stringify({ username: 'limited', password: 'Zx7-quiet-harbor' }),
  })).json();
  const limH = { Authorization: `Bearer ${limLogin.token}` };

  const limAcc = await (await fetch(`${BASE}/api/accounts`, { headers: limH })).json();
  check('只读账户只能看到被授权的凭据',
    limAcc.accounts?.length === 1 && limAcc.accounts[0].id === firstId);
  check('授权范围内可经代理访问',
    (await fetch(`${BASE}/api/cf/${firstId}/zones`, { headers: limH })).status === 200);
  check('授权范围外代理访问被拒绝 → 403',
    (await fetch(`${BASE}/api/cf/${acc2.id}/zones`, { headers: limH })).status === 403);
  check('授权范围外 R2 访问被拒绝 → 403',
    (await fetch(`${BASE}/api/r2/${acc2.id}/objects?bucket=mybucket`, { headers: limH })).status === 403);
  check('总览只聚合被授权的凭据',
    ((await (await fetch(`${BASE}/api/overview`, { headers: limH })).json()).accounts || []).length === 1);
  check('只读账户不能查看审计日志',
    (await fetch(`${BASE}/api/audit`, { headers: limH })).status === 403);

  await fetch(`${BASE}/api/users/${limUser.id}`, {
    method: 'PUT', headers: authH, body: JSON.stringify({ all: true }),
  });
  check('改为「全部凭据」后可见两条',
    (await (await fetch(`${BASE}/api/accounts`, { headers: limH })).json()).accounts.length === 2);

  await fetch(`${BASE}/api/users/${limUser.id}`, {
    method: 'PUT', headers: authH, body: JSON.stringify({ accountIds: [] }),
  });
  check('空授权集合 ⇒ 看不到任何凭据',
    (await (await fetch(`${BASE}/api/accounts`, { headers: limH })).json()).accounts.length === 0);
  check('空授权集合下代理访问被拒绝',
    (await fetch(`${BASE}/api/cf/${firstId}/zones`, { headers: limH })).status === 403);

  await fetch(`${BASE}/api/users/${limUser.id}`, { method: 'DELETE', headers: authH });
  const delAcc = await fetch(`${BASE}/api/accounts/${acc2.id}`, { method: 'DELETE', headers: authH });
  check('删除凭据成功（顺带清理该凭据的域名反查缓存）', delAcc.status === 200);
  check('清理测试用户与凭据',
    (await (await fetch(`${BASE}/api/accounts`, { headers: authH })).json()).accounts.length === 1);

  Object.assign(S, { R2A });
}
