/* Cloudflare Console — 设置视图：日志外发 / 备份与恢复 / 自动备份（从 settings.js 拆出）
 * 独立模块导出 HTML 片段与行为绑定；由 settings.js 按原顺序调用。
 */
'use strict';
import {
  api, cf, errorBox, esc, fmtTime, hardLogout, loadingState, state, toast,
} from '../core.js';

export function logforwardHtml(adminReady) {
  return `
    ${adminReady ? `<div class="card" style="margin-top:16px">
      <div class="toolbar">
        <h2 style="margin:0">日志外发</h2>
        <span id="lf-badge" class="badge">读取中…</span>
      </div>
      <p class="hint" style="margin:8px 0 14px">
        把审计与告警历史实时推送到外部接收端（NDJSON，一条事件一个请求），用于长期归档——
        数据卷里的日志会按大小轮转，更早的记录会被删掉，能回答"半年前谁删了这条 DNS"的只有外部归档。
        尽力而为：队列在内存里、满了丢最旧的，进程重启即清空。
      </p>
      <div id="lf-box">${loadingState()}</div>
    </div>` : ''}
`;
}

export function backupHtml(adminReady) {
  return `
    ${adminReady ? `<div class="card">
      <div class="toolbar"><h2 style="margin:0">备份与恢复</h2>
        <span class="dim">备份包含全部凭据的密文与加密主密钥，请妥善保管</span></div>
      <div class="grid c2" style="gap:22px">
        <div>
          <div class="section-title" style="margin-top:0">导出备份</div>
          <label>导出口令</label>
          <input id="bk-pass" type="password" autocomplete="new-password" placeholder="至少 10 位，不要纯数字" />
          <label>确认口令</label>
          <input id="bk-pass2" type="password" autocomplete="new-password" />
          <div class="hint" style="margin-top:8px">
            备份包用这个口令加密（AES-256-GCM，scrypt 派生密钥）。服务端<b>不保存</b>口令，
            <b>口令忘掉即备份作废</b>，无法找回。
          </div>
          <button class="btn primary" id="bk-export" style="margin-top:12px">下载备份包</button>
          <div id="bk-export-msg" style="margin-top:10px"></div>
        </div>
        <div>
          <div class="section-title" style="margin-top:0">从备份恢复</div>
          <label>备份文件（.cfbackup）</label>
          <input id="bk-file" type="file" accept=".cfbackup,.json,application/json" />
          <label>导出口令</label>
          <input id="bk-rpass" type="password" autocomplete="off" />
          <button class="btn" id="bk-inspect" style="margin-top:12px">检查备份包</button>
          <div id="bk-info" style="margin-top:10px"></div>
          <div id="bk-apply" style="display:none;margin-top:14px">
            <label>确认操作：输入 <code>RESTORE</code></label>
            <input id="bk-confirm" placeholder="RESTORE" autocomplete="off" />
            <div class="hint" style="margin-top:8px">
              恢复会<b>整包覆盖</b>当前全部用户、凭据与告警规则；覆盖前会自动快照
              ${state.hints ? '到 <code>data/pre-restore-*</code>' : '（保存在数据卷内）'}。
              恢复后密钥被轮换，<b>所有人都要用备份时的密码重新登录</b>。
            </div>
            <button class="btn danger" id="bk-restore" disabled style="margin-top:12px">覆盖恢复</button>
          </div>
        </div>
      </div>
    </div>` : ''}
`;
}

