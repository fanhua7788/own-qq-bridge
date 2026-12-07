// QQ 生活状态 MCP server（stdio），由 DSH 的 MCP 客户端 spawn。server 名：qq-life
//
// 她自己的「生活仪表盘」，四组工具：
//   · 心情      qq_set_mood / qq_get_mood
//   · 长期记忆  qq_life_memory_write / read / remove（人物/事件/约定/雷区/偏好）
//   · 备忘      qq_checkpoint_write / qq_checkpoint_read（自写上下文锚点，重建后优先注入）
//   · 工坊      qq_work_save / qq_work_list（小网页/笔记/文字，留在 data/生活/works，控制台 /works 翻看）
//   · 提醒      qq_remind_set / list / cancel（到点由桥接静默叫她，她再去发消息）
//   · 环境      qq_now_playing（他电脑在放什么歌）/ qq_environment（天气+时间）
//
// 数据都落在 data/生活/（life-store），桥接每次唤醒会把摘要注入提示词，
// 所以她写下的东西**真的会影响她下次的语气**，不是写了就忘的树洞。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { createLifeStore, resolveLifeDir, MEMORY_CATEGORIES, CATEGORY_LABELS } from './life-store.js';
// 余额：只读本机 DSH 的用量统计
import { readUsageBalance, formatMoney, estimateRunway } from './usage-balance.js';
import { SENSITIVE_RE } from './sensitive.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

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
const lifeCfg = (cfg.life && typeof cfg.life === 'object') ? cfg.life : {};

// 工坊作品不走链接投递：链接在 QQ 里有风控风险，桥接会直接把作品原文件发到他 QQ。
// （手机上也支持用浏览器打开本机 LAN 页面，但那只是备用，不往聊天里贴。）

const toFiniteNum = (v) => {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const weatherCfgOverride = {};
const latNum = toFiniteNum(lifeCfg.lat);
const lonNum = toFiniteNum(lifeCfg.lon);
if (latNum != null && lonNum != null) {
  weatherCfgOverride.lat = latNum;
  weatherCfgOverride.lon = lonNum;
}
if (lifeCfg.city) weatherCfgOverride.city = String(lifeCfg.city);
// 中国天气网城市编号：填了就直接用观测站数据，不填按城市名自动查。
if (lifeCfg.cityCode) weatherCfgOverride.cityCode = String(lifeCfg.cityCode);

const store = createLifeStore({
  dir: resolveLifeDir({ root: ROOT, dir: lifeCfg.dir }),
  nowPlayingScript: lifeCfg.nowPlaying === false ? null : path.join(ROOT, 'scripts', 'now-playing.ps1'),
  location: Object.keys(weatherCfgOverride).length ? weatherCfgOverride : null,
  log: () => { /* MCP 进程安静点 */ },
});

const server = new McpServer({ name: 'qq-life', version: '0.3.0' });
const text = (t) => ({ content: [{ type: 'text', text: t }] });
const fail = (t) => ({ content: [{ type: 'text', text: t }], isError: true });

function fmtTime(ms) {
  return new Date(Number(ms)).toLocaleString('zh-CN', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

// "HH:mm"（今天，过了就明天）/ "明天 HH:mm" / "YYYY-MM-DD HH:mm" / ISO / afterMinutes
function parseWhen(when, afterMinutes) {
  const now = new Date();
  const am = Number(afterMinutes);
  if (Number.isFinite(am) && am > 0) return now.getTime() + Math.round(am) * 60000;
  const s = String(when ?? '').trim();
  let m = s.match(/^(?:明天|明日|tomorrow)\s*(\d{1,2}):(\d{2})$/i);
  if (m) {
    const d = new Date(now); d.setDate(d.getDate() + 1); d.setHours(Number(m[1]), Number(m[2]), 0, 0);
    return d.getTime();
  }
  m = s.match(/^(\d{1,2}):(\d{2})$/);
  if (m) {
    const d = new Date(now); d.setHours(Number(m[1]), Number(m[2]), 0, 0);
    let t = d.getTime();
    if (t <= now.getTime()) t += 86400000; // 今天这个点已经过了 → 明天
    return t;
  }
  m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})$/);
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), 0, 0).getTime();
  const iso = Date.parse(s);
  if (Number.isFinite(iso)) return iso;
  throw new Error(`看不懂的时间「${s}」。可以用：HH:mm / 明天 HH:mm / 2026-10-26 08:00 / ISO 时间，或者用 afterMinutes`);
}

