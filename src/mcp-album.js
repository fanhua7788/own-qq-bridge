// QQ 相册 MCP server（stdio），由 DSH 的 MCP 客户端 spawn。
//
// 「她自己的相册」：不是拿来存她的二创图的，是**她自己挑东西的抽屉** ——
// 聊天里收到的照片、好友动态里看到的图、网上搜到的图、你相册里她喜欢的那几张。
// 每条她都会写一句理由（note），理由比图更重要：那是"她挑"的证据。
//
// 安全边界：
//   · 落盘目录写死 data/相册（可用 config.json 的 albumDir 或 QQ_ALBUM_DIR 覆盖，
//     只接受仓库内相对路径）；
//   · 只能存**图片**（按文件头判定 PNG/JPEG/GIF/WebP），单张 ≤ 8MB；
//   · 从本机搬文件只允许配好的来源目录（默认 <仓库>/data/相册 与 ~/Pictures）；
//   · 从 URL 存图拒绝内网/本机地址（防 SSRF）。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function loadConfig() {
  try {
    let text = fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return {};
  }
}

const cfg = loadConfig();

const ALBUM_DIR = (() => {
  const fromEnv = String(process.env.QQ_ALBUM_DIR ?? '').trim();
  if (fromEnv) return path.resolve(fromEnv);
  const fromCfg = String(cfg.albumDir ?? '').trim();
  const rel = fromCfg && !path.isAbsolute(fromCfg) && !fromCfg.includes('..') ? fromCfg : path.join('data', '相册');
  return path.resolve(ROOT, rel);
})();

// 允许主动「搬进相册」的本机目录（从聊天/相册目录复制也走这里）
// 优先 QQ_ALBUM_SOURCE_DIRS，其次 config.json 的 albumSourceDirs（字符串或数组），最后是默认三处
const SOURCE_DIRS = (() => {
  const fromEnv = String(process.env.QQ_ALBUM_SOURCE_DIRS ?? '').trim();
  const fromCfg = cfg.albumSourceDirs;
  const cfgList = Array.isArray(fromCfg) ? fromCfg : String(fromCfg ?? '').split(';');
  const rawList = fromEnv ? fromEnv.split(';') : cfgList;
  const list = rawList.map((s) => String(s ?? '').trim()).filter(Boolean);
  const dirs = list.length ? list : [ALBUM_DIR, path.join(os.homedir(), 'Pictures'), path.join(ROOT, 'data')];
  return dirs.map((d) => path.resolve(ROOT, d));
})();

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_SAVES_PER_HOUR = 20;

const ONE_BOT_URL = String(cfg.snowluma?.httpUrl ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
const ONE_BOT_TOKEN = String(cfg.snowluma?.accessToken ?? '');

const indexPath = () => path.join(ALBUM_DIR, 'index.jsonl');

function readIndex() {
  let raw = '';
  try { raw = fs.readFileSync(indexPath(), 'utf8'); } catch { return []; }
  const rows = [];
  for (const line of raw.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try { rows.push(JSON.parse(s)); } catch { /* 坏行跳过 */ }
  }
  return rows;
}

// ── 限流（简单：一小时最多存 20 张，防止刷屏） ─────────────────────────────
const saveHits = [];
function checkRate() {
  const now = Date.now();
  while (saveHits.length && now - saveHits[0] > 3600 * 1000) saveHits.shift();
  if (saveHits.length >= MAX_SAVES_PER_HOUR) return `【限流】一小时内最多存 ${MAX_SAVES_PER_HOUR} 张，歇会儿`;
  saveHits.push(now);
  return null;
}

// ── 图片判定 ────────────────────────────────────────────────────────────
function sniffImage(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return { ext: 'png', mime: 'image/png' };
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: 'jpg', mime: 'image/jpeg' };
  if (buf.slice(0, 4).toString('ascii') === 'GIF8') return { ext: 'gif', mime: 'image/gif' };
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return { ext: 'webp', mime: 'image/webp' };
  return null;
}

function pad(n) { return String(n).padStart(2, '0'); }

function slugNote(note) {
  const s = String(note ?? '').replace(/[^\u4e00-\u9fff\w]+/g, '').slice(0, 12);
  return s || '图';
}