export function autobackupHtml(adminReady) {
  return `
    ${adminReady ? `<div class="card">
      <div class="toolbar"><h2 style="margin:0">自动备份</h2>
        <span class="dim">按周期把加密包推到 S3 兼容存储（R2 / AWS S3 / MinIO）</span></div>
      <div id="ab-status">${loadingState()}</div>
      <div class="grid c2" style="gap:22px;margin-top:14px">
        <div>
          <div class="section-title" style="margin-top:0">计划</div>
          <label>备份间隔（小时）</label>
          <input id="ab-interval" type="number" min="1" max="720" value="24" />
          <label>保留份数</label>
          <input id="ab-retain" type="number" min="1" max="90" value="7" />
          <label>对象前缀</label>
          <input id="ab-prefix" placeholder="cf-console/" autocomplete="off" />
          <label class="scope-all-label" style="margin-top:14px">
            <input type="checkbox" id="ab-enabled" /> 启用定时备份
          </label>
          <div class="hint" style="margin-top:8px">
            每次都会先导出再上传，超过保留份数的旧对象会被删除（只删本前缀下形如
            <code>cf-console-backup-*.cfbackup</code> 的对象）。
          </div>
        </div>
        <div>
          <div class="section-title" style="margin-top:0">目标存储</div>
          <label>类型</label>
          <select id="ab-target">
            <option value="s3">S3 兼容存储（R2 / AWS S3 / MinIO）</option>
            <option value="webdav">WebDAV（Nextcloud / NAS / mod_dav）</option>
          </select>
          <div id="ab-s3-fields">
            <label>S3 端点</label>
            <input id="ab-endpoint" placeholder="https://&lt;account_id&gt;.r2.cloudflarestorage.com" autocomplete="off" />
            <label>区域</label>
            <input id="ab-region" placeholder="auto（R2 固定 auto）" autocomplete="off" />
            <label>存储桶</label>
            <input id="ab-bucket" autocomplete="off" />
            <label>Access Key ID</label>
            <input id="ab-ak" autocomplete="off" />
            <label>Secret Access Key</label>
            <input id="ab-sk" type="password" autocomplete="new-password" placeholder="留空表示不修改" />
          </div>
          <div id="ab-webdav-fields" style="display:none">
            <label>WebDAV 地址</label>
            <input id="ab-wd-url" placeholder="https://cloud.example.com/remote.php/dav/files/you/" autocomplete="off" />
            <label>用户名</label>
            <input id="ab-wd-user" autocomplete="off" />
            <label>密码 / 应用专用密码</label>
            <input id="ab-wd-pass" type="password" autocomplete="new-password" placeholder="留空表示不修改" />
            <div class="hint" style="margin-top:6px">
              只支持 Basic 认证，请务必用 https；Nextcloud 建议生成「应用密码」而不是账号密码。
              前缀目录不存在时会自动创建（逐级 MKCOL）。
            </div>
          </div>
          <label>备份口令</label>
          <input id="ab-pass" type="password" autocomplete="new-password" placeholder="留空表示不修改" />
          <label>确认口令</label>
          <input id="ab-pass2" type="password" autocomplete="new-password" />
          <div class="hint" style="margin-top:8px">
            口令同样用于加密备份包，<b>不会回显也不可找回</b>；忘了就等于这批自动备份全部作废。
          </div>
        </div>
      </div>
      <div style="display:flex;gap:10px;margin-top:16px;flex-wrap:wrap">
        <button class="btn primary" id="ab-save">保存配置</button>
        <button class="btn" id="ab-test">测试连接</button>
        <button class="btn" id="ab-run">立即备份一次</button>
      </div>
      <div id="ab-msg" style="margin-top:12px"></div>
    </div>` : ''}
`;
}

