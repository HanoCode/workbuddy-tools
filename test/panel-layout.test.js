'use strict';
// 面板信息架构护栏：自动化能力集中在「自动化」Tab，系统页/设置页不重复承载
const test = require('node:test');
const assert = require('node:assert');
const sources = require('./sources.js');

const autoSrc = sources.read('panel', 'src', '09-settings-keep-growth.js');
const sysSrc = sources.read('panel', 'src', '07-usage-system.js');
const panelSrc = sources.readPanel();

test('自动化 Tab：定时签到是独立分区，含本机默认开启行与云端使用说明行', () => {
  const block = autoSrc.slice(autoSrc.indexOf('function renderAuto()'), autoSrc.indexOf('/* ---------------- 成长 Tab'));
  assert.ok(block.includes('>定时签到 <span class="sub">'), '缺定时签到分区标题');
  assert.ok(block.includes("sysRow('系统定时签到'"), '缺本机定时签到行');
  assert.ok(block.includes("sysRow('云端定时签到'"), '缺云端定时签到行');
  assert.ok(block.includes("'定时签到:' + (sc.enabled"), '本机行缺开关');
  assert.ok(block.includes("{ text: '可选' }, '使用说明'"), '云端行缺使用说明按钮');
  assert.ok(block.includes('sysAction(b.dataset.sys, b, autoReload)'), '定时签到动作未接 sysAction');
  assert.ok(block.includes('>自动执行策略 <span class="sub">'), '缺策略分区');
  assert.ok(block.includes('>调度器 <span class="sub">'), '缺调度器分区');
});

test('自动执行策略 8 个开关都渲染且有绑定，loadAuto 拉取所需端点', () => {
  const ids = ['wd-a-tick', 'wd-a-gate', 'wd-a-rsw', 'wd-a-tk', 'wd-a-ka', 'wd-a-cwd', 'wd-a-asw', 'wd-a-aswcd'];
  for (const id of ids) {
    assert.ok(autoSrc.includes('id="' + id + '"'), `策略开关 ${id} 未渲染`);
    assert.ok(autoSrc.includes("'#" + id + "'"), `策略开关 ${id} 未绑定`);
  }
  assert.ok(autoSrc.includes('function bindAutoPolicy('));
  assert.ok(autoSrc.includes("api('/api/scheduled-checkin')") && autoSrc.includes("api('/api/config')"), 'loadAuto 未拉取所需端点');
});

test('系统页不再放定时签到；设置页不再重复自动化开关/系统状态/家族', () => {
  assert.ok(!sysSrc.includes("sysRow('系统定时签到'"), '系统页仍残留本机定时签到行');
  assert.ok(!sysSrc.includes("sysRow('云端定时签到'"), '系统页仍残留云端定时签到行');
  assert.ok(!sysSrc.includes("'/api/scheduled-checkin', '/api/update/status'"), '系统页 SYS_PATHS 仍在拉定时签到');
  const setBlock = autoSrc.slice(0, autoSrc.indexOf('/* ---------------- 会话 Tab'));
  for (const id of ['wd-s-auto', 'wd-s-tick', 'wd-s-gate', 'wd-s-rsw', 'wd-s-asw', 'wd-s-tk', 'wd-s-ka', 'wd-s-cwd']) {
    assert.ok(!setBlock.includes(id), `设置页仍残留自动化开关 ${id}`);
  }
  assert.ok(!setBlock.includes('>系统状态 <span class="sub">'), '设置页仍残留重复系统状态');
  assert.ok(!setBlock.includes('>WorkBuddy 家族'), '设置页仍残留重复家族区块');
  assert.ok(!setBlock.includes('data-imanage'), '设置页仍残留家族管理绑定');
  assert.ok(setBlock.includes('>通用 <span class="sub">自动化开关见「自动化」Tab</span>'), '设置页通用区缺归位指引');
});

test('装配链包含新分区与策略渲染', () => {
  assert.ok(panelSrc.includes('定时签到 <span class="sub">'), '拼接产物缺定时签到分区');
  assert.ok(panelSrc.includes('function autoPolicyHtml('), '拼接产物缺策略渲染');
  assert.ok(panelSrc.includes('function showCloudGuide('), '拼接产物缺云端使用说明弹窗');
});
