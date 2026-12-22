// store.js — 持久化门面（装配 store/* 模块，对外 API 与历史版本保持一致）
'use strict';
const fsx = require('./store/fsx');
const config = require('./store/config');
const zonePatterns = require('./store/zone-patterns');
const accounts = require('./store/accounts');
const users = require('./store/users');
const jsonl = require('./store/jsonl');
const audit = require('./store/audit');
const alerts = require('./store/alerts');
const backup = require('./store/backup');

process.once('exit', () => { jsonl.flushAuditAnchorOnExit(); });

module.exports = {
  WRITE_AREAS: users.WRITE_AREAS,
  DEFAULT_WRITE_AREAS: users.DEFAULT_WRITE_AREAS,
  sanitizeWriteAreas: users.sanitizeWriteAreas,
  loadConfig: config.loadConfig,
  saveConfig: config.saveConfig,
  getConfig: config.getConfig,
  listAccounts: accounts.listAccounts,
  addAccount: accounts.addAccount,
  updateAccount: accounts.updateAccount,
  replaceToken: accounts.replaceToken,
  removeAccount: accounts.removeAccount,
  setVerified: accounts.setVerified,
  getAccountToken: accounts.getAccountToken,
  findRaw: accounts.findRaw,
  publicAccount: accounts.publicAccount,
  setR2Creds: accounts.setR2Creds,
  getR2Creds: accounts.getR2Creds,
  clearR2Creds: accounts.clearR2Creds,
  listUsers: users.listUsers,
  findUserByName: users.findUserByName,
  findUserById: users.findUserById,
  addUser: users.addUser,
  updateUser: users.updateUser,
  setUserPassword: users.setUserPassword,
  upgradeUserPassIfNeeded: users.upgradeUserPassIfNeeded,
  bumpUserSession: users.bumpUserSession,
  touchLogin: users.touchLogin,
  removeUser: users.removeUser,
  countAdmins: users.countAdmins,
  userCanAccessAccount: accounts.userCanAccessAccount,
  zoneAllowList: accounts.zoneAllowList,
  zonePatterns: accounts.zonePatterns,
  userCanAccessZone: accounts.userCanAccessZone,
  matchZonePattern: zonePatterns.matchZonePattern,
  normalizeZonePatterns: zonePatterns.normalizeZonePatterns,
  MAX_ZONE_PATTERNS: zonePatterns.MAX_ZONE_PATTERNS,
  setAuditSink: audit.setAuditSink,
  audit: audit.audit,
  queryAudit: audit.queryAudit,
  auditToCsv: audit.auditToCsv,
  AUDIT_CSV_COLUMNS: audit.AUDIT_CSV_COLUMNS,
  queryAlertHistory: audit.queryAlertHistory,
  alertHistoryToCsv: audit.alertHistoryToCsv,
  ALERT_HISTORY_CSV_COLUMNS: audit.ALERT_HISTORY_CSV_COLUMNS,
  ALERT_HISTORY_STATUSES: audit.ALERT_HISTORY_STATUSES,
  listAlerts: alerts.listAlerts,
  findAlert: alerts.findAlert,
  addAlert: alerts.addAlert,
  updateAlert: alerts.updateAlert,
  removeAlert: alerts.removeAlert,
  recordAlertRun: alerts.recordAlertRun,
  publicAlert: alerts.publicAlert,
  dumpState: backup.dumpState,
  replaceState: backup.replaceState,
  snapshotState: backup.snapshotState,
  reloadState: backup.reloadState,
  readDataFile: backup.readDataFile,
  writeDataFile: backup.writeDataFile,
  sealField: backup.sealField,
  openField: backup.openField,
  getRecoveries: fsx.getRecoveries,
  verifyAuditChain: jsonl.verifyAuditChain,
  getStateEpoch: config.getStateEpoch,
  initAuditAnchor: jsonl.initAuditAnchor,
  DATA_DIR: fsx.DATA_DIR,
};
