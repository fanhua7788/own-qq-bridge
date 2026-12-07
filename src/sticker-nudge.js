// sticker-nudge.js · 「她多久没配图」账本 + 表情包提醒
//
// 为什么要这个模块（2026-10-26）：角色卡里已经写了「表情包别省着」，可她实际
// 连发 112 条纯文字都不配一张图（state/send-receipts.jsonl 实测：主人会话自 13:36
// 之后再没发过图）。光写规则不管用 —— 规则在 6k 字的卡里，读到也想不到。
// 所以改成按会话记账：数出「距上次发图/表情之后又发了几条纯文字」，到阈值就在
// **这一轮唤醒提示词**里点名提一句，并附两张现成的表情（她 qq_send_image 贴 url 就能发，
// 省掉一次搜索，摩擦越小越可能真发）。
//
// 抽成独立模块而不是塞在 bridge.js 里：这段逻辑要能被单测覆盖（scripts/test-sticker-nudge.mjs），
// bridge.js 是 13k 行的副作用大文件，测不了。

import fs from 'node:fs';
import { searchMemes as defaultSearchMemes } from './meme-library.js';

/** 算「配了图」的出站类型。语音、拍一拍不算图，也不算纯文字。 */
export const VISUAL_VIAS = new Set(['image', 'sticker']);
/** 算「纯文字」的出站类型。 */
export const TEXT_VIAS = new Set(['tool', 'direct', 'text', 'private', 'group']);

export const DEFAULTS = {
  afterTexts: 8,        // 连发几条纯文字没配图就开始提
  cooldownMinutes: 20,  // 提过一次后，隔多少分钟才可能再提（按时间，不按条数）
  cooldownTexts: 6,     // 旧口径：按条数的冷却（已不用，保留给旧配置兼容）
  candidates: 2,        // 附几张现成的表情
  suggestionMaxAgeMs: 10 * 60 * 1000, // 候选图多久重摇一次
};

/**
 * @param {{receiptsFile?: string, searchMemes?: Function, dataDir?: string, log?: Function}} [opts]
 */
