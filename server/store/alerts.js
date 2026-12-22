// store/alerts.js — 告警规则持久化（alerts.json）与最近运行结果
'use strict';
const clock = require('../clock');
const { randomId } = require('../crypto');
const { ALERTS_FILE, readJson, writeJson } = require('./fsx');
const { appendAlertEvent, ALERT_HISTORY_STATUSES } = require('./audit');

// ---------- 告警规则 ----------
let alerts = null;

function loadAlerts() {
  if (alerts !== null) return alerts;
  alerts = readJson(ALERTS_FILE, []);
  if (!Array.isArray(alerts)) {
    throw new Error('alerts.json 结构异常（应为数组），服务停止以避免覆盖数据。');
  }
  return alerts;
}

function saveAlerts() { writeJson(ALERTS_FILE, alerts); }

function publicAlert(r) {
  return {
    id: r.id,
    name: r.name,
    type: r.type,
    enabled: r.enabled !== false,
    threshold: r.threshold,
    accountIds: Array.isArray(r.accountIds) ? [...r.accountIds] : null,
    webhookUrl: r.webhookUrl,
    cooldownMs: r.cooldownMs,
    createdAt: r.createdAt,
    lastCheckedAt: r.lastCheckedAt || null,
    lastFiredAt: r.lastFiredAt || null,
    fireCount: r.fireCount || 0,
    lastResult: r.lastResult || null,
  };
}

function listAlerts() { return loadAlerts().map(publicAlert); }

function findAlert(id) { return loadAlerts().find((r) => r.id === id) || null; }

function addAlert(fields) {
  const rec = {
    id: randomId(),
    name: fields.name,
    type: fields.type,
    enabled: fields.enabled !== false,
    threshold: fields.threshold,
    accountIds: Array.isArray(fields.accountIds) ? [...fields.accountIds] : null,
    webhookUrl: fields.webhookUrl,
    cooldownMs: fields.cooldownMs,
    fireCount: 0,
    createdAt: clock.iso(),
    lastCheckedAt: null,
    lastFiredAt: null,
    lastResult: null,
  };
  loadAlerts().push(rec);
  saveAlerts();
  return publicAlert(rec);
}

function updateAlert(id, patch) {
  const rec = findAlert(id);
  if (!rec) return null;
  for (const k of ['name', 'type', 'threshold', 'webhookUrl', 'cooldownMs']) {
    if (patch[k] !== undefined) rec[k] = patch[k];
  }
  if (patch.enabled !== undefined) rec.enabled = !!patch.enabled;
  if (patch.accountIds !== undefined) {
    rec.accountIds = Array.isArray(patch.accountIds) ? [...patch.accountIds] : null;
  }
  saveAlerts();
  return publicAlert(rec);
}

function removeAlert(id) {
  const list = loadAlerts();
  const idx = list.findIndex((r) => r.id === id);
  if (idx < 0) return false;
  list.splice(idx, 1);
  saveAlerts();
  return true;
}

/** 记录一次评估结果；fired 为真时同时累计触发次数与时间（冷却窗口据此计算） */
function recordAlertRun(id, { fired, result }) {
  const rec = findAlert(id);
  if (!rec) return null;
  rec.lastCheckedAt = clock.iso();
  rec.lastResult = result;
  if (fired) {
    rec.lastFiredAt = rec.lastCheckedAt;
    rec.fireCount = (rec.fireCount || 0) + 1;
  }
  // 历史只在「值得回看」的状态下落盘，避免每轮未命中的记录把时间线冲成噪声
  if (result && ALERT_HISTORY_STATUSES.includes(result.status)) appendAlertEvent(rec, result);
  saveAlerts();
  return publicAlert(rec);
}

/** 删除凭据时同步清理告警规则里的引用，否则规则会一直"检查一个不存在的账户" */
function pruneAlertAccount(id) {
  let changed = false;
  loadAlerts().forEach((r) => {
    if (Array.isArray(r.accountIds) && r.accountIds.includes(id)) {
      r.accountIds = r.accountIds.filter((x) => x !== id);
      changed = true;
    }
  });
  if (changed) saveAlerts();
}

function resetAlertsCache() { alerts = null; }


module.exports = {
  loadAlerts, saveAlerts, publicAlert, listAlerts, findAlert, addAlert, updateAlert,
  removeAlert, recordAlertRun, pruneAlertAccount, resetAlertsCache,
};
