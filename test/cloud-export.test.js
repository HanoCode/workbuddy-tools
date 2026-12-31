'use strict';
// cloud-export 契约测试：合成登录文件（隔离临时目录），与 scripts/cloud-checkin.js 的 parseAccounts 对齐。
// 全程不出网、不读真实凭据、不写真实 DATA_DIR。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-cloudexport-'));
const AUTH = path.join(TMP, 'workbuddy-desktop.info');
const ce = require('../daemon/cloud-export.js');
const cloud = require('../scripts/cloud-checkin.js');
const sources = require('./sources.js');

const jwt = (payload) => [Buffer.from('{"alg":"RS256"}').toString('base64url'),
  Buffer.from(JSON.stringify(payload)).toString('base64url'), 'sig'].join('.');
const TOKEN = jwt({ iss: 'https://www.codebuddy.cn', uid: 'uid-1234567890', exp: Math.floor(Date.now() / 1000) + 86400 });
const TOKEN_NOUID = jwt({ iss: 'https://www.codebuddy.cn', exp: Math.floor(Date.now() / 1000) + 86400 });

function writeAuth(raw) { fs.writeFileSync(AUTH, JSON.stringify(raw)); }
function base(over) {
  return Object.assign({
    account: { uid: 'uid-1234567890', sso: { domain: 'codebuddy.cn' } },
    auth: { accessToken: TOKEN, domain: 'codebuddy.cn', expiresAt: new Date(Date.now() + 86400e3).toISOString() },
    accounts: [{ uid: 'uid-1234567890' }],
    allAccounts: [{ uid: 'uid-1234567890' }],
  }, over || {});
}
const ENV = { WD_AUTH_FILE: AUTH };

test('导出当前账号，且与 cloud-checkin.parseAccounts 契约一致（json / base64）', () => {
  writeAuth(base());
  for (const b64 of [false, true]) {
    const r = ce.exportSecret({ base64: b64, env: ENV });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.count, 1);
    assert.strictEqual(r.format, b64 ? 'base64' : 'json');
    const parsed = cloud.parseAccounts(r.secret);
    assert.strictEqual(parsed.length, 1);
    assert.strictEqual(parsed[0].uid, 'uid-1234567890');
    assert.strictEqual(parsed[0].token, TOKEN);
    assert.strictEqual(parsed[0].domain, 'codebuddy.cn');
    assert.strictEqual(cloud.hostForToken(parsed[0].token), 'https://www.codebuddy.cn');
  }
});

test('摘要脱敏：无明文令牌、uid 只前 8 位、过期判定', () => {
  writeAuth(base());
  const r = ce.exportSecret({ env: ENV });
  const s = JSON.stringify(r.items);
  assert.ok(!s.includes(TOKEN), '摘要不得含明文令牌');
  assert.strictEqual(r.items[0].uid, 'uid-1234');
  assert.strictEqual(r.items[0].issuer, 'https://www.codebuddy.cn');
  assert.strictEqual(r.items[0].expired, false);
  writeAuth(base({ auth: { accessToken: TOKEN, expiresAt: new Date(Date.now() - 86400e3).toISOString() } }));
  assert.strictEqual(ce.exportSecret({ env: ENV }).items[0].expired, true);
});

test('负例：无令牌 / 非 JWT / 无 uid 均不产出，不虚造其它账号凭据', () => {
  writeAuth(base({ account: {}, accounts: [], allAccounts: [], auth: { accessToken: TOKEN_NOUID } }));
  assert.deepStrictEqual(ce.buildAccounts(JSON.parse(fs.readFileSync(AUTH, 'utf8'))), []);
  assert.strictEqual(ce.exportSecret({ env: ENV }).ok, false);
  writeAuth(base({ auth: { accessToken: 'plain-not-jwt' } }));
  assert.strictEqual(ce.exportSecret({ env: ENV }).ok, false);
  // accounts 里有 3 个账号，但登录文件只有一份 auth → 只能导出 1 条
  writeAuth(base({ accounts: [{ uid: 'a1' }, { uid: 'a2' }, { uid: 'a3' }] }));
  assert.strictEqual(ce.exportSecret({ env: ENV }).count, 1);
  assert.strictEqual(cloud.parseAccounts(ce.exportSecret({ env: ENV }).secret).length, 1);
});

test('使用说明随包分发：README / CLI / 面板与 pack.sh 指向一致', () => {
  const src = fs.readFileSync(path.join(sources.ROOT, 'sbin', 'pack.sh'), 'utf8');
  assert.ok(src.includes('cp "$DIR/docs/CLOUD_CHECKIN.md" "$STAGE/docs/"'), 'pack.sh 未把使用说明打进包');
  assert.ok(fs.existsSync(path.join(sources.ROOT, 'docs', 'CLOUD_CHECKIN.md')));
  assert.ok(sources.read('README.md').includes('./docs/CLOUD_CHECKIN.md'));
  assert.ok(sources.read('bin', 'wd.js').includes('docs/CLOUD_CHECKIN.md'));
  assert.ok(sources.read('panel', 'src', '07-usage-system.js').includes('docs/CLOUD_CHECKIN.md'));
});

test('CLI 默认不输出明文：必须由 --show 显式索取', () => {
  const src = sources.read('bin', 'wd.js');
  const block = src.slice(src.indexOf("case 'cloudexport'"), src.indexOf("case 'groups'"));
  assert.ok(/hasFlag\('show'\)/.test(block), '缺少 --show 门控');
  assert.ok(block.indexOf('if (!hasFlag(\'show\'))') < block.indexOf('console.log(r.secret)'), '明文输出必须排在门控之后');
  assert.ok(src.includes('cloudexport [profile]'), '帮助未列 cloudexport');
});
