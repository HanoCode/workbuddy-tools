'use strict';
// models.js —— 外部模型管理（供应商模式，参考 Magpie 的 provider → 多模型组织）。
// 官方 ~/.workbuddy/models.json 是「扁平模型数组」（每模型一条：id/name/capabilities/url/vendor/apiKey），
// 本模块在其上做供应商分组：台账 models-managed.json（0600）记 provider{baseUrl,apiKey,models,written[]}，
// 写官方文件时每个模型展开一条（vendor=供应商名）；删除按 written 精确回收。
// 连通测试与「获取模型列表」由 daemon 直连（OpenAI 兼容：POST /chat/completions、GET /models）。
// 安全边界：台账含 apiKey（0600）；API 响应永不回传 apiKey（只有 hasKey）。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DATA_DIR, atomicWrite, readJson, log } = require('./core.js');

const MODELS_FILE = require('./adapter.js').MODELS_FILE;
const MANAGED_FILE = path.join(DATA_DIR, 'models-managed.json');

// ---- 台账（兼容旧扁平结构：旧条目归并为一个「导入的模型」供应商） ----
function managedRead() {
  const j = readJson(MANAGED_FILE, null);
  if (j && j.providers && typeof j.providers === 'object') return j;
  const out = { providers: {}, seq: Math.floor(Date.now() / 1000) };
  if (j && typeof j === 'object' && !Array.isArray(j)) {
    const entries = Object.entries(j).filter(([, v]) => v && typeof v === 'object' && typeof v.url === 'string');
    if (entries.length) {
      out.providers.legacy = {
        pid: 'legacy', name: '导入的模型',
        baseUrl: entries[0][1].url.replace(/\/chat\/completions.*$/, ''),
        apiKey: '', capabilities: { images: false, reasoning: true, toolCall: true },
        models: entries.map(([id, v]) => String(v.name || id)),
        written: entries.map(([id]) => id),
        createdAt: Date.now(),
      };
    }
  }
  return out;
}
function managedWrite(m) { atomicWrite(MANAGED_FILE, JSON.stringify(m, null, 2), 0o600); }

function officialRead() {
  try {
    const arr = JSON.parse(fs.readFileSync(MODELS_FILE, 'utf8'));
    return Array.isArray(arr) ? arr : [];
  } catch (_) { return []; }
}

function officialWrite(arr) {
  fs.mkdirSync(path.dirname(MODELS_FILE), { recursive: true });
  atomicWrite(MODELS_FILE, JSON.stringify(arr, null, 2), 0o600);
}

// baseUrl → chat/completions 端点；models 端点同理
function joinUrl(baseUrl, tail) {
  let b = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (tail === '/chat/completions' && /\/chat\/completions$/.test(b)) return b;
  if (tail === '/models' && /\/models$/.test(b)) return b;
  return b + tail;
}

function slugify(name) {
  return String(name || '').toLowerCase().trim().replace(/[^a-z0-9\u4e00-\u9fa5._-]+/g, '-').replace(/^-+|-+$/g, '') || 'provider';
}

// 供应商内模型 → 官方条目 id（全局唯一：冲突时加供应商前缀）
function uniqueModelId(model, providerName, ownedIds) {
  const base = String(model).trim();
  const official = officialRead();
  const taken = new Set(official.map((m) => m.id).filter((id) => !ownedIds.has(id)));
  if (!taken.has(base)) return base;
  const prefix = slugify(providerName).slice(0, 16) || 'ext';
  let candidate = `${prefix}-${base}`;
  let i = 2;
  while (taken.has(candidate)) candidate = `${prefix}-${base}-${i++}`;
  return candidate;
}

// ---- 列表：providers + 官方条目预览（官方条目可能上千，只回预览避免响应过大） ----
function list() {
  const managed = managedRead();
  const official = officialRead();
  const owned = new Set();
  for (const p of Object.values(managed.providers)) (p.written || []).forEach((id) => owned.add(id));
  const preview = official.filter((m) => !owned.has(m.id)).slice(0, 40).map((m) => ({
    id: String(m.id || ''), name: String(m.name || m.id || ''), vendor: String(m.vendor || ''), url: String(m.url || ''),
  }));
  return {
    ok: true,
    file: MODELS_FILE,
    officialCount: official.length - owned.size,
    officialPreview: preview,
    providers: Object.values(managed.providers).map((p) => ({
      pid: p.pid, name: p.name, baseUrl: p.baseUrl, models: p.models || [],
      hasKey: !!p.apiKey,
      capabilities: p.capabilities || { images: false, reasoning: true, toolCall: true },
      written: p.written || [],
      createdAt: p.createdAt || null,
    })),
  };
}

