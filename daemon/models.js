'use strict';
// models.js —— 外部模型管理（供应商模式，参考 Magpie 的 provider → 多模型组织）。
// 官方 ~/.workbuddy/models.json 是「官方自定义模型」存储：客户端 CustomModelsProvider fs.watch
// 热加载（无需重启），picker 里显示为 custom:<id> / custom-local:<id>；原生模型目录在云端
// resolved configuration，与本文件无关——注入天然不触碰原生列表。
// 客户端启动 ~6s 会整体重写该文件（apiKey 明文 → $wbEncrypted 信封，条目保留）⇒ 所有权认领
// 只能靠 vendor 字段 + 台账 written[] 的精确 id，不能靠 apiKey 比对。
// 本模块做供应商分组：台账 models-managed.json（0600）记 provider{baseUrl,apiKey,models,written[],inject,auth?}，
// 写官方文件时每模型展开一条（vendor=供应商名）；删除按 written 精确回收。
// 注入纪律（官方文件现有三方写入方：客户端启动重写 / magpie sync / 本工具）：
//   1) 全部官方文件读改写走 withUidLock('models.json') 串行（官方文件级锁，与本工具自身并发互斥；
//      其他写入方不认这把锁，靠下面 4/5 两条收敛损害）；
//   2) 首次写入前快照 <file>.before-wd（一次性，人工恢复用）；
//   3) 条目 id 恒为 <供应商slug>/<model>——来源可读、天然去重、与 magpie 的 provider/model 命名同构；
//   4) 重写自己条目时保留用户在官方设置里的手改（disabled / defaultEffort / reasoning）；
//   5) reconcile：某供应商条目「全部丢失」才整体恢复；部分丢失视为用户/其他工具的有意整理，不回写
//      （避免与 magpie 的 agent 模型勾选互相打架）。
// 连通测试与「获取模型列表」由 daemon 直连（OpenAI 兼容：POST /chat/completions、GET /models）；
// 网关型供应商（gateway:true，厂商登录）baseUrl 指向 daemon 本地透传网关（gateway.js）。
// 安全边界：台账含 apiKey/OAuth 令牌（0600 即边界）；API 响应永不回传密钥（只有 hasKey/auth 摘要）。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DATA_DIR, atomicWrite, readJson, log, withUidLock } = require('./core.js');

const MODELS_FILE = require('./adapter.js').MODELS_FILE;
const MANAGED_FILE = path.join(DATA_DIR, 'models-managed.json');
const BACKUP_FILE = MODELS_FILE + '.before-wd';
const OFFICIAL_LOCK = 'models.json';