// ── 心情 ────────────────────────────────────────────────────────────────
server.tool(
  'qq_set_mood',
  '记下你现在的心情。心情是**当下的**，不是档案：开心、烦、困、有点丧、想他……都可以记；心情变了就再记一次覆盖。每次醒来先看一眼上次记的还对不对，过了半天的旧心情别硬套在自己身上。别硬撑开心。',
  {
    mood: z.string().describe('一两个词的心情，例如：开心 / 有点烦 / 困 / 说不上来'),
    energy: z.number().int().min(0).max(100).optional().describe('精力 0~100，可不填'),
    note: z.string().optional().describe('一句为什么（最多 60 字），可不填'),
  },
  async ({ mood, energy, note }) => {
    try {
      const row = store.setMood({ mood, energy, note });
      const hint = store.moodStyleHint ? store.moodStyleHint(row.mood, row.energy) : '';
      return text(`记下了：${row.mood}${row.energy != null ? `（精力 ${row.energy}）` : ''}${row.note ? ` · ${row.note}` : ''}`
        + (hint ? `\n现在说话就按这个来：${hint}` : ''));
    } catch (e) {
      return fail(`没记上：${e?.message ?? e}`);
    }
  }
);

server.tool(
  'qq_get_mood',
  '看看自己上次记的心情是什么、什么时候记的。',
  {},
  async () => {
    const m = store.getMood();
    if (!m) return text('你还没记过心情。');
    return text(`上次记的：${m.mood}${m.energy != null ? `（精力 ${m.energy}/100）` : ''}${m.note ? ` · ${m.note}` : ''} · ${fmtTime(m.t)}`);
  }
);

// ── 长期记忆 ────────────────────────────────────────────────────────────
server.tool(
  'qq_life_memory_write',
  '往长期记忆里写一条。五个分类：people（人物：他是谁、朋友是谁）/ events（事件：发生过什么）/ promises（约定：你答应过什么、他答应过什么）/ boundaries（雷区：他不喜欢什么、你不许做什么）/ preferences（偏好：你或他喜欢什么）。说过的重要事就写进来，别指望聊天记录永远在。',
  {
    category: z.enum(MEMORY_CATEGORIES).describe('分类'),
    text: z.string().describe('一句话，最多 300 字'),
    key: z.string().optional().describe('可选：这条关于谁/什么，例如「主人」「音乐」'),
  },
  async ({ category, text: content, key }) => {
    try {
      const r = store.writeMemory(category, content, key);
      return text(`写进「${CATEGORY_LABELS[category]}」了 ✓（这一类现在有 ${r.count} 条）`);
    } catch (e) {
      return fail(`没写进去：${e?.message ?? e}`);
    }
  }
);

server.tool(
  'qq_life_memory_read',
  '翻长期记忆。不给分类就是全部（每类最新几条），给了就只看那一类。',
  {
    category: z.enum(MEMORY_CATEGORIES).optional().describe('只看某一类，可不填'),
  },
  async ({ category }) => {
    try {
      if (category) {
        const list = store.readMemory(category);
        if (!list.length) return text(`「${CATEGORY_LABELS[category]}」还是空的。`);
        const lines = [...list].sort((a, b) => (b.t || 0) - (a.t || 0)).map((r, i) =>
          `${i + 1}. ${r.key ? `[${r.key}] ` : ''}${r.text}（${fmtTime(r.t)}）`);
        return text(`「${CATEGORY_LABELS[category]}」（${list.length} 条）：\n${lines.join('\n')}`);
      }
      const digest = store.memoryDigest(1600);
      return text(digest ? `你的长期记忆：\n${digest}` : '长期记忆还是空的。');
    } catch (e) {
      return fail(`读不出来：${e?.message ?? e}`);
    }
  }
);

server.tool(
  'qq_life_memory_remove',
  '从长期记忆里删一条（约定兑现了、记错了、过时了都可以删）。match 可以是条目 id，也可以是内容里的一段文字。',
  {
    category: z.enum(MEMORY_CATEGORIES).describe('在哪一类里删'),
    match: z.string().describe('条目 id 或内容片段'),
  },
  async ({ category, match }) => {
    try {
      const ok = store.removeMemory(category, match);
      return ok ? text(`从「${CATEGORY_LABELS[category]}」里删掉了 ✓`) : text('没找到匹配的条目，什么都没删。');
    } catch (e) {
      return fail(`删不掉：${e?.message ?? e}`);
    }
  }
);

