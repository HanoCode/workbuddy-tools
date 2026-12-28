'use strict';
// 协议转换测试（node --test，离线）：OpenAI chat/completions ↔ Anthropic messages 的
// 请求转换、非流式响应转换、SSE 流转译、错误映射。不访问网络。
const test = require('node:test');
const assert = require('node:assert');
const { Readable } = require('node:stream');

const protocol = require('../daemon/protocol.js');

test('resolveUpstreamModel: 前缀剥离与台账精确/后缀匹配', () => {
  const p = { models: ['claude-sonnet-4-5', 'deepseek-ai/DeepSeek-V4'] };
  assert.strictEqual(protocol.resolveUpstreamModel(p, 'custom-local:anthropic/claude-sonnet-4-5'), 'claude-sonnet-4-5', '条目 id → 台账后缀匹配还原');
  assert.strictEqual(protocol.resolveUpstreamModel(p, 'anthropic/claude-sonnet-4-5'), 'claude-sonnet-4-5');
  assert.strictEqual(protocol.resolveUpstreamModel(p, 'claude-sonnet-4-5'), 'claude-sonnet-4-5', '裸模型名直通');
  assert.strictEqual(protocol.resolveUpstreamModel(p, 'deepseek-ai/DeepSeek-V4'), 'deepseek-ai/DeepSeek-V4', '台账内含斜杠的模型名精确匹配优先于剥前缀');
  assert.strictEqual(protocol.resolveUpstreamModel(p, 'unknown/model-x'), 'model-x', '未知时兜底剥首段');
  assert.strictEqual(protocol.resolveUpstreamModel(p, 'bare'), 'bare');
});

test('chatToAnthropic: system 合并、tool 消息、tool_calls、工具映射', () => {
  const body = {
    model: 'claude-sonnet-4-5',
    messages: [
      { role: 'system', content: '你是助手' },
      { role: 'developer', content: '规则一' },
      { role: 'user', content: '查询天气' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"北京"}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: '晴 25°C' },
      { role: 'user', content: [{ type: 'text', text: '谢谢' }] },
    ],
    max_tokens: 100,
    stop: 'END',
    temperature: 1.5,
    tools: [{ type: 'function', function: { name: 'get_weather', description: '查天气', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }],
    tool_choice: 'required',
  };
  const out = protocol.chatToAnthropic(body, 'claude-sonnet-4-5');
  assert.strictEqual(out.system, '你是助手\n\n规则一');
  assert.strictEqual(out.max_tokens, 100);
  assert.deepStrictEqual(out.stop_sequences, ['END']);
  assert.strictEqual(out.temperature, 1, 'temperature 钳制到 [0,1]');
  assert.deepStrictEqual(out.tool_choice, { type: 'any' });
  assert.strictEqual(out.tools.length, 1);
  assert.deepStrictEqual(out.tools[0].input_schema, { type: 'object', properties: { city: { type: 'string' } } });
  // tool_calls → tool_use 块；tool 结果 → user/tool_result；tool_result(user) 与后续 user 相邻 → 合并
  const flat = out.messages.map((m) => m.role);
  assert.deepStrictEqual(flat, ['user', 'assistant', 'user'], 'tool 转的 user 与后续 user 必须合并');
  const asst = out.messages[1];
  assert.deepStrictEqual(asst.content, [{ type: 'tool_use', id: 'call_1', name: 'get_weather', input: { city: '北京' } }]);
  const toolResult = out.messages[2].content;
  assert.deepStrictEqual(toolResult[0], { type: 'tool_result', tool_use_id: 'call_1', content: '晴 25°C' });
  assert.deepStrictEqual(toolResult[1], { type: 'text', text: '谢谢' }, '合并进同一条 user 的后续文本');
});

test('chatToAnthropic: 相邻同角色合并、多模态图片、max_tokens 缺省', () => {
  const out = protocol.chatToAnthropic({
    messages: [
      { role: 'user', content: '第一句' },
      { role: 'user', content: [{ type: 'text', text: '第二句' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } }] },
    ],
  }, 'm');
  assert.strictEqual(out.max_tokens, protocol.DEFAULT_MAX_TOKENS || 8192, '缺 max_tokens 时补默认值');
  assert.strictEqual(out.messages.length, 1, '相邻 user 合并');
  assert.strictEqual(out.messages[0].content[0].text, '第一句');
  assert.strictEqual(out.messages[0].content[1].text, '第二句');
  assert.deepStrictEqual(out.messages[0].content[2], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } });
});

test('chatToAnthropic: reasoning_effort → thinking（temperature/top_p 剔除，max_tokens 抬升）', () => {
  const out = protocol.chatToAnthropic({ messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'high', temperature: 0.5, top_p: 0.9, max_tokens: 100 }, 'm');
  assert.deepStrictEqual(out.thinking, { type: 'enabled', budget_tokens: 8192 });
  assert.strictEqual(out.temperature, undefined);
  assert.strictEqual(out.top_p, undefined);
  assert.ok(out.max_tokens > 8192, 'max_tokens 必须大于 budget');
});

