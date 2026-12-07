// weekly-schedule.js · 每周一次的「周次日程核对」静默提示
//
// 周期性日程（例如按周次起止的课程或计划）会随周次变化，而长期记忆是静态快照。
// 每周固定时间投递一条静默提示（本周周次 + 核对提醒），帮助模型及时更新过期条目。
//
// 和 daily-routine 的区别：
//   · daily-routine = 每天早晚两次（早安/晚安）；
//   · 这个是每周一次（默认周一 07:50），只投递一条静默提示。
//
// 投递方式一致：deliver(text) → 桥接的 deliverPrompt(key, text, {silent:true})，
// 只进 AI 上下文、不直接发 QQ 消息。
//
// 补发窗口默认 12 小时；超过就不补了。

import fs from 'node:fs';
import path from 'node:path';

/** 默认基准周次：可在 config.json 的 weeklySchedule.anchorWeek 中按需覆盖。 */
export const DEFAULT_ANCHOR = {
  weekStart: '2026-09-07',
  week: 1,
};

function dayKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 本地某天 00:00 的时间戳 */
function startOfDay(ts) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** 本周一 00:00（ISO 周：周一为第一天） */
function mondayOf(ts) {
  const d = new Date(ts);
  const dow = d.getDay();               // 0=周日
  const back = dow === 0 ? 6 : dow - 1; // 往回退到周一
  const base = startOfDay(ts);
  return base - back * 86400000;
}

/**
 * 按基准点算「这周是第几周」。
 * @param {number} ts 目标时间
 * @param {{weekStart:string, week:number}} anchor
 * @returns {number} 第几周（可能 <=0 表示学期还没开始）
 */
export function weekOf(ts, anchor = DEFAULT_ANCHOR) {
  const anchorMonday = mondayOf(new Date(`${anchor.weekStart}T00:00:00`).getTime());
  const thisMonday = mondayOf(ts);
  const weeksDiff = Math.round((thisMonday - anchorMonday) / (7 * 86400000));
  return Number(anchor.week) + weeksDiff;
}

/** 默认提示文案：把周次直接算好，避免模型自己推算；具体重点事项可通过 notes 传入。 */
export function defaultText({ week, monday, notes = '' }) {
  const lines = [
    `【每周日程核对】新的一周开始了，这周是第 ${week} 周（周一 ${monday}）。`,
    '周期性日程（例如按周次起止的课程/安排）不是每周都一样，回答今天有什么安排之前先按这个周次核对一遍：',
    '· 记忆里标了「X-Y周」的条目，先看这周在不在这个区间里；不在区间的条目本周不再有效，不要提醒对方。',
    ...(String(notes || '').trim() ? [`· 重点核对：${String(notes).trim()}`] : []),
    '· 如果本周刚好有条目开始或结束，趁现在把记忆里对应条目更新一下（用 qq_life_memory_write / qq_life_memory_remove），避免后续答错。',
    '跟对方说话时不用报"第几周"这种话，直接说当天该做的事就行。',
  ];
  return lines.join('\n');
}

export function createWeeklySchedule(opts) {
  const {
    deliver,
    statePath,
    weekday = 1,                 // ISO 星期：1=周一 … 7=周日
    at = '07:50',
    graceMs = 12 * 60 * 60 * 1000,
    enabled = true,
    anchor = DEFAULT_ANCHOR,
    buildText = defaultText,
    log = (...a) => console.log('[weekly-schedule]', ...a),
  } = opts || {};

  if (typeof deliver !== 'function') throw new Error('weekly-schedule: 缺 deliver');

  let state = { lastWeekKey: '' };
  if (statePath) {
    try {
      const raw = JSON.parse(fs.readFileSync(statePath, 'utf8').replace(/^\uFEFF/, ''));
      if (raw && typeof raw === 'object') state = { ...state, ...raw };
    } catch { /* 第一次跑 */ }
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

  let timer = null;
  let startupTimer = null;
  let busy = false;

  /** 本周一的 dayKey —— 用它做「这周已投递过」的幂等键 */
  function weekKeyOf(ts) {
    return dayKey(mondayOf(ts));
  }

  function slotTs(ts) {
    const parts = String(at).split(':');
    const h = parts[0] !== '' && parts[0] != null ? Number(parts[0]) : NaN;
    const m = parts[1] !== '' && parts[1] != null ? Number(parts[1]) : NaN;
    const d = new Date(ts);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate(),
      Number.isFinite(h) ? h : 7, Number.isFinite(m) ? m : 50, 0, 0).getTime();
  }

  async function fire(nowTs) {
    if (busy) return { ok: false, skipped: 'busy' };
    busy = true;
    try {
      const week = weekOf(nowTs, anchor);
      const monday = dayKey(mondayOf(nowTs));
      const text = buildText({ week, monday, now: new Date(nowTs) });
      if (!text) { busy = false; return { ok: false, skipped: 'empty-text' }; }
      await deliver(text);
      state.lastWeekKey = weekKeyOf(nowTs);
      save();
      log(`已投递 · 第 ${week} 周（周一 ${monday}）`);
      return { ok: true, week };
    } catch (e) {
      log('投递失败:', e?.message ?? e);
      return { ok: false, error: String(e?.message ?? e) };
    } finally {
      busy = false;
    }
  }

  async function tick(nowTs = Date.now()) {
    if (!enabled) return { ok: false, skipped: 'disabled' };
    const wk = weekKeyOf(nowTs);
    if (state.lastWeekKey === wk) return { ok: false, skipped: 'done-this-week' };
    const dow = new Date(nowTs).getDay();
    const isoDow = dow === 0 ? 7 : dow;
    const slot = slotTs(nowTs);
    // 到日子了（且是设定的那个星期几）
    if (isoDow !== weekday) {
      return { ok: false, skipped: 'wrong-day' };
    }
    if (nowTs >= slot && nowTs - slot <= graceMs) return fire(nowTs);
    if (nowTs - slot > graceMs) { state.lastWeekKey = wk; save(); }
    return { ok: false, skipped: 'not-yet' };
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => { tick().catch(() => {}); }, 60 * 1000);
    timer.unref?.();
    log(`已武装 · 每周星期 ${weekday} ${at} · 补发窗口 ${Math.round(graceMs / 60000)}min · 基准第 ${anchor.week} 周（${anchor.weekStart}）`);
    startupTimer = setTimeout(() => { startupTimer = null; tick().catch(() => {}); }, 2 * 60 * 1000);
    startupTimer.unref?.();
  }

  function stop() {
    if (timer) clearInterval(timer);
    if (startupTimer) clearTimeout(startupTimer);
    timer = null;
    startupTimer = null;
  }

  return {
    start, stop, tick,
    fireNow: () => fire(Date.now()),
    snapshot: () => ({ ...state, enabled, weekday, at, anchor }),
  };
}

export default createWeeklySchedule;
