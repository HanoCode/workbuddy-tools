'use strict';
// win-auth.js —— Windows 应用级登录凭据 dev / 非 dev 变体连续性保护。
// 5.14+ 客户端按 NODE_ENV 分文件读写 ~/.workbuddy/auth/：
//   NODE_ENV=development → workbuddy-desktop-dev.info（工具 Windows CDP 调试模式）
//   普通模式             → workbuddy-desktop.info（用户原本的客户端登录）
// 若 dev 文件缺失/无有效 uid，以 dev 模式拉起客户端会显示未登录，看起来像「登录状态被去掉」。
// 只在目标变体缺失或无效时从另一变体继承字节内容，绝不覆盖已有效的登录文件。
const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./core.js');
const pp = require('./platform-paths.js');

const NORMAL = 'workbuddy-desktop.info';
const DEV = 'workbuddy-desktop-dev.info';

function validUid(file) {
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    return !!(d && d.account && d.account.uid);
  } catch (_) { return false; }
}

function inheritAuth(fromName, toName, dir = pp.appAuthDir()) {
  if (fromName === toName) return { ok: true, inherited: false };
  const from = path.join(dir, fromName);
  const to = path.join(dir, toName);
  if (validUid(to)) return { ok: true, inherited: false };
  let raw;
  try { raw = fs.readFileSync(from); } catch (_) { return { ok: true, inherited: false }; }
  if (!validUid(from)) return { ok: true, inherited: false };
  atomicWrite(to, raw, 0o600);
  return { ok: true, inherited: true, from: fromName, to: toName };
}

// 进入 dev 调试模式前：把普通模式登录状态继承到 dev 文件
function ensureDevFromNormal(dir) { return inheritAuth(NORMAL, DEV, dir); }
// 退出 dev 恢复普通模式前：若普通模式文件缺失/空，把当前登录继承回去
function ensureNormalFromDev(dir) { return inheritAuth(DEV, NORMAL, dir); }

module.exports = { NORMAL, DEV, validUid, inheritAuth, ensureDevFromNormal, ensureNormalFromDev };