function saveBuffer(buf, { note = '', source = 'unknown' } = {}) {
  if (!buf?.length) throw new Error('图片是空的');
  if (buf.length > MAX_BYTES) throw new Error(`图片太大（${(buf.length / 1048576).toFixed(1)}MB > 8MB）`);
  const kind = sniffImage(buf);
  if (!kind) throw new Error('这个不是图片（只收 PNG/JPEG/GIF/WebP）');
  fs.mkdirSync(ALBUM_DIR, { recursive: true });
  const now = new Date();
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const rand = Math.random().toString(36).slice(2, 6);
  const file = `${stamp}-${rand}-${slugNote(note)}.${kind.ext}`;
  const abs = path.join(ALBUM_DIR, file);
  fs.writeFileSync(abs, buf);
  const row = { t: now.getTime(), file, note: String(note ?? '').slice(0, 120), source };
  fs.appendFileSync(indexPath(), JSON.stringify(row) + '\n', 'utf8');
  return { row, abs, count: readIndex().length };
}

// ── 网络取图（拒绝内网/本机） ────────────────────────────────────────────
function isPrivateHost(hostname) {
  const h = String(hostname ?? '').toLowerCase();
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h === '::1') return true;
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    return false;
  }
  if (h.startsWith('[') || h.includes(':')) return true; // IPv6 一律不收
  return false;
}

