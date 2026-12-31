'use strict';
// sleep.js —— 防休眠（原版 sleep-mode 的跨平台精简版）。
// 模式：allow（允许休眠，默认）· keep（持续阻止休眠）· until-done（任务执行期间阻止，结束自动恢复 allow）。
// 实现：macOS 用 caffeinate 子进程（退出即释放断言，不残留）；Linux 用 systemd-inhibit；Windows 用 PowerShell 调 SetThreadExecutionState。
// 安全边界：只拉系统自带电源断言工具；子进程随 daemon 退出自动结束。
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { DATA_DIR, atomicWrite, readJson, log, IS_MAC, IS_LINUX, IS_WIN } = require('./core.js');

const FILE = path.join(DATA_DIR, 'sleep-mode.json');
let child = null;
let taskDepth = 0;

function load() { return { mode: 'allow', displaySleep: false, ...(readJson(FILE, {}) || {}) }; }
function save(st) { atomicWrite(FILE, JSON.stringify(st, null, 2), 0o600); }

function stopPrevent() {
  const c = child; child = null;
  if (!c) return;
  if (IS_LINUX && c.pid) {
    // systemd-inhibit 独占进程组：同时结束 inhibitor 与其 sleep 子进程，避免遗留孤儿进程
    try { process.kill(-c.pid, 'SIGTERM'); } catch (_) { try { c.kill('SIGTERM'); } catch (_) {} }
    return;
  }
  try { c.kill('SIGTERM'); } catch (_) {}
}

function startPrevent(displaySleep) {
  if (child) return true;
  if (IS_MAC) {
    // 默认连显示器一起保持唤醒（-d）；displaySleep=true 表示允许显示器休眠（去掉 -d）
    const args = displaySleep ? ['-i', '-s', '-m'] : ['-d', '-i', '-s', '-m'];
    const c = spawn('caffeinate', args, { stdio: 'ignore' });
    c.on('error', (e) => { log('sleep', 'caffeinate 启动失败: ' + e.message); if (child === c) child = null; });
    c.on('exit', () => { if (child === c) child = null; });
    c.unref?.();
    child = c;
    log('sleep', `已阻止休眠（caffeinate ${args.join(' ')}）`);
    return true;
  }
  if (IS_LINUX) {
    // 对齐原版：logind 的 idle inhibitor 不保证阻止 Wayland 锁屏；displaySleep 时只阻止 sleep
    const args = [
      `--what=${displaySleep ? 'sleep' : 'sleep:idle'}`, '--mode=block',
      '--who=WorkDaddy', '--why=Running tasks', 'sleep', 'infinity',
    ];
    const c = spawn('systemd-inhibit', args, { detached: true, stdio: 'ignore' });
    c.on('error', (e) => { log('sleep', 'systemd-inhibit 启动失败: ' + e.message); if (child === c) child = null; });
    c.on('exit', () => { if (child === c) child = null; });
    c.unref?.();
    child = c;
    return true;
  }
  if (IS_WIN) {
    const flags = displaySleep ? '0x80000001' : '0x80000003'; // ES_CONTINUOUS|ES_SYSTEM_REQUIRED[|ES_DISPLAY_REQUIRED]
    const ps = `Add-Type -Namespace WD -Name Native -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint esFlags);'; while ($true) { [void][WD.Native]::SetThreadExecutionState(${flags}); Start-Sleep -Seconds 30 }`;
    const c = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'ignore', windowsHide: true });
    c.on('error', (e) => { log('sleep', 'PowerShell 启动失败: ' + e.message); if (child === c) child = null; });
    c.on('exit', () => { if (child === c) child = null; });
    c.unref?.();
    child = c;
    log('sleep', `已阻止休眠（SetThreadExecutionState ${flags}）`);
    return true;
  }
  return false;
}

function sync() {
  const st = load();
  const should = st.mode === 'keep' || (st.mode === 'until-done' && taskDepth > 0);
  if (should) startPrevent(st.displaySleep === true);
  else stopPrevent();
}

function status() {
  const st = load();
  return { ok: true, mode: st.mode, displaySleep: st.displaySleep === true, preventing: !!child, taskActive: taskDepth > 0, supported: IS_MAC || IS_LINUX || IS_WIN };
}

function setMode({ mode, displaySleep } = {}) {
  const cur = load();
  const next = { mode: ['allow', 'keep', 'until-done'].includes(mode) ? mode : cur.mode, displaySleep: displaySleep === undefined ? cur.displaySleep === true : displaySleep === true };
  if (next.mode === cur.mode && next.displaySleep === (cur.displaySleep === true)) { sync(); return status(); }
  if ((next.mode === 'keep' || next.mode === 'until-done') && !(IS_MAC || IS_LINUX || IS_WIN)) return { ok: false, error: '当前平台暂不支持防休眠' };
  save(next);
  sync();
  log('sleep', `休眠模式 → ${next.mode}${next.mode !== 'allow' ? (next.displaySleep ? '（允许熄屏）' : '（含屏幕常亮）') : ''}`);
  return status();
}

// until-done 钩子：调度器/长任务开始与结束调用
function beginTask() { taskDepth++; const st = load(); if (st.mode === 'until-done' && taskDepth === 1) sync(); }
function endTask() {
  taskDepth = Math.max(0, taskDepth - 1);
  const st = load();
  if (taskDepth === 0) {
    stopPrevent();
    if (st.mode === 'until-done') { save({ ...st, mode: 'allow' }); log('sleep', '任务结束，已恢复允许休眠'); }
  }
}

// 立即休眠（macOS pmset）
function sleepNow() {
  const st = load();
  if (st.mode === 'keep' || (st.mode === 'until-done' && taskDepth > 0)) return { ok: false, error: '当前处于防休眠模式，请先切回 allow' };
  // 不经 shell（Windows exec 会拉起 cmd.exe 弹控制台窗口），统一 execFile + windowsHide
  if (IS_MAC) { execFile('pmset', ['sleepnow'], { windowsHide: true }, (e) => { if (e) log('sleep', '立即休眠失败: ' + e.message); }); return { ok: true }; }
  if (IS_WIN) { execFile('rundll32.exe', ['powrprof.dll,SetSuspendState', '0,1,0'], { windowsHide: true }, (e) => { if (e) log('sleep', '立即休眠失败: ' + e.message); }); return { ok: true }; }
  return { ok: false, error: '当前平台不支持立即休眠' };
}

function shutdown() { stopPrevent(); }

module.exports = { status, setMode, beginTask, endTask, sleepNow, shutdown };
