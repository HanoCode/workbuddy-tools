'use strict';
// session-lineage.js —— 跨账号会话血缘快照合并内核（移植自原项目 scripts/session-sync.js）。
// 原则：文件时间只做竞态检测，绝不选赢家；语义指纹判等，冲突生成同血缘分支而不覆盖。
// 安全边界：所有路径限制在数据根内并逐段拒绝符号链接；写入采用 staged + hash + rename +
// journal 备份，guard/commit 二次校验失败逐项回滚，绝不改官方源会话。
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { StringDecoder } = require('node:string_decoder');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const identityKeys = new Set(['sessionId', 'conversationId', 'ownerConversationId', 'session_id', 'conversation_id']);
const SKIP_LOCAL_DIR = /^workspace\/sessions\/[^/]+\/(?:modify_backup|\.modify_backup_meta)$/;
const SYNC_BACKUP_DIR = /^sync-[A-Za-z0-9_-]+$/;
const DEFAULT_SYNC_BACKUP_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const RUNTIME_IDENTITY_REPAIR = Symbol('runtime-identity-repair');
const digest = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

function validSessionId(id) {
  return typeof id === 'string' && !!id && id.length <= 200 &&
    !/[/\\\x00-\x1f\x7f]/.test(id) && id !== '.' && id !== '..' && !/^[ .]|[ .]$/.test(id);
}

// session-meta 是各账号本地激活日志，其 id/sessionId/timestamp 只描述本地打开事件；
// 归一后语义指纹只保留稳定字段，避免往返切号产生假冲突。
function canonicalTranscriptRecord(record, aliases) {
  if (record && record.type === 'session-meta') {
    const stable = {};
    for (const key of Object.keys(record)) {
      if (key === 'id' || key === 'sessionId' || key === 'timestamp') continue;
      stable[key] = record[key];
    }
    return canonical(stable, aliases);
  }
  return canonical(record, aliases);
}

function canonical(value, aliases) {
  if (Array.isArray(value)) return value.map((item) => canonical(item, aliases));
  if (!value || typeof value !== 'object') return value;
  const out = Object.create(null);
  for (const key of Object.keys(value).sort()) {
    out[key] = identityKeys.has(key) && aliases.includes(value[key])
      ? '__session__' : canonical(value[key], aliases);
  }
  return out;
}

function safePath(root, relative) {
  const parts = relative.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || /[\\\x00]/.test(part))) throw Error('无效的会话文件路径');
  let target = root;
  for (const part of parts) {
    target = path.join(target, part);
    try { if (fs.lstatSync(target).isSymbolicLink()) throw Error('会话文件包含符号链接，未同步'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return target;
}

async function safePathAsync(root, relative) {
  const parts = relative.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || /[\\\x00]/.test(part))) throw Error('无效的会话文件路径');
  let target = root;
  for (const part of parts) {
    target = path.join(target, part);
    try {
      const info = await fsp.lstat(target);
      if (info.isSymbolicLink()) throw Error('会话文件包含符号链接，未同步');
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return target;
}

function sameFileStat(expected, actual, size = actual.size) {
  return expected.size === size && expected.size === actual.size &&
    expected.mtimeMs === actual.mtimeMs && expected.ctimeMs === actual.ctimeMs;
}

async function hashFileAsync(file, expected = null) {
  const hash = crypto.createHash('sha256');
  let size = 0;
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 1024 * 1024 })) {
    hash.update(chunk);
    size += chunk.length;
  }
  const after = await fsp.stat(file);
  if (expected && !sameFileStat(expected, after, size)) throw Error('会话文件正在变化，请稍后重试');
  return { hash: hash.digest('hex'), size, stat: after };
}

async function readStableBytesAsync(entry) {
  const bytes = await fsp.readFile(entry.sourcePath);
  const after = await fsp.stat(entry.sourcePath);
  if (!sameFileStat(entry, after, bytes.length)) throw Error('会话文件正在变化，请稍后重试');
  return bytes;
}

