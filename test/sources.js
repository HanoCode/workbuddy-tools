'use strict';
// sources.js —— 测试用源码读取：拆分后的模块按「对外行为等价」合并回读。
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');

function read(...p) { return fs.readFileSync(path.join(ROOT, ...p), 'utf8'); }
function readPanel() { return require('../panel/panel.js').source(); }
function readServer() { return ['server.js', 'core-routes.js', 'routes.js', 'console-page.js'].map((f) => read('daemon', f)).join('\n'); }
function readDaemon() { return ['daemon.js', 'handlers.js', 'switch-flow.js'].map((f) => read('daemon', f)).join('\n'); }

module.exports = { ROOT, read, readPanel, readServer, readDaemon };
