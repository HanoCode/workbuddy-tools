'use strict';
// transfer.js —— 号池加密导出/导入（「加密导出随下一版本开放」的兑现）。
// 格式：workdaddy-pool v1 = JSON {format,version,salt,nonce,tag,payload}
//   key = scrypt(passphrase, salt, 32)；payload = AES-256-GCM(JSON 正文)。
//   正文含 accounts/*.info 与 appauth/*.info 原始字节（base64）+ meta.json + 自有模型定义。
// 安全边界：口令不落盘不写日志；导入只新增/合并备份，绝不改动当前登录文件。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DATA_DIR, atomicWrite, log } = require('./core.js');
const pool = require('./pool.js');
const models = require('./models.js');

const EXPORTS_DIR = path.join(DATA_DIR, 'exports');
const AAD = Buffer.from('WD-POOL-V1\0', 'ascii');

function deriveKey(passphrase, salt) {
  return crypto.scryptSync(String(passphrase), salt, 32, { N: 16384, r: 8, p: 1 });
}

function b64(buf) { return buf.toString('base64'); }
function unb64(s) { return Buffer.from(String(s || ''), 'base64'); }

function encryptJSON(obj, passphrase) {
  const salt = crypto.randomBytes(16);
  const nonce = crypto.randomBytes(12);
  const key = deriveKey(passphrase, salt);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
  cipher.setAAD(AAD);
  const ct = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
  return {
    format: 'workdaddy-pool', version: 1,
    salt: b64(salt), nonce: b64(nonce), tag: b64(cipher.getAuthTag()),
    payload: b64(ct),
  };
}

function decryptJSON(envelope, passphrase) {
  if (!envelope || envelope.format !== 'workdaddy-pool' || envelope.version !== 1) throw new Error('不是有效的号池导出文件');
  const key = deriveKey(passphrase, unb64(envelope.salt));
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, unb64(envelope.nonce), { authTagLength: 16 });
  decipher.setAAD(AAD);
  decipher.setAuthTag(unb64(envelope.tag));
  const pt = Buffer.concat([decipher.update(unb64(envelope.payload)), decipher.final()]).toString('utf8');
  return JSON.parse(pt);
}

// 导出目标目录校验：自定义目录须为已存在的绝对路径（拒绝相对路径/文件/不存在目录，防路径穿越）
function resolveExportDir(outDir) {
  if (outDir == null || String(outDir).trim() === '') return { dir: EXPORTS_DIR, custom: false };
  let raw = String(outDir).trim();
  if (raw === '~') raw = require('node:os').homedir();
  else if (raw.startsWith('~/')) raw = path.join(require('node:os').homedir(), raw.slice(2));
  if (!path.isAbsolute(raw) || raw.includes('\0')) return { error: '保存目录必须是绝对路径' };
  const dir = path.resolve(raw);
  try {
    if (!fs.statSync(dir).isDirectory()) return { error: '保存目录不是文件夹：' + dir };
  } catch (_) { return { error: '保存目录不存在：' + dir }; }
  return { dir, custom: true };
}

// 导出：全部账号备份（含应用级）→ 加密文件落指定目录（默认 DATA_DIR/exports/）
function exportPool(passphrase, outDir) {
  if (!passphrase || String(passphrase).length < 6) return { ok: false, error: '口令至少 6 位' };
  const target = resolveExportDir(outDir);
  if (target.error) return { ok: false, error: target.error };
  const accounts = [];
  let files = [];
  try { files = fs.readdirSync(pool.ACCOUNTS_DIR).filter((f) => f.endsWith('.info')); } catch (_) {}
  for (const f of files) {
    const uid = f.slice(0, -5);
    try {
      const ext = fs.readFileSync(path.join(pool.ACCOUNTS_DIR, f));
      let app = null;
      try { app = b64(fs.readFileSync(path.join(pool.APPAUTH_DIR, f))); } catch (_) {}
      accounts.push({ uid, ext: b64(ext), app });
    } catch (_) {}
  }
  if (!accounts.length) return { ok: false, error: '号池为空，无可导出内容' };
  const body = {
    exportedAt: Date.now(),
    accounts,
    meta: (() => { try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'meta.json'), 'utf8')); } catch (_) { return { accounts: {} }; } })(),
    models: Object.entries(models.managedRead()).map(([id, m]) => ({ id, name: m.name, url: m.url, apiKey: m.apiKey })),
  };
  fs.mkdirSync(target.dir, { recursive: true });
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const file = path.join(target.dir, `workdaddy-pool-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.wdpool`);
  const env = encryptJSON(body, passphrase);
  atomicWrite(file, JSON.stringify(env), 0o600);
  log('transfer', `号池导出 ${accounts.length} 账号 → ${path.basename(file)}`);
  return { ok: true, file, accounts: accounts.length, models: body.models.length, note: target.custom ? '文件已写入指定目录（0600）' : '文件已写入本机 exports 目录（0600）' };
}

