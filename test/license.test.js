'use strict';
// license.test.js —— 纯本地激活链路（node --test，独立进程）：
// fail-open、真/假码、防篡改、设备绑定、批次码语义、PRO 路径清单、编解码往返。
// env（WD_DATA_DIR / WD_LICENSE_PUBKEY）在 require 前设置，保证 DATA_DIR 隔离到临时目录。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-license-'));
process.env.WD_DATA_DIR = path.join(TMP, 'data');
fs.mkdirSync(process.env.WD_DATA_DIR, { recursive: true });

const { generateKeyPairSync } = crypto;
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const PUB_B64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
process.env.WD_LICENSE_PUBKEY = PUB_B64; // 与 daemon/license.js EMBEDDED_PUBKEY 等价的外部注入路径

const lic = require('../daemon/license.js');
const mint = require('../sbin/mint-code.js');

function mintLocal(opts) { return mint.mintCode(privateKey, opts); }

test('fail-open：公钥未配置 → 全功能放行、激活 UI 不出现', () => {
  // 源码已内嵌真公钥（激活门启用）：显式空串 env 覆盖内嵌值来模拟「未配置」构建
  const saved = process.env.WD_LICENSE_PUBKEY;
  process.env.WD_LICENSE_PUBKEY = '';
  try {
    assert.strictEqual(lic.configured(), false);
    assert.strictEqual(lic.isPro(), true, '未配置公钥 = 未启用激活门，必须放行（源码自建不受限）');
    const st = lic.publicState();
    assert.strictEqual(st.configured, false);
    assert.strictEqual(st.active, true);
    assert.ok(st.deviceCode && /^[0-9A-Z]{4}-[0-9A-Z]{4}$/.test(st.deviceCode), '设备码固定为 Crockford XXXX-XXXX');
  } finally { process.env.WD_LICENSE_PUBKEY = saved; }
});

test('armed：env 未设置时使用内嵌公钥 → configured 且未激活则 Pro 门生效', () => {
  const saved = process.env.WD_LICENSE_PUBKEY;
  delete process.env.WD_LICENSE_PUBKEY; // 用内嵌 EMBEDDED_PUBKEY
  try {
    assert.strictEqual(lic.configured(), true, '源码内嵌公钥 = 激活门已启用');
    assert.strictEqual(lic.isPro(), false, '未激活时 isPro=false（PRO_PATHS 被拦）');
  } finally { process.env.WD_LICENSE_PUBKEY = saved; }
});

test('PRO_PATHS 清单：格式统一、均为本仓库真实 API 路径形状', () => {
  assert.ok(lic.PRO_PATHS.size >= 12, 'Pro 路径清单不应为空');
  for (const entry of lic.PRO_PATHS) {
    assert.match(entry, /^(GET|POST) \/api\/[a-z0-9/-]+$/, '条目需为「METHOD /api/路径」: ' + entry);
  }
  assert.strictEqual(lic.isProPath('POST', '/api/growth/sweep'), true);
  assert.strictEqual(lic.isProPath('GET', '/api/i/self-实例/api/accounts'), true, '/api/i/ 实例代理整体属 Pro');
  assert.strictEqual(lic.isProPath('POST', '/api/growth/claim'), false, '手动单次领奖保持免费');
  assert.strictEqual(lic.isProPath('POST', '/api/checkin'), false, '签到走 handler 级批量门，不在路径清单');
});

test('编解码往返：packPayload → parsePayload 字段一致', () => {
  const dev = Buffer.from([1, 2, 3, 4, 5]);
  const payload = lic.packPayload({ tier: lic.TIER_PRO, iatDays: 361, dev, batch: '2026-01' });
  const parsed = lic.parsePayload(payload);
  assert.strictEqual(parsed.err, undefined);
  assert.strictEqual(parsed.payload.iatDays, 361);
  assert.ok(parsed.payload.dev.equals(dev));
  assert.strictEqual(parsed.payload.batch, '2026-01');
  assert.throws(() => lic.packPayload({ iatDays: 70000 }), /iatDays/);
  assert.throws(() => lic.packPayload({ iatDays: 1, batch: '含\n控制字符' }), /batch/);
});