async function fetchImageUrl(rawUrl) {
  let url;
  try { url = new URL(String(rawUrl ?? '').trim()); } catch { throw new Error('URL 格式不对'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('只收 http/https 图片链接');
  for (let hop = 0; hop < 3; hop++) {
    if (isPrivateHost(url.hostname)) throw new Error(`不存内网/本机地址的图：${url.hostname}`);
    const res = await fetch(url, { redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) throw new Error('重定向没给地址');
      url = new URL(loc, url);
      continue;
    }
    if (!res.ok) throw new Error(`下载失败：HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    return buf;
  }
  throw new Error('重定向太多次');
}

// ── OneBot：从聊天消息里取图 ─────────────────────────────────────────────
async function onebot(action, payload) {
  if (!ONE_BOT_TOKEN) throw new Error('拿不到 SnowLuma 访问令牌（config.json 的 snowluma.accessToken）');
  const res = await fetch(`${ONE_BOT_URL}/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ONE_BOT_TOKEN}` },
    body: JSON.stringify(payload ?? {}),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* 非 JSON */ }
  if (!res.ok || !data || data.status !== 'ok') throw new Error(`${action} 失败：HTTP ${res.status} ${text.slice(0, 200)}`);
  return data.data;
}

function imageSegments(message) {
  const arr = Array.isArray(message) ? message : [];
  return arr.filter((seg) => seg && (seg.type === 'image' || seg.type === 'mface' || seg.type === 'marketface'));
}

function base64Of(value) {
  if (typeof value !== 'string') return null;
  const m = value.match(/^base64:\/\/(.*)$/s);
  if (!m) return null;
  try { return Buffer.from(m[1], 'base64'); } catch { return null; }
}

async function imageFromSegment(seg) {
  const data = seg?.data ?? {};
  const file = String(data.file ?? data.path ?? '');
  // ① 优先 get_image（网关缓存里的原图）
  if (file) {
    try {
      const info = await onebot('get_image', { file });
      if (info && typeof info === 'object') {
        const b64 = base64Of(info.file) || base64Of(info.base64) || base64Of(info.data);
        if (b64) return b64;
        if (typeof info.file === 'string' && fs.existsSync(info.file)) return fs.readFileSync(info.file);
        if (typeof info.url === 'string' && /^https?:\/\//i.test(info.url)) return await fetchImageUrl(info.url);
      }
    } catch { /* 落到 URL 兜底 */ }
  }
  // ② 兜底：segment 自带的 url
  const url = String(data.url ?? data.originUrl ?? '');
  if (/^https?:\/\//i.test(url)) return await fetchImageUrl(url);
  return null;
}

// ── 工具 ────────────────────────────────────────────────────────────────
const server = new McpServer({ name: 'qq-album', version: '0.2.1-r1' });

function okText(text) { return { content: [{ type: 'text', text }] }; }
function fail(text) { return { content: [{ type: 'text', text }], isError: true }; }

server.tool(
  'qq_album_save_from_message',
  '把聊天里的一张图存进你自己的相册（你挑的，顺便写一句为什么存它）。messageId 用 qq_get_unread_messages / qq_get_recent_messages 返回的 messageId 或 seq。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    messageId: z.union([z.number(), z.string()]).describe('那张图所在消息的 messageId 或 seq'),
    note: z.string().optional().describe('一句理由，最多 60 字，例如「他挑的，跪坐撅嘴这张」'),
  },
  async ({ key, messageId, note }) => {
    try {
      const blocked = checkRate();
      if (blocked) return fail(blocked);
      const msg = await onebot('get_msg', { message_id: messageId });
      const segs = imageSegments(msg?.message);
      if (!segs.length) return fail('这条消息里没有图');
      const buf = await imageFromSegment(segs[0]);
      if (!buf) return fail('图取不下来（网关缓存里没有，也没有可用的 URL）');
      const { row, count } = saveBuffer(buf, { note, source: `message:${key}:${messageId}` });
      return okText(`存进相册了 ✓ ${row.file}${row.note ? `（${row.note}）` : ''}\n现在一共 ${count} 张。`);
    } catch (e) {
      return fail(`没存成：${e?.message ?? e}`);
    }
  }
);

server.tool(
  'qq_album_save_from_url',
  '从网上存一张图进你自己的相册（http/https 图片链接）。图片站/相册的直链都可以，内网地址会被拒绝。',
  {
    url: z.string().describe('图片直链（http 或 https）'),
    note: z.string().optional().describe('一句理由，最多 60 字'),
  },
  async ({ url, note }) => {
    try {
      const blocked = checkRate();
      if (blocked) return fail(blocked);
      const buf = await fetchImageUrl(url);
      const { row, count } = saveBuffer(buf, { note, source: `url:${String(url).slice(0, 200)}` });
      return okText(`存进相册了 ✓ ${row.file}${row.note ? `（${row.note}）` : ''}\n现在一共 ${count} 张。`);
    } catch (e) {
      return fail(`没存成：${e?.message ?? e}`);
    }
  }
);

server.tool(
  'qq_album_save_from_file',
  '从本机允许的目录里搬一张图进你自己的相册（默认只允许相册目录、你的 Pictures 和桥接的 data 目录）。',
  {
    path: z.string().describe('图片在本机的路径'),
    note: z.string().optional().describe('一句理由，最多 60 字，例如「他相册里那张」'),
  },
  async ({ path: srcPath, note }) => {
    try {
      const blocked = checkRate();
      if (blocked) return fail(blocked);
      const abs = path.resolve(String(srcPath ?? '').trim());
      const allowed = SOURCE_DIRS.some((d) => abs === d || abs.startsWith(d + path.sep));
      if (!allowed) return fail(`这个路径不在允许的范围里。允许：${SOURCE_DIRS.join(' , ')}`);
      if (!fs.existsSync(abs)) return fail('文件不存在');
      const stat = fs.statSync(abs);
      if (stat.size > MAX_BYTES) return fail(`图片太大（${(stat.size / 1048576).toFixed(1)}MB > 8MB）`);
      const buf = fs.readFileSync(abs);
      const { row, count } = saveBuffer(buf, { note, source: `file:${abs}` });
      return okText(`存进相册了 ✓ ${row.file}${row.note ? `（${row.note}）` : ''}\n现在一共 ${count} 张。`);
    } catch (e) {
      return fail(`没存成：${e?.message ?? e}`);
    }
  }
);

function listImages(dir, { depth = 2, limit = 80 } = {}) {
  const out = [];
  const walk = (d, level) => {
    if (out.length >= limit || level > depth) return;
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (out.length >= limit) return;
      if (ent.name.startsWith('.')) continue;
      const abs = path.join(d, ent.name);
      if (ent.isDirectory()) { walk(abs, level + 1); continue; }
      if (!/\.(png|jpe?g|gif|webp)$/i.test(ent.name)) continue;
      let size = 0; let mtime = 0;
      try { const st = fs.statSync(abs); size = st.size; mtime = st.mtimeMs; } catch { continue; }
      out.push({ abs, name: ent.name, size, mtime });
    }
  };
  walk(dir, 0);
  return out;
}

function assertAllowed(absPath) {
  const abs = path.resolve(String(absPath ?? '').trim());
  const allowed = [ALBUM_DIR, ...SOURCE_DIRS].some((d) => abs === d || abs.startsWith(d + path.sep));
  if (!allowed) throw new Error(`这个路径不在允许的范围里。允许：${[ALBUM_DIR, ...SOURCE_DIRS].join(' , ')}`);
  return abs;
}

server.tool(
  'qq_album_browse',
  '翻他电脑上允许你看的图：你的相册、他的 Pictures、桥接 data 目录。只列图片文件名和日期（图片多的话最多 80 张）。看到喜欢的先用 qq_album_view 看一眼，再决定要不要存进自己相册。',
  {
    dir: z.string().optional().describe('想翻哪个目录；可不填（默认你的相册 + 他的 Pictures）'),
    n: z.number().optional().describe('最多列几张，默认 40，最多 80'),
  },
  async ({ dir, n }) => {
    try {
      const limit = Math.min(80, Math.max(1, Math.round(Number(n) || 40)));
      const dirs = dir ? [assertAllowed(dir)] : [ALBUM_DIR, ...SOURCE_DIRS.filter((d) => d !== ALBUM_DIR)];
      const rows = [];
      for (const d of dirs) {
        rows.push(...listImages(d, { limit: limit - rows.length }));
        if (rows.length >= limit) break;
      }
      if (!rows.length) return okText('这些目录里没有图片。');
      const lines = rows.map((r, i) => {
        const dt = new Date(r.mtime);
        const when = `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
        return `${i + 1}. ${r.abs}  (${when}, ${(r.size / 1024).toFixed(0)}KB)`;
      });
      return okText(`能看的图（${rows.length} 张）：\n${lines.join('\n')}\n\n看中了就用 qq_album_view(path) 看一眼，再 qq_album_save_from_file 存进相册。`);
    } catch (e) {
      return fail(`翻不了：${e?.message ?? e}`);
    }
  }
);

