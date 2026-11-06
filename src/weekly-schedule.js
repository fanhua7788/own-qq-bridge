// weekly-schedule.js · 每周一次的「课表周次核对」静默提示
//
// 为什么要它（2026-11-04）：
//   他的课表是**按周次变化**的 —— 例如「示例日程A 5-9 周」、
//   「示例日程B 9-16 周」、「示例日程C 6-9 周」。
//   而示例助手的记忆是静态快照：第 9 周记下来的"今天有示例日程"，到第 10 周就不成立了。
//   她不会自己意识到「周次翻篇了」，于是照旧记的内容答 —— 这就是"记忆会出错"的另一半。
//
//   所以我们每周一早上给她一次静默提示：**这周是第几周 + 让她自己核对课表**，
//   顺便提醒她把不再开的课从计划里划掉、把新开的课加进来。
//
// 和 daily-routine 的区别：
//   · daily-routine = 每天早晚两次（早安/晚安）；
//   · 这个是**每周一次**（默认周一 07:50，在他通常起床前），只投递一条静默提示。
//
// 投递方式一致：deliver(text) → 桥接的 deliverPrompt(key, text, {silent:true})，
// 只进 AI 上下文、不直接发 QQ 消息（她要发不发、发什么，由她自己决定）。
//
// 补发窗口默认 12 小时（周一上午正好没开机也算数）；超过就不补了
// （周三突然说"这周第几周"会很怪）。

import fs from 'node:fs';
import path from 'node:path';

/** 学期基准：用来算「这周是第几周」。2026-11-04（周三）是第 9 周。 */
export const DEFAULT_ANCHOR = {
  weekStart: '2026-11-02',   // 第 9 周的周一（这样 weekOf 算出来的第 9 周对齐）
  week: 9,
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

/** 默认提示文案：把周次直接算好告诉她，省得她自己推。 */
export function defaultText({ week, monday, total = 18 }) {
  const lines = [
    `【每周课表核对】新的一周开始了，这周是第 ${week} 周（周一 ${monday}）。`,
    '他的课表是按周次变化的，不是每周都一样，所以答"今天有什么课"之前先按这个周次核对一遍：',
    '· 你记忆里那些写了「X-Y周」的课，先看这周在不在这个区间里；不在区间的那门课，这周不用去、也别提醒他去。',
    '· 如果记忆里记录了阶段性起止的日程或课程，请按当前周次核对起止区间。',
    '· 如果这周刚好有课停开或新开，就趁现在把记忆里那一条更新一下（用 qq_life_memory_write / qq_life_memory_remove），别让下周再答错。',
    '跟他说的时候不用报"第几周"这种话，直接说该上什么课就行。',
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
      fs.writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');
    } catch (e) {
      log('状态写不进去（忽略）:', e?.message ?? e);
    }
  }

  let timer = null;
  let busy = false;

  /** 本周一的 dayKey —— 用它做「这周已投递过」的幂等键 */
  function weekKeyOf(ts) {
    return dayKey(mondayOf(ts));
  }

  function slotTs(ts) {
    const [h, m] = String(at).split(':').map(Number);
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
      // 不是目标日：如果这周的 slot 已经过去很久，就标记跳过，免得周日突然补发
      if (nowTs - slot > graceMs + 7 * 86400000) { state.lastWeekKey = wk; save(); }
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
    setTimeout(() => { tick().catch(() => {}); }, 2 * 60 * 1000).unref?.();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return {
    start, stop, tick,
    fireNow: () => fire(Date.now()),
    snapshot: () => ({ ...state, enabled, weekday, at, anchor }),
  };
}

export default createWeeklySchedule;
