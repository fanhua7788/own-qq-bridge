// own-life.js · 「她自己的生活」定时唤醒
//
// 干什么：隔一段时间给她一条**静默**提示（不会出现在聊天里），让她想起来
//         自己还有「说说 / 日记 / 画画 / 玩手机 / 什么都不干」这些事。
//
// 为什么需要它：桥接的自动唤醒只有三种 —— 有人说话、replyCheck、群聊 proactive。
//              私聊没有任何「你自己的时间到了」，所以角色卡里写了「你自己发说说」，
//              她也不会主动去做，只能等人手动叫。
//
// 用法（在 bridge.js 里）：
//
//   import { createOwnLife } from './own-life.js';
//
//   const ownLife = createOwnLife({
//     key: ownerKey,                                   // 'private:<主人QQ>'
//     deliver: (text) => deliverPrompt(key, text, { silent: true }),
//     statePath: path.join(STATE_DIR, 'own-life.json'),
//     log,
//   });
//   ownLife.start();
//
// 设计约束：
// - **静默**：提示只进 AI 的上下文，不往 QQ 发东西。
// - **不打扰**：凌晨 3–8 点不叫；一天最多 N 次。
// - **不像闹钟**：间隔带抖动（jitterRatio），每次投递后重新摇一个 nextFireAt。
//   2026-10-26 实测过固定 2.5h 的后果：18:39 投递 → 18:39 写日记，时间戳整齐得不像人。
// - **文案可动态**：给了 buildText(kind, info) 就用它（桥接那边会带今天的活动账本和抽到的建议），
//   没给或它抛错就退回 textDay / textMidnight。
// - **可关**：enabled=false 或 stop() 立刻停。
// - **断电续得上**：最后一次触发时间和下次触发时间都存在 statePath 里，重启不会一次补发一堆。

import fs from 'node:fs';
import path from 'node:path';

const HOUR = 3600 * 1000;

export const DEFAULT_TEXT_DAY = [
  '现在是你的时间，没人找你。',
  '想干嘛干嘛：发条说说（有 qzone 工具的话先看一眼今天发过没）、写日记、画一张、玩会儿手机，',
  '也可以什么都不干。',
  '不用回我，也不用汇报。',
].join('');

export const DEFAULT_TEXT_MIDNIGHT = [
  '半夜了，没人打扰。',
  '想干点什么吗——发说说、写日记、画一张，也可以就坐着什么都不干。',
  '这段时间里别去打扰别人，他们睡着呢。',
].join('');

