#!/usr/bin/env node
'use strict';
// wd.js —— 本地 daemon 的 CLI 前端（经 .api-token 调用回环 API；只读为主，写操作显式命令）。
// 不直接读写账号凭据，不修改官方客户端文件；与面板/控制台共用同一数据面。
const fs = require('node:fs');
const path = require('node:path');
const pp = require('../daemon/platform-paths.js');

const PORT = Number(process.env.WBSWITCH_PORT || 47832);
const DATA_DIR = process.env.WD_DATA_DIR ? path.resolve(process.env.WD_DATA_DIR) : pp.dataDirFor('workbuddy-cn');
const TOKEN_FILE = path.join(DATA_DIR, '.api-token');
const BASE = `http://127.0.0.1:${PORT}`;

function token() {
  try { return fs.readFileSync(TOKEN_FILE, 'utf8').trim(); } catch (_) { return null; }
}
async function api(method, p, body) {
  const t = token();
  if (!t) throw new Error(`无法读取本地 daemon 令牌（${TOKEN_FILE}），请先启动 daemon`);
  const r = await fetch(BASE + p, {
    method,
    headers: { 'X-WorkDaddy-Token': t, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60000),
  });
  const j = await r.json().catch(() => ({ ok: false, error: 'HTTP ' + r.status }));
  if (!r.ok) throw new Error(j.error || 'HTTP ' + r.status);
  return j;
}

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const cmd = args.find((a) => !a.startsWith('-')) || 'help';
const rest = args.filter((a) => a !== cmd && !a.startsWith('--'));
const hasFlag = (f) => args.includes('--' + f);

// ok:false 的 API 结果打印 ✗ 并让进程退出码为 1（此前恒 0，脚本无法感知失败）
function out(j) {
  if (asJson) { console.log(JSON.stringify(j, null, 2)); return j && typeof j === 'object' && j.ok === false ? 1 : 0; }
  if (j && typeof j === 'object' && typeof j.ok === 'boolean' && !j.ok) { console.error('✗ ' + (j.error || '操作失败')); return 1; }
  console.log(JSON.stringify(j, null, 2));
  return 0;
}
function table(rows, cols) {
  if (!rows.length) { console.log('（空）'); return; }
  const widths = cols.map((c) => Math.max(c.label.length, ...rows.map((r) => String(r[c.key] ?? '').slice(0, c.max || 40).length)));
  console.log(cols.map((c, i) => c.label.padEnd(widths[i])).join('  '));
  console.log(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const r of rows) console.log(cols.map((c, i) => String(r[c.key] ?? '').slice(0, c.max || 40).padEnd(widths[i])).join('  '));
}