// ---- 新增/编辑供应商：models[] 每项展开写官方一条 ----
function addProvider(payload) {
  const name = String(payload.name || '').trim();
  const baseUrl = String(payload.baseUrl || '').trim();
  let apiKey = String(payload.apiKey || '').trim();
  const models = Array.from(new Set((Array.isArray(payload.models) ? payload.models : String(payload.models || '').split(','))
    .map((s) => String(s).trim()).filter(Boolean)));
  if (!name) return { ok: false, error: '缺少供应商名称' };
  if (!/^https?:\/\//i.test(baseUrl)) return { ok: false, error: 'Base URL 需以 http(s):// 开头' };
  if (!models.length) return { ok: false, error: '至少填写一个模型 ID' };

  const managed = managedRead();
  let pid = String(payload.pid || '').trim();
  if (pid && !managed.providers[pid]) return { ok: false, error: '要编辑的供应商不存在' };
  if (!pid) {
    pid = 'p' + (managed.seq = (managed.seq || 0) + 1).toString(36) + Math.random().toString(36).slice(2, 6);
  }
  const capabilities = {
    images: payload.supportsImages === true,
    reasoning: payload.supportsReasoning !== false,
    toolCall: payload.supportsToolCall !== false,
  };
  const chatUrl = joinUrl(baseUrl, '/chat/completions');

  // 先移除该供应商旧条目（编辑场景），再写入新条目
  const ownedIds = new Set();
  for (const p of Object.values(managed.providers)) (p.written || []).forEach((id) => ownedIds.add(id));
  const prev = managed.providers[pid];
  if (!apiKey && prev && prev.apiKey) apiKey = prev.apiKey; // 编辑时密钥留空 → 沿用旧值
  const ownOld = new Set((prev && prev.written) || []);
  let official = officialRead().filter((m) => !ownOld.has(m.id));

  const written = [];
  for (const model of models) {
    const id = uniqueModelId(model, name, ownedIds);
    ownedIds.add(id);
    const entry = {
      id, name: model,
      supportsImages: capabilities.images,
      supportsReasoning: capabilities.reasoning,
      supportsToolCall: capabilities.toolCall,
      url: chatUrl, vendor: name,
    };
    if (apiKey) entry.apiKey = apiKey;
    official.push(entry);
    written.push(id);
  }
  officialWrite(official);

  managed.providers[pid] = {
    pid, name, baseUrl, apiKey, capabilities, models, written,
    updatedAt: Date.now(), createdAt: (prev && prev.createdAt) || Date.now(),
  };
  managedWrite(managed);
  log('models', `供应商已保存 ${name}（${models.length} 模型）→ ${path.basename(MODELS_FILE)}`);
  return { ok: true, pid, written, note: '已写入官方 models.json；客户端重启后模型列表可见' };
}

function removeProvider(pid) {
  const managed = managedRead();
  const p = managed.providers[pid];
  if (!p) return { ok: false, error: '供应商不存在' };
  const written = new Set(p.written || []);
  officialWrite(officialRead().filter((m) => !written.has(m.id)));
  delete managed.providers[pid];
  managedWrite(managed);
  log('models', `供应商已移除 ${p.name}（回收 ${(p.written || []).length} 条）`);
  return { ok: true };
}

// ---- 获取模型列表（OpenAI 兼容 GET /models） ----
async function fetchModels({ url, apiKey }) {
  let base = String(url || '').trim();
  if (!/^https?:\/\//i.test(base)) return { ok: false, error: 'URL 需以 http(s):// 开头' };
  base = joinUrl(base, '/models');
  try {
    const r = await fetch(base, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(15000),
    });
    let j = null; try { j = await r.json(); } catch (_) {}
    if (!r.ok) return { ok: false, error: `HTTP ${r.status} ${String((j && (j.error && j.error.message)) || j && j.message || '').slice(0, 120)}` };
    const arr = (j && (j.data || j.models)) || j;
    const ids = (Array.isArray(arr) ? arr : [])
      .map((m) => (typeof m === 'string' ? m : m && m.id))
      .filter((id) => typeof id === 'string' && id).slice(0, 200);
    if (!ids.length) return { ok: false, error: '响应中未找到模型列表' };
    return { ok: true, models: ids };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ---- 连通测试：pid（台账取参）或 inline {url, apiKey, models[]}；逐模型顺序测 ----
async function testProvider(payload = {}) {
  let url = payload.url, apiKey = payload.apiKey, models = payload.models, providerName = '';
  if (payload.pid) {
    const p = managedRead().providers[String(payload.pid)];
    if (!p) return { ok: false, error: '供应商不存在' };
    url = url || p.baseUrl; apiKey = (apiKey != null && apiKey !== '') ? apiKey : p.apiKey;
    models = models && models.length ? models : p.models;
    providerName = p.name;
  }
  if (!/^https?:\/\//i.test(String(url || ''))) return { ok: false, error: '缺少可测的 URL' };
  const chatUrl = joinUrl(url, '/chat/completions');
  const list0 = (models || []).slice(0, 12);
  if (!list0.length) return { ok: false, error: '没有可测的模型' };
  const results = [];
  let okN = 0;
  for (const model of list0) {
    const started = Date.now();
    try {
      const r = await fetch(chatUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, stream: false }),
        signal: AbortSignal.timeout(20000),
      });
      const ms = Date.now() - started;
      let j = null; try { j = await r.json(); } catch (_) {}
      if (r.ok) { okN++; results.push({ model, ok: true, ms }); }
      else {
        const msg = (j && (j.error && (j.error.message || j.error))) || (j && j.message) || `HTTP ${r.status}`;
        results.push({ model, ok: false, ms, error: String(typeof msg === 'object' ? JSON.stringify(msg) : msg).slice(0, 120) });
      }
    } catch (e) {
      results.push({ model, ok: false, ms: Date.now() - started, error: e.message });
    }
  }
  // 顶层 ok 语义 =「测试流程完成」；逐模型成败由 results 表达（面板 api() 对 ok:false 会整包抛错，吞掉明细）
  return { ok: true, chatUrl, provider: providerName, total: results.length, okCount: okN, results };
}

// ---- CC Switch 导入（~/.cc-switch/config.json，v2+：claude/codex providers + universal providers） ----
const CCS_FILE = path.join(os.homedir(), '.cc-switch', 'config.json');

function ccSwitchScan() {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(CCS_FILE, 'utf8')); } catch (_) {
    return { ok: false, error: '未找到 CC Switch 配置（~/.cc-switch/config.json）——未安装或未使用' };
  }
  const out = [];
  const seen = new Set();
  const push = (name, baseUrl, apiKey, models) => {
    name = String(name || '').trim(); baseUrl = String(baseUrl || '').trim();
    if (!name || !/^https?:\/\//i.test(baseUrl)) return;
    const key = name + '|' + baseUrl;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({
      name, baseUrl,
      apiKey: String(apiKey || '').trim(),
      anthropic: /anthropic/i.test(baseUrl) && !/compat|openai/i.test(baseUrl),
      models: Array.isArray(models) ? models.map((m) => (typeof m === 'string' ? m : m && (m.id || m.name))).filter(Boolean) : [],
      website: '',
    });
  };
  // universal providers（各形态键兼容）
  for (const [k, v] of Object.entries(raw)) {
    if (/universal/i.test(k) && v && typeof v === 'object') {
      for (const p of Object.values(v)) {
        if (p && typeof p === 'object' && p.baseUrl) {
          const models = p.models ? Object.values(p.models).flat(2) : [];
          push(p.name, p.baseUrl, p.apiKey, models);
        }
      }
    }
  }
  // per-app providers（claude/codex/gemini/opencode…段）
  for (const [app, section] of Object.entries(raw)) {
    if (typeof section !== 'object' || !section || !section.providers) continue;
    for (const p of Object.values(section.providers)) {
      if (!p || typeof p !== 'object') continue;
      const env = (p.settingsConfig && p.settingsConfig.env) || {};
      let baseUrl = env.ANTHROPIC_BASE_URL || env.OPENAI_BASE_URL || '';
      let apiKey = env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || env.OPENAI_API_KEY || '';
      if (!baseUrl && p.settingsConfig && typeof p.settingsConfig.config === 'string') {
        const m = p.settingsConfig.config.match(/base_url\s*=\s*"([^"]+)"/);
        if (m) baseUrl = m[1];
        const k2 = p.settingsConfig.auth && (p.settingsConfig.auth.OPENAI_API_KEY || '');
        if (k2) apiKey = apiKey || k2;
      }
      if (!baseUrl && p.settingsConfig && typeof p.settingsConfig.config === 'object' && p.settingsConfig.config) {
        baseUrl = p.settingsConfig.config.base_url || '';
      }
      push(p.name || app, baseUrl, apiKey, []);
    }
  }
  return { ok: true, file: CCS_FILE, providers: out };
}

