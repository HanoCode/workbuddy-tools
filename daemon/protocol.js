'use strict';
// protocol.js —— OpenAI chat/completions ↔ Anthropic messages 协议转换（纯函数，可离线单测）。
// 方向：WorkBuddy（OpenAI 形状）→ 网关（gateway.js）→ Anthropic 协议上游 → 转回 OpenAI 形状。
// 覆盖：system 合并、多模态（图）、工具（tool_calls/tool_result/tools/tool_choice）、
// thinking（reasoning_effort ↔ thinking + reasoning_content）、流式 SSE 逐事件转译、错误形状映射。
// 注意：Anthropic 约束 —— max_tokens 必填、roles 需交替（这里做相邻合并）、
// thinking 开启时不能带 temperature/top_p、temperature 范围 0-1。
const crypto = require('node:crypto');

const ANTHROPIC_VERSION = '2023-06-01';
const DEFAULT_MAX_TOKENS = 8192;
const EFFORT_BUDGET = { low: 2048, medium: 4096, high: 8192 };

function genId(prefix) { return prefix + '_' + crypto.randomBytes(12).toString('hex'); }

function safeJsonParse(s, fallback = {}) {
  try { const v = JSON.parse(s); return v && typeof v === 'object' ? v : fallback; } catch (_) { return fallback; }
}

// OpenAI 请求里的 model → 上游真实模型名。WorkBuddy 可能送条目 id（custom-local:<slug>/<model>）
// 或 name；优先按台账 models 精确/后缀匹配，兜底剥前缀与首个 slug 段。
function resolveUpstreamModel(provider, model) {
  let m = String(model || '').trim();
  m = m.replace(/^custom-(local|server)?:/i, '').replace(/^custom:/i, '');
  const models = (provider && provider.models) || [];
  const hit = models.find((x) => m === x || m.endsWith('/' + x));
  if (hit) return hit;
  const i = m.indexOf('/');
  return i > 0 ? m.slice(i + 1) : m;
}

// ---- OpenAI content parts → Anthropic content blocks ----
function partsToBlocks(parts) {
  const out = [];
  for (const part of Array.isArray(parts) ? parts : []) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text' && typeof part.text === 'string') out.push({ type: 'text', text: part.text });
    else if (part.type === 'image_url' && part.image_url && typeof part.image_url.url === 'string') {
      const url = part.image_url.url;
      const dm = /^data:([^;,]+);base64,(.*)$/s.exec(url);
      if (dm) out.push({ type: 'image', source: { type: 'base64', media_type: dm[1], data: dm[2] } });
      else if (/^https?:\/\//i.test(url)) out.push({ type: 'image', source: { type: 'url', url } });
    }
  }
  return out;
}

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter((p) => p && p.type === 'text' && typeof p.text === 'string').map((p) => p.text).join('');
  return '';
}

