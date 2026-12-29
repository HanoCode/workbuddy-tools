#!/usr/bin/env node
'use strict';
// mint-code.js —— 激活码签发工具（作者本地使用；私钥永不入库/入包/入日志）。
// 纯本地模式（A 档）唯一签发端：daemon/panel/CLI 只带公钥验签。
//
// 用法：
//   node sbin/mint-code.js keygen [--out <dir>]            生成密钥对；打印待嵌入 daemon/license.js 的公钥
//   node sbin/mint-code.js mint --batch 2026-01 [--count 3]   批次码（公众号关键词自动回复直接粘贴，全自动发放）
//   node sbin/mint-code.js mint --device XXXX-XXXX            设备绑定码（用户报设备码后定向签发，转发无效）
//   node sbin/mint-code.js verify <code> [--key <file>]       发码前自验（解析 payload + 验签）
//
// 私钥查找顺序：--key <file> > 环境变量 WD_LICENSE_KEY > <repo>/sbin/mint/private.pem
// 公钥查找（verify 用）：环境变量 WD_LICENSE_PUBKEY > daemon/license.js 内嵌 > <repo>/sbin/mint/public.pem
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_KEY_DIR = path.join(__dirname, 'mint');

function readPrivateKey(file) {
  const pem = fs.readFileSync(file, 'utf8');
  return crypto.createPrivateKey(pem);
}
function resolvePrivateKey(explicit) {
  const f = explicit || process.env.WD_LICENSE_KEY || path.join(DEFAULT_KEY_DIR, 'private.pem');
  if (!fs.existsSync(f)) {
    console.error(`✗ 未找到私钥（${f}）。先执行：node sbin/mint-code.js keygen`);
    process.exit(1);
  }
  return { key: readPrivateKey(f), file: f };
}
function resolvePublicKey(explicit) {
  const env = String(process.env.WD_LICENSE_PUBKEY || '').trim();
  if (env) return crypto.createPublicKey({ key: Buffer.from(env, 'base64'), format: 'der', type: 'spki' });
  if (explicit && fs.existsSync(explicit)) return crypto.createPublicKey(fs.readFileSync(explicit, 'utf8')); // --pub <public.pem>
  const embedded = require('../daemon/license.js').EMBEDDED_PUBKEY;
  if (embedded) return crypto.createPublicKey({ key: Buffer.from(embedded, 'base64'), format: 'der', type: 'spki' });
  const f = path.join(DEFAULT_KEY_DIR, 'public.pem');
  if (fs.existsSync(f)) return crypto.createPublicKey(fs.readFileSync(f, 'utf8'));
  console.error('✗ 未找到公钥（env WD_LICENSE_PUBKEY / --pub <public.pem> / license.js 内嵌 / sbin/mint/public.pem）');
  process.exit(1);
}

// ---- 核心函数（导出供测试复用） ----
// 短批次码：WD + 16 位 Crockford（无需私钥——它不是签名，是「拿到码」的凭证；
// 防伪造靠源码里只存 sha256 哈希、哈希前像 80 位熵不可穷举）
function mintShortBatch(name) {
  const lic = require('../daemon/license.js');
  let body = '';
  for (let i = 0; i < 16; i++) body += lic.CROCKFORD[crypto.randomBytes(1)[0] % 32];
  const hash = crypto.createHash('sha256').update('WD' + body, 'utf8').digest('hex');
  return { code: 'WD' + body, hash, batch: String(name || '') };
}

function mintCode(privKey, { dev = null, batch = '', now = Date.now() } = {}) {
  const lic = require('../daemon/license.js');
  const iatDays = Math.max(0, Math.floor((now - lic.EPOCH_MS) / 86400000));
  const payload = lic.packPayload({ tier: lic.TIER_PRO, iatDays, dev: dev || null, batch });
  const sig = crypto.sign(null, payload, privKey);
  return 'WD' + Buffer.concat([payload, sig]).toString('base64url');
}
function verifyCode(pubKey, code) {
  const lic = require('../daemon/license.js');
  const r = lic.verifyCode(code, { keyObject: pubKey });
  if (r.err) return r;
  return { ok: true, ...r.payload, devCode: r.payload.dev ? lic.b32enc(r.payload.dev) : null };
}