// ---- Magpie 导入（~/.config/magpie/providers.json：providers[] 的 chat 端点） ----
const MAGPIE_FILE = process.env.WD_MAGPIE_FILE
  ? path.resolve(process.env.WD_MAGPIE_FILE)
  : path.join(os.homedir(), '.config', 'magpie', 'providers.json');

function magpieScan() {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(MAGPIE_FILE, 'utf8')); } catch (_) {
    return { ok: false, error: '未找到 Magpie 配置（~/.config/magpie/providers.json）——未安装或未使用' };
  }
  const out = [];
  const seen = new Set();
  let skipped = 0;
  for (const p of (raw && Array.isArray(raw.providers) ? raw.providers : [])) {
    if (!p || typeof p !== 'object') continue;
    const baseUrl = String(p.chat || (typeof p.baseAPI === 'string' && /^https?:\/\//i.test(p.baseAPI) ? p.baseAPI : '')).trim();
    if (!/^https?:\/\//i.test(baseUrl)) { skipped++; continue; }
    const name = String(p.name || p.id || '').trim();
    if (!name) { skipped++; continue; }
    const key = name + '|' + baseUrl;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      name, baseUrl,
      apiKey: String(p.key || '').trim(),
      anthropic: /anthropic/i.test(baseUrl) && !/compat|openai/i.test(baseUrl),
      models: Array.isArray(p.models) ? p.models.map((m) => (typeof m === 'string' ? m : m && (m.id || m.name))).filter(Boolean) : [],
      website: String(p.website || ''),
    });
  }
  return { ok: true, file: MAGPIE_FILE, providers: out, skipped };
}