// ---- OpenAI chat/completions body → Anthropic messages body ----
function chatToAnthropic(body, upstreamModel) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const systemParts = [];
  const out = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const role = msg.role === 'developer' ? 'system' : msg.role;
    if (role === 'system') {
      const t = textOfContent(msg.content);
      if (t) systemParts.push(t);
      continue;
    }
    if (role === 'tool') {
      // OpenAI tool 消息 → Anthropic user 消息里的 tool_result 块
      const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '');
      out.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: String(msg.tool_call_id || ''), content }] });
      continue;
    }
    if (role === 'assistant') {
      const blocks = [];
      const text = textOfContent(msg.content);
      if (text) blocks.push({ type: 'text', text });
      for (const tc of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) {
        if (!tc || !tc.function) continue;
        blocks.push({ type: 'tool_use', id: String(tc.id || genId('toolu')), name: String(tc.function.name || ''), input: safeJsonParse(tc.function.arguments) });
      }
      if (blocks.length) out.push({ role: 'assistant', content: blocks });
      continue;
    }
    // user（含多模态）；system/tool/assistant 已在上方处理，此处 role 必为 user
    if (typeof msg.content === 'string') out.push({ role, content: msg.content });
    else if (Array.isArray(msg.content)) {
      const blocks = partsToBlocks(msg.content);
      if (blocks.length) out.push({ role, content: blocks });
    }
  }
  // Anthropic 要求 roles 交替：合并相邻同角色消息
  const merged = [];
  for (const m of out) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === m.role) {
      const a = Array.isArray(prev.content) ? prev.content : [{ type: 'text', text: prev.content }];
      const b = Array.isArray(m.content) ? m.content : [{ type: 'text', text: m.content }];
      prev.content = a.concat(b);
    } else merged.push(m);
  }

  const req = {
    model: upstreamModel,
    messages: merged,
    max_tokens: Number(body.max_completion_tokens || body.max_tokens) > 0 ? Number(body.max_completion_tokens || body.max_tokens) : DEFAULT_MAX_TOKENS,
    stream: body.stream === true,
  };
  const system = systemParts.join('\n\n');
  if (system) req.system = system;
  if (Array.isArray(body.stop)) req.stop_sequences = body.stop.map(String).filter(Boolean).slice(0, 4);
  else if (typeof body.stop === 'string' && body.stop) req.stop_sequences = [body.stop];
  if (typeof body.temperature === 'number') req.temperature = Math.max(0, Math.min(1, body.temperature));
  if (typeof body.top_p === 'number') req.top_p = body.top_p;
  // 工具
  const tools = (Array.isArray(body.tools) ? body.tools : [])
    .filter((t) => t && t.type === 'function' && t.function && t.function.name)
    .map((t) => ({ name: String(t.function.name), description: String(t.function.description || ''), input_schema: (t.function.parameters && typeof t.function.parameters === 'object') ? t.function.parameters : { type: 'object', properties: {} } }));
  if (tools.length) req.tools = tools;
  const tc = body.tool_choice;
  if (tc === 'auto' || (tc && tc.type === 'auto')) req.tool_choice = { type: 'auto' };
  else if (tc === 'required' || (tc && tc.type === 'required')) req.tool_choice = { type: 'any' };
  else if (tc && tc.type === 'function' && tc.function && tc.function.name) req.tool_choice = { type: 'tool', name: String(tc.function.name) };
  // thinking：reasoning_effort → thinking（开启后 temperature/top_p 必须省略，max_tokens 需大于 budget）
  const effort = typeof body.reasoning_effort === 'string' ? body.reasoning_effort.toLowerCase() : '';
  if (EFFORT_BUDGET[effort]) {
    const budget = EFFORT_BUDGET[effort];
    req.thinking = { type: 'enabled', budget_tokens: budget };
    if (req.max_tokens <= budget + 1024) req.max_tokens = budget + 2048;
    delete req.temperature;
    delete req.top_p;
  }
  return req;
}

// ---- Anthropic stop_reason → OpenAI finish_reason ----
function mapStopReason(reason) {
  switch (reason) {
    case 'max_tokens': return 'length';
    case 'tool_use': return 'tool_calls';
    case 'refusal': return 'content_filter';
    default: return 'stop'; // end_turn / stop_sequence / 其余
  }
}

// ---- Anthropic messages 响应 → OpenAI chat.completion（非流式） ----
function anthropicToChat(resp, model) {
  const texts = [];
  const reasoning = [];
  const toolCalls = [];
  for (const block of Array.isArray(resp.content) ? resp.content : []) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') texts.push(block.text);
    else if (block.type === 'thinking' && typeof block.thinking === 'string') reasoning.push(block.thinking);
    else if (block.type === 'redacted_thinking') { /* 无法回放，跳过 */ }
    else if (block.type === 'tool_use') {
      toolCalls.push({ id: String(block.id || genId('call')), type: 'function', function: { name: String(block.name || ''), arguments: JSON.stringify(block.input ?? {}) } });
    }
  }
  const message = { role: 'assistant', content: texts.join('') };
  if (reasoning.length) message.reasoning_content = reasoning.join('');
  if (toolCalls.length) message.tool_calls = toolCalls;
  const usage = resp.usage || {};
  return {
    id: String(resp.id || genId('chatcmpl')),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: String(resp.model || model || ''),
    choices: [{ index: 0, message, finish_reason: mapStopReason(resp.stop_reason) }],
    usage: {
      prompt_tokens: Number(usage.input_tokens) || 0,
      completion_tokens: Number(usage.output_tokens) || 0,
      total_tokens: (Number(usage.input_tokens) || 0) + (Number(usage.output_tokens) || 0),
    },
  };
}

// Anthropic 错误 → OpenAI 错误形状（HTTP 状态保持不变）
function anthropicErrorToChat(errResp) {
  const e = (errResp && errResp.error) || {};
  return { error: { message: `[anthropic] ${e.type || 'api_error'}: ${e.message || '未知错误'}`, type: e.type || 'api_error', code: null } };
}

