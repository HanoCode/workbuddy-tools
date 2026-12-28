'use strict';
// groups.js —— 账号分组：分组 CRUD + 账号归属 + 按组过滤（不改凭据、不影响切换语义）。
const path = require('node:path');
const { DATA_DIR, atomicWrite, readJson } = require('./core.js');
const pool = require('./pool.js');

const FILE = path.join(DATA_DIR, 'groups.json');
const MAX_GROUPS = 50;
// 拒绝 __proto__/constructor/prototype 作为分组 id：赋值会触发原型链 setter，JSON.stringify 静默丢失
const ID_RE = /^(?!__proto__$|constructor$|prototype$)[A-Za-z0-9_-]{1,48}$/;

function read() {
  const j = readJson(FILE, {}) || {};
  return { groups: j.groups && typeof j.groups === 'object' ? j.groups : {}, activeGroup: typeof j.activeGroup === 'string' ? j.activeGroup : '' };
}
function write(s) { atomicWrite(FILE, JSON.stringify(s, null, 2), 0o600); }
// 与 scheduler 配置镜像 activeGroup，保证分组筛选和设置页一致
function mirrorActive(gid) { require('./scheduler.js').saveConfig({ activeGroup: String(gid || '') }); }
function cleanName(s) { return String(s || '').trim().slice(0, 40); }

function list() {
  const s = read();
  const counts = {};
  for (const a of pool.listAccounts()) if (a.group) counts[a.group] = (counts[a.group] || 0) + 1;
  return {
    ok: true,
    activeGroup: s.activeGroup && s.groups[s.activeGroup] ? s.activeGroup : '',
    groups: Object.entries(s.groups).map(([id, g]) => ({ id, name: String(g.name || id), color: String(g.color || ''), count: counts[id] || 0, createdAt: g.createdAt || null })),
  };
}

function create(patch) {
  const name = cleanName(patch && patch.name);
  if (!name) return { ok: false, error: '分组名称不能为空' };
  const s = read();
  if (Object.keys(s.groups).length >= MAX_GROUPS) return { ok: false, error: `分组数量上限 ${MAX_GROUPS}` };
  const base = (patch && patch.id && ID_RE.test(String(patch.id))) ? String(patch.id) : 'g' + Date.now().toString(36);
  let id = base, n = 1;
  while (s.groups[id]) id = base + '_' + (++n);
  s.groups[id] = { name, color: cleanName(patch && patch.color).slice(0, 24), createdAt: Date.now() };
  write(s);
  return { ok: true, id, ...s.groups[id], count: 0 };
}

function update(id, patch) {
  const s = read();
  if (!s.groups[id]) return { ok: false, error: '分组不存在' };
  const name = patch && patch.name !== undefined ? cleanName(patch.name) : s.groups[id].name;
  if (!name) return { ok: false, error: '分组名称不能为空' };
  s.groups[id] = { ...s.groups[id], name, color: patch && patch.color !== undefined ? cleanName(patch.color).slice(0, 24) : (s.groups[id].color || '') };
  write(s);
  return { ok: true, id, ...s.groups[id] };
}

function remove(id) {
  const s = read();
  if (!s.groups[id]) return { ok: false, error: '分组不存在' };
  delete s.groups[id];
  if (s.activeGroup === id) { s.activeGroup = ''; mirrorActive(''); }
  write(s);
  // 清除成员归属（只动 meta，不碰凭据）
  let cleared = 0;
  for (const a of pool.listAccounts()) {
    if (a.group === id) { pool.setAccountFlags(a.uid, { group: '' }); cleared++; }
  }
  return { ok: true, id, cleared };
}

function setActive(id) {
  const s = read();
  const gid = String(id || '');
  if (gid && !s.groups[gid]) return { ok: false, error: '分组不存在' };
  s.activeGroup = gid;
  write(s);
  mirrorActive(gid);
  return { ok: true, activeGroup: gid };
}

function setAccountGroup(uid, id) {
  const gid = String(id || '');
  if (!uid) return { ok: false, error: '缺少账号' };
  if (gid && !read().groups[gid]) return { ok: false, error: '分组不存在' };
  return pool.setAccountFlags(uid, { group: gid });
}

function filterAccounts(accounts, group) {
  const gid = String(group || '');
  if (!gid) return accounts;
  return accounts.filter((a) => a.group === gid);
}

// import 用：整体替换分组表（仅白名单字段，导入方负责备份）
function replaceAll(groupsObj, activeGroup) {
  const s = read();
  const next = {};
  for (const [id, g] of Object.entries(groupsObj || {})) {
    if (!ID_RE.test(String(id)) || !g || typeof g !== 'object') continue;
    next[id] = { name: cleanName(g.name) || id, color: cleanName(g.color).slice(0, 24), createdAt: Number(g.createdAt) || Date.now() };
  }
  s.groups = next;
  s.activeGroup = activeGroup && next[activeGroup] ? activeGroup : '';
  write(s);
  mirrorActive(s.activeGroup);
  return { ok: true, count: Object.keys(next).length };
}

module.exports = { FILE, list, create, update, remove, setActive, setAccountGroup, filterAccounts, replaceAll, read };