export function createStickerNudge(opts = {}) {
  const {
    receiptsFile = '',
    searchMemes = defaultSearchMemes,
    dataDir = '',
    log = () => {},
  } = opts;

  const streak = new Map(); // key -> { texts, lastVisualAt, nudgedAtTexts }
  let suggestions = { at: 0, items: [] };

  function peek(key) {
    const k = String(key ?? '');
    let s = streak.get(k);
    if (!s) {
      s = { texts: 0, lastVisualAt: 0, nudgedAtTexts: -1, lastNudgeAt: 0 };
      streak.set(k, s);
    }
    return s;
  }

  /** 出站消息记账：发了图/表情 → 清零；发了纯文字 → +1。 */
  function note(key, via, ts = Date.now()) {
    const s = peek(key);
    const v = String(via ?? '');
    if (VISUAL_VIAS.has(v)) {
      s.texts = 0;
      s.lastVisualAt = Number(ts) || Date.now();
      s.nudgedAtTexts = -1;
      // 她真发了图 → 冷却也一起清掉。否则她明明已经照做，接下来 20 分钟
      // 想再补一张时提示词里反而没有提醒（今天这种"发了就不管了"的假象）。
      s.lastNudgeAt = 0;
      return 'visual';
    }
    if (TEXT_VIAS.has(v)) {
      s.texts += 1;
      return 'text';
    }
    return 'ignored';
  }

  /**
   * 从回执文件恢复计数：不这样的话，进程一重启就以为她「从来没发过图」，
   * 第一轮就提一次，之后又因为计数从 0 开始而长时间不提。
   */
  function seed(limit = 600) {
    if (!receiptsFile) return { ok: false, reason: 'no-receipts-file' };
    let raw = '';
    try {
      raw = fs.readFileSync(receiptsFile, 'utf8').replace(/^\uFEFF/, '');
    } catch {
      return { ok: false, reason: 'unreadable' };
    }
    const lines = raw.split('\n').filter(Boolean).slice(-Math.max(20, Number(limit) || 600));
    streak.clear();
    let n = 0;
    for (const line of lines) {
      let row = null;
      try { row = JSON.parse(line); } catch { continue; }
      if (!row || !row.key) continue;
      note(row.key, row.via, row.t);
      n++;
    }
    return { ok: true, rows: n, keys: streak.size };
  }

  /**
   * 摇几张现成表情放内存，让同步的提示词构建函数能直接拿出来用。
   * 表情库有 24h 磁盘缓存，所以这里很便宜；maxAgeMs 内的重复调用直接跳过。
   */
  async function refresh({ limit = DEFAULTS.candidates, maxAgeMs = DEFAULTS.suggestionMaxAgeMs } = {}) {
    if (maxAgeMs > 0 && Date.now() - Number(suggestions.at || 0) < maxAgeMs && suggestions.items.length) {
      return { ok: true, cached: true, count: suggestions.items.length };
    }
    try {
      const r = await searchMemes({
        limit: Math.max(1, Math.min(8, Number(limit) || DEFAULTS.candidates)),
        random: true,
        ...(dataDir ? { dataDir } : {}),
      });
      if (r && r.ok && Array.isArray(r.items) && r.items.length) {
        suggestions = { at: Date.now(), items: r.items };
        return { ok: true, cached: false, count: r.items.length };
      }
      return { ok: false, reason: r?.error || 'empty-library' };
    } catch (e) {
      return { ok: false, reason: String(e?.message ?? e) };
    }
  }

  /**
   * 该不该在这一轮提醒她配图。返回提示词片段，不需要提醒时返回 ''。
   * @param {string} key 会话 key
   * @param {object} stickerCfg config.json 的 socialV2.sticker 段
   */
  function line(key, stickerCfg = {}) {
    if (stickerCfg && stickerCfg.nudge === false) return '';
    const toNonNeg = (raw, fallback) => {
      if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return fallback;
      const n = Number(raw);
      return Number.isFinite(n) && n >= 0 ? n : fallback;
    };
    const after = Math.max(2, Number(stickerCfg?.nudgeAfterTexts) || DEFAULTS.afterTexts);
    const want = Math.max(0, Math.min(4, toNonNeg(stickerCfg?.nudgeCandidates, DEFAULTS.candidates)));
    const s = peek(key);
    if (s.texts < after) return '';

    const nowTs = Date.now();
    // 冷却 0 分钟（测试/临时关掉冷却）是合法值；空串/null/undefined 回落默认值。
    const cooldownMs = toNonNeg(stickerCfg?.nudgeCooldownMinutes, DEFAULTS.cooldownMinutes) * 60000;
    if (s.lastNudgeAt && cooldownMs > 0 && nowTs - s.lastNudgeAt < cooldownMs) return '';
    s.lastNudgeAt = nowTs;
    s.nudgedAtTexts = s.texts;

    const agoMin = s.lastVisualAt ? Math.max(0, Math.round((Date.now() - s.lastVisualAt) / 60000)) : null;
    const agoBit = agoMin == null
      ? '你还没发过图/表情'
      : `你上一次发图/表情是 ${agoMin < 60 ? `${agoMin} 分钟` : `${Math.round(agoMin / 60)} 小时`}前`;
    const items = want && Array.isArray(suggestions.items) ? suggestions.items.slice(0, want) : [];
    // 2026-10-27 复盘：光给规则没用（提醒在 4 次唤醒里都插了，她 36 条回复 0 张图）。
    // 所以候选不再只是「一条 URL 让你自己贴」，而是**排好队的现成命令**：
    // 把 key/token 都填好，她照抄一行就能发，不需要再判断、也不需要再搜。
    // 摩擦降到「复制一行」这一步，才可能真发生。
    const ready = stickerCfg?._nudgeReady || null; // { key, token } 由 bridge 侧注入
    const cmdLines = items.map((m) => {
      const cmd = ready?.key && ready?.token
        ? `mcp__snowluma__qq_send_image{key:"${ready.key}", token:"${ready.token}", url:"${m.url}"}`
        : `qq_send_image → ${m.url}`;
      // 每张都给一句画面：她看不见图，只有名字时挑不准、被问就答不上
      //（2026-10-27「第一张不是在擦手机吗？？」那次的后遗症）。
      const look = m.desc ? `\n     画面：${String(m.desc).slice(0, 100)}` : '';
      return `· ${m.name}（${m.emotion}｜${(m.tags || []).slice(0, 2).join('、')}）${look}\n  ${cmd}`;
    });
    const candBit = cmdLines.length
      ? `\n现成的${cmdLines.length === 2 ? '两' : cmdLines.length}张，参数都填好了，挑一张照抄就能发（想说话另发一条文字）：\n${cmdLines.join('\n')}`
      : '';
    // 留一行日志：她到底被提醒过没有、提醒时手上有没有现成图，事后能对着 bridge.log 查。
    try {
      log(`[sticker-nudge] ${key} 已连发 ${s.texts} 条纯文字没配图 → 本轮提示词加提醒${items.length ? `（附 ${items.length} 张现成表情${ready ? '，已填好 key/token' : ''}）` : '（表情库还没预热，只给规则）'}`);
    } catch { /* 日志坏了不影响提示词 */ }
    return `【配图提醒】${agoBit}，而在那之后你已经连发了 ${s.texts} 条纯文字。真人聊天不会一直光打字：这轮说完话，**顺手补一张**（表情是单独一条消息，不能和文字挤在同一个气泡里）。\n一步到位的两条路：\`qq_send_meme{key, token, query:"无语"}\`（给场景词，它自己挑一张发）或 \`qq_send_face{key, token, name:"斜眼笑"}\`（QQ 自带小黄脸，最轻）。${candBit}\n语气不对就别硬发 —— 这是提醒，不是任务。\n\n`;
  }

  function snapshot() {
    return {
      keys: [...streak.entries()].map(([key, s]) => ({ key, ...s })),
      suggestions: suggestions.items.length,
      suggestionsAt: suggestions.at,
    };
  }

  return { note, seed, refresh, line, peek, snapshot };
}

export default createStickerNudge;
