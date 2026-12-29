'use strict';
// license.js —— 纯本地激活（A 档）：ed25519 签名激活码，daemon 内嵌公钥本地验签，无任何在线依赖。
// 定位：增长与分发筛选，不是 DRM（源码公开，本地校验本就是软限制——投入体验，不投入加固）。
// 语义（与产品决策一致）：
//   · 一次激活永久有效；码不过期、版本更新不触发重验，无宽限/续期概念。
//   · 公钥未配置（源码自建 / 作者未发版）→ fail-open：全功能解锁、激活 UI 不出现。
//   · license.json 损坏/误删 → 静默回落免费层，可重输码恢复；不存在锁死状态。
// 码格式：WD + base64url(payload || sig64)
//   payload: [ver u8=1][tier u8=1=pro][iatDays u16 BE 自 2026-01-01][devLen u8][dev 0|5B][batchLen u8][batch 0..16B ascii]
//   sig: ed25519(payload)。私钥只在作者机器（sbin/mint-code.js keygen 生成），daemon 只带公钥。
// Pro 门槛单点：PRO_PATHS（server.js 分发器按「METHOD 路径」查）+ /api/i/ 实例代理 + 无 id 批量签到
//（daemon.js handlers.checkin）+ scheduler 后台自动化（scheduler.js runOnce；manual/activation 触发豁免）。
// 新增需授权能力时：路径加进 PRO_PATHS / 后台阶段加 pro 门即可，清单只有这一处。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { DATA_DIR, log, atomicWrite, readJson } = require('./core.js');

// 作者发版前把 sbin/mint-code.js keygen 打印的公钥（SPKI DER base64）粘贴于此；留空 = 此构建不启用激活门
const EMBEDDED_PUBKEY = 'MCowBQYDK2VwAyEAYby1JeRYX6O01xvWD4vba/MDiOdHZ4CAEhDm/vZ3ClA='; // 激活门已启用（2026-12-29 keygen；私钥在 sbin/mint/，已 gitignore，务必离线备份）

// ---- 短批次码（静态码，公众号关键词自动回复直接发放）----
// 产品决策：批次码不需要密码学签名——它是公开发放的，门 = 「是否关注公众号并拿到码」。
// 形态：WD + 16 位 Crockford 大写（约 80 位熵）；仓库只存 sha256 哈希（不存明文，源码浏览者抄不走）。
// 轮换/多批次：数组多一条；作废 = 删对应条目。ed25519 长码（--device 绑定码）路径保留兼容。
const EMBEDDED_BATCHES = [
  { hash: 'b445665694b44016aedcbf30d0798293ddfe3b3d3799ee8e532a2d5ed5b9688f', batch: '2026-01' }, // 公众号「WD」自动回复用的静态码（明文只在公众号后台，勿入库）
];

const LICENSE_FILE = path.join(DATA_DIR, 'license.json');
const EPOCH_MS = Date.UTC(2026, 0, 1); // iat 以天计的自定义纪元（u16 可表达至 2205 年）
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TIER_PRO = 1;

let cached = null; // 已激活且验签通过的 payload（对象）；未激活/无效为 null
let listeners = []; // 激活状态变更回调（daemon 用于激活后立即补跑一轮自动化）

// ---- 公钥来源：env 优先（测试/多实例），其次内嵌（发版构建） ----
function pubkeyB64() {
  // env 显式设置（含空串）即覆盖内嵌公钥：测试用空串模拟「公钥未配置」的 fail-open
  const env = process.env.WD_LICENSE_PUBKEY;
  return String(env !== undefined ? env : (EMBEDDED_PUBKEY || '')).trim();
}
function configured() { return !!pubkeyB64(); }
function batches() {
  const env = process.env.WD_LICENSE_BATCHES;
  if (env !== undefined) { try { const v = JSON.parse(env); return Array.isArray(v) ? v : []; } catch (_) { return []; } }
  return EMBEDDED_BATCHES;
}
function shortBatchMatch(c) {
  const cu = String(c || '').toUpperCase();
  if (!/^[0-9A-Z]{10,24}$/.test(cu)) return null;
  const hash = crypto.createHash('sha256').update('WD' + cu, 'utf8').digest('hex');
  return batches().find((b) => b && b.hash === hash) || null;
}
function pubkeyObject() {
  const b64 = pubkeyB64();
  if (!b64) return null;
  try { return crypto.createPublicKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'spki' }); }
  catch (_) { return null; }
}