async function main() {
  switch (cmd) {
    case 'status':
      return out(await api('GET', '/api/status'));
    case 'accounts': {
      const j = await api('GET', '/api/accounts');
      if (asJson) return out(j);
      console.log(`当前账号：${j.current ? `${j.current.nickname} (${String(j.current.uid).slice(0, 8)})` : '无'} · 共 ${(j.accounts || []).length} 个`);
      table((j.accounts || []).map((a) => ({
        name: a.nickname, cur: a.isCurrent ? '*' : '', group: a.group || '-', health: a.health,
        credits: a.creditUnlimited ? '∞' : (a.credits ?? '-'), checked: a.checkedIn ? '已签' : '未签', sticky: a.sticky ? '常驻' : '',
        note: a.note || '',
      })), [
        { key: 'cur', label: ' ' }, { key: 'name', label: '账号', max: 24 }, { key: 'group', label: '分组', max: 12 },
        { key: 'health', label: '健康' }, { key: 'credits', label: '积分' }, { key: 'checked', label: '签到' }, { key: 'sticky', label: '标记' }, { key: 'note', label: '备注', max: 24 },
      ]);
      return;
    }
    case 'credits':
      return out(rest[0] ? await api('GET', '/api/health?id=' + encodeURIComponent(rest[0])) : await api('GET', '/api/health'));
    case 'limits':
      return out(await api('GET', '/api/ratelimit'));
    case 'checkin':
      return out(await api('POST', '/api/checkin', rest[0] ? { id: rest[0] } : {}));
    case 'activate': {
      // 用法: wd activate <激活码>；支持 --stdin 从管道读（激活码较长，适合粘贴）
      let code = rest.join(' ').trim();
      if (hasFlag('stdin')) code += fs.readFileSync(0, 'utf8');
      if (!code.trim()) throw new Error('用法: wd activate <激活码>（关注公众号「科技毒瘤君」，回复关键词获取验证码后整段粘贴）');
      const r = await api('POST', '/api/license/activate', { code: code.trim() });
      if (!asJson && r.ok) { console.log('✓ ' + (r.note || '激活成功')); return 0; }
      return out(r);
    }
    case 'license':
      return out(await api('GET', '/api/license/status'));
    case 'sweep':
      if (!rest[0]) throw new Error('用法: wd sweep <uid>');
      return out(await api('POST', '/api/growth/sweep', { id: rest[0] }));
    case 'switch': {
      if (!rest[0]) throw new Error('用法: wd switch <uid>');
      const s = await api('POST', '/api/switch', { id: rest[0] });
      if (!s.ok || !s.taskId) return out(s);
      if (asJson) return out(s);
      console.log('切换任务已启动：' + s.taskId);
      const deadline = Date.now() + 20 * 60 * 1000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 2000));
        const p = await api('POST', '/api/switch/poll', { taskId: s.taskId });
        if (p.progress) console.log(`  同步中：复制 ${p.progress.copied}/${p.progress.total} · 跳过 ${p.progress.skipped}`);
        if (p.status === 'done') { console.log('✓ 切换完成'); return out(p.result); }
        if (p.status === 'error') throw new Error(p.error || '切换失败');
      }
      throw new Error('切换轮询超时（20 分钟）');
    }
    case 'doctor':
      return out(await api('POST', '/api/doctor', { network: hasFlag('network') }));
    case 'todo':
      return out(await api('GET', '/api/todo'));
    case 'expiry':
      return out(await api('GET', '/api/credits/expiry'));
    case 'ledger':
      return out(await api('GET', '/api/credit-ledger', { days: rest[0] }));
    case 'watch':
      return out(await api('POST', '/api/upstream-watch/run'));
    case 'schedcheckin': {
      // 本机系统级定时签到（不走回环 API：daemon 未运行时也能安装/卸载/按点签到）
      const s = require('../daemon/scheduled-checkin.js');
      const sub = rest[0] || 'status';
      if (sub === 'status') return out(await s.status());
      if (sub === 'install') return out(await s.install({ hour: rest[1] !== undefined ? Number(rest[1]) : 9, minute: rest[2] !== undefined ? Number(rest[2]) : 5 }));
      if (sub === 'uninstall') return out(await s.uninstall());
      if (sub === 'run') return out(await s.runOnce());
      throw new Error('用法: wd schedcheckin status|install <hour> <minute>|uninstall|run');
    }
    case 'cloudexport': {
      // 可选云端签到的凭据导出：走本机文件，不经过回环 API；默认只给脱敏摘要
      const ce = require('../daemon/cloud-export.js');
      const r = ce.exportSecret({ profile: rest[0] || undefined, base64: hasFlag('base64') });
      if (!r.ok) return out(r);
      if (asJson && !hasFlag('show')) return out({ ok: true, profile: r.profile, count: r.count, format: r.format, items: r.items });
      if (!hasFlag('show')) {
        console.log(`云端签到凭据（${r.profile}）：${r.count} 个账号 · 格式 ${r.format}`);
        table(r.items.map((x) => ({
          uid: x.uid, domain: x.domain || '-', issuer: x.issuer || '-',
          expires: x.expiresAt ? new Date(x.expiresAt).toLocaleString() : '未知',
          state: x.expired ? '已过期' : '有效',
        })), [
          { key: 'uid', label: 'UID(前8)' }, { key: 'domain', label: '域', max: 18 }, { key: 'issuer', label: '签发方', max: 24 },
          { key: 'expires', label: '过期时间' }, { key: 'state', label: '状态' },
        ]);
        console.log('开启：GitHub 仓库 Settings → Secrets and variables → Actions → New repository secret，');
        console.log('      名称 WD_CLOUD_ACCOUNTS，值为导出的串；详见 docs/CLOUD_CHECKIN.md');
        console.log('输出串：node bin/wd.js cloudexport --show [--base64] [profile]（明文仅在你显式索取时打印）');
        return 0;
      }
      console.log(r.secret);
      return 0;
    }
    case 'groups': {
      const sub = rest[0] || 'list';
      if (sub === 'list') return out(await api('GET', '/api/groups'));
      if (sub === 'create') return out(await api('POST', '/api/groups/create', { name: rest.slice(1).join(' ') }));
      if (sub === 'set') return out(await api('POST', '/api/groups/account', { id: rest[1], group: rest[2] || '' }));
      if (sub === 'active') return out(await api('POST', '/api/groups/active', { id: rest[1] || '' }));
      if (sub === 'remove') return out(await api('POST', '/api/groups/remove', { id: rest[1] }));
      throw new Error('用法: wd groups [list|create <名称>|set <uid> <组id>|active <组id>|remove <组id>]');
    }
    case 'trash': {
      const sub = rest[0] || 'list';
      if (sub === 'list') return out(await api('GET', '/api/trash'));
      if (sub === 'restore') return out(await api('POST', '/api/trash/restore', { id: rest[1] }));
      if (sub === 'purge') return out(await api('POST', '/api/trash/purge', { id: rest[1], confirm: true })); // CLI 显式命令即确认
      if (sub === 'empty') {
        // 显式传 0/负数按 0 天处理（清理全部），而不是被 || 30 静默吞掉
        const d = rest[1] !== undefined && Number.isFinite(Number(rest[1])) ? Math.max(0, Number(rest[1])) : 30;
        return out(await api('POST', '/api/trash/empty', { olderThanDays: d, confirm: true }));
      }
      throw new Error('用法: wd trash [list|restore <id>|purge <id>|empty [天]]');
    }
    case 'config': {
      if (!rest[0] || rest[0] === 'get') return out(await api('GET', '/api/config'));
      if (rest[0] === 'set') {
        const patch = {};
        for (const kv of rest.slice(1)) {
          const i = kv.indexOf('=');
          if (i <= 0) continue;
          const v = kv.slice(i + 1);
          patch[kv.slice(0, i)] = v === 'true' ? true : v === 'false' ? false : (Number.isFinite(Number(v)) && v !== '' ? Number(v) : v);
        }
        return out(await api('POST', '/api/config', patch));
      }
      throw new Error('用法: wd config [get|set key=value ...]');
    }
    case 'pack': {
      if (rest[0] === 'export') return out(await api('GET', '/api/config-pack/export'));
      if (rest[0] === 'import' && rest[1]) {
        const p = JSON.parse(fs.readFileSync(rest[1], 'utf8'));
        return out(await api('POST', '/api/config-pack/import', { pack: p, confirm: hasFlag('confirm') }));
      }
      throw new Error('用法: wd pack export | wd pack import <config.json> [--confirm]');
    }
    case 'help':
    default:
      console.log(`wd —— WorkBuddy Tools 本地 CLI（daemon ${BASE}）

用法: node bin/wd.js <命令> [参数] [--json]

  status                   daemon 状态
  license                  激活状态（批次/设备码/是否全功能）
  activate <code>          激活（公众号「科技毒瘤君」回复关键词获取验证码；--stdin 管道读入）
  accounts                 账号池总览（分组/健康/积分/签到）
  credits [uid]            积分与健康巡检
  limits                   限流台账
  checkin [uid]            签到（单账号免费；默认全部需激活）
  sweep <uid>              成长奖励巡收
  switch <uid>             切换账号（后台轮询进度）
  doctor [--network]       自检（--network 加令牌/积分连通性）
  todo                     待办概览
  expiry                   积分到期分桶（7 天内）
  ledger [天]              积分收支总账（只记余额差，不归因）
  watch                    立即探测官方只读端点指纹
  schedcheckin [status|install <hour> <minute>|uninstall|run]  三平台系统级定时签到
  cloudexport [profile] [--base64] [--show]  云端签到凭据（默认脱敏摘要，--show 才输出明文串）
  groups [list|create|set|active|remove]
  trash [list|restore|purge|empty]
  config [get|set k=v ...]
  pack [export|import <file> [--confirm]]
  help                     本帮助
`);
  }
}

main().then((c) => { if (c) process.exitCode = c; }, (e) => { console.error('✗ ' + e.message); process.exitCode = 1; });
