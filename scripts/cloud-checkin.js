#!/usr/bin/env node
'use strict';
// cloud-checkin.js —— 可选云端定时签到（纯 Node、零依赖、只调用官方签到端点）。
// 与本机 daemon 数据面完全分离：凭据由调用方通过 WD_CLOUD_ACCOUNTS 显式注入（如 GitHub Secrets），
// 不读本机文件、不写任何凭据到磁盘、不调用第三方服务。
//
// WD_CLOUD_ACCOUNTS: JSON 数组或 base64(JSON)，元素 { uid, token, domain? }
//   uid    仅用于日志展示（脱敏取前 8 位）
//   token  官方 access token（JWT，iss 决定 host）
//   domain 可选 x-domain 请求头
//
// 风险：签到接口由桌面端逆向，官方改版即可能失效；凭据离开本机后由托管平台保管。
// 默认不启用：未配置环境变量时直接跳过（退出 0，不制造 CI 红灯）。
const ENDPOINTS = ['/v2/billing/meter/daily-checkin', '/billing/meter/daily-checkin'];
const DEFAULT_HOST = 'https://www.codebuddy.cn';
const TIMEOUT_MS = 12000;

function parseAccounts(raw) {
  if (!raw || !String(raw).trim()) return [];
  let text = String(raw).trim();
  if (!/^[[{]/.test(text)) { try { text = Buffer.from(text, 'base64').toString('utf8'); } catch (_) {} }
  let arr; try { arr = JSON.parse(text); } catch (_) { return []; }
  return (Array.isArray(arr) ? arr : [arr]).filter((a) => a && a.token && a.uid);
}
function hostForToken(token) {
  try {
    const p = JSON.parse(Buffer.from(String(token).split('.')[1] || '', 'base64').toString('utf8'));
    const m = String(p.iss || '').match(/(workbuddy|codebuddy)\.(ai|cn)/i);
    if (m) return `https://www.${m[1]}.${m[2]}`.toLowerCase();
  } catch (_) {}
  return DEFAULT_HOST;
}
function classify(code, msg, httpOk) {
  const text = String(msg || '');
  if (/未开启|未开始|未开放|已过期|无.*活动|活动.*(?:结束|关闭|暂停)/i.test(text)) return 'INACTIVE';
  if (code === 10001 && /已签到|已领取|已经.*(?:签到|领取)|重复签到|already/i.test(text)) return 'ALREADY';
  if (code === 0 && httpOk) return 'CLAIMED';
  if (code === 429 || /稍后重试|稍后再试|请稍后|try again later/i.test(text)) return 'RETRY';
  return 'FAILED';
}

async function checkinOne(a) {
  const host = hostForToken(a.token);
  let last = '请求失败';
  for (const ep of ENDPOINTS) {
    try {
      const r = await fetch(host + ep, {
        method: 'POST',
        headers: {
          accept: 'application/json, text/plain, */*',
          'content-type': 'application/json',
          'x-client-platform': 'web',
          origin: host,
          referer: host + '/profile/plans-usage',
          authorization: `Bearer ${a.token}`,
          'x-user-id': String(a.uid),
          'x-domain': String(a.domain || ''),
          'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36',
        },
        body: '{}',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (r.status === 404 || r.status === 405) { last = `HTTP ${r.status}`; continue; }
      let j = null; try { j = await r.json(); } catch (_) {}
      const code = j && j.code !== undefined ? Number(j.code) : null;
      const msg = String((j && (j.msg || j.message)) || '');
      const status = classify(code, msg, r.ok);
      if (status === 'CLAIMED' || status === 'ALREADY' || status === 'INACTIVE' || status === 'RETRY') {
        return { uid: String(a.uid).slice(0, 8), status, code, endpoint: ep };
      }
      last = `${r.status} ${code ?? ''} ${msg}`.trim().slice(0, 120);
      break; // 业务拒绝：不再试下一个前缀
    } catch (e) { last = e.message; }
  }
  return { uid: String(a.uid).slice(0, 8), status: 'FAILED', error: last };
}

async function main() {
  const accounts = parseAccounts(process.env.WD_CLOUD_ACCOUNTS);
  if (!accounts.length) {
    console.log('未配置 WD_CLOUD_ACCOUNTS（或格式非法），跳过云端签到；默认数据面仍全部留在本机。');
    return;
  }
  const out = [];
  for (const a of accounts) {
    out.push(await checkinOne(a));
    await new Promise((r) => setTimeout(r, 400)); // 轻微间隔，降低请求特征
  }
  for (const r of out) console.log(`${r.uid} ${r.status}${r.code != null ? ' code=' + r.code : ''}${r.error ? ' ' + r.error : ''}`);
  const ok = out.filter((r) => r.status === 'CLAIMED' || r.status === 'ALREADY').length;
  console.log(`云端签到完成：成功 ${ok}/${out.length}（INACTIVE / RETRY 下轮自动重试，不判失败）`);
  // 401 等硬失败才让 CI 变红，便于发现凭据过期；RETRY / INACTIVE 属正常波动
  if (out.some((r) => r.status === 'FAILED' && /401|令牌/i.test(r.error || ''))) process.exitCode = 1;
}

if (require.main === module) main().catch((e) => { console.error('cloud checkin failed: ' + e.message); process.exitCode = 1; });
module.exports = { parseAccounts, hostForToken, classify, checkinOne, main };
