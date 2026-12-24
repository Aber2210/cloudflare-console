/* Cloudflare Console — 视图：Pages · 项目设置面板（构建配置 / 环境变量）
 * 独立面板模块：由 pages.js 调用，选择器与行为不变。
 */
'use strict';
import {
  esc, toast, cf, confirmDanger, loadingState, errorBox, applyWriteGuards,
} from '../core.js';

export function pagesSettingsPanel({ acc, reload }) {
    const showSettings = async (projectName) => {
      const box = document.getElementById('pg-detail');
      box.innerHTML = `<div class="card">${loadingState()}</div>`;
      box.scrollIntoView({ behavior: 'smooth', block: 'start' });
      let pr;
      try {
        pr = await cf('GET', `${acc}/pages/projects/${encodeURIComponent(projectName)}`);
      } catch (e) {
        box.innerHTML = errorBox(e);
        return;
      }
      const proj = pr.result || {};
      const bc = proj.build_config || {};
      const dc = proj.deployment_configs || {};
      const envOf = (envName) => (dc[envName] && dc[envName].env_vars) || {};
      const rows = [];
      for (const envName of ['production', 'preview']) {
        for (const [k, v] of Object.entries(envOf(envName))) {
          const type = (v && v.type) || 'plain_text';
          const isSecret = type === 'secret_text';
          rows.push({
            env: envName, key: k, type, value: isSecret ? '' : String((v && v.value) ?? ''),
            current: (v && v.value) ?? '', isNew: false, removed: false,
          });
        }
      }
      box.innerHTML = `<div class="card">
        <div class="toolbar">
          <h2 style="margin:0">${esc(projectName)} · 项目设置</h2>
          <button class="btn small" data-pgs-back="${esc(projectName)}">返回</button>
        </div>
        <p class="hint">保存走 <code>PATCH</code>，只提交改动项：环境变量按 key 逐项提交（删除的 key 置 <code>null</code>）；
          密钥类变量只写不回显，留空表示不修改。配置在下次部署生效。</p>
        <div class="section-title">构建与分支</div>
        <div class="inline-form" style="margin:8px 0">
          <div><label>生产分支</label><input id="pgs-branch" class="mono" value="${esc(proj.production_branch || 'main')}" autocomplete="off" /></div>
          <div><label>构建命令</label><input id="pgs-build-cmd" class="mono" value="${esc(bc.build_command || '')}" placeholder="npm run build" autocomplete="off" /></div>
          <div><label>输出目录</label><input id="pgs-dest" class="mono" value="${esc(bc.destination_dir || '')}" placeholder="dist" autocomplete="off" /></div>
          <div><label>根目录</label><input id="pgs-root" class="mono" value="${esc(bc.root_dir || '')}" placeholder="/" autocomplete="off" /></div>
          <div><label>构建缓存</label><label style="display:flex;align-items:center;gap:6px"><input type="checkbox" id="pgs-caching" ${bc.build_caching ? 'checked' : ''} /> 启用</label></div>
        </div>
        <div class="section-title">新增环境变量</div>
        <div class="inline-form" style="margin:8px 0">
          <div><label>环境</label><select id="pgs-new-env"><option value="production">production</option><option value="preview">preview</option></select></div>
          <div><label>变量名</label><input id="pgs-new-name" class="mono" placeholder="FEATURE_FLAG" autocomplete="off" /></div>
          <div><label>类型</label><select id="pgs-new-type"><option value="plain_text">明文</option><option value="secret_text">密钥（不回显）</option></select></div>
          <div><label>值</label><input id="pgs-new-value" type="text" autocomplete="off" /></div>
          <div style="flex:0"><button class="btn small" id="pgs-add">添加变量</button></div>
        </div>
        <div id="pgs-env-tables"></div>
        <div class="toolbar" style="margin-top:14px">
          <button class="btn primary" id="pgs-save">保存设置</button>
          <button class="btn" id="pgs-cancel">取消</button>
        </div>
      </div>`;

      const syncEnvInputs = () => {
        box.querySelectorAll('[data-pgs-val]').forEach((inp) => {
          const id = inp.dataset.pgsVal;
          const row = rows.find((r) => `${r.env}|${r.key}` === id && !r.removed);
          if (row) row.value = inp.value;
        });
      };
      const renderEnvTables = () => {
        const host = document.getElementById('pgs-env-tables');
        if (!host) return;
        host.innerHTML = ['production', 'preview'].map((envName) => {
          const list = rows.filter((r) => r.env === envName && !r.removed);
          return `<div class="section-title">${envName} 环境变量（${list.length}）</div>
            ${list.length ? `<div class="table-wrap"><table>
              <thead><tr><th>变量名</th><th>类型</th><th>值</th><th class="col-actions">操作</th></tr></thead>
              <tbody>${list.map((r) => {
                const id = `${r.env}|${r.key}`;
                const secretExisting = !r.isNew && r.type === 'secret_text';
                return `<tr>
                  <td class="mono">${esc(r.key)}${r.isNew ? ' <span class="badge info">待新增</span>' : ''}</td>
                  <td><span class="badge ${r.type === 'secret_text' ? 'warn' : 'info'}">${esc(r.type)}</span></td>
                  <td><input type="${r.type === 'secret_text' ? 'password' : 'text'}" data-pgs-val="${esc(id)}" value="${esc(r.value)}"
                    placeholder="${secretExisting ? '已配置（留空不修改）' : ''}" autocomplete="off" /></td>
                  <td class="col-actions"><button class="btn small danger" data-pgs-del="${esc(id)}">删除</button></td>
                </tr>`;
              }).join('')}</tbody></table></div>`
            : '<div class="dim">该环境暂无环境变量</div>'}`;
        }).join('');
        host.querySelectorAll('[data-pgs-del]').forEach((b) => b.onclick = () => {
          syncEnvInputs();
          const row = rows.find((r) => `${r.env}|${r.key}` === b.dataset.pgsDel && !r.removed);
          if (!row) return;
          row.removed = true;
          renderEnvTables();
        });
        applyWriteGuards(box);
      };
      renderEnvTables();

      const newTypeSel = document.getElementById('pgs-new-type');
      const newVal = document.getElementById('pgs-new-value');
      newTypeSel.onchange = () => { newVal.type = newTypeSel.value === 'secret_text' ? 'password' : 'text'; };

      document.getElementById('pgs-add').onclick = () => {
        const envName = document.getElementById('pgs-new-env').value;
        const key = document.getElementById('pgs-new-name').value.trim();
        const type = newTypeSel.value;
        const value = newVal.value;
        if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key)) {
          return toast('变量名需以字母或下划线开头，仅含字母数字下划线（最多 64 位）', true);
        }
        if (!value) return toast('变量值不能为空', true);
        syncEnvInputs();
        if (rows.some((r) => r.env === envName && r.key === key && !r.removed)) {
          return toast(`变量 ${key} 在 ${envName} 已存在（直接改它的值或先删除）`, true);
        }
        rows.push({ env: envName, key, type, value, current: '', isNew: true, removed: false });
        document.getElementById('pgs-new-name').value = '';
        newVal.value = '';
        renderEnvTables();
        toast(`已加入待保存变量：${envName}.${key}`);
      };

      const back = box.querySelector('[data-pgs-back]');
      if (back) back.onclick = reload;
      document.getElementById('pgs-cancel').onclick = reload;

      const saveBtn = document.getElementById('pgs-save');
      saveBtn.onclick = async () => {
        const branch = document.getElementById('pgs-branch').value.trim();
        if (!branch || /\s/.test(branch)) return toast('生产分支不能为空，也不能包含空白字符', true);
        const payload = {};
        if (branch !== String(proj.production_branch || '')) payload.production_branch = branch;
        const bcNew = {
          ...bc,
          build_command: document.getElementById('pgs-build-cmd').value.trim(),
          destination_dir: document.getElementById('pgs-dest').value.trim(),
          root_dir: document.getElementById('pgs-root').value.trim(),
          build_caching: !!document.getElementById('pgs-caching').checked,
        };
        const bcChanged = ['build_command', 'destination_dir', 'root_dir', 'build_caching']
          .some((k) => bcNew[k] !== (k === 'build_caching' ? !!bc[k] : String(bc[k] || '')));
        if (bcChanged) payload.build_config = bcNew;
        syncEnvInputs();
        const envPatch = { production: {}, preview: {} };
        for (const row of rows) {
          if (row.isNew) {
            if (row.removed) continue;
            if (!row.value) return toast(`新变量 ${row.key} 的值不能为空`, true);
            envPatch[row.env][row.key] = { type: row.type, value: row.value };
          } else if (row.removed) {
            // 同一次保存里把同名旧变量删掉又新增时，以新增为准
            if (rows.some((r) => r.isNew && !r.removed && r.env === row.env && r.key === row.key)) continue;
            envPatch[row.env][row.key] = null;
          } else if (row.type === 'secret_text') {
            if (row.value !== '') envPatch[row.env][row.key] = { type: 'secret_text', value: row.value };
          } else if (row.value !== String(row.current ?? '')) {
            envPatch[row.env][row.key] = { type: 'plain_text', value: row.value };
          }
        }
        for (const envName of ['production', 'preview']) {
          if (Object.keys(envPatch[envName]).length) {
            payload.deployment_configs = payload.deployment_configs || {};
            payload.deployment_configs[envName] = { env_vars: envPatch[envName] };
          }
        }
        if (!Object.keys(payload).length) return toast('没有任何修改', true);
        const delCount = rows.filter((r) => !r.isNew && r.removed).length;
        if (delCount > 0) {
          const ok = await confirmDanger({
            title: '保存 Pages 项目设置',
            message: `将删除 <b class="mono">${delCount}</b> 个环境变量（下次部署生效），并保存其它修改。`,
            confirmLabel: '保存并删除',
          });
          if (!ok) return;
        }
        saveBtn.disabled = true;
        try {
          await cf('PATCH', `${acc}/pages/projects/${encodeURIComponent(projectName)}`, payload);
          toast('项目设置已保存，新的部署会使用新配置');
          reload();
        } catch (e) {
          toast(e.message, true);
          saveBtn.disabled = false;
        }
      };
    };

  return showSettings;
}
