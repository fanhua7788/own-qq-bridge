// 表情包知识库（大肥鱼 / 大肥鱼和GPT娘，kiriyuki.com 出品，CC BY-NC 4.0）。
//
// 只做三件事：拉元数据并缓存、按情绪/场景词检索、拼出可发送的 GIF 地址。
// 不依赖任何第三方包，桥接和 MCP server 都能直接用。
//
// 元数据：https://kiriyuki.com/meme/kit/nekowhale.json
// 图片：https://kiriyuki.com/media/gif/<套组>/<文件名>.gif?h=<hash>
//   （按插件的 kit.ts：url = site + gif_base + pack + file + ?h=hash）
//
// 缓存策略：第一次用到才下载，之后 24 小时内复用本地缓存；下载失败且无缓存时返回空。
import fs from 'node:fs';
import path from 'node:path';

export const MEME_META_URL = 'https://kiriyuki.com/meme/kit/nekowhale.json';
export const MEME_SITE = 'https://kiriyuki.com';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

function metaUrl(entry, gifBase) {
  const pack = String(entry.id || '').split('/')[0] || '';
  const stem = String(entry.id || '').split('/')[1] || '';
  if (!pack || !stem) return '';
  const base = gifBase || '/media/gif';
  return `${MEME_SITE}${base}/${encodeURIComponent(pack)}/${encodeURIComponent(`${stem}.gif`)}${entry.hash ? `?h=${entry.hash}` : ''}`;
}

function normalizeLibrary(raw) {
  const stickers = Array.isArray(raw?.stickers) ? raw.stickers : [];
  const gifBase = raw?.gif_base;
  const out = [];
  for (const s of stickers) {
    if (!s || !s.id) continue;
    const [pack, stem] = String(s.id).split('/');
    const name = String(stem || '').replace(/^[A-Za-z0-9]+\s*/, '').replace(/^[_\-]+/, '') || String(stem || '');
    const url = metaUrl(s, gifBase);
    if (!url) continue;
    out.push({
      id: String(s.id),
      pack: String(pack || ''),
      name,
      emotion: String(s.emotion || ''),
      tags: Array.isArray(s.tags) ? s.tags.map(String) : [],
      use: String(s.use || ''),
      desc: String(s.desc || ''),
      dir: String(s.dir || ''),
      meme: String(s.meme || ''),
      url,
    });
  }
  return out;
}

/**
 * 读取表情库（带 24 小时磁盘缓存）。
 * @param {{dataDir?: string, log?: Function, force?: boolean}} [opts]
 * @returns {Promise<{ok: boolean, items: Array, cached: boolean, error?: string}>}
 */