export function bindBackup(adminReady, checkBackupPass) {
  // ===== 备份与恢复（只有管理员会渲染该卡片） =====
  if (adminReady) {
    const exportMsg = document.getElementById('bk-export-msg');
    const stamp = () => new Date().toISOString().slice(0, 16).replace(/[:T]/g, '');

    const checkPass = checkBackupPass;

    document.getElementById('bk-export').onclick = async () => {
      const p = document.getElementById('bk-pass').value;
      const p2 = document.getElementById('bk-pass2').value;
      const bad = checkPass(p, p2, true);
      if (bad) return toast(bad, true);
      const btn = document.getElementById('bk-export');
      btn.disabled = true; btn.textContent = '正在加密…';
      exportMsg.innerHTML = '';
      try {
        const pkg = await api('/backup/export', { method: 'POST', body: JSON.stringify({ passphrase: p }) });
        const text = JSON.stringify(pkg, null, 2);
        const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
        const a = document.createElement('a');
        a.href = url;
        a.download = `cf-console-backup-${stamp()}.cfbackup`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
        exportMsg.innerHTML = `<div class="hint">已导出 ${pkg.counts.users} 个用户 · ${pkg.counts.accounts} 条凭据 · ${pkg.counts.alerts} 条告警规则（加密后 ${Math.max(1, Math.round(text.length / 1024))} KB）。文件和口令请分开保管。</div>`;
        document.getElementById('bk-pass').value = '';
        document.getElementById('bk-pass2').value = '';
      } catch (e) {
        exportMsg.innerHTML = errorBox(e);
      } finally {
        btn.disabled = false; btn.textContent = '下载备份包';
      }
    };

    // 恢复分三步：检查（只读，证明口令对且包完整）→ 输入 RESTORE 确认 → 覆盖
    let loaded = null;
    const info = document.getElementById('bk-info');
    const apply = document.getElementById('bk-apply');
    const confirmEl = document.getElementById('bk-confirm');
    const restoreBtn = document.getElementById('bk-restore');

    confirmEl.oninput = () => {
      restoreBtn.disabled = confirmEl.value.trim().toUpperCase() !== 'RESTORE';
    };

    document.getElementById('bk-inspect').onclick = async () => {
      const f = document.getElementById('bk-file').files[0];
      const pass = document.getElementById('bk-rpass').value;
      info.innerHTML = '';
      apply.style.display = 'none';
      loaded = null;
      if (!f) return toast('请先选择备份文件', true);
      if (f.size > 8 * 1024 * 1024) return toast('备份文件超过 8 MB，不像是本应用的备份包', true);
      const bad = checkPass(pass, pass, false);
      if (bad) return toast(bad, true);
      let pkg;
      try { pkg = JSON.parse(await f.text()); } catch { return toast('文件不是合法的 JSON', true); }

      const btn = document.getElementById('bk-inspect');
      btn.disabled = true; btn.textContent = '正在校验…';
      try {
        const r = await api('/backup/inspect', {
          method: 'POST', body: JSON.stringify({ package: pkg, passphrase: pass }),
        });
        loaded = { pkg, passphrase: pass };
        info.innerHTML = `<div class="table-wrap"><table>
          <thead><tr><th>项目</th><th>备份内</th><th>当前实例</th></tr></thead>
          <tbody>
            <tr><td>用户</td><td><b>${esc(r.counts.users)}</b></td><td class="dim">${esc(r.current.users)}</td></tr>
            <tr><td>其中启用管理员</td><td><b>${esc(r.counts.admins)}</b></td><td class="dim">${esc(r.current.admins)}</td></tr>
            <tr><td>凭据</td><td><b>${esc(r.counts.accounts)}</b></td><td class="dim">${esc(r.current.accounts)}</td></tr>
            <tr><td>告警规则</td><td><b>${esc(r.counts.alerts)}</b></td><td class="dim">${esc(r.current.alerts)}</td></tr>
          </tbody></table></div>
          <div class="hint" style="margin-top:8px">
            备份创建于 ${esc(fmtTime(r.createdAt))}（应用 ${esc(r.appVersion || '未知版本')}）。口令正确、包结构完整，可以恢复。
          </div>`;
        apply.style.display = '';
        confirmEl.value = '';
        restoreBtn.disabled = true;
      } catch (e) {
        info.innerHTML = errorBox(e);
      } finally {
        btn.disabled = false; btn.textContent = '检查备份包';
      }
    };

    restoreBtn.onclick = async () => {
      if (!loaded) return toast('请先检查备份包', true);
      if (confirmEl.value.trim().toUpperCase() !== 'RESTORE') return toast('请输入 RESTORE 确认', true);
      restoreBtn.disabled = true; restoreBtn.textContent = '正在恢复…';
      try {
        const r = await api('/backup/restore', {
          method: 'POST', body: JSON.stringify({ package: loaded.pkg, passphrase: loaded.passphrase }),
        });
        apply.style.display = 'none';
        info.innerHTML = `<div class="hint">
          已恢复 ${r.counts.users} 个用户 · ${r.counts.accounts} 条凭据 · ${r.counts.alerts} 条告警规则；
          覆盖前的状态快照在 <code>${esc(r.snapshot.dir)}</code>。密钥已轮换，即将跳转登录。
        </div>`;
        setTimeout(() => hardLogout('已从备份恢复，请用备份时的账号密码重新登录'), 1500);
      } catch (e) {
        info.innerHTML = errorBox(e);
        restoreBtn.disabled = false; restoreBtn.textContent = '覆盖恢复';
      }
    };
  }

  // ===== 日志外发（配置在环境变量里，界面只读状态） =====
  if (adminReady) {
    const badge = document.getElementById('lf-badge');
    const box = document.getElementById('lf-box');
    api('/log-forward').then((s) => {
      const on = s.configured;
      badge.className = `badge ${on ? 'ok' : (s.disabledReason ? 'no' : 'warn')}`;
      badge.textContent = on ? `运行中 · ${s.host}` : (s.disabledReason ? '已配置但被禁用' : '未配置');
      const kinds = (s.kinds || []).map((k) => (k === 'audit' ? '审计' : k === 'alert' ? '告警历史' : k));
      box.innerHTML = `
        ${s.disabledReason ? `<div class="error-box" style="margin-bottom:12px">${esc(s.disabledReason)}</div>` : ''}
        <div class="kv-line"><span>推送内容</span><b>${esc(kinds.join(' / ') || '无')}</b></div>
        <div class="kv-line"><span>签名</span><b>${s.signed
    ? '已启用（<code>X-CFConsole-Signature</code>）' : '未启用'}</b></div>
        <div class="kv-line"><span>已投递 / 失败 / 丢弃</span><b class="mono">${s.sent} / ${s.failed} / ${s.dropped}</b></div>
        <div class="kv-line"><span>队列 / 上限</span><b class="mono">${s.queued} / ${s.queueMax}</b></div>
        <div class="kv-line"><span>最近成功</span><b>${s.lastSentAt ? fmtTime(s.lastSentAt) : '-'}</b></div>
        ${s.lastError ? `<div class="error-box" style="margin-top:10px">最近错误：${esc(s.lastError)}</div>` : ''}
        ${state.hints ? `<div class="hint" style="margin-top:10px">配置项：<code>LOG_FORWARD_URL</code> · <code>LOG_FORWARD_SECRET</code> ·
          <code>LOG_FORWARD_KINDS</code> · <code>LOG_FORWARD_QUEUE_MAX</code>（改完需重启容器）</div>` : ''}`;
    }).catch((e) => {
      badge.className = 'badge no';
      badge.textContent = '读取失败';
      box.innerHTML = errorBox(e);
    });
  }

  // ===== 自动备份（定时推到 S3 兼容存储） =====
  if (adminReady) {
    const box = document.getElementById('ab-status');
    const msg = document.getElementById('ab-msg');
    const el = (id) => document.getElementById(id);
    const kb = (bytes) => `${Math.max(1, Math.round(Number(bytes || 0) / 1024))} KB`;

    // 目标类型切换：只显示当前目标需要的字段（两套配置同时保留，切回去不用重填）
    const syncTarget = () => {
      const t = el('ab-target').value;
      el('ab-s3-fields').style.display = t === 's3' ? '' : 'none';
      el('ab-webdav-fields').style.display = t === 'webdav' ? '' : 'none';
    };

    const fillForm = (s) => {
      el('ab-interval').value = s.intervalHours;
      el('ab-retain').value = s.retain;
      el('ab-prefix').value = s.prefix || '';
      el('ab-enabled').checked = !!s.enabled;
      el('ab-target').value = s.target === 'webdav' ? 'webdav' : 's3';
      el('ab-wd-url').value = (s.webdav && s.webdav.url) || '';
      el('ab-wd-user').value = (s.webdav && s.webdav.username) || '';
      el('ab-wd-pass').value = '';
      el('ab-wd-pass').placeholder = (s.webdav && s.webdav.hasPassword)
        ? '已保存，留空表示不修改' : '密码 / 应用专用密码';
      syncTarget();
      el('ab-endpoint').value = s.s3.endpoint || '';
      el('ab-region').value = s.s3.region || 'auto';
      el('ab-bucket').value = s.s3.bucket || '';
      // 密钥类字段永不回显：留空即表示不修改
      el('ab-ak').value = '';
      el('ab-ak').placeholder = s.s3.hasAccessKey
        ? `已保存 ${s.s3.accessKeyIdMasked}，留空表示不修改`
        : 'Access Key ID';
      el('ab-sk').value = '';
      el('ab-sk').placeholder = s.s3.hasSecret ? '已保存，留空表示不修改' : 'Secret Access Key';
      // 口令由环境注入时（AUTOBACKUP_PASSPHRASE / _FILE），界面不允许改：
      // 卷里没有口令密文，才谈得上"拷走整卷也解不开远端备份"
      const managed = !!s.passphraseManaged;
      const envName = s.passphraseSource === 'cmd'
        ? 'AUTOBACKUP_PASSPHRASE_CMD'
        : (s.passphraseSource === 'file' ? 'AUTOBACKUP_PASSPHRASE_FILE' : 'AUTOBACKUP_PASSPHRASE');
      el('ab-pass').value = '';
      el('ab-pass').disabled = managed;
      el('ab-pass2').value = '';
      el('ab-pass2').disabled = managed;
      el('ab-pass').placeholder = s.passphrasePending
        ? '正在通过外部命令读取…'
        : (managed
          ? (state.hints ? `由 ${envName} 提供，界面上不可修改` : '由部署环境提供，界面上不可修改')
          : (s.hasPassphrase ? '已设置，留空表示不修改' : '至少 10 位，不要纯数字'));
    };

    const renderStatus = (s) => {
      if (s.loadError) {
        box.innerHTML = `<div class="banner warn">自动备份配置损坏，已停用：${esc(s.loadError)}</div>`;
        return;
      }
      let stateText;
      if (s.enabled && s.ready) {
        stateText = `<span class="badge ok">已启用</span> 每 ${s.intervalHours} 小时 · 保留 ${s.retain} 份` +
          (s.passphraseSource === 'stored' || !s.passphraseSource ? ''
            : (state.hints ? ' · 口令来自环境注入' : ' · 口令由部署方提供'));
      } else if (s.enabled) {
        stateText = `<span class="badge no">已启用但配置不全</span> 缺少：${esc((s.missing || []).join(' / '))}`;
      } else if (s.ready) {
        stateText = '<span class="badge info">已配置但未启用</span>';
      } else {
        stateText = '<span class="badge info">未配置</span>';
      }
      let last = '<span class="dim">还没有运行记录</span>';
      if (s.lastRun && s.lastRun.at) {
        last = s.lastRun.ok
          ? `<span class="badge ok">成功</span> ${esc(fmtTime(s.lastRun.at))} · ` +
            `<span class="mono">${esc(s.lastRun.key || '')}</span> · ${kb(s.lastRun.bytes)}` +
            (s.lastRun.pruned ? ` · 淘汰 ${s.lastRun.pruned} 份` : '')
          : `<span class="badge no">失败</span> ${esc(fmtTime(s.lastRun.at))} · ${esc(s.lastRun.error || '')}`;
      }
      // 注入了口令但不可用（文件读不到 / 不合格）时必须显式告警：
      // 否则现象是"我明明配了口令，它却一直说缺东西"，只能去翻容器日志
      const passWarn = s.passphraseError
        ? `<div class="banner warn" style="margin-bottom:10px">备份口令：${esc(s.passphraseError)}</div>`
        : '';
      box.innerHTML = `${passWarn}
        <div class="kv-line"><span>状态</span><b>${stateText}</b></div>
        <div class="kv-line"><span>上次运行</span><b>${last}</b></div>
        ${s.nextRunAt ? `<div class="kv-line"><span>下次运行</span><b>${esc(fmtTime(s.nextRunAt))}</b></div>` : ''}`;
    };

    const loadAb = async () => {
      try {
        const s = await api('/autobackup');
        renderStatus(s);
        fillForm(s);
      } catch (e) { box.innerHTML = errorBox(e); }
    };
    el('ab-target').onchange = syncTarget;
    loadAb();

    document.getElementById('ab-save').onclick = async () => {
      const interval = Number(el('ab-interval').value);
      const retain = Number(el('ab-retain').value);
      const pass = el('ab-pass').value;
      const pass2 = el('ab-pass2').value;
      if (!Number.isFinite(interval) || interval < 1 || interval > 720) return toast('备份间隔需在 1-720 小时之间', true);
      if (!Number.isFinite(retain) || retain < 1 || retain > 90) return toast('保留份数需在 1-90 之间', true);
      if (pass) {
        const bad = checkBackupPass(pass, pass2, true);
        if (bad) return toast(bad, true);
      }
      const target = el('ab-target').value === 'webdav' ? 'webdav' : 's3';
      const body = {
        intervalHours: interval,
        retain,
        prefix: el('ab-prefix').value.trim(),
        enabled: el('ab-enabled').checked,
        target,
        s3: {
          endpoint: el('ab-endpoint').value.trim(),
          region: el('ab-region').value.trim() || 'auto',
          bucket: el('ab-bucket').value.trim(),
        },
        webdav: {
          url: el('ab-wd-url').value.trim(),
          username: el('ab-wd-user').value.trim(),
        },
      };
      if (el('ab-ak').value.trim()) body.s3.accessKeyId = el('ab-ak').value.trim();
      if (el('ab-sk').value.trim()) body.s3.secret = el('ab-sk').value.trim();
      if (el('ab-wd-pass').value) body.webdav.password = el('ab-wd-pass').value;
      if (pass) body.passphrase = pass;

      const btn = document.getElementById('ab-save');
      btn.disabled = true;
      msg.innerHTML = '';
      try {
        const s = await api('/autobackup', { method: 'PUT', body: JSON.stringify(body) });
        renderStatus(s);
        fillForm(s);
        msg.innerHTML = '<div class="hint">已保存。密钥与口令字段不会回显，留空即保持不变。</div>';
        toast('自动备份配置已保存');
      } catch (e) {
        msg.innerHTML = errorBox(e);
      } finally { btn.disabled = false; }
    };

    document.getElementById('ab-test').onclick = async () => {
      const btn = document.getElementById('ab-test');
      btn.disabled = true; btn.textContent = '正在连接…';
      msg.innerHTML = '';
      try {
        const r = await api('/autobackup/test', { method: 'POST' });
        const where = r.target === 'webdav'
          ? `目录 <code>${esc(r.url)}</code>`
          : `桶 <code>${esc(r.bucket)}</code>`;
        msg.innerHTML = `<div class="hint">连接成功：${where} 前缀 <code>${esc(r.prefix)}</code> 下已有 ${r.existing} 份自动备份。</div>`;
      } catch (e) {
        msg.innerHTML = errorBox(e);
      } finally { btn.disabled = false; btn.textContent = '测试连接'; }
    };

    document.getElementById('ab-run').onclick = async () => {
      const btn = document.getElementById('ab-run');
      btn.disabled = true; btn.textContent = '正在备份…';
      msg.innerHTML = '<div class="hint">正在导出并上传…</div>';
      try {
        const r = await api('/autobackup/run', { method: 'POST' });
        msg.innerHTML = `<div class="hint">已上传 <span class="mono">${esc(r.key)}</span>` +
          `（${kb(r.bytes)} · ${r.counts.accounts} 条凭据${r.pruned ? ` · 淘汰 ${r.pruned} 份` : ''}）。</div>`;
      } catch (e) {
        msg.innerHTML = errorBox(e);
      } finally {
        btn.disabled = false; btn.textContent = '立即备份一次';
        try { renderStatus(await api('/autobackup')); } catch { /* 状态刷新失败不影响结论 */ }
      }
    };
  }
}
