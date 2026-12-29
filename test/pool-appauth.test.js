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
