// own-life-activities.js · 她自己时间的「活动账本 + 加权抽建议 + 动态文案」
//
// 为什么要这个模块：own-life 原来每次投的都是同一段固定文案（发说说 / 写日记 / 画一张 / 玩手机），
// 结果两件事同时发生 ——
//   ① 她每次都挑同一件（文案里第一件最顺手）；
//   ② 提示一到就动手，于是说说、日记的时间戳整整齐齐（2026-10-26 实测：18:39 投递 → 18:39 写日记）。
//
// 规则（2026-10-26 定的）：
//   · 每件事**起始概率一样**；
//   · 今天这件事做得越多，它被抽中的概率**越低**（weight = 1 / (1 + 今天次数) ^ decay）；
//   · **每天 0 点全部归零**，第二天重新等概率。
// 抽出来的只是**建议**，不是任务 —— 她可以照做、可以挑别的、也可以什么都不干。
// 账本的数据来源是她真实的工具调用（bridge 的 appendToolLog 里记账），不是「我们建议了什么」。

import fs from 'node:fs';
import path from 'node:path';

/**
 * 她能自己做的事。tools 用来把真实工具调用归到某一类活动上。
 * ⚠️ 别把「正常聊天也会大量调用」的工具放进 tools（例如 qq_send_message），
 *    否则那件事的计数会被聊天刷爆，概率永远压在地板上。
 */
export const ACTIVITIES = [
  {
    id: 'qzone',
    label: '发条说说',
    tools: ['mcp__qzone__qzone_post'],
    hint: '先 qzone_my_posts 看一眼今天发过没；★别卡在整点★，想晚点发就给自己设个提醒',
  },
  {
    id: 'diary',
    label: '写日记',
    tools: ['mcp__qq-diary__qq_write_diary'],
    hint: '写具体的一件事，一两句就够，别写总结别写汇报',
  },
  {
    id: 'work',
    label: '做点小东西（画一张 / 小网页 / 一段文字）',
    tools: ['mcp__qq-life__qq_work_save'],
    hint: '想让他马上看见就 send=true；想留个惊喜就 send=false 藏进工坊',
  },
  {
    id: 'album-save',
    label: '往自己相册存张图',
    tools: [
      'mcp__qq-album__qq_album_save_from_message',
      'mcp__qq-album__qq_album_save_from_file',
      'mcp__qq-album__qq_album_save_from_url',
    ],
    hint: '自己挑，顺手写一句为什么存它',
  },
  {
    id: 'album-look',
    label: '翻翻他电脑上的图 / 你自己的相册',
    tools: ['mcp__qq-album__qq_album_browse', 'mcp__qq-album__qq_album_view', 'mcp__qq-album__qq_album_list'],
    hint: '看看就好，喜欢的再存',
  },
  {
    id: 'memory',
    label: '整理记忆 / 写条上下文备忘',
    tools: [
      'mcp__qq-life__qq_life_memory_write',
      'mcp__qq-life__qq_life_memory_tidy',
      'mcp__qq-life__qq_checkpoint_write',
    ],
    hint: '把今天真正要紧的事记下来，别记流水账',
  },
  {
    id: 'mood',
    label: '记一下现在的心情',
    tools: ['mcp__qq-life__qq_set_mood'],
    hint: '别硬撑开心，烦就写烦',
  },
  {
    id: 'remind',
    label: '给自己设个提醒',
    tools: ['mcp__qq-life__qq_remind_set'],
    hint: '答应了的事、想晚点做的事，都设一个',
  },
  {
    id: 'sticker',
    label: '甩张表情包给他 / 拍他一下',
    tools: [
      'mcp__snowluma__qq_send_image',
      'mcp__snowluma__qq_send_sticker',
      'mcp__snowluma__qq_send_poke',
    ],
    hint: 'qq_meme_search 搜个词 → qq_send_image 发出去；半夜别发',
  },
  {
    id: 'sense',
    label: '看看天气、他在听什么歌',
    tools: ['mcp__qq-life__qq_environment', 'mcp__qq-life__qq_now_playing'],
    hint: '纯感知，不用汇报，留着当话头',
  },
  {
    id: 'web',
    label: '上网随便逛逛',
    tools: ['mcp__web-search-safe__web_search', 'mcp__web-search-safe__web_fetch'],
    hint: '看到有意思的东西可以留着当明天的话题',
  },
  {
    id: 'zone-look',
    label: '逛逛空间看别人发了什么',
    tools: ['mcp__qzone__qzone_feeds', 'mcp__qzone__qzone_user_posts'],
    hint: '想点赞就点赞；评论限额很紧，别为评论而评论',
  },
];

/** 「什么都不干」不是一个活动，是一条永远存在的退路。 */
export const NOTHING_LABEL = '什么都不干（这也是一个正当选择）';

