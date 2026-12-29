'use strict';
// task-filter.js —— 账号级跳过成长任务 + 全局任务白/黑名单（纯内存判定，零网络）。
// category 取 'task' | 'activity' | 'redeem' | 'travel' | 'blindbox' | 'lottery' | 'makeup'。
// 白名单非空时，仅列出的任务码或分类通过；黑名单优先于白名单。
const CODE_RE = /^[A-Za-z0-9_.:-]{1,96}$/;

function normCodes(v) {
  if (!Array.isArray(v)) return [];
  return v.map((x) => String(x || '').trim()).filter((x) => CODE_RE.test(x));
}

function build({ account = null, cfg = {} } = {}) {
  const skip = new Set(normCodes(cfg.skipTasks));
  const allow = normCodes(cfg.allowTasks);
  if (account && account.skipTasks === true) return () => false;
  if (!skip.size && !allow.length) return () => true;
  return function enabled(code, category = 'task') {
    const c = String(code || '');
    const cat = String(category || 'task');
    if (skip.has(c) || skip.has(cat)) return false;
    if (allow.length && !allow.includes(c) && !allow.includes(cat)) return false;
    return true;
  };
}

module.exports = { normCodes, build };