test('normalizeCode：容错粘贴（空白/首尾标点/标准 base64），中段字符不动', () => {
  const code = mintLocal({ batch: 'norm' });
  assert.strictEqual(lic.normalizeCode('  ' + code + '\n'), lic.normalizeCode(code));
  assert.strictEqual(lic.normalizeCode('「' + code + '」。'), lic.normalizeCode(code), '复制带入首尾引号/句号可容错');
  assert.ok(/[+_/-]/.test(code.replace(/^WD/, '')) ? lic.normalizeCode(code).includes(code.slice(2)) : true, 'base64url 合法字符 - _ 不被剥离');
  const buf = Buffer.from(code.replace(/^WD/, ''), 'base64url');
  assert.strictEqual(lic.normalizeCode(buf.toString('base64')), lic.normalizeCode(code), '标准 base64 粘贴转 base64url 等价');
  assert.strictEqual(lic.normalizeCode('中文激活码！'), null, '非码字符直接拒绝');
});

test('批次码：激活成功 → isPro/publicState 一致；假码与篡改码被拒', () => {
  const good = mintLocal({ batch: 't-batch' });
  const r = lic.activate(good);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.active, true);
  assert.strictEqual(r.batch, 't-batch');
  assert.strictEqual(r.deviceBound, false, '批次码不绑设备');
  assert.strictEqual(lic.isPro(), true);
  assert.ok(/^[A-Za-z0-9_-]{8}/.test(r.codeMasked), '掩码展示为规范化码（无 WD 前缀）');

  // 随机字节假码
  const fake = 'WD' + crypto.randomBytes(80).toString('base64url');
  const rf = lic.activate(fake);
  assert.strictEqual(rf.ok, false);
  assert.strictEqual(rf.code, 'LICENSE_INVALID');

  // 篡改 payload（保签名）：验签必须失败
  const raw = Buffer.from(good.replace(/^WD/, ''), 'base64url');
  raw[3] ^= 0x01;
  const rt = lic.activate('WD' + raw.toString('base64url'));
  assert.strictEqual(rt.ok, false);
  assert.strictEqual(rt.code, 'LICENSE_INVALID');

  // 篡改后保持长度/格式但换批次字段位置 → 验签失败优先于解析
  assert.strictEqual(lic.isPro(), true, '失败激活不影响已激活状态');
});

test('设备绑定码：本机可激活、他机被拒并提示本机设备码', () => {
  lic.clear();
  const mine = lic.deviceBytes();
  const foreign = Buffer.from([0, 0, 0, 0, 0]).equals(mine) ? Buffer.from([9, 9, 9, 9, 9]) : Buffer.from([0, 0, 0, 0, 0]);
  const wrong = mintLocal({ dev: foreign, batch: 'dev' });
  const rw = lic.activate(wrong);
  assert.strictEqual(rw.ok, false);
  assert.strictEqual(rw.code, 'LICENSE_DEVICE_MISMATCH');
  assert.ok(rw.error.includes('本机设备码'), '拒绝文案需给出自助获取路径');

  const right = mintLocal({ dev: mine, batch: 'dev' });
  const rr = lic.activate(right);
  assert.strictEqual(rr.ok, true);
  assert.strictEqual(rr.deviceBound, true);
});

test('清除激活 → 回落免费层；license.json 移除；不存在锁死状态', () => {
  assert.strictEqual(lic.isPro(), true);
  lic.clear();
  assert.strictEqual(lic.isPro(), false);
  const st = lic.publicState();
  assert.strictEqual(st.active, false);
  assert.strictEqual(st.configured, true);
  assert.strictEqual(fs.existsSync(lic.LICENSE_FILE), false);
});

test('损坏的 license.json → 静默回落免费层（不抛错不锁死）', () => {
  fs.writeFileSync(lic.LICENSE_FILE, '{"v":1,code: 破损', { mode: 0o600 });
  assert.strictEqual(lic.isPro(), false);
  const st = lic.publicState();
  assert.strictEqual(st.active, false);
  lic.clear();
});

test('发码前自验（sbin/mint-code verifyCode）与 daemon 验签同路径', () => {
  const code = mintLocal({ batch: 'selfcheck' });
  const r = mint.verifyCode(publicKey, code);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.batch, 'selfcheck');
  assert.strictEqual(r.tier, lic.TIER_PRO);
  const bad = mint.verifyCode(publicKey, 'WD' + Buffer.from('nonsense-padding').toString('base64url'));
  assert.ok(bad.err, '坏码返回 err 而非抛异常');
  assert.ok(!bad.ok);
});
