'use strict';
// ratelimit.js —— 模型限流台账与预计解封时间（原版 model_rate_limit_records 语义，零注入版）。
// 数据来源：
//   1) adapter.officialJson 的自动观测：任何官方调用返回 code 6000（模型用量限制）/ 6004（频率限制）时自动入账；
//      resetAt 完全来自官方错误体（本地不推算），支持秒/毫秒时间戳；
//   2) 面板/控制台主动上报（POST /api/ratelimit/report，原版页面捕获通道的等价入口）。
// 跨账号判定：同 modelId + resetAt + code 在别的账号也出现过 → 判定为「模型全局限制」。
// 安全边界：只存 uid / model / resetAt / code；不存任何消息内容或令牌。
const path = require('node:path');
const { DATA_DIR, atomicWrite, readJson, log } = require('./core.js');

const FILE = path.join(DATA_DIR, 'ratelimit.json');
const CODES = new Set([6000, 6004]);
const MAX_RECORDS = 500;

function read() {
  const raw = readJson(FILE, null) || {};
  const records = Array.isArray(raw.records) ? raw.records.filter((r) => r && typeof r === 'object') : [];
  return { records };
}
function write(s) { atomicWrite(FILE, JSON.stringify({ records: s.records.slice(0, MAX_RECORDS) }), 0o600); }

function sanitize(inp) {
  const now = Date.now();
  const reasonCode = Number(inp.reasonCode);
  if (!CODES.has(reasonCode)) return { ok: false, error: '仅支持限流 code 6000（用量限制）与 6004（频率限制）' };
  const resetAt = inp.resetAt === null || inp.resetAt === undefined || inp.resetAt === '' ? null : Number(inp.resetAt);
  if (resetAt !== null && (!Number.isSafeInteger(resetAt) || resetAt < now - 86400000 || resetAt > now + 90 * 86400000)) return { ok: false, error: 'resetAt 超出合理范围' };
  const modelId = String(inp.modelId || '').slice(0, 120).trim();
  if (!modelId) return { ok: false, error: '缺少 modelId' };
  return {
    ok: true, record: {
      uid: inp.uid ? String(inp.uid).slice(0, 128) : null,
      modelId, modelName: String(inp.modelName || '').slice(0, 120),
      resetAt, reasonCode, observedAt: Date.now(), source: String(inp.source || 'report').slice(0, 60),
    },
  };
}

function record(inp) {
  const s = sanitize(inp || {});
  if (!s.ok) return s;
  const r = s.record;
  const db = read();
  // 去重：同 uid + model + resetAt + code 只留最新
  const dup = db.records.find((x) => x.uid === r.uid && x.modelId === r.modelId && x.resetAt === r.resetAt && x.reasonCode === r.reasonCode);
  if (dup) { dup.observedAt = r.observedAt; dup.modelName = r.modelName || dup.modelName; dup.source = r.source; }
  else db.records.unshift(r);
  // 清理：已过期超过 1 天的、超过 30 天的
  const now = Date.now();
  db.records = db.records.filter((x) => now - (x.observedAt || 0) < 30 * 86400000 && !(x.resetAt && now - x.resetAt > 86400000));
  write(db);
  if (!dup) log('ratelimit', `记录限流 uid=${String(r.uid || '').slice(0, 8)} model=${r.modelId} code=${r.reasonCode} resetAt=${r.resetAt || '未知'}`);
  return { ok: true, record: r, deduped: !!dup };
}

// 同模型同 resetAt 是否已在别的账号出现（模型全局限流判定）；records 可传入复用，避免逐条重读文件
function hasElsewhereIn(records, { uid, modelId, resetAt, reasonCode }) {
  if (!modelId || resetAt === null || resetAt === undefined) return false;
  const now = Date.now();
  return records.some((x) => x.uid !== uid && x.modelId === modelId && x.resetAt === Number(resetAt) && (x.resetAt || 0) > now && (!reasonCode || x.reasonCode === Number(reasonCode)));
}
function hasElsewhere(opts) { return hasElsewhereIn(read().records, opts); }

function list({ uid, activeOnly = true } = {}) {
  const now = Date.now();
  const s = read();
  const items = s.records
    .filter((r) => (!uid || r.uid === uid))
    .filter((r) => !activeOnly || r.resetAt === null || r.resetAt > now)
    .map((r) => ({ ...r, active: r.resetAt === null || r.resetAt > now, global: hasElsewhereIn(s.records, { uid: r.uid, modelId: r.modelId, resetAt: r.resetAt, reasonCode: r.reasonCode }), remainingMin: r.resetAt ? Math.max(0, Math.round((r.resetAt - now) / 60000)) : null }))
    .sort((a, b) => (a.resetAt || Infinity) - (b.resetAt || Infinity));
  const byUid = {};
  for (const r of items) { if (!r.uid) continue; (byUid[r.uid] = byUid[r.uid] || []).push({ modelId: r.modelId, modelName: r.modelName, resetAt: r.resetAt, reasonCode: r.reasonCode, global: r.global }); }
  return { ok: true, now, active: items.length, total: s.records.length, items: items.slice(0, 100), byUid };
}

function clear({ uid, modelId } = {}) {
  const s = read();
  const before = s.records.length;
  s.records = s.records.filter((r) => !((!uid || r.uid === uid) && (!modelId || r.modelId === modelId)));
  write(s);
  return { ok: true, removed: before - s.records.length };
}

// 定时清理：过期记录（resetAt 已过 1 天或观测超过 days 天）——无新记录写入时也保证文件不膨胀
function pruneState({ days = 30 } = {}) {
  const db = read(); const now = Date.now(); const before = db.records.length;
  db.records = db.records.filter((x) => now - (x.observedAt || 0) < days * 86400000 && !(x.resetAt && now - x.resetAt > 86400000));
  if (db.records.length !== before) write(db);
  return before - db.records.length;
}

module.exports = { pruneState, record, list, clear, hasElsewhere, CODES };