// 流式逐行哈希：字节变化但语义相同（仅 sessionId 别名不同）的 transcript 判等
async function readTranscriptAsync(file, stat, knownIds) {
  const fileHash = crypto.createHash('sha256');
  const semanticHash = crypto.createHash('sha256');
  const decoder = new StringDecoder('utf8');
  const records = [];
  let pending = '';
  let size = 0;
  let lineCount = 0;
  let hasMessage = false;
  const consume = (raw) => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (!line.trim()) return;
    let record;
    try { record = JSON.parse(line); } catch (_) { throw Error('会话消息文件未写完或已损坏，未同步'); }
    if (!record || typeof record !== 'object' || Array.isArray(record) || typeof record.type !== 'string') {
      throw Error('会话消息格式不受支持，未同步');
    }
    if (record.type === 'session-meta') return;
    const recordHash = digest(JSON.stringify(canonicalTranscriptRecord(record, knownIds)));
    if (lineCount++) semanticHash.update('\n');
    semanticHash.update(recordHash);
    records.push(recordHash);
    if (record.type === 'message') hasMessage = true;
  };
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 1024 * 1024 })) {
    fileHash.update(chunk);
    size += chunk.length;
    const text = decoder.write(chunk);
    let start = 0;
    for (;;) {
      const newline = text.indexOf('\n', start);
      if (newline < 0) break;
      consume(pending + text.slice(start, newline));
      pending = '';
      start = newline + 1;
    }
    pending += text.slice(start);
  }
  pending += decoder.end();
  consume(pending);
  const after = await fsp.stat(file);
  if (!sameFileStat(stat, after, size)) throw Error('会话文件正在变化，请稍后重试');
  if (!lineCount || !hasMessage) throw Error('会话消息文件没有消息，未同步');
  return { hash: fileHash.digest('hex'), records, semantic: semanticHash.digest('hex') };
}

