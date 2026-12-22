/* Cloudflare Console — 列表多选（纯 DOM，无依赖）
 *
 * 为什么单独一个模块：R2 对象、DNS 记录、KV 键三个列表要的是同一件事——
 * "每行一个 checkbox + 表头全选 + 已选计数 + 批量操作条"。这段逻辑在拆分后各写一遍
 * （约 30 行 ×3），改一处忘两处是迟早的事；抽出来之后三处只有选择器不同。
 *
 * 约定：调用方提供
 *   itemSel  每行的 checkbox 选择器（如 '.r2-pick'）
 *   allId    表头全选 checkbox 的 id
 *   barId    批量操作条的 id（无选择时 hidden）
 *   countId  计数文本的 id
 *   clearId  「取消选择」按钮的 id
 * 列表重新渲染后调用返回值里的 wire() 重新挂一次（幂等）。
 */

export function bindSelection({ itemSel, allId, barId, countId, clearId }) {
  const items = () => [...document.querySelectorAll(itemSel)];
  const picks = () => items().filter((c) => c.checked).map((c) => c.value);

  const sync = () => {
    const boxes = items();
    const n = boxes.filter((c) => c.checked).length;
    const bar = document.getElementById(barId);
    const cnt = document.getElementById(countId);
    const all = document.getElementById(allId);
    if (cnt) cnt.textContent = String(n);
    if (bar) bar.hidden = n === 0;
    if (all) {
      all.checked = n > 0 && n === boxes.length;
      // 部分选中用 indeterminate（浏览器只在 JS 里能设，用户点了就回 false）
      all.indeterminate = n > 0 && n < boxes.length;
    }
    return n;
  };

  const wire = () => {
    items().forEach((c) => { c.onchange = sync; });
    const all = document.getElementById(allId);
    if (all) {
      all.onchange = () => {
        items().forEach((c) => { c.checked = all.checked; });
        sync();
      };
    }
    const clear = document.getElementById(clearId);
    if (clear) {
      clear.onclick = () => {
        items().forEach((c) => { c.checked = false; });
        sync();
      };
    }
    sync();
  };

  wire();
  return { picks, sync, wire, items };
}
