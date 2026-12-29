'use strict';
// config-pack.js —— 配置包导出/导入（只含设置与偏好，绝不含凭据/令牌/密钥）。
// 导入流程：校验 → 预览 → 备份当前配置到回收站 → 应用白名单字段。
const fs = require('node:fs');
const path = require('node:path');
const { DATA_DIR, atomicWrite, readJson, log } = require('./core.js');
const scheduler = require('./scheduler.js');
const groups = require('./groups.js');
const pool = require('./pool.js');
const trash = require('./trash.js');
const models = require('./models.js');

const FORMAT = 'workbuddy-tools-config';
const VERSION = 1;
const SETTINGS_WHITELIST = ['autoCheckin', 'tickMinutes', 'keepLimit', 'checkinAfter', 'autoSwitch', 'autoSwitchCooldownSec', 'autoRewardsSweep', 'autoTokenRefresh', 'tokenRefreshHours', 'autoKeepalive', 'repairDirs', 'selectStrategy', 'creditFloor', 'expiringSoonHours', 'idleWeightPerHour', 'idleWeightMax', 'cooldownSec', 'scheduleJitterMin', 'scheduleTimes', 'excludeUids', 'roundBudgetSec', 'allowTasks', 'skipTasks'];
const META_WHITELIST = ['note', 'sticky', 'disabled', 'group', 'skipTasks'];

function exportPack() {
  const cfg = scheduler.loadConfig();
  const settings = {};
  for (const k of SETTINGS_WHITELIST) if (cfg[k] !== undefined) settings[k] = cfg[k];
  const meta = pool.metaRead();
  const accountMeta = {};
  for (const [uid, m] of Object.entries(meta.accounts || {})) {
    const p = {};
    for (const k of META_WHITELIST) if (m[k] !== undefined) p[k] = m[k];
    if (Object.keys(p).length) accountMeta[uid] = p;
  }
  const providers = (models.list().providers || []).map((p) => ({
    pid: p.pid, name: p.name, baseUrl: p.baseUrl, models: p.models || [], capabilities: p.capabilities || {},
  }));
  const g = groups.read();
  return {
    ok: true,
    pack: {
      format: FORMAT, version: VERSION, exportedAt: Date.now(),
      settings, groups: g.groups, activeGroup: g.activeGroup, accountMeta, providers,
      note: '配置包不含登录凭据、令牌或模型 API 密钥；导入新供应商后需在面板补填密钥。',
    },
  };
}

function validate(pack) {
  if (!pack || typeof pack !== 'object') return { ok: false, error: '配置包格式无效' };
  if (pack.format !== FORMAT || Number(pack.version) !== VERSION) return { ok: false, error: '不是受支持的 WorkBuddy Tools 配置包' };
  if (pack.settings && typeof pack.settings !== 'object') return { ok: false, error: 'settings 字段无效' };
  if (pack.groups && typeof pack.groups !== 'object') return { ok: false, error: 'groups 字段无效' };
  if (pack.accountMeta && typeof pack.accountMeta !== 'object') return { ok: false, error: 'accountMeta 字段无效' };
  if (pack.providers && !Array.isArray(pack.providers)) return { ok: false, error: 'providers 字段无效' };
  return { ok: true };
}

function preview(pack) {
  const v = validate(pack);
  if (!v.ok) return v;
  const cur = scheduler.loadConfig();
  const settingsDiff = {};
  for (const [k, val] of Object.entries(pack.settings || {})) {
    if (!SETTINGS_WHITELIST.includes(k)) continue;
    if (JSON.stringify(cur[k]) !== JSON.stringify(val)) settingsDiff[k] = { from: cur[k] ?? null, to: val };
  }
  const meta = pool.metaRead();
  const accountDiff = {};
  for (const [uid, patch] of Object.entries(pack.accountMeta || {})) {
    if (!/^[A-Za-z0-9_.-]{1,128}$/.test(uid) || !patch || typeof patch !== 'object') continue;
    const curMeta = (meta.accounts || {})[uid] || {};
    const d = {};
    for (const k of META_WHITELIST) if (patch[k] !== undefined && JSON.stringify(curMeta[k]) !== JSON.stringify(patch[k])) d[k] = patch[k];
    if (Object.keys(d).length) accountDiff[uid] = d;
  }
  const existingPids = new Set((models.list().providers || []).map((p) => p.pid));
  const newProviders = (pack.providers || []).filter((p) => p && p.name && p.baseUrl && !existingPids.has(p.pid));
  return {
    ok: true, preview: true,
    changes: {
      settings: settingsDiff,
      settingsCount: Object.keys(settingsDiff).length,
      groups: Object.keys(pack.groups || {}).length,
      accountMetaCount: Object.keys(accountDiff).length,
      accountMeta: accountDiff,
      newProviders: newProviders.length,
    },
    warnings: newProviders.length ? ['新增供应商不含 API 密钥，导入后请在「模型」页补填'] : [],
  };
}

function importPack(pack, { confirm = false } = {}) {
  const p = preview(pack);
  if (!p.ok) return p;
  if (!confirm) return p;
  // 导入前备份当前配置到回收站（可恢复）；全新安装无文件可备份时直接继续（原先误判失败中止）
  const files = [path.join(DATA_DIR, 'config.json'), groups.FILE, path.join(DATA_DIR, 'meta.json')].filter((f) => fs.existsSync(f));
  if (files.length) {
    const backup = trash.put('config', files, { label: '配置包导入前备份' });
    if (!backup.ok) return { ok: false, error: '配置备份失败，已中止导入: ' + backup.error };
  }

  const safeSettings = {};
  for (const [k, v] of Object.entries(pack.settings || {})) if (SETTINGS_WHITELIST.includes(k)) safeSettings[k] = v;
  const applied = scheduler.saveConfig(safeSettings);
  if (pack.groups) groups.replaceAll(pack.groups, pack.activeGroup || '');
  let accountUpdated = 0;
  const meta = pool.metaRead();
  meta.accounts = meta.accounts || {};
  for (const [uid, patch] of Object.entries(pack.accountMeta || {})) {
    if (!/^[A-Za-z0-9_.-]{1,128}$/.test(uid) || !patch || typeof patch !== 'object') continue;
    const target = meta.accounts[uid] || { uid, rawUid: uid };
    for (const k of META_WHITELIST) if (patch[k] !== undefined) target[k] = patch[k];
    meta.accounts[uid] = target;
    accountUpdated++;
  }
  pool.metaWrite(meta);
  let providerAdded = 0;
  for (const pr of pack.providers || []) {
    if (!pr || !pr.name || !pr.baseUrl) continue;
    const caps = pr.capabilities || {};
    const r = models.addProvider({
      name: pr.name, baseUrl: pr.baseUrl, models: pr.models || [], pid: pr.pid,
      supportsImages: caps.images === true, supportsReasoning: caps.reasoning !== false, supportsToolCall: caps.toolCall !== false,
    });
    if (r.ok) providerAdded++;
  }
  log('config-pack', `导入配置包：设置 ${Object.keys(safeSettings).length} · 分组 ${Object.keys(pack.groups || {}).length} · 账号 ${accountUpdated} · 供应商 ${providerAdded} · 备份 ${backup.id}`);
  return { ok: true, backup: backup.id, settings: applied, accountUpdated, providerAdded, changes: p.changes };
}

module.exports = { FORMAT, VERSION, SETTINGS_WHITELIST, exportPack, validate, preview, importPack };
