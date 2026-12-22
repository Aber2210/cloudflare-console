/* Cloudflare Console — 审计展示辅助：动作中文名、摘要、窗口说明、分页（从 core.js 拆出） */
'use strict';
import { fmtDay, fmtSize } from './core-base.js';

// 审计动作的中文名：日志里存英文动作名（稳定、可检索），展示时再翻译
const AUDIT_LABELS = {
  login: '登录', logout: '登出', 'password-change': '修改密码',
  'recovered-from-backup': '数据文件损坏恢复',
  'account-add': '添加凭据', 'account-update': '修改凭据', 'account-delete': '删除凭据',
  'account-token-rotate': '轮换 Token',
  'user-add': '新增用户', 'user-update': '修改用户', 'user-delete': '删除用户',
  'user-reset-password': '重置密码',
  '2fa-setup': '生成两步验证密钥', '2fa-enable': '启用两步验证',
  '2fa-disable': '禁用两步验证', '2fa-recovery-regenerate': '重新生成恢复码', 'user-reset-2fa': '重置两步验证',
  'audit-export': '导出审计',
  'r2-creds-set': '设置 R2 密钥', 'r2-creds-clear': '清除 R2 密钥',
  'r2-put': 'R2 上传', 'r2-delete': 'R2 删除',
  'r2-put-multipart': 'R2 分片上传', 'r2-abort-multipart': 'R2 取消分片',
  'r2-lifecycle-set': 'R2 生命周期规则',
  'r2-domain-add': 'R2 绑定域名', 'r2-domain-update': 'R2 域名配置',
  'r2-domain-del': 'R2 解绑域名',
  'worker-rollback': 'Worker 版本回滚',
  cf: 'API 调用',
  'batch-purge_cache': '批量清缓存', 'batch-ssl': '批量改 SSL',
  'batch-development_mode': '批量开发模式', 'batch-always_use_https': '批量强制 HTTPS',
  'batch-security_level': '批量安全级别',
  'alert-add': '新增告警', 'alert-update': '修改告警', 'alert-delete': '删除告警',
  'alert-test': '测试告警', 'alert-run': '立即评估',
  'alert-delivered': '告警已投递', 'alert-delivery-failed': '告警投递失败',
  'alert-history-export': '导出告警历史',
  'r2-copy': 'R2 复制', 'r2-move': 'R2 移动',
  // 以下为后续功能补齐的中文名（此前只显示英文动作名）
  'kv-export': 'KV 导出', 'kv-import': 'KV 导入', 'kv-delete-batch': 'KV 批量删除',
  'backup-export': '导出备份', 'backup-restore': '恢复备份', 'backup-restore-failed': '恢复备份失败',
  'autobackup-config': '修改自动备份', 'autobackup-run': '自动备份运行',
  'r2-delete-batch': 'R2 批量删除',
};

function auditLabel(action) {
  return AUDIT_LABELS[action] || action || '-';
}

/**
 * 审计页的「我到底能查到多久以前」提示。
 * 轮转之后 totalLines 不再等于全部历史，所以必须把窗口范围与分片数一起说出来，
 * 否则用户会以为「没有匹配」等于「没发生过」。
 */
function logWindowText(d) {
  if (!d || !d.scanned) return '';
  const parts = [`回溯 ${d.scanned} 行`];
  if (d.shards > 1) parts.push(`${d.shards} 个分片`);
  const w = d.window || {};
  if (w.from && w.to) {
    // 窗口来自 UTC 时间戳，但和表格里的行一样要按本地时区呈现，否则「窗口」和「表里的行」互相打脸
    const a = fmtDay(w.from);
    const b = fmtDay(w.to);
    // 同一天就只写一次日期，否则「2026-10-25 ~ 2026-10-25」看着像 bug
    parts.push(`窗口 ${a === b ? a : `${a} ~ ${b}`}`);
  }
  parts.push('时间为本地时区');
  return `（${parts.join(' · ')}${d.truncated ? '，更早的记录已轮转或超出回溯上限' : ''}）`;
}

/** 每条审计记录的一句话摘要：不同动作关心的字段不同 */
function auditSummary(e) {
  const bits = [];
  if (e.method && e.path) bits.push(`${e.method} ${e.path}`);
  if (e.bucket) bits.push(`${e.bucket}/${e.key || ''}`);
  if (e.name) bits.push(e.name);
  if (e.target) bits.push(`对象 ${e.target}`);
  if (e.value) bits.push(`值 ${e.value}`);
  if (e.zoneCount) bits.push(`${e.zoneCount} 个域名（成功 ${e.okCount || 0}）`);
  if (e.parts) bits.push(`${e.parts} 个分片`);
  if (e.size) bits.push(fmtSize(e.size));
  if (e.scopeCount !== undefined && e.scopeAll !== undefined) {
    bits.push(e.scopeAll ? '授权全部凭据' : `授权 ${e.scopeCount} 个凭据`);
  }
  // 只有 user-update 会带 zoneMode：没有它时 zoneCount=0 会被误读成「一个域名都不允许」
  if (e.zoneMode) {
    if (e.zoneMode !== 'list') bits.push('域名范围 全部');
    else {
      const parts = [];
      if (e.zoneCount) parts.push(`${e.zoneCount} 个域名`);
      if (e.zonePatternCount) parts.push(`${e.zonePatternCount} 条通配`);
      bits.push(`域名范围 ${parts.join(' + ') || '零可见'}`);
    }
  }
  if (e.role) bits.push(`角色 ${e.role}`);
  if (e.status && e.status >= 400) bits.push(`HTTP ${e.status}`);
  if (e.error) bits.push(e.error);
  return bits.join(' · ');
}

function pagination(info, current, onPage) {
  if (!info || !info.total_pages || info.total_pages <= 1) {
    return info && info.total_count
      ? `<div class="pager"><span class="pager-info">共 ${info.total_count} 条</span></div>` : '';
  }
  return `<div class="pager">
    <button class="btn small" data-page="${current - 1}" ${current <= 1 ? 'disabled' : ''}>上一页</button>
    <span class="pager-info">第 ${current} / ${info.total_pages} 页 · 共 ${info.total_count} 条</span>
    <button class="btn small" data-page="${current + 1}" ${current >= info.total_pages ? 'disabled' : ''}>下一页</button>
  </div>`;
}

export { AUDIT_LABELS, auditLabel, logWindowText, auditSummary, pagination };