test('anthropicToChat: 文本/思考/工具块 → message 字段、stop_reason、usage', () => {
  const out = protocol.anthropicToChat({
    id: 'msg_1', model: 'claude-sonnet-4-5', stop_reason: 'tool_use',
    content: [
      { type: 'thinking', thinking: '思考过程' },
      { type: 'text', text: '结果A' },
      { type: 'text', text: '结果B' },
      { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: '北京' } },
    ],
    usage: { input_tokens: 12, output_tokens: 34 },
  }, 'claude-sonnet-4-5');
  assert.strictEqual(out.object, 'chat.completion');
  assert.strictEqual(out.choices[0].message.content, '结果A结果B');
  assert.strictEqual(out.choices[0].message.reasoning_content, '思考过程');
  assert.strictEqual(out.choices[0].message.tool_calls[0].function.name, 'get_weather');
  assert.strictEqual(out.choices[0].message.tool_calls[0].function.arguments, '{"city":"北京"}');
  assert.strictEqual(out.choices[0].finish_reason, 'tool_calls');
  assert.deepStrictEqual(out.usage, { prompt_tokens: 12, completion_tokens: 34, total_tokens: 46 });
  assert.strictEqual(protocol.mapStopReason('max_tokens'), 'length');
  assert.strictEqual(protocol.mapStopReason('end_turn'), 'stop');
});

test('anthropicErrorToChat: 错误形状映射', () => {
  const out = protocol.anthropicErrorToChat({ type: 'error', error: { type: 'authentication_error', message: 'bad key' } });
  assert.strictEqual(out.error.type, 'authentication_error');
  assert.ok(out.error.message.includes('bad key'));
});

test('transformAnthropicSSE: 文本增量 → chunk 流、tool_use 参数增量、finish/usage/[DONE]', async () => {
  const sse = [
    'event: message_start',
    'data: {"type":"message_start","message":{"id":"msg_9","model":"claude-x","usage":{"input_tokens":7,"output_tokens":1}}}',
    '',
    'event: content_block_start',
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"text"}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你"}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"好"}}',
    '',
    'event: content_block_start',
    'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"get_weather"}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"city\\":"}}',
    '',
    'event: message_delta',
    'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":42}}',
    '',
    'event: message_stop',
    'data: {"type":"message_stop"}',
    '',
  ].join('\n');
  const src = Readable.from([sse]);
  const out = protocol.transformAnthropicSSE(src, 'claude-x');
  const parts = [];
  for await (const piece of out) parts.push(String(piece)); // Readable 默认产出 Buffer
  const text = parts.join('');
  const events = text.split('\n\n').filter((x) => x.startsWith('data:')).map((x) => x.slice(6));
  const chunks = events.filter((x) => x !== '[DONE]').map((x) => JSON.parse(x));
  assert.strictEqual(chunks[0].choices[0].delta.role, 'assistant', '首 chunk 带 role');
  const texts = chunks.filter((c) => c.choices[0].delta.content).map((c) => c.choices[0].delta.content).join('');
  assert.strictEqual(texts, '你好');
  const tc = chunks.filter((c) => c.choices[0].delta.tool_calls);
  assert.strictEqual(tc[0].choices[0].delta.tool_calls[0].function.name, 'get_weather');
  assert.strictEqual(tc[1].choices[0].delta.tool_calls[0].function.arguments, '{"city":');
  const last = chunks[chunks.length - 1];
  assert.strictEqual(last.choices[0].finish_reason, 'tool_calls');
  assert.strictEqual(last.usage.completion_tokens, 42);
  assert.strictEqual(events[events.length - 1], '[DONE]');
  assert.strictEqual(events.filter((x) => x === '[DONE]').length, 1, '[DONE] 恰好一次');
});

test('transformAnthropicSSE: 上游中断（无 message_stop）也要补 finish+[DONE]', async () => {
  const sse = [
    'data: {"type":"message_start","message":{"id":"m","usage":{"input_tokens":1}}}',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}',
  ].join('\n') + '\n';
  const parts = [];
  for await (const piece of protocol.transformAnthropicSSE(Readable.from([sse]), 'm')) parts.push(String(piece)); // Readable 默认产出 Buffer
  const events = parts.join('').split('\n\n').filter((x) => x.startsWith('data:')).map((x) => x.slice(6));
  const last = JSON.parse(events[events.length - 2]);
  assert.strictEqual(last.choices[0].finish_reason, 'stop', '中断后补合成 finish');
  assert.strictEqual(events[events.length - 1], '[DONE]');
});

test('transformAnthropicSSE: 流内 error 事件 → OpenAI 错误 chunk + [DONE]', async () => {
  const sse = 'data: {"type":"error","error":{"type":"overloaded_error","message":"过载"}}\n';
  const parts = [];
  for await (const piece of protocol.transformAnthropicSSE(Readable.from([sse]), 'm')) parts.push(String(piece)); // Readable 默认产出 Buffer
  const events = parts.join('').split('\n\n').filter((x) => x.startsWith('data:')).map((x) => x.slice(6));
  const err = JSON.parse(events[0]);
  assert.ok(err.error.message.includes('overloaded_error'));
  assert.strictEqual(events[events.length - 1], '[DONE]');
});
