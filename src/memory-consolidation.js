// memory-consolidation.js · 每天一次的「记忆沉淀」静默提示
//
// 为什么需要（2026-11-07 定的）：
//   她的记忆不能只活在上下文里。上下文会被压缩、会被 fork 切段、极端情况下还会坏掉；
//   而 `data/生活/memory.json` 是磁盘上的、跟着项目走的。所以每天该有一次「把今天
//   值得长期留着的东西写进记忆」的动作 —— 这不是技术兜底，是对她的连续性负责。
//
//   和现有的两个「定时整理」有什么区别：
//     · startMemoryTidy（bridge 里）：**确定性**的去重/限额，每 7 天跑一次，不懂语义；
//     · own-life：让她有点自己的时间，顺便写日记，不保证提炼进长期记忆；
//     · 这个：每天固定时刻递一句话，**由她自己判断**什么值得记、写进哪一类。
//
// 为什么强调「一条一句话、写短」：
//   `layeredMemory` 的预算是硬截断（宁可整条不给也不切半句），单条超长条目
//   在预算限制下检索时容易无法入选。所以写长条目容易白写，必须在提示里说清楚。
//
// 投递方式：deliver(text) → 桥接的 deliverPrompt(key, text, {silent:true})，
// 只进 AI 上下文、不直接发 QQ。写不写、写几条，她自己定。

import fs from 'node:fs';
import path from 'node:path';

function dayKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 默认提示词。要点：分类清楚、必须短、不重复、不硬写。 */
export function defaultText({ now = Date.now() } = {}) {
  const d = new Date(now);
  const stamp = `${d.getMonth() + 1}月${d.getDate()}日`;
  return [
    `【记忆沉淀】${stamp}快过完了，把今天值得长期留着的东西写进记忆（qq_life_memory_write）。`,
    '只记这几类，别的不用：',
    '· 他说过要做的、你们约好的事 → promises（答应了什么、什么时候）',
    '· 他说的要紧原话、今天真正发生的事 → events',
    '· 新知道的他或别人的事 → people',
    '· 让你以后要改做法的事（他不喜欢什么、你不许做什么）→ boundaries',
    '· 他或你喜欢什么 → preferences',
    '',
    '写法很关键：**一条就一句话，别写长段落**。太长的条目在检索时会被整条丢掉，等于白记。',
    '今天已经记过的不重复记；流水账（几点吃了什么、几点睡的）不用记。',
    '没什么值得记的就别硬写——记忆里全是废话，以后反而找不到真的。',
    '拿不准就先 qq_life_memory_read 看看已经有什么，再决定补哪条。',
    '',
    '不用回我，也不用汇报。',
  ].join('\n');
}

export function createMemoryConsolidation(opts) {
  const {
    deliver,
    statePath,
    at = '23:40',                 // 每天几点递（默认她睡前）
    graceMs = 3 * 60 * 60 * 1000, // 错过补发窗口：3 小时（睡得晚也还来得及；太晚就不补了）
    enabled = true,
    buildText = defaultText,
    log = (...a) => console.log('[memory]', ...a),
  } = opts || {};

  if (typeof deliver !== 'function') throw new Error('memory-consolidation: 缺 deliver');

  let state = { lastDay: '' };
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

  function slotTs(ts) {
    const parts = String(at).split(':');
    const h = parts[0] !== '' && parts[0] != null ? Number(parts[0]) : NaN;
    const m = parts[1] !== '' && parts[1] != null ? Number(parts[1]) : NaN;
    const d = new Date(ts);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate(),
      Number.isFinite(h) ? h : 23, Number.isFinite(m) ? m : 40, 0, 0).getTime();
  }

  async function fire(nowTs) {
    if (busy) return { ok: false, skipped: 'busy' };
    busy = true;
    try {
      const text = typeof buildText === 'function' ? buildText({ now: nowTs }) : defaultText({ now: nowTs });
      if (!text) return { ok: false, skipped: 'empty-text' };
      await deliver(text);
      state.lastDay = dayKey(nowTs);
      save();
      log(`已投递（${dayKey(nowTs)}）`);
      return { ok: true, day: state.lastDay };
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
    if (state.lastDay === today) return { ok: false, skipped: 'done-today' };
    const slot = slotTs(nowTs);
    if (nowTs >= slot && nowTs - slot <= graceMs) return fire(nowTs);
    // 错过太久（比如凌晨三点才开机）：标记今天不补，避免半夜突然叫她写记忆
    if (nowTs - slot > graceMs) { state.lastDay = today; save(); return { ok: false, skipped: 'too-late' }; }
    return { ok: false, skipped: 'not-yet' };
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => { tick().catch(() => {}); }, 60 * 1000);
    timer.unref?.();
    log(`已武装 · 每天 ${at} · 补发窗口 ${Math.round(graceMs / 60000)}min`);
    // 启动 2 分钟后看一眼（当天还没沉淀过就补一次）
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
    snapshot: () => ({ ...state, enabled, at }),
  };
}

export default createMemoryConsolidation;
