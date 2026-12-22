// scripts/smoke/sections/index.mjs — 分域回归模块注册表（顺序即执行顺序）
import * as m01_boot_core from './m01-boot-core.mjs';
import * as m02_r2_multiuser from './m02-r2-multiuser.mjs';
import * as m03_audit_batch_alerts from './m03-audit-batch-alerts.mjs';
import * as m04_rotation_wildcard from './m04-rotation-wildcard.mjs';
import * as m05_backup_autobackup from './m05-backup-autobackup.mjs';
import * as m06_resilience_env from './m06-resilience-env.mjs';
import * as m07_observability_audit from './m07-observability-audit.mjs';
import * as m08_kv_alerts from './m08-kv-alerts.mjs';
import * as m09_r2_config_worker_alerts from './m09-r2-config-worker-alerts.mjs';
import * as m10_logforward_webdav from './m10-logforward-webdav.mjs';
import * as m11_autobackup_cmd from './m11-autobackup-cmd.mjs';
import * as m12_editor_pages from './m12-editor-pages.mjs';
import * as m13_batch_kv_rules from './m13-batch-kv-rules.mjs';
import * as m14_filter_email from './m14-filter-email.mjs';
import * as m15_pages_r2copy from './m15-pages-r2copy.mjs';
import * as m16a_wave1_f1_f13 from './m16a-wave1-f1-f13.mjs';
import * as m16b_wave1_f2_f29 from './m16b-wave1-f2-f29.mjs';
import * as m17_wave2 from './m17-wave2.mjs';
import * as m18_wave3_kv_abort from './m18-wave3-kv-abort.mjs';

export const SECTION_MODULES = [
  { name: 'm01-boot-core', run: m01_boot_core.run },
  { name: 'm02-r2-multiuser', run: m02_r2_multiuser.run },
  { name: 'm03-audit-batch-alerts', run: m03_audit_batch_alerts.run },
  { name: 'm04-rotation-wildcard', run: m04_rotation_wildcard.run },
  { name: 'm05-backup-autobackup', run: m05_backup_autobackup.run },
  { name: 'm06-resilience-env', run: m06_resilience_env.run },
  { name: 'm07-observability-audit', run: m07_observability_audit.run },
  { name: 'm08-kv-alerts', run: m08_kv_alerts.run },
  { name: 'm09-r2-config-worker-alerts', run: m09_r2_config_worker_alerts.run },
  { name: 'm10-logforward-webdav', run: m10_logforward_webdav.run },
  { name: 'm11-autobackup-cmd', run: m11_autobackup_cmd.run },
  { name: 'm12-editor-pages', run: m12_editor_pages.run },
  { name: 'm13-batch-kv-rules', run: m13_batch_kv_rules.run },
  { name: 'm14-filter-email', run: m14_filter_email.run },
  { name: 'm15-pages-r2copy', run: m15_pages_r2copy.run },
  { name: 'm16a-wave1-f1-f13', run: m16a_wave1_f1_f13.run },
  { name: 'm16b-wave1-f2-f29', run: m16b_wave1_f2_f29.run },
  { name: 'm17-wave2', run: m17_wave2.run },
  { name: 'm18-wave3-kv-abort', run: m18_wave3_kv_abort.run },
];