function cmdKeygen(args) {
  const outIdx = args.indexOf('--out');
  const dir = outIdx >= 0 ? path.resolve(args[outIdx + 1]) : DEFAULT_KEY_DIR;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const privFile = path.join(dir, 'private.pem');
  const pubFile = path.join(dir, 'public.pem');
  for (const [f, mode] of [[privFile, 0o600], [pubFile, 0o644]]) {
    if (fs.existsSync(f)) { console.error(`✗ 已存在 ${f}（密钥只生成一次；丢失后已发激活码仍有效，但无法再签同密钥新码——确认重置请先手动删除）`); process.exit(1); }
  }
  fs.writeFileSync(privFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  fs.writeFileSync(pubFile, publicKey.export({ type: 'spki', format: 'pem' }), { mode: 0o644 });
  const spkiB64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  console.log(`✓ 密钥已生成：
  私钥（绝密，勿入库/勿入包）：${privFile}
  公钥备份：${pubFile}

下一步（二选一）：
  1) 发版构建启用激活门——把下面这行公钥粘进 daemon/license.js 的 EMBEDDED_PUBKEY 常量：

     const EMBEDDED_PUBKEY = '${spkiB64}';

  2) 本机开发测试——export WD_LICENSE_PUBKEY='${spkiB64}'

⚠ 私钥丢失不影响已发激活码（公钥验证只认签名），但无法再签发同批次新码；请离线备份私钥。`);
}
function cmdMint(args) {
  const devIdx = args.indexOf('--device');
  const batchIdx = args.indexOf('--batch');
  const countIdx = args.indexOf('--count');
  const keyIdx = args.indexOf('--key');
  const edIdx = args.indexOf('--ed25519');
  const count = countIdx >= 0 ? Math.max(1, Math.min(50, Number(args[countIdx + 1]) || 1)) : 1;
  const batch = batchIdx >= 0
    ? (() => { const b = String(args[batchIdx + 1] || ''); if (!/^[A-Za-z0-9_.-]{1,16}$/.test(b)) { console.error('✗ batch 需为 ≤16 字符的 [A-Za-z0-9_.-]'); process.exit(1); } return b; })()
    : new Date().toISOString().slice(0, 7); // 缺省按年月作批次

  // 缺省 = 短批次码（静态码，公众号自动回复直接粘贴；无需私钥）
  if (devIdx < 0 && edIdx < 0) {
    for (let i = 0; i < count; i++) {
      const t = mintShortBatch(batch);
      console.log(`\n批次码（WD + 16 位 · 批次 ${t.batch}）：\n  ${t.code}`);
      console.log(`启用：把下面条目加进 daemon/license.js 的 EMBEDDED_BATCHES（保留旧条目可多批次并存，删除即作废）：\n  { hash: '${t.hash}', batch: '${t.batch}' },`);
    }
    console.log('\n提示：短码防伪造靠哈希前像（约 80 位熵）不可穷举；明文只应出现在公众号回复里，不要写进任何仓库。自验：node sbin/mint-code.js verify <码>（需先把哈希嵌入 license.js 或设 WD_LICENSE_BATCHES）');
    return;
  }

  // 旧格式：ed25519 签名长码（--device 绑定 / --ed25519 批次）
  const { key } = resolvePrivateKey(keyIdx >= 0 ? args[keyIdx + 1] : undefined);
  const lic = require('../daemon/license.js');
  let dev = null;
  if (devIdx >= 0) {
    dev = lic.b32dec(args[devIdx + 1]);
    if (!dev) { console.error('✗ 设备码无效（应为面板/控制台展示的 XXXX-XXXX 8 字符）'); process.exit(1); }
  }
  const now = Date.now();
  console.log(`批次 ${batch}${dev ? ' · 绑定设备 ' + lic.b32enc(dev) : ''} · 共 ${count} 个：`);
  for (let i = 0; i < count; i++) console.log(mintCode(key, { dev, batch, now }));
  if (!dev) console.log('\n提示：批次码人人可用（永久有效）。泄露即换新批次重发（公众号关键词回复文案里替换）；需要强绑定时用 --device 定向签发。');
}
function cmdVerify(args) {
  const keyIdx = args.indexOf('--key');
  const pubIdx = args.indexOf('--pub');
  const code = args.find((a, i) => !a.startsWith('-') && args[i - 1] !== '--key' && args[i - 1] !== '--pub' && args[i - 1] !== '--out' && args[i - 1] !== '--batch' && args[i - 1] !== '--device' && args[i - 1] !== '--count');
  if (!code) { console.error('用法: node sbin/mint-code.js verify <激活码> [--pub <public.pem> | --key <private.pem>（由私钥推导公钥）]'); process.exit(1); }
  // 公钥来源优先级：--pub 文件 > --key 私钥推导 > env/内嵌/默认目录
  let pub;
  if (pubIdx >= 0) pub = resolvePublicKey(args[pubIdx + 1]);
  else if (keyIdx >= 0) pub = crypto.createPublicKey(resolvePrivateKey(args[keyIdx + 1]).key); // 由私钥推导公钥
  else pub = resolvePublicKey();
  const r = verifyCode(pub, code);
  if (!r.ok) { console.error('✗ ' + r.err); process.exit(1); }
  console.log(`✓ 验签通过：
  tier: pro
  签发: ${new Date(r.iat).toISOString().slice(0, 10)}（批次 ${r.batch || '-'}）
  设备: ${r.devCode ? '绑定 ' + r.devCode : '不绑定（批次码）'}`);
}

// CLI 分发仅直接执行时进入（被 require 复用时不退出进程）
if (require.main === module) {
  const cmd = process.argv[2];
  if (cmd === 'keygen') cmdKeygen(process.argv.slice(3));
  else if (cmd === 'mint') cmdMint(process.argv.slice(3));
  else if (cmd === 'verify') cmdVerify(process.argv.slice(3));
  else {
    console.log('用法: node sbin/mint-code.js <keygen|mint|verify> [...]\n  keygen [--out <dir>]                    生成密钥对并打印待嵌入公钥\n  mint --batch <标签> [--count N]          批次码（自动回复直接发放）\n  mint --device XXXX-XXXX                 设备绑定码（定向签发）\n  verify <code>                           发码前自验');
    process.exit(cmd ? 1 : 0);
  }
}
module.exports = { mintCode, verifyCode };