// ---- 流式：Anthropic SSE → OpenAI chat.completion.chunk SSE ----
// 输入：上游响应 body（web ReadableStream）；输出：Node Readable，逐段吐 OpenAI SSE 文本。
function transformAnthropicSSE(srcReadable, model) {
  const { Readable } = require('node:stream');
  const chunkId = genId('chatcmpl');
  const created = Math.floor(Date.now() / 1000);
  let started = false;
  let toolIdx = -1; // 已开始的 tool_use 块序号（OpenAI tool_calls 下标）
  let blockTypes = new Map(); // anthropic block index → type
  let finish = null;
  let usage = null;
  const frame = (delta, extra) => JSON.stringify(Object.assign({
    id: chunkId, object: 'chat.completion.chunk', created, model: String(model || ''),
    choices: [{ index: 0, delta, finish_reason: null }],
  }, extra || {}));

  const handleEvent = (data) => {
    let ev;
    try { ev = JSON.parse(data); } catch (_) { return ''; }
    const t = ev.type || '';
    if (t === 'message_start') {
      const msg = ev.message || {};
      if (msg.usage) usage = { prompt_tokens: Number(msg.usage.input_tokens) || 0, completion_tokens: Number(msg.usage.output_tokens) || 0 };
      started = true;
      return 'data: ' + frame({ role: 'assistant', content: '' }) + '\n\n';
    }
    if (t === 'content_block_start') {
      const idx = Number(ev.index) || 0;
      const cb = ev.content_block || {};
      blockTypes.set(idx, cb.type);
      if (cb.type === 'tool_use') {
        toolIdx++;
        return 'data: ' + frame({ tool_calls: [{ index: toolIdx, id: String(cb.id || genId('call')), type: 'function', function: { name: String(cb.name || ''), arguments: '' } }] }) + '\n\n';
      }
      return '';
    }
    if (t === 'content_block_delta') {
      const idx = Number(ev.index) || 0;
      const d = ev.delta || {};
      if (d.type === 'text_delta' && typeof d.text === 'string' && d.text) return 'data: ' + frame({ content: d.text }) + '\n\n';
      if (d.type === 'thinking_delta' && typeof d.thinking === 'string' && d.thinking) return 'data: ' + frame({ reasoning_content: d.thinking }) + '\n\n';
      if (d.type === 'input_json_delta' && typeof d.partial_json === 'string' && d.partial_json && blockTypes.get(idx) === 'tool_use') {
        return 'data: ' + frame({ tool_calls: [{ index: toolIdx, function: { arguments: d.partial_json } }] }) + '\n\n';
      }
      return '';
    }
    if (t === 'message_delta') {
      if (ev.delta && ev.delta.stop_reason) finish = mapStopReason(ev.delta.stop_reason);
      if (ev.usage) usage = Object.assign(usage || {}, { completion_tokens: Number(ev.usage.output_tokens) || (usage && usage.completion_tokens) || 0 });
      return '';
    }
    if (t === 'message_stop') {
      doneSent = true;
      const tail = 'data: ' + frame({}, { choices: [{ index: 0, delta: {}, finish_reason: finish || 'stop' }], ...(usage ? { usage } : {}) }) + '\n\n';
      return tail + 'data: [DONE]\n\n';
    }
    if (t === 'error') {
      doneSent = true;
      const e = ev.error || {};
      return 'data: ' + JSON.stringify({ error: { message: `[anthropic] ${e.type || 'api_error'}: ${e.message || '流式错误'}`, type: e.type || 'api_error' } }) + '\n\n' + 'data: [DONE]\n\n';
    }
    return ''; // ping 等
  };

  const out = new Readable({ read() {} });
  let doneSent = false;
  (async () => {
    let buf = '';
    const decoder = new (require('node:string_decoder')).StringDecoder('utf8');
    try {
      for await (const chunk of srcReadable) {
        buf += decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        let idx;
        while ((idx = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, idx).replace(/\r$/, '');
          buf = buf.slice(idx + 1);
          if (!line.startsWith('data:')) continue; // event:/注释行忽略，只认 data 载荷（type 自带事件名）
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          const piece = handleEvent(payload);
          if (piece) out.push(piece);
        }
      }
      buf += decoder.end();
      if (buf.startsWith('data:')) {
        const piece = handleEvent(buf.slice(5).trim());
        if (piece) out.push(piece);
      }
      if (!started && !doneSent) out.push('data: ' + JSON.stringify({ error: { message: '[anthropic] 上游未返回事件流', type: 'empty_stream' } }) + '\n\n'); // 流内已报错误则不再叠加
      // 上游正常收尾时 message_stop 已带 finish+[DONE]；异常中断（未发 message_stop）也要补收尾，避免客户端挂等
      if (!doneSent) {
        out.push('data: ' + frame({}, { choices: [{ index: 0, delta: {}, finish_reason: finish || 'stop' }], ...(usage ? { usage } : {}) }) + '\n\n');
        out.push('data: [DONE]\n\n');
      }
    } catch (e) {
      try { out.push('data: ' + JSON.stringify({ error: { message: '流转换异常: ' + e.message, type: 'transform_error' } }) + '\n\ndata: [DONE]\n\n'); } catch (_) {}
    }
    out.push(null);
  })();
  return out;
}

module.exports = {
  ANTHROPIC_VERSION,
  chatToAnthropic,
  anthropicToChat,
  anthropicErrorToChat,
  transformAnthropicSSE,
  mapStopReason,
  resolveUpstreamModel,
};