// ---- 设备指纹（展示/绑码用，纯本地稳定哈希 → Crockford 8 字符 XXXX-XXXX） ----
function deviceBytes() {
  const cpu = (os.cpus() && os.cpus()[0] && os.cpus()[0].model) || '';
  return crypto.createHash('sha256')
    .update(`${os.hostname()}|${os.platform()}|${os.arch()}|${os.release()}|${cpu}`)
    .digest().subarray(0, 5);
}
function b32enc(bytes) {
  let bits = 0, acc = 0, out = '';
  for (const b of bytes) { acc = (acc << 8) | b; bits += 8; while (bits >= 5) { bits -= 5; out += CROCKFORD[(acc >>> bits) & 31]; } }
  if (bits > 0) out += CROCKFORD[(acc << (5 - bits)) & 31];
  return out;
}
function b32dec(str) {
  const clean = String(str || '').toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/I/g, '1').replace(/[LO]/g, (c) => (c === 'O' ? '0' : '1')).replace(/U/g, 'V');
  if (!clean) return null;
  let bits = 0, acc = 0; const out = [];
  for (const ch of clean) {
    const v = CROCKFORD.indexOf(ch);
    if (v < 0) return null;
    acc = (acc << 5) | v; bits += 5;
    if (bits >= 8) { bits -= 8; out.push((acc >>> bits) & 255); }
  }
  const bytes = Buffer.from(out);
  return bytes.length === 5 ? bytes : null;
}
function deviceCode() { const s = b32enc(deviceBytes()); return s.slice(0, 4) + '-' + s.slice(4); }

// ---- 码编解码（导出供 sbin/mint-code.js 复用；daemon 侧只有验签，无私钥逻辑） ----
function packPayload({ tier = TIER_PRO, iatDays, dev = null, batch = '' } = {}) {
  const b = String(batch || '');
  if (!/^[\x21-\x7e]{0,16}$/.test(b)) throw new Error('batch 需为 ≤16 字节可打印 ASCII');
  if (!Number.isInteger(iatDays) || iatDays < 0 || iatDays > 65535) throw new Error('iatDays 超界');
  const devLen = dev ? dev.length : 0;
  if (dev && dev.length !== 5) throw new Error('dev 需为 5 字节');
  const head = Buffer.alloc(5);
  head[0] = 1; head[1] = tier; head.writeUInt16BE(iatDays, 2); head[4] = devLen;
  return Buffer.concat([head, dev ? Buffer.from(dev) : Buffer.alloc(0), Buffer.alloc(1, b.length), Buffer.from(b, 'ascii')]);
}
function parsePayload(payload) {
  if (payload.length < 5) return { err: '激活码格式不正确' };
  const ver = payload[0], tier = payload[1];
  if (ver !== 1) return { err: '激活码版本不受支持（请更新后重试）' };
  if (tier !== TIER_PRO) return { err: '激活码类型不受支持' };
  const iatDays = payload.readUInt16BE(2);
  const devLen = payload[4];
  let p = 5, dev = null;
  if (devLen) {
    if (devLen !== 5 || payload.length < p + 5) return { err: '激活码格式不正确' };
    dev = payload.subarray(p, p + 5); p += 5;
  }
  const batchLen = payload[p]; p += 1;
  let batch = '';
  if (batchLen) {
    if (payload.length < p + batchLen) return { err: '激活码格式不正确' };
    batch = payload.subarray(p, p + batchLen).toString('latin1'); p += batchLen;
  }
  if (p !== payload.length) return { err: '激活码格式不正确' };
  return { payload: { ver, tier, iatDays, iat: EPOCH_MS + iatDays * 86400000, dev: dev ? Buffer.from(dev) : null, batch } };
}
// 宽松规范化：只剥空白与首尾标点（复制时易带入引号/句号）；中段字符一律不动——
// base64url 的 - _ 是合法字符，绝不能当分隔符剥掉（2026-12 走查修复：此前误剥导致验签必败）。
// 接受缺省或多处的 WD 前缀（合法码 ver=1 首字节 0x01，base64url 不可能以 W 开头，无歧义）。
function normalizeCode(input) {
  let c = String(input || '').replace(/\s+/g, '');
  c = c.replace(/^[^A-Za-z0-9+/_=-]+/, '').replace(/[^A-Za-z0-9+/_=-]+$/, '');
  c = c.replace(/^WD/i, ''); // 前缀在剥掉首尾标点后再剥（兼容「WDxxx」。这类复制形态）
  if (!c) return null;
  if (!/^[A-Za-z0-9+/_=-]+$/.test(c)) return null;
  if (/[+/=]/.test(c)) { const b = Buffer.from(c, 'base64'); return b.length ? b.toString('base64url') : null; } // 兼容标准 base64 粘贴
  return c;
}
function verifyCode(code, { keyObject = null } = {}) {
  // 短批次码先行（WD + 10~24 位 Crockford，大小写不敏感）：sha256 比对内嵌批次表
  const c0 = normalizeCode(code);
  if (c0) {
    const cu = c0.toUpperCase();
    if (/^[0-9A-Z]{10,24}$/.test(cu)) {
      const hash = crypto.createHash('sha256').update('WD' + cu, 'utf8').digest('hex');
      const hit = batches().find((b) => b && b.hash === hash);
      if (hit) {
        const iatDays = Math.max(0, Math.floor((Date.now() - EPOCH_MS) / 86400000));
        return { payload: { ver: 1, tier: TIER_PRO, iatDays, iat: EPOCH_MS + iatDays * 86400000, dev: null, batch: String(hit.batch || '') }, code: c0 };
      }
      return { err: '激活码无效或已停用（请核对公众号发送的最新验证码）' };
    }
  }
  const pub = keyObject || pubkeyObject();
  if (!pub) return { err: '未配置授权公钥' };
  const c = normalizeCode(code);
  if (!c) return { err: '激活码格式不正确（请整段复制粘贴）' };
  let buf;
  try { buf = Buffer.from(c, 'base64url'); } catch (_) { return { err: '激活码格式不正确' }; }
  if (buf.length < 64 + 5 + 1) return { err: '激活码格式不正确（长度不足）' };
  const sig = buf.subarray(buf.length - 64);
  const payload = buf.subarray(0, buf.length - 64);
  let okSig = false;
  try { okSig = crypto.verify(null, payload, pub, sig); } catch (_) { okSig = false; }
  if (!okSig) return { err: '激活码无效（验签失败，请核对是否完整复制）' };
  const parsed = parsePayload(payload);
  if (parsed.err) return parsed;
  return { ...parsed, code: c };
}