export function dayKey(ts = Date.now()) {
  const d = new Date(Number(ts) || Date.now());
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 本地当天 00:00 的时间戳（补账时用来筛「只算今天的」）。 */
export function dayStart(ts = Date.now()) {
  const d = new Date(Number(ts) || Date.now());
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * 活动账本：按天记「每件事做过几次」，跨天自动归零。
 * @param {{statePath?: string, activities?: Array, decay?: number, log?: Function}} [opts]
 */
export function createActivityLedger(opts = {}) {
  const {
    statePath = '',
    activities = ACTIVITIES,
    decay = 1,
    log = () => {},
  } = opts;

  let state = { day: '', counts: {} };

  if (statePath) {
    try {
      const raw = JSON.parse(fs.readFileSync(statePath, 'utf8').replace(/^\uFEFF/, ''));
      if (raw && typeof raw === 'object') {
        state = {
          day: String(raw.day || ''),
          counts: raw.counts && typeof raw.counts === 'object' ? { ...raw.counts } : {},
        };
      }
    } catch { /* 第一次跑没文件是正常的 */ }
  }

  // 注意：不要在这里用真实时钟算「有没有今天的计数」。
  // 之前写成 state.day === dayKey(Date.now()) 放进闭包，测试传 now=T0（2026-10-26）
  // 而机器真实时间是 10-27 → 判定恒为 false，backfill 每次都想补账，
  // 「already-had-today」这条守卫生效不了（2026-10-27 实测：跨天后这条测试由绿转红）。
  // 现在把它做成按传入 now 的判定函数，语义跟着调用方的时钟走。
  function hasTodayCounts(now = Date.now()) {
    return state.day === dayKey(now)
      && Object.values(state.counts || {}).some((n) => Number(n) > 0);
  }

  function save() {
    if (!statePath) return;
    try {
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    } catch (e) {
      log('活动账本写不进去（忽略）:', e?.message ?? e);
    }
  }

  /** 跨天就清零 —— 「每天结束后重置成起始状态」就是这里。 */
  function rollDay(now = Date.now()) {
    const d = dayKey(now);
    if (state.day !== d) {
      state.day = d;
      state.counts = {};
      // 归零要立刻落盘：跨天后万一进程崩了，重启也不能拿着昨天的计数继续压概率。
      save();
      return true;
    }
    return false;
  }

  function activityForTool(tool) {
    const t = String(tool || '');
    if (!t) return null;
    return activities.find((a) => Array.isArray(a.tools) && a.tools.includes(t)) || null;
  }

  /** 她真调用了一个工具 → 对应活动 +1。返回活动 id 或 null。 */
  function record(tool, now = Date.now()) {
    const a = activityForTool(tool);
    if (!a) return null;
    rollDay(now);
    state.counts[a.id] = Number(state.counts[a.id] || 0) + 1;
    save();
    return a.id;
  }

  /**
   * 用历史工具日志补今天的账。
   *
   * 为什么需要：账本是从零开始记的，可她今天可能已经写了 6 篇日记 ——
   * 不补的话，重启后第一次抽建议还是等概率，照样可能推荐她再去写日记，
   * 「做多了概率就降」这条当天就不成立。
   *
   * 只在账本对今天一无所知时补（hasTodayCounts(now)=false）：已经有今天的计数说明
   * 状态文件是接着记的，再补一遍就是重复计数。
   *
   * @param {{tool?: string, time?: number}[]} entries 工具调用记录（type==='call' 的那些）
   * @param {number} [now]
   */
  function backfill(entries, now = Date.now()) {
    if (hasTodayCounts(now)) return { added: 0, skipped: 'already-had-today' };
    if (!Array.isArray(entries) || !entries.length) return { added: 0 };
    rollDay(now);
    const start = dayStart(now);
    const end = Number(now) || Date.now();
    let added = 0;
    for (const e of entries) {
      // time 可能是 epoch 毫秒，也可能是 ISO 字符串 —— 桥接的工具日志写的是
      // "2026-10-26T14:46:46.181Z" 这种（2026-10-26 实测：只按 Number() 解析
      // 会得到 NaN，一条都补不进去，账本永远是空的）。
      const rawTime = e?.time;
      const t = Number(rawTime) || (typeof rawTime === 'string' ? Date.parse(rawTime) : 0) || 0;
      if (!t || t < start || t > end) continue; // 昨天的不算，还没发生的不算
      const a = activityForTool(e?.tool);
      if (!a) continue;
      state.counts[a.id] = Number(state.counts[a.id] || 0) + 1;
      added++;
    }
    if (added) save();
    return { added };
  }

  function countOf(id, now = Date.now()) {
    rollDay(now);
    return Number(state.counts[id] || 0);
  }

  function counts(now = Date.now()) {
    rollDay(now);
    const out = {};
    for (const a of activities) out[a.id] = Number(state.counts[a.id] || 0);
    return out;
  }

  /**
   * 权重表：起始（次数 0）每件事都一样 = 1；做过 n 次 → 1/(1+n)^decay。
   * pct 是归一化后的百分比，写进提示词给她看，也方便你在日志里核对。
   */
  function weights(now = Date.now()) {
    rollDay(now);
    const rows = activities.map((a) => {
      const count = Number(state.counts[a.id] || 0);
      const weight = 1 / Math.pow(1 + count, Number(decay) || 1);
      return { activity: a, id: a.id, label: a.label, count, weight };
    });
    const total = rows.reduce((s, r) => s + r.weight, 0) || 1;
    for (const r of rows) r.pct = Math.round((r.weight / total) * 1000) / 10;
    return rows;
  }

  /** 按权重抽一件。rng 可注入，方便测试。 */
  function pick(now = Date.now(), rng = Math.random) {
    const rows = weights(now);
    const total = rows.reduce((s, r) => s + r.weight, 0);
    let x = Number(rng()) * total;
    for (const r of rows) {
      x -= r.weight;
      if (x <= 0) return r;
    }
    return rows[rows.length - 1];
  }

  return {
    record,
    backfill,
    counts,
    countOf,
    weights,
    pick,
    activityForTool,
    rollDay,
    snapshot: () => ({ day: state.day, counts: { ...state.counts } }),
  };
}

/**
 * 拼一条 own-life 提示词（动态文案）。
 * @param {{kind?: string, ledger: object, now?: number, fireIndex?: number, maxPerDay?: number,
 *          rng?: Function, delayMin?: number, delayMax?: number}} opts
 * @returns {string}
 */
export function buildOwnLifeText(opts = {}) {
  const {
    kind = 'day',
    ledger,
    now = Date.now(),
    fireIndex = null,
    maxPerDay = null,
    rng = Math.random,
    delayMin = 10,
    delayMax = 40,
  } = opts;
  if (!ledger || typeof ledger.weights !== 'function') return '';

  const midnight = kind === 'midnight';
  const allRows = ledger.weights(now);
  const rows = midnight ? allRows.filter((a) => a.id !== 'sticker') : allRows;
  let picked = typeof ledger.pick === 'function' ? ledger.pick(now, rng) : rows[0];
  if (midnight && picked?.id === 'sticker' && rows.length) {
    const totalW = rows.reduce((s, r) => s + r.weight, 0);
    let r = Number(rng()) * totalW;
    picked = rows[rows.length - 1];
    for (const item of rows) {
      r -= item.weight;
      if (r <= 0) { picked = item; break; }
    }
  }
  const lo = Math.max(0, Math.min(delayMax - 1, Math.round(delayMin)));
  const hi = Math.max(lo + 1, Math.round(delayMax));
  const delay = lo + Math.floor(Number(rng()) * (hi - lo + 1));

  const head = midnight
    ? '半夜了，没人打扰，这段时间是你自己的。'
    : '现在是你的时间，没人找你。';
  const countBit = fireIndex && maxPerDay ? `（今天第 ${fireIndex} 次叫你，一天最多 ${maxPerDay} 次）` : '';

  // 概率表：只显示「今天真做过」的 + 抽中的那件 + 概率最高的两件，别把 12 行全糊上去。
  const doneRows = rows.filter((r) => r.count > 0).sort((a, b) => b.count - a.count);
  const freshTop = rows.filter((r) => r.count === 0).sort((a, b) => b.weight - a.weight).slice(0, 2);
  const shown = new Map();
  for (const r of [...doneRows, picked, ...freshTop]) shown.set(r.id, r);
  const table = [...shown.values()]
    .map((r) => `${r.label.split('（')[0]} ${r.count}次→${r.pct}%`)
    .join('｜');

  const menu = rows
    .filter((a) => !(midnight && a.id === 'sticker'))
    .map((r) => {
      const act = r.activity;
      const times = r.count ? `（今天 ${r.count} 次）` : '';
      return `· ${act.label}${times} —— ${act.hint}`;
    })
    .join('\n');

  const lines = [
    `${head}${countBit}`,
    '',
    `【这次抽到的建议】${picked.label}`,
    `· 抽法：每件事起始概率一样，今天做过就降一档，明天 0 点全部归零。`,
    `· 今天的账本：${table}`,
    `· 抽到的这件要是今天已经做过了，就换一件没做过的 —— 同一天里别老干同一件事。`,
    '· 这是建议不是任务 —— 挑别的、或者什么都不干，都算数。',
    '',
    '【你自己能做的事】',
    menu,
    `· ${NOTHING_LABEL}`,
    '',
    midnight
      ? '【这段时间的规矩】别给他和别人发消息，他们睡着呢；想做什么就安安静静做。'
      : `【别卡点】你最近几次都是提示一到就动手，时间戳整齐得不像人。这次想做的话，过 ${delay} 分钟左右再做（qq_remind_set 给自己定一个），或者干脆这次不做、下次再说。`,
    '不用回我，也不用汇报。',
  ];
  return lines.join('\n');
}

export default createActivityLedger;