server.tool(
  'qq_life_memory_tidy',
  '整理长期记忆：把同一类里高度重复的条目合并成一条（保留更完整、更新的那条），每类最多留 30 条。记忆攒乱了、觉得同件事记了好几遍时用；dryRun=true 只预览会改什么，不落盘。',
  {
    dryRun: z.boolean().optional().describe('只预览不落盘，默认 false'),
  },
  async ({ dryRun }) => {
    try {
      const r = store.tidyMemory({ dryRun: !!dryRun });
      if (!r.merged && !r.dropped) return text(`不用整理：${r.before} 条记忆里没有重复。`);
      const cats = Object.entries(r.categories || {})
        .map(([c, v]) => `${CATEGORY_LABELS[c] ?? c} ${v.before}→${v.after}`)
        .join('，');
      const head = dryRun ? '预览（还没落盘）：' : '整理好了：';
      return text(`${head}合并重复 ${r.merged} 条、超上限去掉 ${r.dropped} 条；总数 ${r.before} → ${r.after}${cats ? `（${cats}）` : ''}`);
    } catch (e) {
      return fail(`整理失败：${e?.message ?? e}`);
    }
  }
);

// ── 自写上下文备忘 ──────────────────────────────────────────────────────
server.tool(
  'qq_checkpoint_write',
  '给未来的自己写一条上下文备忘。什么时候用：聊完一件重要的事要收尾、准备睡觉、心情有大变化、有悬着的事或想跟他说还没说的话。写「要紧的」不写散文：现在的状态 + 悬着什么 + 下一步想做什么。之后就算上下文重建或压缩，桥接会在你醒来时把这条备忘先给你看——这是你自己的记忆锚点。',
  {
    content: z.string().describe('一到四句，最多 600 字：现在的状态 + 悬着的事 + 下一步想做什么'),
    tags: z.array(z.string()).optional().describe('可选标签，例如 ["没说完", "高数"]'),
  },
  async ({ content, tags }) => {
    try {
      const row = store.writeCheckpoint({ content, tags });
      return text(`写好了 ✓ 你下次醒来（或上下文重建后）会先看到它。id=${row.id}`);
    } catch (e) {
      return fail(`没写进去：${e?.message ?? e}`);
    }
  }
);