function hhmm(ts) {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function dayKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function createOwnLife(opts) {
  const {
    key,
    deliver,
    statePath,
    intervalMs = 2.5 * HOUR,
    jitterRatio = 0,             // 0=固定间隔；>0=每次间隔在 intervalMs×(1±ratio) 里随机
    quiet = [3, 8],              // 3:00 ~ 8:00 不叫
    midnightAt = '23:30',
    maxPerDay = 6,
    enabled = true,
    textDay = DEFAULT_TEXT_DAY,
    textMidnight = DEFAULT_TEXT_MIDNIGHT,
    buildText = null,            // (kind, info) => string；给了就用它（可带今天的活动账本）
    rng = Math.random,
    log = (...a) => console.log('[own-life]', ...a),
  } = opts || {};

  if (!key) throw new Error('own-life: 缺 key');
  if (typeof deliver !== 'function') throw new Error('own-life: 缺 deliver');

  let state = { lastFiredAt: 0, nextFireAt: 0, lastDay: '', firedToday: 0, lastMidnightDay: '' };

  if (statePath) {
    try {
      const raw = JSON.parse(fs.readFileSync(statePath, 'utf8').replace(/^\uFEFF/, ''));
      if (raw && typeof raw === 'object') state = { ...state, ...raw };
    } catch { /* 第一次跑，没文件是正常的 */ }
  }

  // 抖动：固定间隔 = 她像闹钟一样准点出现，说说/日记的时间戳一眼就能看出是机器。
  // 每次投递后重新摇一个间隔，写进 state.nextFireAt（重启也接得上）。
  function nextGap() {
    const j = Math.max(0, Math.min(0.9, Number(jitterRatio) || 0));
    if (!j) return Math.round(intervalMs);
    return Math.round(intervalMs * (1 + (rng() * 2 - 1) * j));
  }

  function save() {
    if (!statePath) return;
    try {
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      const tmp = `${statePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const body = JSON.stringify(state, null, 2);
      fs.writeFileSync(tmp, body, 'utf8');
      try { fs.renameSync(tmp, statePath); } catch {
        fs.writeFileSync(statePath, body, 'utf8');
        try { fs.unlinkSync(tmp); } catch {}
      }
    } catch (e) {
      log('状态写不进去（忽略）:', e?.message ?? e);
    }
  }

  function inQuiet(now) {
    const h = new Date(now).getHours();
    const [from, to] = quiet;
    return from <= to ? (h >= from && h < to) : (h >= from || h < to);
  }

  function pastMidnightSlot(now) {
    const parts = String(midnightAt).split(':');
    const mh = parts[0] !== '' && parts[0] != null ? Number(parts[0]) : NaN;
    const mm = parts[1] !== '' && parts[1] != null ? Number(parts[1]) : NaN;
    const d = new Date(now);
    const slot = new Date(d.getFullYear(), d.getMonth(), d.getDate(), Number.isFinite(mh) ? mh : 23, Number.isFinite(mm) ? mm : 30, 0, 0).getTime();
    return now >= slot;
  }

  let timer = null;
  let startupTimer = null;
  let busy = false;

  async function fire(kind, nowTs = Date.now()) {
    if (busy) return { ok: false, skipped: 'busy' };
    busy = true;
    const now = Number(nowTs) || Date.now();
    const fireIndex = Number(state.firedToday || 0) + 1;
    // 间隔只摇一次：报给她的「下次约几点」和真正落盘的 nextFireAt 必须是同一个数
    const gap = nextGap();
    let text = kind === 'midnight' ? textMidnight : textDay;
    if (typeof buildText === 'function') {
      // 动态文案（活动账本 + 加权抽的建议）优先；炸了就退回固定文案，绝不因为文案失败而不叫她。
      try {
        const built = buildText(kind, { now, kind, fireIndex, maxPerDay, gapMs: gap });
        if (typeof built === 'string' && built.trim()) text = built;
      } catch (e) {
        log('buildText 失败，改用默认文案:', e?.message ?? e);
      }
    }
    try {
      await deliver(text);
      state.lastFiredAt = now;
      state.nextFireAt = now + gap;
      state.firedToday = fireIndex;
      state.lastDay = dayKey(now);
      if (kind === 'midnight') state.lastMidnightDay = dayKey(now);
      save();
      const gapMin = Math.round((state.nextFireAt - now) / 60000);
      log(`已投递（${kind}）${hhmm(now)} · 今天第 ${state.firedToday} 次 · 下次约 ${hhmm(state.nextFireAt)}（${gapMin} 分钟后）`);
      return { ok: true, kind, at: now, nextFireAt: state.nextFireAt };
    } catch (e) {
      log('投递失败:', e?.message ?? e);
      return { ok: false, error: String(e?.message ?? e) };
    } finally {
      busy = false;
    }
  }

  async function tick(nowTs = Date.now()) {
    if (!enabled) return { ok: false, skipped: 'disabled' };
    if (inQuiet(nowTs)) return { ok: false, skipped: 'quiet' };

    // 跨天：计数归零
    const today = dayKey(nowTs);
    if (state.lastDay !== today) {
      state.lastDay = today;
      state.firedToday = 0;
    }
    if (state.firedToday >= maxPerDay) return { ok: false, skipped: 'daily-cap' };

    // 半夜那次：一天一次，优先于普通间隔
    if (pastMidnightSlot(nowTs) && state.lastMidnightDay !== today) {
      return fire('midnight', nowTs);
    }

    // 到点没有：优先看上次投递时摇好的 nextFireAt（带抖动），
    // 老状态文件里没有这个字段就退回「上次 + 固定间隔」。
    const due = Number(state.nextFireAt) > 0
      ? Number(state.nextFireAt)
      : Number(state.lastFiredAt || 0) + Math.round(intervalMs);
    if (nowTs >= due) {
      return fire('day', nowTs);
    }
    return { ok: false, skipped: 'not-yet' };
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => { tick().catch(() => {}); }, 60 * 1000);
    timer.unref?.();
    const j = Math.max(0, Math.min(0.9, Number(jitterRatio) || 0));
    const span = j
      ? `每 ${(intervalMs / HOUR).toFixed(1)}h 一次（±${Math.round(j * 100)}%，实际 ${((intervalMs * (1 - j)) / HOUR).toFixed(1)}~${((intervalMs * (1 + j)) / HOUR).toFixed(1)}h）`
      : `每 ${(intervalMs / HOUR).toFixed(1)}h 一次（固定）`;
    log(`已武装 · ${span} · 安静时段 ${quiet[0]}:00–${quiet[1]}:00 · 半夜 ${midnightAt} · 每天最多 ${maxPerDay} 次`);
    // 启动后 90 秒先看一眼（别和开机时的会话创建抢）
    startupTimer = setTimeout(() => { startupTimer = null; tick().catch(() => {}); }, 90 * 1000);
    startupTimer.unref?.();
  }

  function stop() {
    if (timer) clearInterval(timer);
    if (startupTimer) clearTimeout(startupTimer);
    timer = null;
    startupTimer = null;
    log('已停止');
  }

  return {
    start, stop, tick,
    fireNow: () => fire('day'),
    fireMidnightNow: () => fire('midnight'),
    snapshot: () => ({ ...state, enabled, intervalMs, jitterRatio: Math.max(0, Math.min(0.9, Number(jitterRatio) || 0)), quiet, midnightAt, maxPerDay }),
  };
}

export default createOwnLife;