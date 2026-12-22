// zone-scan.js — 受限账号域名列表的翻页扫描编排（纯逻辑，无网络/存储依赖）
//
// 为什么单独一层：sendRestrictedZoneList 旧实现逐页串行 await，最多 5 页 = 5×RTT；
// 首页返回 total_pages 后，其余页之间互不依赖，可以在有界并发下一起取，同时必须保持：
//   · 返回顺序仍按页号拼接（授权过滤与分页切片依赖这个顺序）
//   · 任一页失败时按页号最小者返回错误（与旧串行"遇到第一页失败就停"一致）
//   · 空页 / maxZones 上限 / maxPages 上限的提前终止语义与旧循环一致
'use strict';

/**
 * @param {object} p
 * @param {(page:number)=>Promise<{zones?: any[], totalPages?: number, error?: any, badJson?: boolean}>} p.fetchPage
 *        error = 上游失败响应（原样透传给调用方）；badJson = 2xx 但响应体不是可解析的列表结构
 * @param {(zones: any[], page: number) => void} [p.onPage] 按页序回调（如 id→域名 缓存预热）
 * @param {number} [p.maxPages=5] 最多扫描页数（含首页）
 * @param {number} [p.maxZones=250] 已扫描域名达到上限即停止
 * @param {number} [p.concurrency=4] 余页并行度上限
 * @returns {Promise<{zones: any[], totalPages: number, pages: number} | {error: any} | {badJson: true}>}
 */
async function scanZonePages({ fetchPage, onPage, maxPages = 5, maxZones = 250, concurrency = 4 }) {
  const first = await fetchPage(1);
  if (first.error) return { error: first.error };
  if (first.badJson) return { badJson: true };

  const zones = [];
  let totalPages = Number(first.totalPages) || 1;
  const addPage = (res, pg) => {
    const list = Array.isArray(res.zones) ? res.zones : [];
    zones.push(...list);
    if (onPage) onPage(list, pg);
  };
  addPage(first, 1);
  let scanned = zones.length;
  let lastPage = 1;

  const lastAllowed = Math.min(Math.max(Number(totalPages) || 1, 1), Math.max(1, maxPages));
  if (!zones.length || scanned >= maxZones || lastAllowed <= 1) {
    return { zones, totalPages, pages: lastPage };
  }

  const width = Math.max(1, Math.floor(Number(concurrency) || 1));
  let next = 2;
  while (next <= lastAllowed) {
    const batch = [];
    for (let p = next; p <= lastAllowed && p < next + width; p += 1) batch.push(p);
    // 批内并行：结果数组与 batch 同序，下面仍按页号顺序处理（保持拼接顺序与首错优先）
    const results = await Promise.all(batch.map((p) => fetchPage(p)));
    for (let i = 0; i < batch.length; i += 1) {
      const pg = batch[i];
      const res = results[i] || {};
      if (res.error) return { error: res.error };
      if (res.badJson) return { badJson: true };
      const list = Array.isArray(res.zones) ? res.zones : [];
      if (!list.length) {
        lastPage = Math.max(lastPage, pg);
        return { zones, totalPages, pages: lastPage };
      }
      addPage(res, pg);
      scanned += list.length;
      lastPage = pg;
      if (Number(res.totalPages) > 0) totalPages = Number(res.totalPages);
      if (scanned >= maxZones) return { zones, totalPages, pages: lastPage };
    }
    next += batch.length;
  }
  return { zones, totalPages, pages: lastPage };
}

module.exports = { scanZonePages };