export async function getMemeLibrary(opts = {}) {
  const dataDir = opts.dataDir || '';
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const cacheFile = dataDir ? path.join(dataDir, 'meme-library.json') : '';
  let cachedRaw = null;
  if (cacheFile && !opts.force) {
    try {
      const st = fs.statSync(cacheFile);
      if (Date.now() - st.mtimeMs < CACHE_TTL_MS) {
        cachedRaw = JSON.parse(fs.readFileSync(cacheFile, 'utf8').replace(/^\uFEFF/, ''));
      }
    } catch { /* 没缓存或读坏了就重新拉 */ }
  }
  if (cachedRaw) return { ok: true, items: normalizeLibrary(cachedRaw), cached: true };
  try {
    const res = await fetch(MEME_META_URL, { headers: { 'user-agent': 'qq-bridge-meme (+https://kiriyuki.com)' }, signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const raw = await res.json();
    const items = normalizeLibrary(raw);
    if (!items.length) throw new Error('元数据里没有表情');
    if (cacheFile) {
      try {
        fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
        const tmp = `${cacheFile}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const body = JSON.stringify(raw);
        fs.writeFileSync(tmp, body, 'utf8');
        try { fs.renameSync(tmp, cacheFile); } catch {
          fs.writeFileSync(cacheFile, body, 'utf8');
          try { fs.unlinkSync(tmp); } catch {}
        }
      } catch (error) { log(`表情库缓存写入失败: ${error?.message ?? error}`); }
    }
    return { ok: true, items, cached: false };
  } catch (error) {
    // 网络挂了但有旧缓存：宁可给旧数据
    if (cacheFile) {
      try {
        const raw = JSON.parse(fs.readFileSync(cacheFile, 'utf8').replace(/^\uFEFF/, ''));
        const items = normalizeLibrary(raw);
        if (items.length) return { ok: true, items, cached: true };
      } catch { /* ignore */ }
    }
    return { ok: false, items: [], cached: false, error: String(error?.message ?? error) };
  }
}

function scoreEntry(entry, terms) {
  if (!terms.length) return 0;
  const hay = {
    emotion: entry.emotion,
    tags: entry.tags.join(' '),
    use: entry.use,
    desc: entry.desc,
    name: entry.name,
    id: entry.id,
    meme: entry.meme,
  };
  let score = 0;
  for (const term of terms) {
    const t = term.toLowerCase();
    if (hay.emotion.toLowerCase() === t) score += 6;
    else if (hay.emotion.toLowerCase().includes(t)) score += 4;
    if (hay.tags.toLowerCase().includes(t)) score += 3;
    if (hay.name.toLowerCase().includes(t)) score += 2;
    if (hay.use.toLowerCase().includes(t)) score += 2;
    if (hay.desc.toLowerCase().includes(t)) score += 1;
    if (hay.meme && hay.meme.toLowerCase().includes(t)) score += 1;
    if (hay.id.toLowerCase().includes(t)) score += 1;
  }
  return score;
}

/**
 * 按情绪/场景词挑表情。
 * @param {{query?: string, emotion?: string, limit?: number, dataDir?: string, log?: Function, force?: boolean, random?: boolean}} [opts]
 * @returns {Promise<{ok: boolean, items: Array, total: number, error?: string}>}
 */
export async function searchMemes(opts = {}) {
  const lib = await getMemeLibrary(opts);
  if (!lib.ok) return { ok: false, items: [], total: 0, error: lib.error };
  const limit = Math.max(1, Math.min(8, Math.round(Number(opts.limit) || 5)));
  const emotion = String(opts.emotion || '').trim();
  const query = String(opts.query || '').trim();
  const terms = query ? query.split(/[\s,，、]+/).filter(Boolean) : [];
  let pool = lib.items;
  if (emotion) {
    const e = emotion.toLowerCase();
    const exact = pool.filter((x) => x.emotion.toLowerCase() === e);
    pool = exact.length ? exact : pool.filter((x) => x.emotion.toLowerCase().includes(e));
  }
  let scored = pool
    .map((x) => ({ x, s: scoreEntry(x, terms) }))
    .filter((r) => (terms.length ? r.s > 0 : true));
  if (!scored.length && terms.length) scored = pool.map((x) => ({ x, score: 0, s: 0 }));
  if (opts.random) {
    for (let i = scored.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [scored[i], scored[j]] = [scored[j], scored[i]];
    }
  }
  scored.sort((a, b) => b.s - a.s);
  const picked = scored.slice(0, limit).map((r) => r.x);
  return { ok: true, items: picked, total: scored.length };
}

export function formatMemeLine(item) {
  const tags = (item.tags || []).slice(0, 4).join('、');
  const dir = item.dir ? `｜${item.dir}` : '';
  // desc 是**逐帧画面描述**（谁在做什么、什么表情），以前没给她 ——
  // 结果她只能照名字猜图长什么样。2026-10-27 实况：她发了一张「无语·擦手机」，
  // 他问「为啥挑这两张」，她只好改口「那张名字叫有脏东西…确实像在擦屏」，
  // 之后 17 小时一张表情没发。先让她看见画面，才挑得准、也才敢发。
  const desc = item.desc ? `\n   画面：${String(item.desc).slice(0, 150)}` : '';
  return `${item.name}｜${item.emotion}｜${tags}${dir}${item.use ? `｜${item.use}` : ''}${desc}\n   ${item.url}`;
}