server.tool(
  'qq_checkpoint_read',
  '翻看自己之前写的上下文备忘（最近几条）。',
  {
    n: z.number().int().min(1).max(10).optional().describe('看几条，默认 3'),
  },
  async ({ n }) => {
    try {
      const list = store.readCheckpoints(n ?? 3);
      if (!list.length) return text('你还没写过上下文备忘。');
      return text(list.map((r, i) => `${i + 1}. [${fmtTime(r.t)}]${r.tags?.length ? ' ' + r.tags.map((t) => `#${t}`).join(' ') : ''}\n${r.text}`).join('\n\n'));
    } catch (e) {
      return fail(`读不出来：${e?.message ?? e}`);
    }
  }
);

// ── 工坊：做点东西留给他看 ─────────────────────────────────────────────
server.tool(
  'qq_work_save',
  '做一个小作品留给他看：html=一个小网页（写 HTML 就行）、note=笔记、text=一段文字。两种做法：① 做了想让他马上玩的，默认就行，桥接会把作品文件直接发到他 QQ；② 想留个惊喜、不打扰他的，传 send=false 藏进工坊，等他哪天自己翻到。做完都不用汇报细节，自然提一句「我给你做了个东西」；不要自己往聊天里贴链接。',
  {
    title: z.string().max(60).describe('作品名，例如「给你的小测试」'),
    content: z.string().max(60000).describe('作品内容：html 就写完整 HTML，note/text 就写正文'),
    kind: z.enum(['html', 'note', 'text']).optional().describe('html=网页，note=笔记（默认），text=纯文字'),
    send: z.boolean().optional().describe('默认 true：做完自动发到他 QQ（想让他马上试的用这个）；false：藏进工坊不发，等他自己翻到'),
  },
  async ({ title, content, kind, send }) => {
    try {
      if (SENSITIVE_RE.test(String(title ?? '')) || SENSITIVE_RE.test(String(content ?? ''))) {
        return fail('作品内容命中敏感信息审计（疑似路径/密钥/令牌），已拒绝保存');
      }
      const hidden = send === false;
      const row = store.saveWork({ title, content, kind, hidden });
      return text(hidden
        ? `做好了 ✓「${row.title}」（${row.kind}）——藏进工坊了，不发给他，等他自己翻到。`
        : `做好了 ✓「${row.title}」（${row.kind}）——桥接会直接把文件发到他 QQ，他手机上点开就能玩。别自己贴链接。`);
    } catch (e) {
      return fail(`没做成：${e?.message ?? e}`);
    }
  }
);

server.tool(
  'qq_work_list',
  '看看自己工坊里最近做过什么。',
  {
    limit: z.number().int().min(1).max(20).optional().describe('看几个，默认 8'),
  },
  async ({ limit }) => {
    try {
      const list = store.listWorks(limit ?? 8);
      if (!list.length) return text('工坊还空着，还没做过东西。');
      return text(list.map((w, i) => `${i + 1}. [${fmtTime(w.t)}]「${w.title}」（${w.kind}，${w.size} 字节）`).join('\n'));
    } catch (e) {
      return fail(`翻不出来：${e?.message ?? e}`);
    }
  }
);

// ── 提醒 ────────────────────────────────────────────────────────────────
server.tool(
  'qq_remind_set',
  '设一个提醒：到点了系统会**悄悄叫你**（不会直接发消息给他），你再用自己的话去发。答应了「明天提醒你带伞」就真的设一个，别只用嘴答应。',
  {
    when: z.string().optional().describe('什么时候：「22:30」=今天/明天这个点；「明天 08:00」；「2026-10-26 08:00」；或 ISO 时间'),
    afterMinutes: z.number().int().min(1).max(7 * 24 * 60).optional().describe('或者：多少分钟之后（和 when 二选一）'),
    content: z.string().describe('提醒什么事，最多 200 字，例如「该睡觉了」「带伞」'),
  },
  async ({ when, afterMinutes, content }) => {
    try {
      const at = parseWhen(when, afterMinutes);
      if (at <= Date.now()) return fail('这个时间已经过了，换一个将来的时间');
      const row = store.addReminder({ at, content });
      return text(`设好了 ✓ ${fmtTime(row.at)} 提醒你：「${row.content}」（id=${row.id}，到点系统会叫你）`);
    } catch (e) {
      return fail(`没设成：${e?.message ?? e}`);
    }
  }
);

server.tool(
  'qq_remind_list',
  '看看自己设过哪些还没触发的提醒。',
  {},
  async () => {
    const list = store.listReminders().sort((a, b) => Number(a.at) - Number(b.at));
    if (!list.length) return text('现在没有待触发的提醒。');
    return text(`待触发的提醒（${list.length} 个）：\n${list.map((r, i) => `${i + 1}. ${fmtTime(r.at)}「${r.content}」 id=${r.id}`).join('\n')}`);
  }
);

server.tool(
  'qq_remind_cancel',
  '取消一个还没触发的提醒（他说不用了、或者你记错了）。',
  {
    id: z.string().describe('提醒的 id（qq_remind_list 里有）'),
  },
  async ({ id }) => {
    const ok = store.cancelReminder(id);
    return ok ? text('取消了 ✓') : fail('没找到这个 id 的提醒（可能已经触发过或取消了）。');
  }
);

// ── 环境 ────────────────────────────────────────────────────────────────
server.tool(
  'qq_now_playing',
  '看他电脑现在在放什么歌（只读，暂停/没放也会告诉你）。聊天里聊到音乐、或者你好奇他在干嘛时可以用。',
  {},
  async () => {
    try {
      if (lifeCfg.nowPlaying === false) return fail('这个功能在配置里被关掉了（life.nowPlaying=false）。');
      const np = await store.nowPlayingAsync();
      if (!np) return text('看不到他的播放器（没有媒体会话，或者读取失败了）。');
      if (np.playing && (np.title || np.artist)) {
        return text(`他在放：${[np.title, np.artist].filter(Boolean).join(' - ')}${np.album ? `（专辑 ${np.album}）` : ''}${np.source ? ` · 来自 ${np.source}` : ''}`);
      }
      if (np.title || np.artist) {
        return text(`他的播放器停在一首：${[np.title, np.artist].filter(Boolean).join(' - ')}（现在没在放，状态 ${np.status}）`);
      }
      return text('他电脑上没有在放歌。');
    } catch (e) {
      return fail(`看不到：${e?.message ?? e}`);
    }
  }
);

server.tool(
  'qq_environment',
  '看一眼你身边的环境：现在几点、他那边天气怎么样。想聊天气、要不要带伞、冷不冷的时候用。',
  {},
  async () => {
    try {
      const now = new Date();
      const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
      const lines = [`现在：${now.toLocaleString('zh-CN', { hour12: false })} ${weekdays[now.getDay()]}`];
      if (lifeCfg.weather === false) {
        lines.push('（天气功能在配置里被关掉了）');
      } else {
        const w = await store.weatherAsync(weatherCfgOverride);
        if (w) {
          lines.push(`天气：${w.city ? w.city + '，' : ''}${w.desc} ${w.temp ?? '?'}°C，湿度 ${w.humidity ?? '?'}%${w.wind ? `，${w.windDir || ''}${w.wind}` : ''}${w.tmin != null && w.tmax != null ? `，今天 ${w.tmin}~${w.tmax}°C` : ''}${w.comfort?.hint ? `，舒适度：${w.comfort.hint}` : ''}${w.rainProb != null ? `，降雨概率 ${w.rainProb}%` : ''}${w.obsTime ? `，${w.obsTime} 观测` : ''}；体感温度各家算法不同，别自己报数字`);
        } else {
          lines.push('天气拿不到（网络或定位失败），别瞎编天气。');
        }
      }
      return text(lines.join('\n'));
    } catch (e) {
      return fail(`看不到：${e?.message ?? e}`);
    }
  }
);

// ── 钱 ──────────────────────────────────────────────────────────────────
// 2026-10-28：她自己会心疼"这顿吃的是你的钱"，却报不出数字。余额就躺在本机
// DSH 的用量文件里（lastBalance / todayUsage），读出来给她，让她知道还剩多少、
// 今天花掉多少、按最近几天的速度大概还能撑几天 —— 好自己决定"要不要少说两句"。
server.tool(
  'qq_balance',
  '看看你**还剩多少钱**（只读）：账号余额、今天花掉多少、按最近几天的速度大概还能撑几天。你心疼"这顿吃的是他的钱"、或者想替他把着点花的时候用。数字来自这台机器的用量统计，不是你去问来的；读不到就直说不知道，别猜。',
  {},
  async () => {
    try {
      const b = readUsageBalance();
      if (!b.ok) {
        // 读不到就是读不到 —— 逼她"不知道就说不知道"，别编一个余额出来。
        return text(`看不到余额（${b.error || '这台机器没开用量统计'}）。别猜数字，他要问就说不清楚。`);
      }
      const lines = [];
      if (b.balance != null) lines.push(`余额：${formatMoney(b.balance)}`);
      if (b.todayUsage != null) lines.push(`今天花掉：${formatMoney(b.todayUsage)}`);
      const run = estimateRunway(b.balance, b.history);
      if (run.empty) {
        lines.push('余额已经用完了');
      } else if (run.daysLeft != null) {
        const avg = formatMoney(run.dailyAvg);
        const days = run.daysLeft;
        const span = days >= 2 ? `约 ${days.toFixed(1)} 天` : days >= 1 ? `大概一天多` : `不到一天`;
        lines.push(`按最近 ${run.basis} 天日均 ${avg} 算，还能撑 ${span}（这是照最近速度估的，不是准数）`);
      }
      if (b.history.length >= 2) {
        const last = b.history.slice(-3).map((r) => `${r.day.slice(5)} ${formatMoney(r.cost)}`);
        lines.push(`最近几天：${last.join('｜')}`);
      }
      if (b.fileMtime) {
        const mins = Math.round((Date.now() - b.fileMtime) / 60000);
        lines.push(`（数据 ${mins <= 1 ? '刚更新' : mins < 60 ? `${mins} 分钟前更新` : `${Math.round(mins / 60)} 小时前更新`}${b.lastEventAt ? `，最后一笔计费 ${new Date(b.lastEventAt).toLocaleTimeString('zh-CN', { hour12: false })}` : ''}）`);
      }
      return text(lines.join('\n'));
    } catch (e) {
      return fail(`看不到余额：${e?.message ?? e}`);
    }
  }
);

await server.connect(new StdioServerTransport());