'use strict';
// panel.js —— 注入面板装配器（Node 侧）：把 panel/src/ 下按领域拆分的片段按序拼接为
// 单个 IIFE 源码，由 daemon/channels/cdp.js 经 CDP Runtime.evaluate 注入（零构建、无外部依赖）。
// 片段共享同一函数作用域；片段文件本身均为合法顶层语句（可单独 node --check）。
const fs = require('node:fs');
const path = require('node:path');

const PARTS = [
  '01-boot-styles.js',
  '02-dom-icons.js',
  '03-api-refresh.js',
  '04-update.js',
  '05-render-core.js',
  '06-license-accounts.js',
  '07-usage-system.js',
  '08-tools-flows.js',
  '09-settings-keep-growth.js',
  '10-models-oauth.js',
  '11-switch-flow.js',
  '12-mount-tail.js',
];

const HEAD = "/* WorkBuddy Tools · 注入面板（纯 UI）\n * 由 daemon 通过 CDP Runtime.evaluate 注入 WorkBuddy 渲染进程。\n * 只做展示与操作入口：全部数据经 X-WorkDaddy-Token 调本地 daemon API；\n * 不读取页面内容、不操作输入、不点官方按钮。\n * 视觉：Apple HIG 紧凑悬浮面板（vibrancy 毛玻璃、分段控件、inset grouped 列表、\n * 系统字阶与 SF Symbols 风格图标）；借鉴参考图的信息层级但不照搬，跟随客户端明暗。\n * 数据源：积分/健康（/api/health 5 分钟缓存）、成长（/api/growth）、调度器（/api/scheduler）、\n * 会话（/api/keep）、模型（/api/models）、号池导出导入（/api/export|import）——全部 daemon 直调官方 API/本地数据。\n */\n;(function () {\n'use strict';\n";

function source() {
  const body = PARTS.map((f) => fs.readFileSync(path.join(__dirname, 'src', f), 'utf8')).join('\n');
  return HEAD + body + '\n})();\n';
}

module.exports = { PARTS, source };
