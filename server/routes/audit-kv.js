// routes/audit-kv.js — 审计日志查询/导出/链校验与 KV 批量导出/导入/删除
'use strict';
const clock = require('../clock');
const {
  KV_EXPORT_IDLE_MS, KV_EXPORT_TOTAL_LABEL, KV_EXPORT_TOTAL_MS, clientIp, json, readBody, readJsonBody, waitDrain,
} = require('./http');
const {
  KV_DELETE_MAX,
} = require('./r2-shared');
const {
  auditFilters,
} = require('./helpers');
const { runBatched } = require('../util');
const store = require('../store');
const { cfCall, cfRequest } = require('../cf');

async function handle(ctx) {
  const { req, res, url, p, method, auth } = ctx;
  let m;

    // ===== 审计日志（仅管理员：其中包含其他凭据的操作记录） =====
    if (p === '/audit/export' && method === 'GET') {
      if (auth.role !== 'admin') {
        return json(res, 403, { error: '只有管理员可以导出审计日志' });
      }
      const data = store.queryAudit({ ...auditFilters(url), limit: 5000, offset: 0 });
      const csv = store.auditToCsv(data.entries);
      const stamp = clock.iso().slice(0, 19).replace(/[:T]/g, '-');
      store.audit({
        action: 'audit-export', ip: clientIp(req), user: auth.user.username, size: data.entries.length,
      });
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="audit-${stamp}.csv"`,
        'Content-Length': Buffer.byteLength(csv),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      return res.end(csv);
    }

    if (p === '/audit' && method === 'GET') {
      if (auth.role !== 'admin') {
        return json(res, 403, { error: '只有管理员可以查看审计日志' });
      }
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 100, 1), 500);
      const offset = Math.max(Number(url.searchParams.get('offset')) || 0, 0);
      const result = store.queryAudit({ ...auditFilters(url), limit, offset });
      return json(res, 200, result);
    }

    // 校验审计链：改一行、删一行都会断链。这里只读不写，因此不需要额外权限。
    if (p === '/audit/verify' && method === 'GET') {
      if (auth.role !== 'admin') {
        return json(res, 403, { error: '只有管理员可以校验审计链' });
      }
      const r = store.verifyAuditChain();
      return json(res, 200, r);
    }

    // ===== KV 批量导出 / 导入 =====
    //
    // 为什么放在服务端而不是让浏览器逐个 key 走代理：
    //   1) 导入一次动辄几百个 key，走代理就是几百次请求，还会撞上写操作限流（默认 120/分钟）；
    //   2) 导出上千个 key 时，浏览器要自己攒一个大字符串——流式写回更稳。
    // 代价是这两个端点绕过了通用代理，所以凭据范围检查、审计、错误映射都得在这里自己做。
    m = /^\/kv\/([\w-]+)\/([\w-]+)\/export$/.exec(p);
    if (m && method === 'GET') {
      const accId = m[1];
      const nsId = m[2];
      let token;
      try { token = store.getAccountToken(accId); } catch (e) { return json(res, e.status || 500, { error: e.message }); }
      const raw = store.findRaw(accId);
      const cfAcc = raw && raw.cfAccountId;
      if (!cfAcc) return json(res, 400, { error: '该凭据没有解析出 Cloudflare 账户 ID，无法导出 KV' });

      const max = Math.min(Math.max(Number(url.searchParams.get('max')) || 2000, 1), 10000);
      const stamp = clock.iso().slice(0, 19).replace(/[:T]/g, '-');
      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Content-Disposition': `attachment; filename="kv-${nsId}-${stamp}.ndjson"`,
        'Cache-Control': 'no-store',
        'X-KV-Limit': String(max),
      });
      let cursor = null;
      let count = 0;
      const failed = [];
      let abortReason = '';
      // b03 / N-07：单次 drain 的空闲超时挡不住"每隔几十秒读一点"的慢客户端——
      // 每次 drain 都会重置计时。这里再加一道**总时长**上限，与单次空闲超时互补。
      const exportDeadline = clock.now() + KV_EXPORT_TOTAL_MS;
      try {
        do {
          const query = { limit: 1000 };
          if (cursor) query.cursor = cursor;
          const page = await cfCall(token, 'GET', `/accounts/${cfAcc}/storage/kv/namespaces/${nsId}/keys`, { query });
          const names = (page.result || []).map((k) => k && k.name).filter(Boolean);
          cursor = (page.result_info && page.result_info.cursor) || null;
          for (const key of names) {
            if (clock.now() > exportDeadline) {
              abortReason = `导出总时长超过 ${KV_EXPORT_TOTAL_LABEL}，已中断（已导出 ${count} 条）`;
              res.destroy();
              break;
            }
            if (count >= max) { cursor = null; break; }
            // KV 导出错误/断连处理：客户端断开后不再继续打上游（每个 key 都是一次真实请求）
            if (res.destroyed) { abortReason = '客户端已断开'; break; }
            const v = await cfRequest({
              token,
              method: 'GET',
              path: `/accounts/${cfAcc}/storage/kv/namespaces/${nsId}/values/${encodeURIComponent(key)}`,
              timeoutMs: 15000,
            });
            // KV 导出错误/断连处理：cfRequest 在非 2xx 时不抛，错误体不能当值写进导出文件——
            // 这份文件被导入端原样写回 KV，等于把上游错误文本变成真实数据。
            if (v.status < 200 || v.status >= 300) {
              failed.push({ key, status: v.status });
              abortReason = `读取 key「${key}」失败：上游返回 HTTP ${v.status}`;
              throw new Error(abortReason);
            }
            // KV 的值可以是任意字节；这里按 UTF-8 处理并在文档里注明（二进制请用 wrangler）
            const line = `${JSON.stringify({ key, value: v.body.toString('utf8') })}\n`;
            // 背压：不理会 write 的返回值，会在导出大量 key 时把内存堆满
            if (!res.write(line)) {
              // b03 / N-07：等待上限取「空闲超时」与「导出剩余总时长」的较小者，
              // 否则一个只暂停不关闭的客户端会让循环永远停在 waitDrain 里，总时长上限根本轮不到判断。
              const remain = exportDeadline - clock.now();
              const wait = Math.max(500, Math.min(KV_EXPORT_IDLE_MS, remain));
              const why = await waitDrain(res, wait);
              if (why === 'timeout') {
                abortReason = clock.now() >= exportDeadline
                  ? `导出总时长超过 ${KV_EXPORT_TOTAL_LABEL}，已中断（已导出 ${count} 条）`
                  : `客户端 ${Math.round(wait / 1000)} 秒未读取，已断开`;
                res.destroy();
                break;
              }
              // R3：等待期间客户端可能已断开（close 已被上一轮消费）。不再判一次就会
              // 继续 write → 返回 false → 再等一个永不发生的事件，handler 永不返回。
              if (res.destroyed || res.writableEnded) {
                abortReason = '客户端已断开';
                break;
              }
            }
            count += 1;
          }
        } while (cursor && count < max && !abortReason);
        if (!res.destroyed) res.end();
      } catch (e) {
        console.error('[kv-export]', e.message);
        if (!abortReason) abortReason = e.message;
        // 已经开始写响应体，改不了状态码：断开连接，客户端看到的是"未完成的下载"，
        // 而不是一个"正常结束"却少了几行的文件（KV 导出错误/断连处理）
        res.destroy();
      } finally {
        store.audit({
          action: 'kv-export', user: auth.user.username, accId,
          ok: failed.length === 0 && !abortReason,
          ...(failed.length || abortReason ? { error: (abortReason || '导出中断').slice(0, 200) } : {}),
          value: `已导出 ${count} 条，失败 ${failed.length} 条`,
        });
      }
      return;
    }

    m = /^\/kv\/([\w-]+)\/([\w-]+)\/import$/.exec(p);
    if (m && method === 'POST') {
      const accId = m[1];
      const nsId = m[2];
      const dryRun = url.searchParams.get('dryRun') === '1';
      let token;
      try { token = store.getAccountToken(accId); } catch (e) { return json(res, e.status || 500, { error: e.message }); }
      const rawAcc = store.findRaw(accId);
      const cfAcc2 = rawAcc && rawAcc.cfAccountId;
      if (!cfAcc2) return json(res, 400, { error: '该凭据没有解析出 Cloudflare 账户 ID，无法导入 KV' });

      const buf = await readBody(req, 8 * 1024 * 1024);
      const text = buf.toString('utf8');
      const lines = text.split('\n').map((x) => x.trim()).filter(Boolean);
      if (!lines.length) return json(res, 400, { error: '文件为空（每行一条 JSON：{"key":"…","value":"…"}）' });

      const failed = [];
      const items = [];
      for (let i = 0; i < lines.length; i++) {
        let rec;
        try { rec = JSON.parse(lines[i]); } catch { failed.push({ line: i + 1, key: '', error: '不是合法 JSON' }); continue; }
        const key = rec && typeof rec.key === 'string' ? rec.key.trim() : '';
        if (!key) { failed.push({ line: i + 1, key: '', error: '缺少 key' }); continue; }
        if (key.length > 512) { failed.push({ line: i + 1, key, error: 'key 超过 512 字节' }); continue; }
        items.push({ key, value: rec.value === undefined || rec.value === null ? '' : String(rec.value) });
      }
      const MAX_ITEMS = 2000;
      if (items.length > MAX_ITEMS) {
        return json(res, 400, { error: `单次最多导入 ${MAX_ITEMS} 条（本次 ${items.length} 条），请拆分文件` });
      }
      if (dryRun) {
        return json(res, 200, { dryRun: true, total: items.length, imported: 0, failed });
      }

      // U17 配套：有界并发 4 + 每项前检查客户端断开（断开即停止领取新项，不继续打上游写请求）
      const batched = await runBatched(items, 4, async (it) => {
        await cfCall(token, 'PUT',
          `/accounts/${cfAcc2}/storage/kv/namespaces/${nsId}/values/${encodeURIComponent(it.key)}`,
          { body: it.value, contentType: 'text/plain', timeoutMs: 20000 });
        return it.key;
      }, () => res.destroyed);
      const imported = batched.results.filter(Boolean).length;
      for (const f of batched.failed) failed.push({ key: f.item.key, error: f.error.message });
      store.audit({
        action: 'kv-import', user: auth.user.username, accId, ok: failed.length === 0 && !batched.aborted,
        value: `${imported}/${items.length} 条`, failCount: failed.length || undefined,
        aborted: batched.aborted || undefined,
      });
      return json(res, 200, { total: items.length, imported, failed, aborted: batched.aborted || undefined });
    }

    // 批量删除 KV 键：CF 没有"批量删 key"的端点，只能一条一条删；
    // 放到服务端做并发（4）比浏览器逐个发请求快得多，也只需要一条审计。
    m = /^\/kv\/([\w-]+)\/([\w-]+)\/delete-batch$/.exec(p);
    if (m && method === 'POST') {
      const accId = m[1];
      const nsId = m[2];
      const body = await readJsonBody(req, 1024 * 1024);
      const keys = Array.isArray(body.keys) ? body.keys.map((k) => String(k)) : null;
      if (!keys || !keys.length) return json(res, 400, { error: '没有要删除的键' });
      if (keys.length > KV_DELETE_MAX) {
        return json(res, 400, {
          error: `单次最多删除 ${KV_DELETE_MAX} 个键（本次 ${keys.length} 个），请分批`,
        });
      }
      const bad = keys.find((k) => !k.trim() || Buffer.byteLength(k, 'utf8') > 512);
      if (bad !== undefined) {
        return json(res, 400, { error: `键名非法：${String(bad).slice(0, 64)}（1-512 字节）` });
      }
      let token;
      try { token = store.getAccountToken(accId); } catch (e) { return json(res, e.status || 500, { error: e.message }); }
      const rawAcc = store.findRaw(accId);
      const cfAccId = rawAcc && rawAcc.cfAccountId;
      if (!cfAccId) return json(res, 400, { error: '该凭据没有解析出 Cloudflare 账户 ID，无法删除 KV 键' });

      const batched = await runBatched(keys, 4, async (key) => {
        await cfCall(token, 'DELETE',
          `/accounts/${cfAccId}/storage/kv/namespaces/${nsId}/values/${encodeURIComponent(key)}`,
          { timeoutMs: 20000 });
        return key;
      }, () => res.destroyed);
      const deleted = batched.results.filter(Boolean).length;
      const failed = batched.failed.map((f) => ({ key: f.item, error: f.error.message }));
      store.audit({
        action: 'kv-delete-batch', user: auth.user.username, accId, nsId,
        value: `${deleted}/${keys.length} 条`, failCount: failed.length || undefined,
        aborted: batched.aborted || undefined,
      });
      return json(res, 200, { total: keys.length, deleted, failed, aborted: batched.aborted || undefined });
    }

  return false;
}

module.exports = { handle };