// 批量导入：items = *Scan().providers 子集；anthropic 原生端点标记并跳过写入（WorkBuddy 仅消费 OpenAI 兼容）
function importExternal(items, source) {
  if (!Array.isArray(items) || !items.length) return { ok: false, error: '未选择要导入的供应商' };
  const results = [];
  let okN = 0, skipN = 0;
  for (const it of items.slice(0, 20)) {
    if (!it || it.anthropic || !it.baseUrl) { skipN++; results.push({ name: it && it.name, skipped: true, reason: it && it.anthropic ? 'Anthropic 原生端点（WorkBuddy 仅支持 OpenAI 兼容）' : '缺少 Base URL' }); continue; }
    const r = addProvider({
      name: it.name,
      baseUrl: it.baseUrl,
      apiKey: it.apiKey || '',
      models: (it.models && it.models.length ? it.models : [it.name]),
      supportsImages: false, supportsReasoning: true, supportsToolCall: true,
    });
    results.push({ name: it.name, ok: r.ok, error: r.error, written: r.written });
    if (r.ok) okN++;
  }
  log('models', `${source} 导入：成功 ${okN} · 跳过 ${skipN}`);
  return { ok: okN > 0, imported: okN, skipped: skipN, results };
}

const importCcSwitch = (items) => importExternal(items, 'CC Switch');
const importMagpie = (items) => importExternal(items, 'Magpie');

module.exports = { list, addProvider, removeProvider, fetchModels, testProvider, managedRead, managedWrite, ccSwitchScan, importCcSwitch, magpieScan, importMagpie };