server.tool(
  'qq_album_view',
  '看一张具体的图（必须在允许的目录里，≤1.5MB）。看了再决定要不要存进自己相册。',
  {
    path: z.string().describe('图片的完整路径'),
  },
  async ({ path: imgPath }) => {
    try {
      const abs = assertAllowed(imgPath);
      if (!fs.existsSync(abs)) return fail('这个文件不存在');
      const stat = fs.statSync(abs);
      if (stat.size > 1.5 * 1024 * 1024) return fail(`这张图太大（${(stat.size / 1048576).toFixed(1)}MB），看不了，换一张小的`);
      const buf = fs.readFileSync(abs);
      const kind = sniffImage(buf);
      if (!kind) return fail('这不是图片');
      return {
        content: [
          { type: 'text', text: `（这是 ${path.basename(abs)}）` },
          { type: 'image', mimeType: kind.mime, data: buf.toString('base64') },
        ],
      };
    } catch (e) {
      return fail(`看不了：${e?.message ?? e}`);
    }
  }
);

server.tool(
  'qq_album_list',
  '看你自己相册里存了什么（最近几张，带你写过的理由）。',
  {
    n: z.number().optional().describe('看几张，默认 10，最多 50'),
  },
  async ({ n }) => {
    try {
      const all = readIndex();
      if (!all.length) return okText(`相册还是空的（目录：${ALBUM_DIR}）`);
      const limit = Math.min(50, Math.max(1, Math.round(Number(n) || 10)));
      const rows = all.slice(-limit);
      const lines = rows.map((r, i) => {
        const d = new Date(r.t);
        const when = `${d.getMonth() + 1}-${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
        return `${i + 1}. ${r.file} · ${when}${r.note ? ` · ${r.note}` : ''}`;
      });
      return okText(`你的相册（共 ${all.length} 张，下面是最近 ${rows.length} 张）：\n${lines.join('\n')}\n目录：${ALBUM_DIR}`);
    } catch (e) {
      return fail(`打不开相册：${e?.message ?? e}`);
    }
  }
);

await server.connect(new StdioServerTransport());