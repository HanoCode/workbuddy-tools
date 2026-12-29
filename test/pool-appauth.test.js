'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

test('号池收录仅应用级备份账号，切换时不覆盖扩展层令牌域', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-pool-'));
  const data = path.join(tmp, 'data');
  const appAuth = path.join(tmp, 'auth');
  const extAuth = path.join(tmp, 'ext');
  for (const d of [path.join(data, 'accounts'), path.join(data, 'appauth'), appAuth, extAuth]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const extUid = 'ext-uid-0001';
  const appUid = 'app-uid-0002';
  const extFile = path.join(extAuth, 'workbuddy-desktop.info');
  fs.writeFileSync(extFile, JSON.stringify({ account: { uid: extUid, uin: '1001' }, auth: { domain: 'ext' } }));
  fs.writeFileSync(path.join(data, 'accounts', `${extUid}.info`), fs.readFileSync(extFile));
  fs.writeFileSync(path.join(data, 'appauth', `${appUid}.info`), JSON.stringify({ account: { uid: appUid, uin: '2002' }, auth: { domain: 'app' } }));
  for (const n of ['workbuddy-desktop-dev.info', 'workbuddy-desktop.info']) {
    fs.writeFileSync(path.join(appAuth, n), JSON.stringify({ account: { uid: extUid }, auth: { domain: 'app-ext' } }));
  }

  const script = `
    const pool = require(${JSON.stringify(path.join(__dirname, '..', 'daemon', 'pool.js'))});
    const list = pool.listAccounts();
    const appOnly = list.find(a => a.uid === ${JSON.stringify(appUid)});
    const switched = pool.switchAccount(${JSON.stringify(appUid)});
    const extAfter = require('node:fs').readFileSync(${JSON.stringify(extFile)}, 'utf8');
    const appAfter = require('node:fs').readFileSync(${JSON.stringify(path.join(appAuth, 'workbuddy-desktop-dev.info'))}, 'utf8');
    process.stdout.write(JSON.stringify({ list, appOnly, switched, extAfter, appAfter }));
  `;
  const out = execFileSync(process.execPath, ['-e', script], {
    env: {
      ...process.env,
      WD_DATA_DIR: data,
      WD_APP_AUTH_DIR: appAuth,
      WD_AUTH_FILE: extFile,
      WD_APP_AUTH_NAME: 'workbuddy-desktop-dev.info',
    },
    encoding: 'utf8',
  });
  const r = JSON.parse(out);
  assert.equal(r.list.length, 2);
  assert.equal(r.appOnly.hasAppAuth, true);
  assert.equal(r.appOnly.hasExtAuth, false);
  assert.notEqual(r.appOnly.missing, true);
  assert.equal(r.switched.ok, true);
  assert.equal(r.switched.hasAppAuth, true);
  assert.equal(r.switched.hasExtAuth, false);
  assert.equal(JSON.parse(r.extAfter).account.uid, extUid, '扩展层令牌域未被覆盖');
  assert.equal(JSON.parse(r.appAfter).account.uid, appUid, '应用级登录已切换到目标账号');
});

test('应用级备份为明文时，OAuth 新令牌用同域信封模板同步，daemon 优先读到新令牌', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-sync-'));
  const data = path.join(tmp, 'data');
  const appAuth = path.join(tmp, 'auth');
  const extAuth = path.join(tmp, 'ext');
  for (const d of [path.join(data, 'accounts'), path.join(data, 'appauth'), appAuth, extAuth]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const uid = 'sync-uid-0001';
  const extFile = path.join(extAuth, 'workbuddy-desktop.info');
  fs.writeFileSync(extFile, JSON.stringify({ account: { uid }, auth: { domain: 'www.codebuddy.cn' } }));
  const appFile = path.join(appAuth, 'workbuddy-desktop.info');
  const backupFile = path.join(data, 'appauth', `${uid}.info`);

  const script = `
    const fs = require('node:fs');
    const keyring = require(${JSON.stringify(path.join(__dirname, '..', 'daemon', 'keyring.js'))});
    const key = Buffer.alloc(32, 7);
    keyring.staticKey = () => key;
    const pool = require(${JSON.stringify(path.join(__dirname, '..', 'daemon', 'pool.js'))});
    const tmpl = keyring.sealValue('official-template-token', { suite: 1, keyId: 'k1' }, key);
    fs.writeFileSync(${JSON.stringify(appFile)}, JSON.stringify({ account: { uid: 'other' }, auth: { accessToken: tmpl } }));
    fs.writeFileSync(${JSON.stringify(backupFile)}, JSON.stringify({
      account: { uid: ${JSON.stringify(uid)} },
      auth: { accessToken: 'old-plain', refreshToken: 'old-refresh-plain', expiresAt: '100' },
    }));
    const ok = pool.syncAppAuthTokens(${JSON.stringify(uid)}, { accessToken: 'new-access', refreshToken: 'new-refresh', expiresAt: '200' });
    const saved = JSON.parse(fs.readFileSync(${JSON.stringify(backupFile)}, 'utf8'));
    // 按官方 WBEV1 帧格式独立解密，验证写入的信封可被正确还原（不依赖 Electron 取钥）
    const crypto = require('node:crypto');
    const lp = (s) => { const b = Buffer.from(s, 'utf8'); const l = Buffer.alloc(4); l.writeUInt32BE(b.length); return Buffer.concat([l, b]); };
    const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
    const open = (v) => {
      const env = JSON.parse(Buffer.from(v.envelope, 'base64').toString('utf8'));
      const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(env.nonce, 'base64'), { authTagLength: 16 });
      d.setAAD(Buffer.concat([Buffer.from('WB-AAD\\0', 'ascii'), Buffer.from([1]), lp('WBEV1'), lp('sym-v1'), u32(env.suite || 1), lp(env.keyId || ''), Buffer.from([2]), Buffer.from([0]), Buffer.from([0])]));
      d.setAuthTag(Buffer.from(env.authTag, 'base64'));
      return Buffer.concat([d.update(Buffer.from(env.ciphertext, 'base64')), d.final()]).toString('utf8');
    };
    const plain = { accessToken: open(saved.auth.accessToken), refreshToken: open(saved.auth.refreshToken) };
    process.stdout.write(JSON.stringify({ ok, savedAuth: saved.auth, plain }));
  `;
  const out = execFileSync(process.execPath, ['-e', script], {
    env: {
      ...process.env,
      WD_DATA_DIR: data,
      WD_APP_AUTH_DIR: appAuth,
      WD_AUTH_FILE: extFile,
      WD_APP_AUTH_NAME: 'workbuddy-desktop.info',
    },
    encoding: 'utf8',
  });
  const r = JSON.parse(out);
  assert.equal(r.ok, true, '明文备份应成功同步');
  assert.equal(r.savedAuth.accessToken.$wbEncrypted, 1, 'accessToken 升级为信封，不降级明文');
  assert.equal(r.savedAuth.refreshToken.$wbEncrypted, 1, 'refreshToken 升级为信封');
  assert.equal(r.plain.accessToken, 'new-access');
  assert.equal(r.plain.refreshToken, 'new-refresh');
  assert.equal(r.savedAuth.expiresAt, '200');
});