// 采集会话全部载荷：jsonl + 附件目录 + workspace/sessions + tasks + file-history + artifact-index
// 逻辑路径用 __session__ 占位，sourcePath 指向真实物理路径，跨账号写入时再替换身份。
async function readSnapshotAsync(root, id, aliases = [], cache = null) {
  if (!validSessionId(id)) throw Error('无效的会话标识');
  root = await fsp.realpath(path.resolve(root));
  const rootStat = await fsp.lstat(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw Error('会话目录无法读取');
  const knownIds = Array.from(new Set([id, ...aliases]));
  const files = new Map();
  const trustedComponents = new Map();
  let total = 0;

  async function safePathFastAsync(relative) {
    const parts = relative.split('/');
    if (parts.some((part) => !part || part === '.' || part === '..' || /[\\\x00]/.test(part))) throw Error('无效的会话文件路径');
    let target = root;
    for (let i = 0; i < parts.length - 1; i++) {
      target = path.join(target, parts[i]);
      if (trustedComponents.has(target)) continue;
      try {
        const info = await fsp.lstat(target);
        if (info.isSymbolicLink()) return null;
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
      trustedComponents.set(target, true);
    }
    return path.join(target, parts[parts.length - 1]);
  }

  function cached(relative, stat) {
    if (!cache) return null;
    const entry = cache.get(relative);
    if (!entry || entry.size !== stat.size || entry.mtimeMs !== stat.mtimeMs || entry.ctimeMs !== stat.ctimeMs) return null;
    return typeof entry.hash === 'string' && entry.hash ? entry : null;
  }

  async function visit(relative, logical) {
    if (SKIP_LOCAL_DIR.test(relative)) return;
    const file = await safePathFastAsync(relative);
    if (!file) return;
    let stat;
    try { stat = await fsp.lstat(file); }
    catch (error) { if (error.code === 'ENOENT') return; throw Error('会话文件无法读取'); }
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      for (const entry of (await fsp.readdir(file)).sort()) await visit(relative + '/' + entry, logical + '/' + entry);
      return;
    }
    if (!stat.isFile()) throw Error('会话文件类型不受支持');
    total += stat.size;
    const hit = cached(relative, stat);
    let entry;
    if (hit) {
      entry = {
        relative, sourcePath: file, hash: hit.hash, mode: stat.mode & 0o777, mtimeMs: stat.mtimeMs,
        size: stat.size, ctimeMs: stat.ctimeMs,
        semantic: typeof hit.semantic === 'string' && hit.semantic ? hit.semantic : null,
        semanticAliases: Array.isArray(hit.aliases) ? hit.aliases : null,
        records: Array.isArray(hit.records) ? hit.records : null,
      };
    } else if (/^projects\/[^/]+\/__session__\.jsonl$/.test(logical)) {
      const parsed = await readTranscriptAsync(file, stat, knownIds);
      entry = {
        relative, sourcePath: file, hash: parsed.hash, mode: stat.mode & 0o777, mtimeMs: stat.mtimeMs,
        size: stat.size, ctimeMs: stat.ctimeMs, semantic: parsed.semantic,
        semanticAliases: [...knownIds], records: parsed.records,
      };
    } else {
      const hashed = await hashFileAsync(file, stat);
      entry = {
        relative, sourcePath: file, hash: hashed.hash, mode: stat.mode & 0o777, mtimeMs: stat.mtimeMs,
        size: stat.size, ctimeMs: stat.ctimeMs, semantic: null, semanticAliases: null, records: null,
      };
    }
    files.set(logical, entry);
    if (cache) cache.set(relative, {
      size: entry.size, mtimeMs: entry.mtimeMs, ctimeMs: entry.ctimeMs, hash: entry.hash,
      mode: entry.mode, semantic: entry.semantic, aliases: entry.semanticAliases, records: entry.records,
    });
  }

  const projects = path.join(root, 'projects');
  try {
    const projectsStat = await fsp.lstat(projects);
    if (projectsStat.isDirectory() && !projectsStat.isSymbolicLink()) {
      for (const entry of await fsp.readdir(projects, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        await visit('projects/' + entry.name + '/' + id + '.jsonl', 'projects/' + entry.name + '/__session__.jsonl');
        await visit('projects/' + entry.name + '/' + id, 'projects/' + entry.name + '/__session__');
      }
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  for (const prefix of ['workspace/sessions', 'tasks', 'file-history']) await visit(prefix + '/' + id, prefix + '/__session__');
  await visit('artifact-index/' + id + '.json', 'artifact-index/__session__.json');

  const transcripts = [...files].filter(([key]) => /^projects\/[^/]+\/__session__\.jsonl$/.test(key));
  if (transcripts.length > 1) throw Error('会话消息文件不唯一，未同步');
  let records = null, transcriptKey = null;
  if (transcripts.length) {
    transcriptKey = transcripts[0][0];
    const entry = transcripts[0][1];
    if (!(entry.records && entry.semantic && entry.semanticAliases && knownIds.length === entry.semanticAliases.length &&
      knownIds.every((v) => entry.semanticAliases.includes(v)))) {
      const parsed = await readTranscriptAsync(entry.sourcePath, entry, knownIds);
      if (parsed.hash !== entry.hash) throw Error('会话文件正在变化，请稍后重试');
      entry.records = parsed.records;
      entry.semantic = parsed.semantic;
      entry.semanticAliases = [...knownIds];
    }
    records = entry.records;
  }
  const indexEntry = files.get('artifact-index/__session__.json');
  if (indexEntry && !(indexEntry.semantic && indexEntry.semanticAliases && indexEntry.semanticAliases.length === knownIds.length &&
    knownIds.every((v) => indexEntry.semanticAliases.includes(v)))) {
    const bytes = await readStableBytesAsync(indexEntry);
    let value;
    try { value = JSON.parse(bytes.toString('utf8')); } catch (_) { throw Error('会话产物索引损坏，未同步'); }
    indexEntry.semantic = digest(JSON.stringify(canonical(value, knownIds)));
    indexEntry.semanticAliases = [...knownIds];
  }
  for (const entry of files.values()) if (!entry.semantic) entry.semantic = entry.hash;
  return { root, id, aliases: knownIds, files, records, transcriptKey, totalBytes: total, cache };
}

function compareSnapshots(left, right) {
  const a = left.records, b = right.records;
  if (!a && !b) throw Error('双方会话消息文件均缺失，未同步');
  if (!a || !b) {
    const missing = a ? right : left, complete = a ? left : right;
    for (const [key, file] of missing.files) {
      if (!complete.files.has(key) || complete.files.get(key).semantic !== file.semantic) throw Error('会话消息缺失且附属文件不一致，未覆盖');
    }
    return { kind: a ? 'left-extends' : 'right-extends' };
  }
  if (left.transcriptKey !== right.transcriptKey) return { kind: 'conflict' };
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return { kind: 'conflict' };
  if (a.length !== b.length) return { kind: a.length > b.length ? 'left-extends' : 'right-extends' };
  for (const [key, file] of left.files) {
    if (right.files.has(key) && right.files.get(key).semantic !== file.semantic) return { kind: 'conflict' };
  }
  const missingRight = [...left.files.keys()].some((key) => !right.files.has(key));
  const missingLeft = [...right.files.keys()].some((key) => !left.files.has(key));
  return { kind: missingRight || missingLeft ? 'repair' : 'equal', missingRight, missingLeft };
}

// 历史多副本选择：内容与前缀关系决定，绝不按映射/时间戳盲选；冲突重试规避官方投影延迟
async function selectTargetSnapshot(source, targetIds, readTarget, preferredId) {
  const ordered = [...new Set(targetIds)].sort((a, b) => {
    if (a === preferredId) return -1;
    if (b === preferredId) return 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  const repairs = [], ancestors = [], descendants = [], errors = [];
  for (const id of ordered) {
    try {
      let snapshot = await readTarget(id);
      let comparison = compareSnapshots(source, snapshot);
      if (comparison.kind === 'conflict') {
        for (const delayMs of [100, 200, 400]) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          try {
            const retry = await readTarget(id);
            const retryComparison = compareSnapshots(source, retry);
            snapshot = retry;
            comparison = retryComparison;
            if (comparison.kind !== 'conflict') break;
          } catch (error) { errors.push(error); }
        }
      }
      const candidate = {
        targetId: id, comparison,
        snapshot: {
          id: snapshot.id, records: snapshot.records, transcriptKey: snapshot.transcriptKey,
          files: new Map([...snapshot.files].map(([key, file]) => [key, { semantic: file.semantic }])),
        },
      };
      if (comparison.kind === 'equal') return candidate;
      if (comparison.kind === 'repair') repairs.push(candidate);
      if (comparison.kind === 'left-extends') ancestors.push(candidate);
      if (comparison.kind === 'right-extends') descendants.push(candidate);
    } catch (error) { errors.push(error); }
  }
  if (repairs.length) return repairs[0];
  const longestFirst = (a, b) => (b.snapshot.records?.length || 0) - (a.snapshot.records?.length || 0);
  if (descendants.length) {
    descendants.sort(longestFirst);
    const longest = descendants[0];
    // 多个独立延续互冲 ⇒ 不让映射决定分支胜负
    if (descendants.some((candidate) => compareSnapshots(longest.snapshot, candidate.snapshot).kind === 'conflict')) {
      return { targetId: null, comparison: { kind: 'conflict' } };
    }
    return longest;
  }
  if (ancestors.length) return ancestors.sort(longestFirst)[0];
  if (errors.length) throw errors[0];
  return { targetId: null, comparison: { kind: 'conflict' } };
}

async function unchangedAsync(snapshot) {
  const now = snapshot.reread
    ? await snapshot.reread()
    : await readSnapshotAsync(snapshot.root, snapshot.id, snapshot.aliases, snapshot.cache || null);
  return now.files.size === snapshot.files.size &&
    [...snapshot.files].every(([key, file]) => now.files.get(key)?.hash === file.hash);
}

function targetRelative(logical, id) {
  return logical.split('/').map((part) => part === '__session__' ? id
    : part === '__session__.jsonl' ? id + '.jsonl'
      : part === '__session__.json' ? id + '.json' : part).join('/');
}

function changedTargetFiles(changes, target) {
  const entries = [];
  const seen = new Set();
  for (const change of changes) {
    if (seen.has(change.key)) continue;
    seen.add(change.key);
    const file = target.files.get(change.key);
    if (file) entries.push([change.key, file]);
  }
  return entries;
}

// 只重写信封 sessionId；消息正文、工具参数、消息 ID 里出现的相同字符串一律不动
function rebindTranscriptLine(line, aliases, id) {
  if (!line.trim()) return line;
  let record;
  try { record = JSON.parse(line); } catch (_) { throw Error('会话消息文件未写完或已损坏，未同步'); }
  if (!record || typeof record !== 'object' || Array.isArray(record) || typeof record.type !== 'string') {
    throw Error('会话消息格式不受支持，未同步');
  }
  if (record.sessionId === id || !aliases.includes(record.sessionId)) return line;
  record.sessionId = id;
  return JSON.stringify(record) + (line.endsWith('\r') ? '\r' : '');
}

async function* reboundTranscript(file, aliases, id) {
  let pending = '';
  for await (const chunk of fs.createReadStream(file.sourcePath, { encoding: 'utf8', highWaterMark: 1024 * 1024 })) {
    const text = pending + chunk;
    let start = 0;
    const output = [];
    for (;;) {
      const newline = text.indexOf('\n', start);
      if (newline < 0) break;
      output.push(rebindTranscriptLine(text.slice(start, newline), aliases, id) + '\n');
      start = newline + 1;
    }
    pending = text.slice(start);
    if (output.length) yield output.join('');
  }
  if (pending) yield rebindTranscriptLine(pending, aliases, id);
}

async function reboundTranscriptInfo(file, aliases, id) {
  const hash = crypto.createHash('sha256');
  let size = 0;
  for await (const chunk of reboundTranscript(file, aliases, id)) {
    hash.update(chunk);
    size += Buffer.byteLength(chunk);
  }
  return { hash: hash.digest('hex'), size };
}

async function targetBytesAsync(key, file, source, target) {
  if (source.rewriteBytes) return source.rewriteBytes(key, file, target);
  if (key !== 'artifact-index/__session__.json') return null;
  const bytes = await readStableBytesAsync(file);
  const index = JSON.parse(bytes.toString('utf8'));
  const artifacts = Array.isArray(index) ? index : index && index.artifacts;
  if (!Array.isArray(artifacts)) throw Error('会话产物索引格式不受支持');
  for (const artifact of artifacts) {
    if (artifact?._meta && source.aliases.includes(artifact._meta.ownerConversationId)) artifact._meta.ownerConversationId = target.id;
  }
  return Buffer.from(JSON.stringify(index));
}

async function existingHashAsync(file) {
  try { return (await hashFileAsync(file)).hash; }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

// 受保护原子发布：备份旧字节 → staged 写 → hash 校验 → rename → verifyPublished/commit；
// 任一步失败逐项回滚，只有官方并发写入已覆盖时才保留 recovery-needed 备份。
async function applySnapshotAsync(source, target, options) {
  const { backupRoot, commit = async () => {}, guard = async () => {}, missingOnly = false,
    onProgress = () => {} } = options;
  const repairIdentityOnly = options[RUNTIME_IDENTITY_REPAIR] === true && source === target;
  if (source.root !== target.root || (source.id === target.id && !repairIdentityOnly)) throw Error('无效的会话同步目标');
  const changes = [];
  for (const [key, file] of source.files) {
    if (repairIdentityOnly && key !== source.transcriptKey) continue;
    if (missingOnly && target.files.has(key)) continue;
    const bytes = await targetBytesAsync(key, file, source, target);
    const rebind = !source.rewriteBytes && /^projects\/[^/]+\/__session__\.jsonl$/.test(key);
    const rewritten = rebind ? await reboundTranscriptInfo(file, source.aliases, target.id) : null;
    const hash = rewritten ? rewritten.hash : bytes ? digest(bytes) : file.hash;
    if (target.files.get(key)?.hash === hash) continue;
    changes.push({
      key, relative: target.resolveRelative ? target.resolveRelative(key) : targetRelative(key, target.id),
      bytes, sourceFile: file, rebind, hash,
      size: rewritten ? rewritten.size : bytes ? bytes.length : file.size,
      mode: file.mode, mtimeMs: file.mtimeMs,
    });
  }
  if (!missingOnly) for (const [key, file] of target.files) {
    if (!source.files.has(key)) changes.push({ key, relative: file.relative, bytes: null, sourceFile: null, hash: null, size: 0 });
  }
  if (repairIdentityOnly && !changes.length) return { copied: 0, copiedBytes: 0, totalBytes: target.totalBytes };
  const backupEntries = changedTargetFiles(changes, target);
  await guard();
  if (!await unchangedAsync(source) || !await unchangedAsync(target)) throw Error('会话文件正在变化，请稍后重试');
  await fsp.mkdir(backupRoot, { recursive: true, mode: 0o700 });
  const backup = await fsp.mkdtemp(path.join(backupRoot, 'sync-'));
  await fsp.chmod(backup, 0o700);
  for (const [key, file] of backupEntries) {
    const filePath = await safePathAsync(backup, 'files/' + key);
    await fsp.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    await fsp.copyFile(file.sourcePath, filePath, fs.constants.COPYFILE_EXCL);
    await fsp.chmod(filePath, 0o600);
    if ((await hashFileAsync(filePath)).hash !== file.hash) throw Error('会话备份校验失败');
  }
  const journal = {
    version: 1, sourceId: source.id, targetId: target.id, status: 'prepared', metadata: options.metadata || null,
    files: backupEntries.map(([key, file]) => ({ key, relative: file.relative, mode: file.mode, mtimeMs: file.mtimeMs })),
    changes: changes.map((change) => ({ relative: change.relative, hash: change.hash })),
  };
  const journalFile = path.join(backup, 'journal.json');
  const save = () => fsp.writeFile(journalFile, JSON.stringify(journal), { mode: 0o600 });
  await save();
  const expected = new Map([...target.files].map(([key, file]) => [key, file.hash]));
  for (const change of changes) {
    if (change.hash === null) expected.delete(change.key);
    else expected.set(change.key, change.hash);
  }
  let totalBytes = 0;
  const verifyPublished = async () => {
    if (!repairIdentityOnly && !await unchangedAsync(source)) throw Error('源会话正在变化，已停止同步');
    const now = target.reread ? await target.reread() : await readSnapshotAsync(target.root, target.id, target.aliases, target.cache || null);
    if (now.files.size !== expected.size || [...expected].some(([key, hash]) => now.files.get(key)?.hash !== hash)) {
      throw Error('目标会话正在变化，已停止同步');
    }
    totalBytes = now.totalBytes;
  };
  const applied = [];
  try {
    await guard();
    if (!await unchangedAsync(source) || !await unchangedAsync(target)) throw Error('会话文件正在变化，请稍后重试');
    for (const change of changes) {
      const file = await safePathAsync(target.root, change.relative);
      const old = target.files.get(change.key);
      const currentHash = await existingHashAsync(file);
      if (old ? currentHash !== old.hash : currentHash !== null) throw Error('目标会话正在变化，已停止同步');
      if (change.hash === null) {
        await fsp.unlink(file);
      } else {
        await fsp.mkdir(path.dirname(file), { recursive: true });
        const staged = path.join(path.dirname(file), '.wbs-sync-' + crypto.randomUUID());
        try {
          if (change.rebind) await pipeline(
            Readable.from(reboundTranscript(change.sourceFile, source.aliases, target.id)),
            fs.createWriteStream(staged, { mode: change.mode || 0o600, flags: 'wx' })
          );
          else if (change.bytes) await fsp.writeFile(staged, change.bytes, { mode: change.mode || 0o600, flag: 'wx' });
          else await fsp.copyFile(change.sourceFile.sourcePath, staged, fs.constants.COPYFILE_EXCL);
          if ((await hashFileAsync(staged)).hash !== change.hash) throw Error('会话文件校验失败');
          await fsp.chmod(staged, change.mode || 0o600);
          await fsp.utimes(staged, new Date(change.mtimeMs), new Date(change.mtimeMs));
          await fsp.rename(staged, file);
          await onProgress({ bytes: change.size, relative: change.relative });
        } finally { try { await fsp.unlink(staged); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
      }
      applied.push(change);
    }
    await verifyPublished();
    await commit(verifyPublished);
    journal.status = 'committed';
    let journalPending = false;
    try { await save(); } catch (_) { journalPending = true; }
    try { await fsp.rm(backup, { recursive: true, force: true }); } catch (_) {}
    const copiedBytes = changes.reduce((sum, change) => sum + (change.hash === null ? 0 : change.size), 0);
    return { backup, copied: changes.length, copiedBytes, journalPending, totalBytes };
  } catch (error) {
    let incomplete = false;
    for (const change of applied.reverse()) {
      try {
        const file = await safePathAsync(target.root, change.relative);
        const currentHash = await existingHashAsync(file);
        if (change.hash === null ? currentHash !== null : currentHash !== change.hash) { incomplete = true; continue; }
        const old = target.files.get(change.key);
        if (old) {
          const backupFile = await safePathAsync(backup, 'files/' + change.key);
          await fsp.mkdir(path.dirname(file), { recursive: true });
          await fsp.copyFile(backupFile, file);
          await fsp.chmod(file, old.mode || 0o600);
          await fsp.utimes(file, new Date(old.mtimeMs), new Date(old.mtimeMs));
        } else if (currentHash !== null) await fsp.unlink(file);
      } catch (_) { incomplete = true; }
    }
    journal.status = incomplete ? 'recovery-needed' : 'rolled-back';
    try { await save(); } catch (_) {}
    if (!incomplete) { try { await fsp.rm(backup, { recursive: true, force: true }); } catch (_) {} }
    throw error;
  }
}

async function repairRuntimeIdentity(snapshot, options) {
  return applySnapshotAsync(snapshot, snapshot, { ...options, [RUNTIME_IDENTITY_REPAIR]: true });
}

function pruneSyncBackups(backupRoot, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const maxAgeMs = Number.isFinite(options.maxAgeMs) && options.maxAgeMs >= 0
    ? options.maxAgeMs : DEFAULT_SYNC_BACKUP_MAX_AGE_MS;
  const result = { removed: 0, retainedRecovery: 0 };
  let entries;
  try { entries = fs.readdirSync(backupRoot, { withFileTypes: true }); } catch (_) { return result; }
  for (const entry of entries) {
    if (!entry.isDirectory() || !SYNC_BACKUP_DIR.test(entry.name)) continue;
    const backup = path.join(backupRoot, entry.name);
    let status = '';
    try { status = String(JSON.parse(fs.readFileSync(path.join(backup, 'journal.json'), 'utf8')).status || ''); } catch (_) {}
    if (status === 'recovery-needed') { result.retainedRecovery++; continue; }
    let ageMs = 0;
    try { ageMs = Math.max(0, now - fs.statSync(backup).mtimeMs); } catch (_) { continue; }
    if (status === 'committed' || status === 'rolled-back' || (ageMs >= maxAgeMs && (status === 'prepared' || !status))) {
      try { fs.rmSync(backup, { recursive: true, force: true }); result.removed++; } catch (_) {}
    }
  }
  return result;
}

function inspectSyncBackups(backupRoot) {
  const result = { count: 0, totalBytes: 0, recoveryCount: 0, recoveryBytes: 0, pendingCount: 0 };
  let entries;
  try { entries = fs.readdirSync(backupRoot, { withFileTypes: true }); } catch (_) { return result; }
  const sizeOf = (file) => {
    let info;
    try { info = fs.lstatSync(file); } catch (_) { return 0; }
    if (info.isSymbolicLink()) return 0;
    if (info.isFile()) return info.size;
    if (!info.isDirectory()) return 0;
    let total = 0;
    let children;
    try { children = fs.readdirSync(file); } catch (_) { return 0; }
    for (const child of children) total += sizeOf(path.join(file, child));
    return total;
  };
  for (const entry of entries) {
    if (!entry.isDirectory() || !SYNC_BACKUP_DIR.test(entry.name)) continue;
    const backup = path.join(backupRoot, entry.name);
    let status = '';
    try { status = String(JSON.parse(fs.readFileSync(path.join(backup, 'journal.json'), 'utf8')).status || ''); } catch (_) {}
    const bytes = sizeOf(backup);
    result.count++;
    result.totalBytes += bytes;
    if (status === 'recovery-needed') { result.recoveryCount++; result.recoveryBytes += bytes; }
    else if (status === 'prepared' || !status) result.pendingCount++;
  }
  return result;
}

module.exports = {
  validSessionId, canonical, canonicalTranscriptRecord, digest, safePath, safePathAsync,
  readSnapshotAsync, compareSnapshots, selectTargetSnapshot, applySnapshotAsync,
  repairRuntimeIdentity, rebindTranscriptLine, targetRelative, pruneSyncBackups, inspectSyncBackups,
};
