'use strict';
// host-failover.js —— 主机级网络容错：主备入口 + 按入口熔断（零依赖、纯内存状态）。
// 依据 yreidev/workbuddy2api-panel@1a3bc36829866c54c64b02a808b8c4c7f5f308ac 的
// internal/upstream/failover.go 与 address.go 源码核查，仅借鉴判据/参数，不复制代码：
//   · 可信入口：主 https://www.workbuddy.cn、备选前门 https://copilot.tencent.com、
//     备用 https://wb.tencentbuddy.com；前门出错切备用，备用自己出错不再切，每请求最多切一次。
//   · 408/502/503 与无 HTTP 状态的传输错误先换入口；DNS 失败先换 IP（本项目不实现钉 IP）。
//   · 熔断按入口记：60s 窗口内基础设施失败 ≥3 打开 15s，打开期再失败按 30/60/120s 退避，
//     一次成功全部清零；只对国内版 SaaS 生效，国际版与自定义 host 不启用。
// 不实现部分：HTTPDNS 候选 IP / 钉 IP 需自定义 TLS SNI 与连接层（Node fetch 无该能力），
// 且属网关方向，超出「零第三方依赖 + 本机 daemon」边界；登记为待验证线索，不引入。
const TRUSTED = new Map([
  ['www.workbuddy.cn', ['https://copilot.tencent.com', 'https://wb.tencentbuddy.com']],
  ['www.codebuddy.cn', ['https://copilot.tencent.com', 'https://wb.tencentbuddy.com']],
  ['copilot.tencent.com', ['https://wb.tencentbuddy.com']],
]);
const WINDOW_MS = 60 * 1000;
const THRESHOLD = 3;
const OPEN_MS = 15 * 1000;
const BACKOFF = [30 * 1000, 60 * 1000, 120 * 1000];
const INFRA_STATUS = new Set([408, 502, 503, 504]);

const breakers = new Map(); // host → { failures: number[], openUntil: number, backoff: number }
let nowFn = () => Date.now();
function _now() { return nowFn(); }
function _setNow(fn) { nowFn = typeof fn === 'function' ? fn : () => Date.now(); } // 测试用
function _reset() { breakers.clear(); nowFn = () => Date.now(); }

function hostOf(s) {
  return String(s || '').replace(/^https?:\/\//i, '').replace(/\/+$/, '').replace(/:\d+$/, '').toLowerCase();
}
function isTrusted(s) { return TRUSTED.has(hostOf(s)); }
function breaker(host) {
  const h = hostOf(host);
  if (!breakers.has(h)) breakers.set(h, { failures: [], openUntil: 0, backoff: 0 });
  return breakers.get(h);
}
function isOpen(host) { return breaker(host).openUntil > _now(); }

// 候入口列表：主入口 + 未被熔断的备用入口；未启用 / 非可信域只回原值
function candidates(host, enabled = true) {
  const original = String(host || '').replace(/\/+$/, '');
  if (enabled === false) return [original];
  const falls = TRUSTED.get(hostOf(original));
  if (!falls) return [original];
  return [original, ...falls.filter((h) => !isOpen(h))];
}

function noteFailure(host, kind = 'network') {
  const b = breaker(host);
  const now = _now();
  b.failures = b.failures.filter((t) => now - t < WINDOW_MS);
  b.failures.push(now);
  if (b.failures.length >= THRESHOLD || b.openUntil > now) {
    const open = b.openUntil > now ? BACKOFF[Math.min(b.backoff, BACKOFF.length - 1)] : OPEN_MS;
    b.openUntil = now + open;
    if (b.openUntil > now + OPEN_MS) b.backoff = Math.min(b.backoff + 1, BACKOFF.length - 1);
  }
  return { open: b.openUntil > now, openUntil: b.openUntil, failures: b.failures.length };
}
function noteSuccess(host) {
  const b = breaker(host);
  b.failures = []; b.openUntil = 0; b.backoff = 0;
}
function status() {
  const now = _now();
  return {
    trusted: [...TRUSTED.keys()], infraStatus: [...INFRA_STATUS],
    breakers: [...breakers.entries()].map(([host, b]) => ({ host, failures: b.failures.filter((t) => now - t < WINDOW_MS).length, open: b.openUntil > now, openUntil: b.openUntil })),
  };
}

module.exports = { candidates, noteFailure, noteSuccess, isOpen, isTrusted, status, INFRA_STATUS, _setNow, _reset };