// ---- 激活状态 ----
function verifyStored() {
  if (cached) return cached;
  const rec = readJson(LICENSE_FILE, null);
  if (!rec || typeof rec.code !== 'string') return null;
  const r = verifyCode(rec.code);
  if (r.err) { log('license', `已存激活码校验失败（${r.err}），按未激活处理`); return null; }
  cached = r;
  return cached;
}
function isPro() { return !configured() || !!verifyStored(); }

function activate(input) {
  if (!configured()) return { ok: true, active: true, configured: false, note: '此构建未启用激活门，无需激活' };
  const r = verifyCode(input);
  if (r.err) return { ok: false, code: 'LICENSE_INVALID', error: r.err };
  if (r.payload.dev) {
    const mine = deviceBytes();
    if (!r.payload.dev.equals(mine)) {
      return { ok: false, code: 'LICENSE_DEVICE_MISMATCH', error: `此激活码绑定其他设备（本机设备码 ${deviceCode()}，请在公众号发送「WD ${deviceCode().replace('-', '')}」获取本机专属码）` };
    }
  }
  atomicWrite(LICENSE_FILE, JSON.stringify({ v: 1, code: r.code, activatedAt: Date.now() }, null, 2), 0o600);
  cached = r;
  log('license', `激活成功（batch=${r.payload.batch || '-'}${r.payload.dev ? ' · 设备绑定' : ''}）`);
  for (const fn of listeners.splice(0)) { try { fn(r.payload); } catch (_) {} }
  return { ok: true, ...publicState() };
}
function clear({ keepFile = false } = {}) {
  cached = null;
  if (!keepFile) { try { fs.unlinkSync(LICENSE_FILE); } catch (_) {} }
  log('license', '激活状态已清除（回落免费层）');
}
function onChange(fn) { listeners.push(fn); }

// 公开状态（/api/license/status、capabilities、summary 用；不含完整激活码）
function publicState() {
  const conf = configured();
  if (!conf) return { configured: false, active: true, pro: true, deviceCode: deviceCode(), note: '此构建未启用激活门（源码自建默认全功能）' };
  const s = verifyStored();
  return {
    configured: true,
    active: !!s,
    pro: !!s,
    activatedAt: s ? (readJson(LICENSE_FILE, {}) || {}).activatedAt || null : null,
    batch: s ? s.payload.batch || '' : '',
    issuedAt: s ? s.payload.iat : null,
    deviceBound: !!(s && s.payload.dev),
    deviceCode: deviceCode(),
    codeMasked: s ? s.code.slice(0, 8) + '…' + s.code.slice(-4) : '',
  };
}

// ---- Pro 路径清单（免激活拦截的分发器单点；方法大写 + 空格 + 路径） ----
const PRO_PATHS = new Set([
  'POST /api/growth/sweep',        // 奖励巡收（自动化宏）
  'POST /api/growth/plus',         // 成长补缺
  'POST /api/growth/activity',     // 活动达标领奖
  'POST /api/growth/nightowl',     // 夜猫子
  'POST /api/usage/sync',          // 积分用量云端同步
  'POST /api/export',              // 号池加密导出（跨机迁移）
  'POST /api/import',              // 号池导入
  'GET /api/config-pack/export',   // 配置包
  'POST /api/config-pack/import',
  'POST /api/family/start',        // 多实例管理
  'POST /api/family/stop',
  'POST /api/family/open',
  'POST /api/session/sync',        // 会话增量同步
  'POST /api/scheduler/toggle',    // 开启自动签到（无人值守）
]);
// 未激活时该方法+路径是否需要拦截（/api/i/<id>/ 实例代理整体属 Pro；已激活/未配置全放行）
function isProPath(method, p) {
  if (isPro()) return false;
  if (p.startsWith('/api/i/')) return true;
  return PRO_PATHS.has(String(method).toUpperCase() + ' ' + p);
}

module.exports = {
  EMBEDDED_PUBKEY, EMBEDDED_BATCHES, EPOCH_MS, CROCKFORD, TIER_PRO, PRO_PATHS, LICENSE_FILE, batches, shortBatchMatch,
  configured, pubkeyB64, pubkeyObject,
  deviceBytes, deviceCode, b32enc, b32dec,
  packPayload, parsePayload, normalizeCode, verifyCode,
  isPro, isProPath, activate, clear, onChange, publicState, verifyStored,
};
