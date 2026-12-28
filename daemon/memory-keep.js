'use strict';
// memory-keep.js —— 记忆迁移：切换账号时把源账号的 agent 长期记忆并入目标账号记忆文件。
// 官方记忆形态：~/.workbuddy/memory/<uid>_memory.md（客户端按当前登录身份读写）：
//   # User Memory Profile / > Last updated / > Version / ## Memory Block / <记忆正文> / --- / RAW_JSON(memoryBlock 镜像)
// 策略：目标文件 Memory Block 区插入 wdmem 标记块包住「源账号自身记忆」——
//   同源块已存在：哈希一致→跳过（幂等），哈希变化→原位刷新（源记忆更新后可再迁移）；
//   并入前先剥离源内容里的标记块，防止 A→B→A 链式迁移把已并回的内容反复携带。
//   只动本模块管理的标记块与 RAW_JSON 镜像，绝不改写目标自身记忆；失败不抛出（返回 reason）。
const fs = require('node:fs');
const path = require('node:path');
const { WB_ROOT_FALLBACK, log, atomicWrite, sha8 } = require('./core.js');

const WB_ROOT = process.env.WD_WB_ROOT || WB_ROOT_FALLBACK;
const MEM_DIR = path.join(WB_ROOT, 'memory');

const MARK_END = '<!-- wdmem:end -->';
const BLOCK_RE = /<!-- wdmem:start src=(\S+) hash=(\S+) -->\n?([\s\S]*?)<!-- wdmem:end -->/g;

function memPath(uid) { return path.join(MEM_DIR, `${uid}_memory.md`); }

function readMemFile(uid) { try { return fs.readFileSync(memPath(uid), 'utf8'); } catch (_) { return ''; } }

// 切分记忆文件：{ header: '…## Memory Block', body: 记忆正文区, tail: '---/RAW_JSON 起的尾部' }
// 正文区终点优先 RAW_JSON_START（格式分隔线 --- 可能与正文内的 --- 混淆）；无 RAW_JSON 退回首个 \n---。
function splitMemFile(raw) {
  const mi = raw.indexOf('## Memory Block');
  if (mi < 0) return null;
  const headEnd = mi + '## Memory Block'.length;
  let rest = raw.slice(headEnd);
  let tail = '';
  const rj = rest.indexOf('<!-- RAW_JSON_START');
  if (rj >= 0) { tail = rest.slice(rj); rest = rest.slice(0, rj); }
  else { const dd = rest.indexOf('\n---'); if (dd >= 0) { tail = rest.slice(dd); rest = rest.slice(0, dd); } }
  rest = rest.replace(/\n-{3,}\s*$/, '\n'); // 去掉贴着尾部的格式分隔线
  return { header: raw.slice(0, headEnd), body: rest, tail };
}

// 「账号自身记忆」：正文区剔除全部 wdmem 标记块（链式迁移防重复携带）
function ownMemory(raw) {
  if (!raw) return '';
  const sp = splitMemFile(raw);
  let body = sp ? sp.body : raw;
  body = body.replace(BLOCK_RE, '');
  return body.trim();
}

// 同步 RAW_JSON 镜像的 memoryBlock（客户端可能以镜像为真源重写正文）；解析失败不动尾部
function updateRawJsonMirror(out, uid, merged) {
  const s = out.indexOf('<!-- RAW_JSON_START');
  if (s < 0) return out;
  const e = out.indexOf('RAW_JSON_END -->', s);
  if (e < 0) return out;
  try {
    const obj = JSON.parse(out.slice(s + '<!-- RAW_JSON_START'.length, e).trim());
    obj.memoryBlock = merged;
    obj.updatedAt = new Date().toISOString();
    return out.slice(0, s) + '<!-- RAW_JSON_START\n' + JSON.stringify(obj, null, 2) + '\nRAW_JSON_END -->' + out.slice(e + 'RAW_JSON_END -->'.length);
  } catch (_) { return out; }
}

// 迁移：源账号记忆 → 目标账号记忆文件。返回 { migrated, skipped, updated?, reason? }
function migrateMemory(sourceUid, targetUid) {
  if (!sourceUid || !targetUid) return { migrated: 0, skipped: 1, reason: 'missing-uid' };
  if (sourceUid === targetUid) return { migrated: 0, skipped: 1, reason: 'same-account' };
  const own = ownMemory(readMemFile(sourceUid));
  if (!own) return { migrated: 0, skipped: 1, reason: 'source-empty' };
  const hash = sha8(own);

  const dstRaw = readMemFile(targetUid);
  const block = `<!-- wdmem:start src=${sourceUid} hash=${hash} -->\n${own}\n${MARK_END}`;
  let out;
  let merged;
  const sp = dstRaw ? splitMemFile(dstRaw) : null;
  let updated = false;
  if (sp) {
    const ownBody = sp.body.replace(BLOCK_RE, '').replace(/\s+$/, '').replace(/^\s+/, '');
    const mine = [...sp.body.matchAll(BLOCK_RE)].map((m) => ({ src: m[1], hash: m[2] })).find((b) => b.src === sourceUid);
    if (mine && mine.hash === hash) return { migrated: 0, skipped: 1, reason: 'already-synced' };
    updated = !!mine;
    merged = ownBody ? `${ownBody}\n\n${block}` : block;
    out = sp.tail
      ? `${sp.header}\n${merged}\n\n---\n\n${sp.tail}`
      : `${sp.header}\n${merged}\n`;
    out = updateRawJsonMirror(out, targetUid, merged);
  } else if (dstRaw) {
    // 未知格式（无 Memory Block 头）：补上标准节头再追加标记块——
    // 否则下次 splitMemFile 仍解析失败，每次切换都会整块重复追加（不幂等、无限膨胀）
    merged = block;
    out = `${dstRaw.replace(/\s+$/, '')}\n\n## Memory Block\n${merged}\n\n---\n`;
  } else {
    // 目标无记忆文件：按官方模板新建（客户端登录后即可读到）
    const now = new Date().toISOString();
    merged = block;
    out = `# User Memory Profile\n> Last updated: ${now}\n> Version: 0\n\n## Memory Block\n${merged}\n\n---\n\n` +
      `<!-- RAW_JSON_START\n${JSON.stringify({ uid: targetUid, memoryBlock: merged, updatedAt: now }, null, 2)}\nRAW_JSON_END -->\n`;
  }

  try {
    atomicWrite(memPath(targetUid), out, 0o600);
    log('memory', `记忆迁移 ${String(sourceUid).slice(0, 8)}…→${String(targetUid).slice(0, 8)}… ${updated ? '刷新' : '并入'}（${own.length} 字符）`);
    return { migrated: 1, updated };
  } catch (e) { return { migrated: 0, skipped: 1, reason: e.message }; }
}

module.exports = { migrateMemory, memPath, ownMemory };