// ---- 预设（端点为 OpenAI 兼容 base；模型列表是建议值，「获取模型」会拉真实列表覆盖） ----
// 厂商全景参考 magpie：预设层只收「标准 OpenAI 兼容 + 用户自己的 key」的厂商；订阅 OAuth 型在 oauth-vendor VENDOR_DEFS；
// 需协议转换/私有协议/客户端伪装的不进预设（见对话分析）。
const PRESETS = [
  { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', models: ['deepseek-chat', 'deepseek-reasoner'] },
  { id: 'kimi', name: 'Kimi (Moonshot)', baseUrl: 'https://api.moonshot.cn/v1', models: ['kimi-k2.5', 'kimi-latest'] },
  { id: 'glm', name: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', models: ['glm-5.3', 'glm-4.7', 'glm-4.7-flash'], hint: 'glm-4.7-flash 为官方免费模型' },
  { id: 'glm-coding', name: 'GLM Coding Plan', baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4', models: ['glm-5.3', 'glm-4.7'] },
  { id: 'minimax', name: 'MiniMax', baseUrl: 'https://api.minimaxi.com/v1', models: ['MiniMax-M2.7', 'MiniMax-M2.5'] },
  { id: 'qwen', name: '通义 Qwen', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', models: ['qwen-max', 'qwen-plus'] },
  { id: 'ark', name: '火山方舟', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', models: [], hint: '填你的推理接入点（ep-…）或模型 ID' },
  { id: 'siliconflow', name: '硅基流动', baseUrl: 'https://api.siliconflow.cn/v1', models: ['deepseek-ai/DeepSeek-V4'] },
  { id: 'modelscope', name: '魔搭 ModelScope', baseUrl: 'https://api-inference.modelscope.cn/v1', models: ['ZhipuAI/GLM-4.7', 'Qwen/Qwen4-Coder'], hint: '免费额度（约 2000 次/天）：modelscope.cn 账号 → 访问令牌（SDK Token）' },
  { id: 'stepfun', name: '阶跃 StepFun', baseUrl: 'https://api.stepfun.com/v1', models: ['step-5-turbo'] },
  { id: 'lkeap', name: '腾讯云 LKEAP', baseUrl: 'https://api.lkeap.cloud.tencent.com/v1', models: ['deepseek-v3.1', 'deepseek-r1'] },
  { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', models: ['gpt-5.5', 'gpt-5-mini'] },
  { id: 'anthropic', name: 'Anthropic (协议转换)', baseUrl: 'https://api.anthropic.com', gateway: true, protocol: 'anthropic', models: ['claude-sonnet-4-5', 'claude-opus-4-6'], hint: '填 Anthropic API key（console.anthropic.com）；请求经本地网关做 OpenAI↔Anthropic 协议转换，模型名自动还原' },
  { id: 'gemini', name: 'Gemini (AI Studio)', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', models: ['gemini-2.5-pro', 'gemini-2.5-flash'], hint: '官方 OpenAI 兼容端点；aistudio.google.com 免费 key' },
  { id: 'xai', name: 'xAI Grok', baseUrl: 'https://api.x.ai/v1', models: ['grok-4', 'grok-code-fast-1'] },
  { id: 'groq', name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', models: ['openai/gpt-oss-120b', 'llama-3.3-70b-versatile'], hint: '有免费档' },
  { id: 'mistral', name: 'Mistral', baseUrl: 'https://api.mistral.ai/v1', models: ['mistral-large-latest'] },
  { id: 'openrouter', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', models: ['anthropic/claude-sonnet-4.5'], hint: '官方免费档：id 带 :free 后缀的模型（约 20 RPM + 每日免费额度），用自己的 key 即可' },
  { id: 'aihubmix', name: 'AiHubMix', baseUrl: 'https://aihubmix.com/v1', models: [], hint: '国内中转站，多家模型一个 key' },
  { id: '302ai', name: '302.AI', baseUrl: 'https://api.302.ai/v1', models: [], hint: '按量付费中转' },
  { id: 'opencode-zen', name: 'OpenCode Zen', baseUrl: 'https://opencode.ai/zen/v1', models: [], hint: 'console.opencode.ai 申请个人 API key；-free 结尾的模型仅限 OpenCode 客户端（其他客户端 403），请勿勾选' },
  { id: 'ollama', name: 'Ollama (本机)', baseUrl: 'http://127.0.0.1:11434/v1', models: [], hint: '本机模型，无需密钥' },
  { id: 'lmstudio', name: 'LM Studio (本机)', baseUrl: 'http://127.0.0.1:1234/v1', models: [], hint: '本机模型，无需密钥' },
];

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

// 首次写入前快照（一次性；.magpie 有同款 <file>.before-magpie——各家快照互不覆盖）
function ensureBackup() {
  try {
    if (fs.existsSync(MODELS_FILE) && !fs.existsSync(BACKUP_FILE)) {
      fs.copyFileSync(MODELS_FILE, BACKUP_FILE);
      try { fs.chmodSync(BACKUP_FILE, 0o600); } catch (_) {}
      log('models', `已创建官方文件首写快照 ${path.basename(BACKUP_FILE)}`);
    }
  } catch (_) {}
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

// 条目 id 恒前缀（<供应商slug>/<model>，同 magpie 的 provider/model 惯例）：来源可读 + 天然去重
function makeModelId(model, providerName, used) {
  const base = String(model).trim().replace(/\s+/g, '-');
  const prefix = slugify(providerName).slice(0, 24) || 'ext';
  let candidate = `${prefix}/${base}`;
  let i = 2;
  while (used.has(candidate)) candidate = `${prefix}/${base}-${i++}`;
  return candidate;
}

// 重写自己条目前，从旧条目里抢救用户手改（官方设置页可关闭模型/改思考档位）
function captureFlags(official, ids) {
  const flags = new Map();
  for (const m of official) {
    if (!ids.has(m.id)) continue;
    const f = {};
    if (m.disabled === true) f.disabled = true;
    if (typeof m.defaultEffort === 'string' && m.defaultEffort) f.defaultEffort = m.defaultEffort;
    if (m.reasoning && typeof m.reasoning === 'object' && !Array.isArray(m.reasoning)) f.reasoning = m.reasoning;
    flags.set(m.id, f);
  }
  return flags;
}

function buildEntry(p, model, id, flags) {
  const caps = p.capabilities || { images: false, reasoning: true, toolCall: true };
  const e = {
    id,
    name: String(model),
    supportsImages: !!caps.images,
    supportsReasoning: caps.reasoning !== false,
    supportsToolCall: caps.toolCall !== false,
    url: joinUrl(p.baseUrl, '/chat/completions'),
    vendor: p.name,
  };
  if (p.apiKey) e.apiKey = p.apiKey;
  if (flags) {
    if (flags.disabled === true) e.disabled = true;
    if (flags.defaultEffort) e.defaultEffort = flags.defaultEffort;
    if (flags.reasoning) e.reasoning = flags.reasoning;
  }
  return e;
}

// 写入一个供应商的全部条目（先按 oldWritten 回收，再展开 models），返回新 written[]
function writeEntries(p, oldWritten, models) {
  ensureBackup();
  const official = officialRead();
  const own = new Set(oldWritten || []);
  const flags = captureFlags(official, own);
  const kept = official.filter((m) => !own.has(m.id));
  const used = new Set(kept.map((m) => String(m.id)));
  const written = [];
  for (const model of models) {
    const id = makeModelId(model, p.name, used);
    used.add(id);
    kept.push(buildEntry(p, model, id, flags.get(id)));
    written.push(id);
  }
  officialWrite(kept);
  return written;
}

function removeEntries(oldWritten) {
  ensureBackup();
  const own = new Set(oldWritten || []);
  officialWrite(officialRead().filter((m) => !own.has(m.id)));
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
  let oauthVendors = [];
  try { oauthVendors = require('./oauth-vendor.js').publicDefs(); } catch (_) {}
  return {
    ok: true,
    file: MODELS_FILE,
    officialCount: official.length - owned.size,
    officialPreview: preview,
    presets: PRESETS,
    oauthVendors,
    providers: Object.values(managed.providers).map((p) => ({
      pid: p.pid, name: p.name, baseUrl: p.baseUrl, models: p.models || [],
      hasKey: !!p.apiKey,
      capabilities: p.capabilities || { images: false, reasoning: true, toolCall: true },
      written: p.written || [],
      inject: p.inject !== false,
      gateway: !!p.gateway,
      protocol: p.protocol || 'openai',
      auth: p.auth ? { type: p.auth.type, vendor: p.auth.vendor, account: p.auth.account || '', lapsed: !!p.auth.lapsedAt, tokenExpiresAt: p.auth.tokenExpiresAt || null } : null,
      createdAt: p.createdAt || null,
    })),
  };
}

// auth 段校验（oauth-vendor 登录产出；也接受 {type:'token'} 手贴形态）
function sanitizeAuth(auth) {
  if (!auth || typeof auth !== 'object') return null;
  const type = String(auth.type || '');
  const vendor = String(auth.vendor || '').trim();
  const accessToken = String(auth.accessToken || '').trim();
  if (!['oauth', 'token'].includes(type) || !vendor || !accessToken) return null;
  const out = { type, vendor, accessToken };
  if (auth.account) out.account = String(auth.account).slice(0, 128);
  if (Number(auth.expiresAt) > 0) out.expiresAt = Number(auth.expiresAt);
  return out;
}

// ---- 新增/编辑供应商：models[] 每项展开写官方一条 ----
async function addProvider(payload) {
  const name = String(payload.name || '').trim();
  let baseUrl = String(payload.baseUrl || '').trim();
  let apiKey = String(payload.apiKey || '').trim();
  const models = Array.from(new Set((Array.isArray(payload.models) ? payload.models : String(payload.models || '').split(','))
    .map((s) => String(s).trim()).filter(Boolean)));
  if (!name) return { ok: false, error: '缺少供应商名称' };
  const isGatewayDraft = payload.gateway === true;
  if (!isGatewayDraft && !/^https?:\/\//i.test(baseUrl)) return { ok: false, error: 'Base URL 需以 http(s):// 开头' }; // 网关型 baseUrl 由本函数自动生成
  if (!models.length) return { ok: false, error: '至少填写一个模型 ID' };
  if (models.length > 200) return { ok: false, error: '一次最多注入 200 个模型' };
  const auth = sanitizeAuth(payload.auth);
  if (payload.auth && !auth) return { ok: false, error: 'auth 字段不合法（需 type/vendor/accessToken）' };
  const wantInject = payload.inject !== false;

  return withUidLock(OFFICIAL_LOCK, () => {
    const managed = managedRead();
    let pid = String(payload.pid || '').trim();
    if (pid && !managed.providers[pid]) return { ok: false, error: '要编辑的供应商不存在' };
    if (!pid) {
      pid = 'p' + (managed.seq = (managed.seq || 0) + 1).toString(36) + crypto.randomBytes(2).toString('hex');
    }
    const capabilities = {
      images: payload.supportsImages === true,
      reasoning: payload.supportsReasoning !== false,
      toolCall: payload.supportsToolCall !== false,
    };
    const prev = managed.providers[pid];
    if (!apiKey && prev && prev.apiKey) apiKey = prev.apiKey; // 编辑时密钥留空 → 沿用旧值

    // 网关型供应商（厂商登录）：baseUrl 指向本地透传网关；apiKey 为网关鉴权 key（新商随机生成，编辑沿用）
    const isGateway = isGatewayDraft || !!(prev && prev.gateway);
    const isTokenGateway = isGateway && !!auth && auth.type === 'token';
    let upstreamBase = (prev && prev.upstreamBase) || '';
    if (isGateway) {
      if (!prev) apiKey = 'wdgw_' + crypto.randomBytes(18).toString('base64url');
      if (isTokenGateway) {
        // 令牌型网关（协议转换）：payload.baseUrl 是「上游 base」→ 存 upstreamBase；条目仍指向网关 URL
        if (!/^https?:\/\//i.test(baseUrl)) return { ok: false, error: '令牌型网关供应商需要上游 Base URL' };
        upstreamBase = (prev && prev.upstreamBase) || baseUrl;
      }
      baseUrl = (prev && prev.gateway && prev.baseUrl) || `http://127.0.0.1:${globalThis.WD_PORT || 47832}/wdgw/${pid}/v1`;
    }
    // 协议声明：现支持 anthropic（经网关转换）；openai 为缺省不落盘；编辑未带时沿用旧值
    const proto = payload.protocol === 'anthropic' ? 'anthropic' : (payload.protocol === 'openai' ? undefined : ((prev && prev.protocol) || undefined));

    const draft = { name, baseUrl, apiKey, capabilities };
    const oldWritten = (prev && prev.written) || [];
    let written = [];
    if (wantInject) written = writeEntries(draft, oldWritten, models);
    else if (oldWritten.length) removeEntries(oldWritten); // 关闭注入 = 回收旧条目，台账保留

    managed.providers[pid] = {
      pid, name, baseUrl, apiKey, capabilities, models, written,
      inject: wantInject, gateway: isGateway,
      ...(proto ? { protocol: proto } : {}),
      ...(upstreamBase ? { upstreamBase } : {}),
      ...(auth ? { auth } : {}),
      ...(prev && prev.auth && !auth ? { auth: prev.auth } : {}), // 编辑未带 auth → 沿用
      updatedAt: Date.now(), createdAt: (prev && prev.createdAt) || Date.now(),
    };
    managedWrite(managed);
    log('models', `供应商已保存 ${name}（${models.length} 模型${wantInject ? `，注入 ${written.length} 条` : '，未注入'}）`);
    return {
      ok: true, pid, written, injected: wantInject,
      note: wantInject
        ? '已写入官方 models.json（客户端监听变更自动热加载；未出现再重启一次 WorkBuddy）'
        : '已保存台账，未注入官方 models.json（可用「注入」开关打开）',
    };
  });
}

async function removeProvider(pid) {
  return withUidLock(OFFICIAL_LOCK, () => {
    const managed = managedRead();
    const p = managed.providers[String(pid || '')];
    if (!p) return { ok: false, error: '供应商不存在' };
    removeEntries(p.written || []);
    delete managed.providers[String(pid || '')];
    managedWrite(managed);
    log('models', `供应商已移除 ${p.name}（回收 ${(p.written || []).length} 条）`);
    return { ok: true };
  });
}

// ---- 注入开关：不删台账，只增/收官方条目 ----
async function setInject(pid, inject) {
  return withUidLock(OFFICIAL_LOCK, () => {
    const managed = managedRead();
    const p = managed.providers[String(pid || '')];
    if (!p) return { ok: false, error: '供应商不存在' };
    const oldWritten = p.written || [];
    if (inject === false) {
      if (oldWritten.length) removeEntries(oldWritten);
      p.written = [];
      p.inject = false;
      managedWrite(managed);
      log('models', `供应商 ${p.name} 已移出官方 models.json（台账保留）`);
      return { ok: true, inject: false, written: [] };
    }
    if (!(p.models || []).length) return { ok: false, error: '该供应商没有可注入的模型' };
    const written = writeEntries(p, oldWritten, p.models);
    p.written = written;
    p.inject = true;
    managedWrite(managed);
    log('models', `供应商 ${p.name} 已注入 ${written.length} 条到官方 models.json`);
    return { ok: true, inject: true, written };
  });
}

// ---- reconcile：校验台账声明的条目是否仍在官方文件里（客户端重连后 / 手动）。
// 只处理「全部丢失」→ 整体重建；部分丢失不回写（用户/magpie 有意整理）。 ----
async function reconcile() {
  return withUidLock(OFFICIAL_LOCK, () => {
    const managed = managedRead();
    const present = new Set(officialRead().map((m) => String(m.id)));
    const restored = [], skipped = [], clean = [];
    let changed = false;
    for (const p of Object.values(managed.providers)) {
      const written = p.written || [];
      if (p.inject === false || !written.length) { clean.push(p.pid); continue; }
      const missing = written.filter((id) => !present.has(id));
      if (!missing.length) { clean.push(p.pid); continue; }
      if (missing.length < written.length) { skipped.push({ pid: p.pid, name: p.name, missing: missing.length }); continue; }
      const rewritten = writeEntries(p, [], p.models || []); // 旧条目已不在，无需回收
      p.written = rewritten;
      p.inject = true;
      changed = true;
      restored.push({ pid: p.pid, name: p.name, count: rewritten.length });
    }
    if (changed) managedWrite(managed);
    if (restored.length) log('models', `reconcile 恢复 ${restored.length} 个供应商的注入条目（${restored.map((r) => r.name).join('、')}）`);
    return { ok: true, restored, skipped, clean, restoredCount: restored.length };
  });
}

// 按厂商+账号找已登录的供应商（登录 upsert 用）：同 vendor 同 account 复用同一 provider
//（重复登录=就地刷新令牌，不新建）；不同 account 各自一个 provider（多账号并存）。
function findVendorProvider(vendor, account) {
  vendor = String(vendor || ''); account = String(account || '');
  return Object.values(managedRead().providers).find((p) => p.auth && String(p.auth.vendor) === vendor && String(p.auth.account || '') === account) || null;
}

// 直连 OAuth 供应商（apiKey = 访问令牌）的令牌续期回写：台账 auth 更新 + apiKey 同步 +
// 官方条目 apiKey 原地改写（条目里的旧令牌会 401；只动 vendor===本商名的条目）。网关型不经此函数。
async function refreshProviderToken(pid, { accessToken, refreshToken, expiresAt } = {}) {
  if (!accessToken) return { ok: false, error: '缺少新令牌' };
  return withUidLock(OFFICIAL_LOCK, () => {
    const managed = managedRead();
    const p = managed.providers[String(pid || '')];
    if (!p || !p.auth) return { ok: false, error: '供应商不存在或非 OAuth 型' };
    p.auth.accessToken = accessToken;
    if (refreshToken) p.auth.refreshToken = refreshToken;
    if (expiresAt) p.auth.expiresAt = expiresAt;
    p.auth.lastOkAt = Date.now();
    if (p.auth.lapsedAt) delete p.auth.lapsedAt;
    let touched = 0;
    if (p.gateway) {
      // 网关型：条目 apiKey 是随机网关 key（WorkBuddy → 网关的鉴权），上游令牌只在台账 auth 里，
      // 网关每请求现读——绝不能把上游令牌覆盖进 apiKey/官方条目
    } else {
      // 直连型：apiKey = 访问令牌，官方条目同步改写（旧令牌会 401）
      p.apiKey = accessToken;
      const official = officialRead();
      for (const m of official) {
        if (String(m.vendor || '') === p.name && m.apiKey) { m.apiKey = accessToken; touched++; }
      }
      if (touched) officialWrite(official);
    }
    managedWrite(managed);
    log('models', `供应商 ${p.name} 令牌已续期（官方条目同步 ${touched} 条）`);
    return { ok: true, entries: touched };
  });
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

module.exports = {
  list, addProvider, removeProvider, setInject, reconcile,
  fetchModels, testProvider,
  managedRead, managedWrite, refreshProviderToken, findVendorProvider,
  PRESETS,
};