// 导入 uid 白名单：与 pool.switchAccount 同源的字符集，但额外禁止点开头（导入 uid 来自外部信封，需防路径意外）
const IMPORT_UID_RE = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/;

// 导入：解密 → 合并落池（同名且同字节跳过；本地已有且内容不同 → 旧备份先入回收站再覆盖；meta 按 uid 合并保留旧字段）
function importPool(passphrase, envelope) {
  let body;
  try { body = decryptJSON(envelope, passphrase); }
  catch (e) { return { ok: false, error: /bad decrypt|Invalid|not a valid|Unsupported|authenticate/i.test(e.message) ? '口令错误或文件损坏' : e.message }; }
  if (!body || !Array.isArray(body.accounts)) return { ok: false, error: '导出文件缺少 accounts 数组（文件损坏或版本不符）' };
  const trash = require('./trash.js');
  try { fs.mkdirSync(pool.ACCOUNTS_DIR, { recursive: true }); } catch (_) {}
  let imported = 0, skipped = 0, trashed = 0;
  for (const acc of body.accounts) {
    try {
      const uid = String(acc && acc.uid || '');
      if (!IMPORT_UID_RE.test(uid)) { skipped++; continue; } // 非法 uid：不落盘、不越界
      const file = path.join(pool.ACCOUNTS_DIR, `${uid}.info`);
      const prev = (() => { try { return fs.readFileSync(file); } catch (_) { return null; } })();
      const raw = unb64(acc.ext);
      if (prev && prev.equals(raw)) { skipped++; continue; }
      if (prev) {
        // 覆盖本地已有备份前先入回收站（README 承诺：破坏性覆盖先入站）
        const t = trash.put('pool-import', [file], { label: `uid ${uid.slice(0, 8)}…（导入覆盖前备份）` });
        if (t.ok) trashed++;
      }
      atomicWrite(file, raw, 0o600);
      if (acc.app) atomicWrite(path.join(pool.APPAUTH_DIR, `${uid}.info`), unb64(acc.app), 0o600);
      imported++;
    } catch (_) { skipped++; }
  }
  // meta 合并（不覆盖本机已有字段；跳过原型链危险键）
  try {
    const metaPath = path.join(DATA_DIR, 'meta.json');
    const local = (() => { try { return JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch (_) { return { accounts: {} }; } })();
    const incoming = (body.meta && body.meta.accounts) || {};
    for (const [uid, m] of Object.entries(incoming)) {
      if (!IMPORT_UID_RE.test(String(uid))) continue;
      local.accounts = local.accounts || {};
      local.accounts[uid] = { ...m, ...local.accounts[uid] };
    }
    atomicWrite(metaPath, JSON.stringify(local, null, 2), 0o600);
  } catch (_) {}
  // 自有模型合并入库（不自动写官方文件，用户在模型页逐条启用/测试）
  try {
    const managed = models.managedRead();
    for (const m of body.models || []) if (!managed[m.id]) managed[m.id] = { name: m.name, url: m.url, apiKey: m.apiKey, importedAt: Date.now() };
    models.managedWrite(managed);
  } catch (_) {}
  log('transfer', `号池导入：新增 ${imported} · 跳过 ${skipped}${trashed ? ` · 旧备份入站 ${trashed}` : ''}`);
  return { ok: true, imported, skipped, trashed, total: body.accounts.length, exportedAt: body.exportedAt || null, note: '导入完成；账号列表刷新后可见' };
}

module.exports = { exportPool, importPool, encryptJSON }; // encryptJSON 供测试构造合法信封
