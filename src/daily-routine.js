// daily-routine.js · 早安 / 晚安 定点静默提示
//
// 和 own-life 的区别：own-life 是「隔几小时随机给她自己的时间」，
// 这个是**每天两个固定时刻**（默认 08:10 / 22:40）提醒她：
//   · 早上可以给他发条早安（发不发、怎么发她自己定）
//   · 晚上他快睡了，想道晚安就发一句
//
// 投递方式和 own-life 一样：deliverPrompt(key, text, {silent:true})，只进 AI 上下文。
// 错过补发窗口默认 90 分钟：桥接 8 点没开着、9 点才启动，仍会补一次「早上好」；
// 下午 3 点启动就不会突然来一句早安（那太怪了）。

import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_MORNING_TEXT = [
  '早上好时间。可以给他发条早安——用你自己的话，别每天同一个模板；',
  '他要是还没醒就别吵，晚点再说也行。也可以什么都不发，你自己定。',
].join('');

const DEFAULT_NIGHT_TEXT = [
  '晚上了，想道晚安就发一句，别长篇大论；',
  '今天有什么想收尾的话（比如提醒明天的事）也可以现在说。不发也行。',
].join('');

function dayKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function slotTs(now, hhmm) {
  const parts = String(hhmm).split(':');
  const h = parts[0] !== '' && parts[0] != null ? Number(parts[0]) : NaN;
  const m = parts[1] !== '' && parts[1] != null ? Number(parts[1]) : NaN;
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), Number.isFinite(h) ? h : 8, Number.isFinite(m) ? m : 0, 0, 0).getTime();
}

export function createDailyRoutine(opts) {
  const {
    key,
    deliver,
    statePath,
    morning = '08:10',
    night = '22:40',
    morningDays = null,          // ISO 星期数组（1=周一 … 7=周日）；null=每天。例如 [1,2,3,4,5]=只在工作日
    graceMs = 90 * 60 * 1000,
    enabled = true,
    textMorning = DEFAULT_MORNING_TEXT,
    textNight = DEFAULT_NIGHT_TEXT,
    log = (...a) => console.log('[daily]', ...a),
  } = opts || {};

  if (!key) throw new Error('daily-routine: 缺 key');
  if (typeof deliver !== 'function') throw new Error('daily-routine: 缺 deliver');

  let state = { lastMorningDay: '', lastNightDay: '' };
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

  async function fire(kind, nowTs) {
    if (busy) return { ok: false, skipped: 'busy' };
    busy = true;
    try {
      await deliver(kind === 'morning' ? textMorning : textNight);
      if (kind === 'morning') state.lastMorningDay = dayKey(nowTs);
      else state.lastNightDay = dayKey(nowTs);
      save();
      log(`已投递（${kind}）${new Date(nowTs).toLocaleTimeString('zh-CN', { hour12: false })}`);
      return { ok: true, kind };
    } catch (e) {
      log('投递失败:', e?.message ?? e);
      return { ok: false, error: String(e?.message ?? e) };
    } finally {
      busy = false;
    }
  }

  async function tick(nowTs = Date.now()) {
    if (!enabled) return { ok: false, skipped: 'disabled' };
    const today = dayKey(nowTs);
    // 早安：过了时刻、还在补发窗口内、今天没发过；限定星期的话（如只在工作日）不在名单里就标记跳过
    if (state.lastMorningDay !== today) {
      const dow = new Date(nowTs).getDay();               // 0=周日
      const isoDow = dow === 0 ? 7 : dow;
      if (Array.isArray(morningDays) && morningDays.length && !morningDays.includes(isoDow)) {
        state.lastMorningDay = today; save();              // 今天不发早安
      } else {
        const slot = slotTs(nowTs, morning);
        if (nowTs >= slot && nowTs - slot <= graceMs) return fire('morning', nowTs);
        if (nowTs - slot > graceMs) { state.lastMorningDay = today; save(); } // 错过太久，标记跳过
      }
    }
    if (state.lastNightDay !== today) {
      const slot = slotTs(nowTs, night);
      if (nowTs >= slot && nowTs - slot <= graceMs) return fire('night', nowTs);
      if (nowTs - slot > graceMs) { state.lastNightDay = today; save(); }
    }
    return { ok: false, skipped: 'not-yet' };
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => { tick().catch(() => {}); }, 60 * 1000);
    timer.unref?.();
    const dayText = Array.isArray(morningDays) && morningDays.length
      ? `星期 ${morningDays.join('/')}`
      : '每天';
    log(`已武装 · 早安 ${morning}（${dayText}） · 晚安 ${night} · 补发窗口 ${Math.round(graceMs / 60000)}min`);
    // 启动 2 分钟后看一眼（错过窗口内的会补）
    startupTimer = setTimeout(() => { startupTimer = null; tick().catch(() => {}); }, 2 * 60 * 1000);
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
    fireMorningNow: () => fire('morning', Date.now()),
    fireNightNow: () => fire('night', Date.now()),
    snapshot: () => ({ ...state, enabled, morning, night }),
  };
}

export default createDailyRoutine;
