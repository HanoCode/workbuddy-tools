'use strict';
// WorkBuddy 家族实例：注册表、匹配优先级、路径隔离、family 实例与面板接线
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-profiles-'));
process.env.WD_DATA_DIR = path.join(TMP, 'data');
fs.mkdirSync(process.env.WD_DATA_DIR, { recursive: true });
const cp = require('../daemon/client-profiles.js');
const pp = require('../daemon/platform-paths.js');
const disc = require('../daemon/appdiscover.js');
const family = require('../daemon/family.js');
const sources = require('./sources.js');

const IDS = ['workbuddy-cn', 'codebuddy-cn', 'workbuddy-ai', 'codebuddy-ai'];

test('注册表只含 WorkBuddy 家族 4 实例，全部为 desktop', () => {
  assert.deepStrictEqual([...cp.IDS].sort(), [...IDS].sort());
  assert.strictEqual(cp.PROFILES.length, 4);
  assert.strictEqual(cp.DESKTOP.length, 4);
  assert.ok(cp.PROFILES.every((p) => p.kind === 'desktop'));
  for (const id of ['trae-cn', 'qoder', 'codebuddy-cli', 'vscode-codebuddy', 'jetbrains-codebuddy']) {
    assert.strictEqual(cp.byId(id), null, `${id} 不应再被纳管`);
  }
  assert.strictEqual(disc.PROFILES['qoder'], undefined);
});

test('匹配优先级：AI 不被 CN 抢先，非 WorkBuddy 应用不匹配', () => {
  assert.strictEqual(cp.hintProfile('WorkBuddy AI'), 'workbuddy-ai');
  assert.strictEqual(cp.hintProfile('CodeBuddy AI'), 'codebuddy-ai');
  assert.strictEqual(cp.hintProfile('WorkBuddy'), 'workbuddy-cn');
  assert.strictEqual(cp.hintProfile('CodeBuddy'), 'codebuddy-cn');
  assert.strictEqual(cp.hintProfile('Qoder'), null);
  assert.strictEqual(cp.hintProfile('Trae.app'), null);
  assert.strictEqual(cp.hintProfile('完全无关的其它应用'), null);
  assert.ok(disc.PROFILES['workbuddy-ai'] && disc.PROFILES['codebuddy-cn']);
});

test('路径隔离：4 profile 有独立数据目录 / wbRoot / 凭据名与可执行候选', () => {
  for (const id of IDS) {
    assert.ok(pp.authNameFor(id));
    assert.ok(pp.appBinCandidates(id).length > 0);
    if (id !== 'workbuddy-cn') {
      assert.notStrictEqual(pp.dataDirFor(id), pp.dataDirFor('workbuddy-cn'), `${id} 数据目录不得串到 CN`);
    }
  }
  assert.strictEqual(pp.authNameFor('codebuddy-ai'), 'codebuddy-desktop-ai.info');
  assert.strictEqual(pp.authNameFor('workbuddy-cn'), 'workbuddy-desktop.info');
  assert.ok(pp.dataDirFor('workbuddy-cn').endsWith('WorkDaddy'));
  assert.notStrictEqual(pp.wbRootFor('workbuddy-ai'), pp.wbRootFor('workbuddy-cn'));
});

test('family 注册表只有 4 个家族实例，端口/数据目录互不冲突', () => {
  const list = family.registry();
  assert.deepStrictEqual(list.map((e) => e.id).sort(), [...IDS].sort());
  const ports = list.map((e) => e.apiPort);
  assert.strictEqual(new Set(ports).size, 4);
  const dirs = list.map((e) => e.dataDir);
  assert.strictEqual(new Set(dirs).size, 4);
  assert.strictEqual(family.byId('qoder'), null);
  assert.strictEqual(family.byId('workbuddy-cn').apiPort, 47832);
});

test('面板：家族实例纳管区块与启停动作已接线', () => {
  const panel = sources.readPanel();
  assert.ok(panel.includes('WorkBuddy 家族实例纳管'));
  assert.ok(!panel.includes('多客户端纳管'));
  assert.ok(panel.includes("'/api/family'"));
  assert.ok(panel.includes("'/api/family/' + (starting ? 'start' : 'stop')"));
  const serverSrc = sources.readServer();
  assert.ok(serverSrc.includes("p === '/api/family'"));
});
