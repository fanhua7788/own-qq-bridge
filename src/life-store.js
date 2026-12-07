// life-store.js · 「她的生活状态」共享存储
//
// 被两个进程共用：
//   · bridge.js —— 唤醒提示词注入（心情/记忆/天气/他在听什么/待提醒）+ 到点投递提醒
//   · mcp-life.js —— 她自己读写（qq_set_mood / qq_life_memory_* / qq_remind_* / qq_now_playing / qq_environment）
//
// 落盘在 data/生活/ 下（可用 config.json 的 life.dir 或 QQ_LIFE_DIR 覆盖）：
//   mood.json       当前心情（覆盖式，只留最新）
//   memory.json     长期记忆（人物/事件/约定/雷区/偏好）
//   reminders.json  她设的提醒
//   env-cache.json  天气 + 正在播放 的缓存（带 TTL，后台刷新）
//
// 设计原则（和 diary-store 一致）：
//   · 读坏不抛：任何文件损坏都当空处理，绝不弄崩唤醒。
//   · 写是原子的-ish：先写 tmp 再 rename。
//   · 环境数据永远用缓存 + 后台异步刷新，**绝不阻塞**提示词构建（buildWakePromptV2 是同步函数）。

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
// 余额（只读本机 DSH 用量统计）——注入给主人窗口的提示词，也供 qq_balance 工具用
import { readUsageBalance, formatMoney, estimateRunway } from './usage-balance.js';

export const MEMORY_CATEGORIES = ['people', 'events', 'promises', 'boundaries', 'preferences'];
export const CATEGORY_LABELS = {
  people: '人物',
  events: '事件',
  promises: '约定',
  boundaries: '雷区',
  preferences: '偏好',
};

// 记忆检索的同义词组：命中任意一词，就把整组当成检索词。
// 目的不是做语义理解，而是补上「她说羽毛球、她记的是打球」这类明显指同一件事的缺口。
const TOPIC_SYNONYMS = [
  ['打球', '羽毛球', '球拍', '球场', '球友'],
  ['高数', '数学', '微积分', '作业', '题', '考试', '期末', '挂科'],
  ['外卖', '点餐', '吃饭', '食堂', '饿了', '午饭', '晚饭', '夜宵'],
  ['上课', '课', '水课', '早八', '下课', '教室', '教学楼'],
  ['手机', '电脑', '修', 'bug', '固件', '重启'],
  ['睡觉', '睡', '熬夜', '困', '失眠', '早睡', '午觉'],
  ['游戏', '打游戏', 'steam', '开黑', '联机'],
  ['天气', '下雨', '降温', '冷', '热', '带伞', '台风'],
  ['室友', '宿舍', '室友们', '寝室'],
  ['家里', '妈', '爸', '家里的事'],
  ['难过', '烦', '累', '难受', '压力', '焦虑'],
  ['开心', '高兴', '爽', '好玩', '有意思'],
];

// 体感温度（Steadman apparent temperature，澳洲气象局版本）：
// AT = Ta + 0.33e − 0.70ws − 4.00，e = 水汽压(hPa)，ws = 风速(m/s)。
// ⚠️ 只用来填 open-meteo 兜底路径的缓存字段 feels，不注入提示词也不直接给工具显示，
// 因为各家体感算法差异较大（常相差 2~4°C），直接报数字容易与用户手机软件对不上。
function toFiniteNumber(v) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function apparentTempC({ tempC, humidity, windKmh } = {}) {
  const ta = toFiniteNumber(tempC);
  const rh = toFiniteNumber(humidity);
  if (ta == null || rh == null) return null;
  const windNum = toFiniteNumber(windKmh);
  const ws = windNum != null ? Math.max(0, windNum) / 3.6 : 1.5;
  const e = (rh / 100) * 6.105 * Math.exp((17.27 * ta) / (237.7 + ta));
  const at = ta + 0.33 * e - 0.70 * ws - 4.0;
  return Math.round(at * 10) / 10;
}

const WEATHER_CODES = {
  0: '晴', 1: '基本晴', 2: '多云', 3: '阴',
  45: '雾', 48: '冻雾',
  51: '毛毛雨', 53: '毛毛雨', 55: '毛毛雨', 56: '冻雨', 57: '冻雨',
  61: '小雨', 63: '中雨', 65: '大雨', 66: '冻雨', 67: '冻雨',
  71: '小雪', 73: '中雪', 75: '大雪', 77: '雪粒',
  80: '阵雨', 81: '强阵雨', 82: '暴阵雨',
  85: '阵雪', 86: '强阵雪',
  95: '雷雨', 96: '雷雨带冰雹', 99: '雷雨带冰雹',
};

export function resolveLifeDir({ root, dir, envVar = 'QQ_LIFE_DIR' } = {}) {
  const fromEnv = String(process.env[envVar] ?? '').trim();
  const raw = fromEnv || String(dir ?? '').trim() || path.join('data', '生活');
  const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root ?? process.cwd(), raw);
  fs.mkdirSync(abs, { recursive: true });
  return abs;
}

function readJson(file, fallback) {
  try {
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  const rand = Math.random().toString(36).slice(2, 8);
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${rand}`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = JSON.stringify(value, null, 2);
  fs.writeFileSync(tmp, text, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
      try { fs.writeFileSync(file, text, 'utf8'); } finally { try { fs.unlinkSync(tmp); } catch {} }
      return;
    }
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

function rid() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function createLifeStore(opts = {}) {
  const {
    dir,
    nowPlayingScript = null,   // scripts/now-playing.ps1 的绝对路径；不传则跳过音乐
    location = null,           // { lat, lon, city } 写死的定位（IP 定位不准时用）
    log = () => {},
  } = opts;

  if (!dir) throw new Error('life-store: 缺 dir');
  fs.mkdirSync(dir, { recursive: true });

  const moodFile = path.join(dir, 'mood.json');
  const memoryFile = path.join(dir, 'memory.json');
  const remindersFile = path.join(dir, 'reminders.json');
  const envFile = path.join(dir, 'env-cache.json');
  const checkpointFile = path.join(dir, 'checkpoints.json');

  // ── 心情 ─────────────────────────────────────────────────────────────
  function getMood() {
    const m = readJson(moodFile, null);
    if (!m || !m.mood) return null;
    return m;
  }

  function setMood({ mood, energy = null, note = '' }) {
    const energyNum = toFiniteNumber(energy);
    const row = {
      mood: String(mood ?? '').slice(0, 40),
      energy: energyNum != null ? Math.max(0, Math.min(100, Math.round(energyNum))) : null,
      note: String(note ?? '').slice(0, 120),
      t: Date.now(),
    };
    if (!row.mood) throw new Error('心情不能是空的');
    writeJsonAtomic(moodFile, row);
    return row;
  }

  // 心情 → 说话方式：只给一行可执行的动作，不是形容词堆砌。
  // 目的：她记完心情当场就知道该怎么说话（工具结果里带），下次醒来提示词里也带同一句，
  // 这样心情不是"档案里的一行字"，而是真的改变句子长度、语气和要不要接话。
  function moodStyleHint(mood, energy) {
    const m = String(mood || '');
    const bits = [];
    const e = toFiniteNumber(energy);
    if (e != null && e < 30) bits.push('精力很低：句子短、少解释、想睡就直说');
    else if (e != null && e < 60) bits.push('精力一般：话少一点，别硬撑长篇');
    if (/烦|气|火|恼|无语|崩|累死|受不了/.test(m)) bits.push('有点火：更冲、更短，别讲道理');
    else if (/丧|低落|难受|难过|委屈|哭|空|沉|灰/.test(m)) bits.push('低落：话少、别硬撑开心，可以直说没劲');
    else if (/困|乏|睡|疲/.test(m)) bits.push('困：短句、慢半拍，可以只回“嗯”');
    else if (/想他|黏|软|喜欢|暖|舍不得/.test(m)) bits.push('想他：语气软一点，可以直接说想他');
    else if (/开心|高兴|挺好|不错|乐|爽|期待|满足/.test(m)) bits.push('开心：话多一点，可以连发、可以跑题');
    else if (/平静|还好|一般|说不上来|正常/.test(m)) bits.push('平平：正常聊，不用刻意带情绪');
    return bits.join('；');
  }

  // ── 自写上下文备忘（checkpoint） ─────────────────────────────────────
  // 她写给未来自己的「记忆锚点」：现在的状态、悬着的事、下一步想做什么。
  // 借鉴 deepseek-harness-digital-life 的 self-authored context checkpoints：
  // 会话重建/上下文压缩之后，桥接把最新一条注入唤醒提示词，她自己写的
  // 锚点比桥接拼的回顾更贴近她关心的东西。环形保留最近 10 条。
  function readCheckpoints(n = 3) {
    const list = readJson(checkpointFile, []);
    if (!Array.isArray(list)) return [];
    return list.slice(-Math.max(1, Number(n) || 3));
  }

  function latestCheckpoint() {
    const list = readJson(checkpointFile, []);
    return Array.isArray(list) && list.length ? list[list.length - 1] : null;
  }

  function writeCheckpoint({ content, tags = [] } = {}) {
    const text = String(content ?? '').trim().slice(0, 600);
    if (!text) throw new Error('内容不能是空的');
    const raw = readJson(checkpointFile, []);
    const list = Array.isArray(raw) ? raw : [];
    const row = {
      id: `cp-${rid()}`,
      t: Date.now(),
      text,
      tags: Array.isArray(tags) ? tags.slice(0, 5).map((s) => String(s).slice(0, 20)).filter(Boolean) : [],
    };
    list.push(row);
    if (list.length > 10) list.splice(0, list.length - 10);
    writeJsonAtomic(checkpointFile, list);
    return row;
  }

  // ── 她的工坊：做点东西留给他看 ────────────────────────────────────────
  // html=小网页 / note=笔记(md) / text=纯文字。文件落 data/生活/works/，
  // 索引 works.json 环形保留最近 50 条；控制台 /works 页面翻看。
  const worksDir = path.join(dir, 'works');
  const worksIndexFile = path.join(dir, 'works.json');
  const WORK_KINDS = { html: '.html', note: '.md', text: '.txt' };

  function listWorks(limit = 20) {
    const list = readJson(worksIndexFile, []);
    if (!Array.isArray(list)) return [];
    return list.slice(-Math.max(1, Number(limit) || 20));
  }

  function readWork(id) {
    const list = readJson(worksIndexFile, []);
    const row = Array.isArray(list) ? list.find((w) => w && w.id === String(id)) : null;
    if (!row) return null;
    try {
      return { ...row, content: fs.readFileSync(path.join(worksDir, path.basename(row.file)), 'utf8') };
    } catch { return null; }
  }

  // 作品的磁盘绝对路径（发到 QQ 用），文件没了就返回 null。
  function workPath(id) {
    const list = readJson(worksIndexFile, []);
    const row = Array.isArray(list) ? list.find((w) => w && w.id === String(id)) : null;
    if (!row) return null;
    const abs = path.join(worksDir, path.basename(row.file));
    try { return fs.existsSync(abs) ? abs : null; } catch { return null; }
  }

  function saveWork({ title, content, kind = 'note', hidden = false } = {}) {
    const k = WORK_KINDS[kind] ? kind : 'note';
    const t = String(title ?? '').trim().slice(0, 60);
    const body = String(content ?? '');
    if (!body.trim()) throw new Error('内容不能是空的');
    if (body.length > 60000) throw new Error('内容太长（最多 60000 字符）');
    fs.mkdirSync(worksDir, { recursive: true });
    const id = `w-${rid()}`;
    const file = `${id}${WORK_KINDS[k]}`;
    const target = path.join(worksDir, file);
    const tmp = `${target}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    fs.writeFileSync(tmp, body, 'utf8');
    try { fs.renameSync(tmp, target); } catch {
      fs.writeFileSync(target, body, 'utf8');
      try { fs.unlinkSync(tmp); } catch {}
    }
    const raw = readJson(worksIndexFile, []);
    const rows = Array.isArray(raw) ? raw : [];
    // hidden=true：只放进工坊，桥接不会自动发给他——等他自己翻到。
    const row = { id, title: t || '没起名字', kind: k, file, size: Buffer.byteLength(body, 'utf8'), t: Date.now(), ...(hidden ? { hidden: true } : {}) };
    rows.push(row);
    if (rows.length > 50) {
      const dropped = rows.splice(0, rows.length - 50);
      for (const d of dropped) { try { fs.unlinkSync(path.join(worksDir, path.basename(d.file))); } catch {} }
    }
    writeJsonAtomic(worksIndexFile, rows);
    return row;
  }

  // ── 长期记忆 ─────────────────────────────────────────────────────────
  function readMemoryRaw() {
    const m = readJson(memoryFile, {});
    const out = {};
    for (const c of MEMORY_CATEGORIES) out[c] = Array.isArray(m[c]) ? m[c] : [];
    return out;
  }

  function readMemory(category = null) {
    const all = readMemoryRaw();
    if (category) return all[category] ?? [];
    return all;
  }

  function writeMemory(category, text, key = '') {
    if (!MEMORY_CATEGORIES.includes(category)) throw new Error(`分类只能是：${MEMORY_CATEGORIES.join(' / ')}`);
    const content = String(text ?? '').trim().slice(0, 300);
    if (!content) throw new Error('内容不能是空的');
    const all = readMemoryRaw();
    const list = all[category];
    // 同一分类下完全相同的文字 → 只更新时间，不重复堆
    const hit = list.find((r) => r.text === content);
    if (hit) {
      hit.t = Date.now();
      if (key) hit.key = String(key).slice(0, 40);
    } else {
      list.push({ id: rid(), t: Date.now(), text: content, key: String(key ?? '').slice(0, 40) });
    }
    // 每类最多 40 条：挤掉最旧的
    while (list.length > 40) list.shift();
    all[category] = list;
    writeJsonAtomic(memoryFile, all);
    return { category, count: list.length };
  }

  function removeMemory(category, match) {
    if (!MEMORY_CATEGORIES.includes(category)) throw new Error(`分类只能是：${MEMORY_CATEGORIES.join(' / ')}`);
    const needle = String(match ?? '').trim();
    if (!needle) return false;
    const all = readMemoryRaw();
    const before = all[category].length;
    all[category] = all[category].filter((r) => r.id !== needle && !String(r.text).includes(needle));
    writeJsonAtomic(memoryFile, all);
    return all[category].length < before;
  }

  // 摘要按「这条是关于谁」分块：key 为空或「主人」归主人块；
  // 其他 key（QQ 号/称呼）各自成块 —— 每个账号一本账，互不串。
  function memoryDigest(maxChars = 600) {
    const all = readMemoryRaw();
    const OWNER_WHO = '';
    const blocks = new Map(); // who -> { category -> rows[] }
    const order = [OWNER_WHO];
    for (const c of MEMORY_CATEGORIES) {
      for (const r of all[c]) {
        const rawKey = String(r.key ?? '').trim();
        const who = (!rawKey || rawKey === '主人') ? OWNER_WHO : rawKey;
        if (!blocks.has(who)) {
          blocks.set(who, {});
          if (who !== OWNER_WHO) order.push(who);
        }
        const bucket = blocks.get(who);
        (bucket[c] = bucket[c] || []).push(r);
      }
    }
    const lines = [];
    for (const who of order) {
      const bucket = blocks.get(who);
      if (!bucket) continue;
      if (who !== OWNER_WHO) lines.push(`—— 关于 ${who} ——`);
      for (const c of MEMORY_CATEGORIES) {
        const list = bucket[c];
        if (!list || !list.length) continue;
        // 最新的在前，每类最多 6 条
        const items = [...list].sort((a, b) => (b.t || 0) - (a.t || 0)).slice(0, 6).map((r) => r.text);
        lines.push(`· ${CATEGORY_LABELS[c]}｜${items.join('；')}`);
      }
    }
    if (!lines.length) return '';
    let out = lines.join('\n');
    if (out.length > maxChars) out = `${out.slice(0, maxChars)}…`;
    return out;
  }

  // ── 分层记忆 + 按话题检索（借鉴 Memory-Continuity 的分层注入设计） ──────
  // 原来是把每类最新 6 条一股脑塞进提示词：东西一多就变成流水账，而且跟眼前的话题没关系。
  // 这里的做法：
  //   · 分层：人（关系）/ 未完成（承诺、雷区）/ 相关往事（按当前话题挑）分开给；
  //   · 检索：拿最近几条消息切成二元词，跟记忆条目算重合度，挑最相关的几条；
  //   · 时间感：每条带「N 天前」，免得她把上周的事说成「你刚说」。
  function ageTextOf(t) {
    const ms = Date.now() - Number(t || 0);
    if (!Number.isFinite(ms) || ms < 0) return '';
    const min = Math.round(ms / 60000);
    if (min < 1) return '刚刚';
    if (min < 60) return `${min} 分钟前`;
    if (min < 1440) return `${Math.round(min / 60)} 小时前`;
    return `${Math.round(min / 1440)} 天前`;
  }

  // 中文二元词 + 英文/数字整词：不做分词，够用且不会误伤。
  function bigramsOf(text) {
    const s = String(text || '').replace(/[^\u4e00-\u9fa5A-Za-z0-9]+/g, ' ');
    const out = new Set();
    for (const chunk of s.split(/\s+/)) {
      if (!chunk) continue;
      if (/^[\u4e00-\u9fa5]+$/.test(chunk)) {
        if (chunk.length === 1) out.add(chunk);
        for (let i = 0; i + 1 < chunk.length; i += 1) out.add(chunk.slice(i, i + 2));
      } else if (chunk.length >= 2) {
        out.add(chunk.toLowerCase());
      }
    }
    return [...out];
  }

  function scoreRow(row, terms) {
    if (!terms.length) return 0;
    const text = `${row.text || ''} ${row.key || ''}`.toLowerCase();
    let score = 0;
    for (const term of terms) if (text.includes(term.toLowerCase())) score += 1;
    return score;
  }

  // 检索词扩词：焦点文本里出现同义词组任一词，就把整组词加进检索词。
  function expandTerms(terms, focusText) {
    const out = new Set(terms);
    const text = String(focusText || '');
    if (!text) return [...out];
    for (const group of TOPIC_SYNONYMS) {
      if (!group.some((w) => text.includes(w))) continue;
      for (const w of group) out.add(w);
    }
    return [...out];
  }

  // ── 记忆整理（合并重复、限条数） ──────────────────────────────────────
  function normText(text) {
    return String(text || '').replace(/[\s，。、；：！？,.;:!?"'“”‘’（）()\-—_·…]+/g, '');
  }

  function jaccard(a, b) {
    const A = new Set(a);
    const B = new Set(b);
    if (!A.size || !B.size) return 0;
    let inter = 0;
    for (const x of A) if (B.has(x)) inter += 1;
    return inter / (A.size + B.size - inter);
  }

  /**
   * 整理长期记忆：同一类里高度重复的合成一条（保留更完整的文本、取更新的时间），
   * 每类最多留 30 条。只做保守合并（相似度 ≥0.75，或一条完整包含另一条且都够长），
   * 不做改写、不删单条独有信息。
   * @param {{dryRun?: boolean}} [opts]
   */
  function tidyMemory({ dryRun = false } = {}) {
    const all = readMemoryRaw();
    const report = { merged: 0, dropped: 0, before: 0, after: 0, categories: {} };
    for (const c of MEMORY_CATEGORIES) {
      const list = all[c] || [];
      const before = list.length;
      const kept = [];
      for (const row of list) {
        const nb = bigramsOf(normText(row.text));
        const rowKey = String(row.key ?? '').trim();
        let mergedInto = null;
        for (const k of kept) {
          const kKey = String(k.key ?? '').trim();
          if (rowKey && kKey && rowKey !== kKey) continue;
          const nt = normText(k.text);
          const nr = normText(row.text);
          const sim = jaccard(nb, bigramsOf(nt));
          const contains = nt.includes(nr) || nr.includes(nt);
          if (sim >= 0.75 || (contains && Math.min(nt.length, nr.length) >= 12)) { mergedInto = k; break; }
        }
        if (!mergedInto) { kept.push({ ...row }); continue; }
        // 合并：文本保留更长的，时间取更近的，key 非空优先
        if (normText(row.text).length > normText(mergedInto.text).length) mergedInto.text = row.text;
        mergedInto.t = Math.max(Number(mergedInto.t || 0), Number(row.t || 0));
        if (!mergedInto.key && row.key) mergedInto.key = row.key;
        report.merged += 1;
      }
      const out = kept.sort((a, b) => Number(b.t || 0) - Number(a.t || 0)).slice(0, 30);
      report.dropped += Math.max(0, kept.length - 30);
      report.before += before;
      report.after += out.length;
      if (before !== out.length) report.categories[c] = { before, after: out.length };
      all[c] = out;
    }
    if (!dryRun && (report.merged || report.dropped)) writeJsonAtomic(memoryFile, all);
    return report;
  }

  /**
   * 分层记忆：按当前话题挑相关内容，而不是把所有记忆平铺给模型。
   * @param {{focusText?: string, maxChars?: number}} [opts]
   * @returns {string} 可直接进提示词的文本（无内容时返回空串）
   */
  function layeredMemory({ focusText = '', maxChars = 900 } = {}) {
    const all = readMemoryRaw();
    const terms = expandTerms(bigramsOf(focusText), focusText);
    const withAge = (rows) => rows.map((r) => {
      const age = ageTextOf(r.t);
      return age ? `${r.text}（${age}）` : r.text;
    });
    const blocks = [];   // { head, items[] }：按「块 → 条」两级做预算，免得把某一条切成半句
    const addBlock = (head, items) => { if (items.length) blocks.push({ head, items }); };

    // 一级：人（关系）。主人优先，其他 key 各自带前缀，最多 4 条。
    const people = all.people.slice().sort((a, b) => (b.t || 0) - (a.t || 0)).slice(0, 4)
      .map((r) => `${String(r.key ?? '').trim() || '主人'}：${r.text}`);
    addBlock('【人】', people);

    // 二级：未完成（承诺 + 雷区）。这两类永远优先，不参与检索淘汰。
    addBlock('【没做完的】', withAge(all.promises.slice().sort((a, b) => (b.t || 0) - (a.t || 0)).slice(0, 4)));
    addBlock('【雷区】', all.boundaries.slice().sort((a, b) => (b.t || 0) - (a.t || 0)).slice(0, 3).map((r) => r.text));

    // 三级：相关往事（事件 + 偏好）——按当前话题打分，分高的在前，同分取近的。
    const pool = [...all.events, ...all.preferences].map((r) => ({
      r, score: scoreRow(r, terms), t: Number(r.t || 0),
    }));
    pool.sort((a, b) => (b.score - a.score) || (b.t - a.t));
    // 有关键词命中就只给命中的（最多 4 条）；一条都没命中时给最近的 3 条当背景。
    const hit = pool.filter((x) => x.score > 0).slice(0, 4);
    const picked = hit.length ? hit : pool.slice(0, 3);
    addBlock(hit.length ? '【相关往事】' : '【最近的事】', withAge(picked.map((x) => x.r)));

    if (!blocks.length) return '';
    const lines = [];
    let used = 0;
    for (const b of blocks) {
      if (used >= maxChars) break;
      const items = [];
      let blockLen = b.head.length;
      for (const item of b.items) {
        const extra = (items.length ? 1 : 0) + item.length;
        // 严格按预算收：单条放不下时跳过它继续尝试后续较短条目，不硬切半句
        if (used + blockLen + extra > maxChars) continue;
        items.push(item);
        blockLen += extra;
      }
      if (!items.length) continue;
      lines.push(`${b.head}${items.join('；')}`);
      used += blockLen + 1;
    }
    if (!lines.length) {
      // 预算小到连一条都放不下：只给第一条，按预算截（不返回空串，免得她"失忆"）
      const first = blocks[0];
      const only = `${first.head}${first.items[0]}`;
      return only.length > maxChars ? `${only.slice(0, maxChars)}…` : only;
    }
    return lines.join('\n');
  }

  // ── 提醒 ─────────────────────────────────────────────────────────────
  function readReminders() {
    const r = readJson(remindersFile, { list: [] });
    return Array.isArray(r.list) ? r.list : [];
  }

  function saveReminders(list) {
    writeJsonAtomic(remindersFile, { list });
  }

  function addReminder({ at, content }) {
    const atMs = Number(at);
    if (!Number.isFinite(atMs) || atMs <= 0) throw new Error('时间不对');
    const text = String(content ?? '').trim().slice(0, 200);
    if (!text) throw new Error('提醒内容不能是空的');
    const list = readReminders();
    const row = { id: rid(), at: atMs, content: text, done: false, createdAt: Date.now() };
    list.push(row);
    // 只留 50 条
    while (list.length > 50) list.shift();
    saveReminders(list);
    return row;
  }

  function listReminders({ includeDone = false } = {}) {
    return readReminders().filter((r) => includeDone || !r.done);
  }

  function cancelReminder(id) {
    const list = readReminders();
    const hit = list.find((r) => r.id === String(id));
    if (!hit) return false;
    hit.done = true;
    hit.cancelled = true;
    saveReminders(list);
    return true;
  }

  function dueReminders(now = Date.now()) {
    return readReminders().filter((r) => {
      const at = toFiniteNumber(r.at);
      return !r.done && at != null && at <= now;
    });
  }

  function markReminderDone(id) {
    const list = readReminders();
    const hit = list.find((r) => r.id === String(id));
    if (!hit) return false;
    hit.done = true;
    hit.doneAt = Date.now();
    saveReminders(list);
    return true;
  }

  function upcomingReminders(now = Date.now(), windowMs = 2 * 3600 * 1000) {
    return readReminders().filter((r) => {
      const at = toFiniteNumber(r.at);
      return !r.done && at != null && at > now && at <= now + windowMs;
    });
  }

  // ── 环境：天气 + 他在听什么 ──────────────────────────────────────────
  function readEnvCache() {
    return readJson(envFile, {});
  }

  function writeEnvCache(patch) {
    const cur = readEnvCache();
    writeJsonAtomic(envFile, { ...cur, ...patch });
  }

  // now-playing.ps1 现在输出 "B64:<UTF-8 JSON 的 base64>"：PowerShell 5.1 往重定向的
  // stdout 写中文时按控制台代码页（GBK）编码，Node 按 UTF-8 读就是乱码
  // （2026-10-26 实测缓存里存成了 "˵ɢ??ɢ"）。这里解码，同时兼容旧的纯 JSON 输出。
  function decodeNowPlaying(stdout) {
    const line = String(stdout ?? '').trim().split(/\r?\n/).filter(Boolean).pop() ?? '';
    if (!line) return null;
    const json = line.startsWith('B64:') ? Buffer.from(line.slice(4), 'base64').toString('utf8') : line;
    const data = JSON.parse(json);
    return data && typeof data === 'object' ? data : null;
  }

  let npBusy = false;
  function refreshNowPlaying() {
    if (!nowPlayingScript || npBusy) return;
    npBusy = true;
    const ps = process.env.SystemRoot
      ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      : 'powershell';
    execFile(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', nowPlayingScript],
      { timeout: 8000, windowsHide: true },
      (err, stdout) => {
        npBusy = false;
        if (err) { log('now-playing 失败:', err.message); return; }
        try {
          const data = decodeNowPlaying(stdout);
          if (!data) throw new Error('空输出');
          writeEnvCache({ nowPlaying: { ...data, t: Date.now() } });
        } catch (e) {
          log('now-playing 输出解析失败:', e.message);
        }
      });
  }

  function nowPlaying({ maxAgeMs = 45 * 1000 } = {}) {
    const cache = readEnvCache().nowPlaying;
    const age = cache ? Date.now() - Number(cache.t || 0) : Infinity;
    if (age > maxAgeMs) refreshNowPlaying();   // 后台刷，不等人
    return cache && Number(cache.t) ? cache : null;
  }

  let weatherBusy = false;

  // ── 中国天气网（中央气象台）观测站数据 ────────────────────────────────
  // 优先拿观测站实况（模型预测常与观测站差 2~3°C），失败再退回 open-meteo。
  // 一个响应里可能有好几段 "var xxx = {...};"，逐段解析，返回全部对象。
  function cwwJsonAll(text) {
    const out = [];
    const s = String(text || '');
    let i = 0;
    while (i < s.length) {
      const start = s.indexOf('{', i);
      if (start < 0) break;
      let depth = 0;
      let inStr = false;
      let esc = false;
      let end = -1;
      for (let k = start; k < s.length; k += 1) {
        const ch = s[k];
        if (inStr) {
          if (esc) esc = false;
          else if (ch === '\\') esc = true;
          else if (ch === '"') inStr = false;
          continue;
        }
        if (ch === '"') { inStr = true; continue; }
        if (ch === '{') depth += 1;
        else if (ch === '}') { depth -= 1; if (depth === 0) { end = k; break; } }
      }
      if (end < 0) break;
      try { out.push(JSON.parse(s.slice(start, end + 1))); } catch { /* 跳过坏段 */ }
      i = end + 1;
    }
    return out;
  }

  function cwwJson(text) {
    // 只取**第一个**完整对象：dingzhi 的响应是 "var cityDZ…={…};var alarmDZ…={…}"，
    // 用"第一个 { 到最后一个 }"会拼成非法 JSON，导致预报字段全空（2026-10-26 实际踩到）。
    const s = String(text || '');
    const start = s.indexOf('{');
    if (start < 0) return null;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < s.length; i += 1) {
      const ch = s[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          try { return JSON.parse(s.slice(start, i + 1)); } catch { return null; }
        }
      }
    }
    return null;
  }

  // 城市名 → 中国天气网城市编号（101xxxxxx），结果缓存 30 天
  async function cwwCityCode(city) {
    const name = String(city || '').trim();
    if (!name) return null;
    const cache = readEnvCache();
    if (cache.cwwCode && cache.cwwCode.city === name && Date.now() - Number(cache.cwwCode.t || 0) < 30 * 86400 * 1000) {
      return cache.cwwCode.code;
    }
    try {
      const res = await fetch(`http://toy1.weather.com.cn/search?cityname=${encodeURIComponent(name)}`, {
        headers: { Referer: 'http://www.weather.com.cn/' }, signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) return null;
      const txt = await res.text();
      const arr = JSON.parse(txt.replace(/^\s*\(/, '').replace(/\)\s*;?\s*$/, ''));
      const parts = (Array.isArray(arr) ? arr : []).map((x) => String(x?.ref || '').split('~'));
      const hit = parts.find((p) => p[0] && p[2] === name) || parts[0];
      if (!hit || !hit[0]) return null;
      writeEnvCache({ cwwCode: { city: name, code: hit[0], t: Date.now() } });
      return hit[0];
    } catch { return null; }
  }

  async function fetchCwwWeather({ cityCode = '', cityName = '' } = {}) {
    const code = String(cityCode || '').trim() || (await cwwCityCode(cityName));
    if (!code || !/^\d{6,12}$/.test(code)) return null;
    const headers = { Referer: 'http://www.weather.com.cn/' };
    const [skRes, dzRes, zsRes] = await Promise.all([
      fetch(`http://d1.weather.com.cn/sk_2d/${code}.html`, { headers, signal: AbortSignal.timeout(8000) }),
      fetch(`http://d1.weather.com.cn/dingzhi/${code}.html`, { headers, signal: AbortSignal.timeout(8000) }).catch(() => null),
      fetch(`http://d1.weather.com.cn/weather_index/${code}.html`, { headers, signal: AbortSignal.timeout(8000) }).catch(() => null),
    ]);
    if (!skRes.ok) return null;
    const sk = cwwJson(await skRes.text());
    if (!sk || sk.temp == null) return null;
    const dzText = dzRes && dzRes.ok ? await dzRes.text().catch(() => '') : '';
    const dz = dzText ? (cwwJson(dzText)?.weatherinfo ?? null) : null;
    const num = (v) => {
      const raw = String(v ?? '').replace(/[^\d.-]/g, '');
      if (!raw) return null;   // 空字段别变成 0（否则会显示"今天 0~0°C"）
      const n = Number(raw);
      return Number.isFinite(n) ? n : null;
    };
    const temp = num(sk.temp);
    const humidity = num(sk.SD);
    // 舒适度指数（官方文案）：比"体感几度"可靠——各家体感公式差很多，直接报数字容易对不上。
    const zsText = zsRes && zsRes.ok ? await zsRes.text().catch(() => '') : '';
    const zs = zsText ? (cwwJsonAll(zsText).find((o) => o && o.zs)?.zs ?? null) : null;
    return {
      city: String(sk.cityname || cityName || ''),
      desc: String(sk.weather || '').trim(),
      temp,
      humidity,
      wind: String(sk.WS || '').trim(),
      windDir: String(sk.WD || '').trim(),
      comfort: zs ? { hint: String(zs.co_hint || '').trim(), desc: String(zs.co_des_s || '').trim() } : null,
      tmax: num(dz?.temp),
      tmin: num(dz?.tempn),
      rainProb: null,
      obsTime: String(sk.time || '').trim(),
      source: '中国天气网',
      t: Date.now(),
    };
  }

  async function refreshWeather(cfgOverride = {}) {
    if (weatherBusy) return;
    weatherBusy = true;
    try {
      // 优先级：调用方显式传的 > 建 store 时写死的 location > 缓存定位 > 按出口 IP 查
      cfgOverride = { ...(location || {}), ...(cfgOverride || {}) };
      const cache = readEnvCache();
      let { lat, lon, city } = cfgOverride;
      // ① 先试中国天气网观测站（城市名/城市编号就够，不需要坐标）
      try {
        const cww = await fetchCwwWeather({ cityCode: cfgOverride.cityCode, cityName: city });
        if (cww) {
          writeEnvCache({ weather: cww });
          return;
        }
      } catch (e) {
        log('天气（中国天气网）失败，退回 open-meteo:', e?.message ?? e);
      }
      // 定位：配置优先，其次缓存（7 天），最后按出口 IP 查一次
      const locFresh = cache.location && Date.now() - Number(cache.location.t || 0) < 7 * 86400 * 1000;
      if ((lat == null || lon == null) && locFresh) ({ lat, lon, city } = cache.location);
      if (lat == null || lon == null) {
        const res = await fetch('http://ip-api.com/json/?fields=status,lat,lon,city', { signal: AbortSignal.timeout(6000) });
        if (!res.ok) throw new Error(`ip-api HTTP ${res.status}`);
        const j = await res.json();
        if (j?.status !== 'success') throw new Error(`ip-api: ${j?.message ?? 'failed'}`);
        lat = j.lat; lon = j.lon; city = j.city;
        writeEnvCache({ location: { lat, lon, city, t: Date.now() } });
      }
      const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}`
        + '&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m'
        + '&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max'
        + '&timezone=Asia%2FShanghai&forecast_days=1';
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`open-meteo HTTP ${res.status}`);
      const j = await res.json();
      const cur = j?.current ?? {};
      const num0 = (v) => toFiniteNumber(v);
      const daily = j?.daily ?? {};
      const feelsNum = toFiniteNumber(cur.apparent_temperature);
      writeEnvCache({
        weather: {
          city: city || '',
          desc: WEATHER_CODES[cur.weather_code] ?? `代码${cur.weather_code}`,
          feels: feelsNum != null
            ? Math.round(feelsNum * 10) / 10
            : apparentTempC({ tempC: num0(cur.temperature_2m), humidity: num0(cur.relative_humidity_2m), windKmh: num0(cur.wind_speed_10m) }),
          temp: cur.temperature_2m,
          humidity: cur.relative_humidity_2m,
          // open-meteo 的风速是 km/h 数字：拼进提示词得带单位，否则会显示成光秃秃的「，9」
          wind: num0(cur.wind_speed_10m) != null ? `${num0(cur.wind_speed_10m)}km/h` : '',
          windDir: '',
          tmax: Array.isArray(daily.temperature_2m_max) ? daily.temperature_2m_max[0] : null,
          tmin: Array.isArray(daily.temperature_2m_min) ? daily.temperature_2m_min[0] : null,
          rainProb: Array.isArray(daily.precipitation_probability_max) ? daily.precipitation_probability_max[0] : null,
          t: Date.now(),
        },
      });
    } catch (e) {
      log('天气刷新失败（忽略）:', e?.message ?? e);
    } finally {
      weatherBusy = false;
    }
  }

  function weather({ maxAgeMs = 30 * 60 * 1000, cfgOverride } = {}) {
    const cache = readEnvCache().weather;
    const age = cache ? Date.now() - Number(cache.t || 0) : Infinity;
    if (age > maxAgeMs) void refreshWeather(cfgOverride);
    return cache && Number(cache.t) ? cache : null;
  }

  // ── 提示词注入（同步，永不抛） ───────────────────────────────────────
  // scope: 'full'   = 主人的私聊：心情 + 长期记忆 + 天气 + 他在听什么 + 提醒
  //        'public' = 群聊/其他人：只有心情 + 天气（关于他的信息不进别人在场的脑子）
  function promptContext({ maxChars = 900, weatherCfg, scope = 'full', focusText = '' } = {}) {
    try {
      const parts = [];
      const mood = getMood();
      if (mood) {
        const ageMin = Math.max(0, Math.round((Date.now() - Number(mood.t || 0)) / 60000));
        const ageText = ageMin < 60 ? `${Math.max(1, ageMin)} 分钟前` : ageMin < 1440 ? `${Math.round(ageMin / 60)} 小时前` : `${Math.round(ageMin / 1440)} 天前`;
        const energyText = mood.energy != null ? `，当时精力 ${mood.energy}/100` : '';
        const noteText = mood.note ? `（${mood.note}）` : '';
        // 心情是"当下"的，不是档案：新鲜（6 小时内）才当现在的状态；
        // 半天前的只当参考；隔天的直接标明过期，免得她拿昨晚的低落当成一刻钟前的自己。
        if (ageMin < 360) {
          const hint = moodStyleHint(mood.mood, mood.energy);
          parts.push(`【你现在的心情】${mood.mood}${mood.energy != null ? `，精力 ${mood.energy}/100` : ''}${noteText} · ${ageText}记的${hint ? `（说话方式：${hint}）` : ''}`);
        } else if (ageMin < 1440) {
          parts.push(`【你之前的心情】${ageText}记的是「${mood.mood}」${energyText}${noteText}——那会儿的状态，跟现在可能已经不一样了。你现在什么感觉自己定；定了就用 qq_set_mood 记一次。`);
        } else {
          parts.push(`【旧心情，别当真】${ageText}记过「${mood.mood}」${noteText}——太久了，别拿它当现在的状态。你现在什么感觉自己定，定了就用 qq_set_mood 记一次。`);
        }
      }
      // 她自写的上下文备忘：72 小时内的最新一条，放在心情之后最显眼的位置。
      if (scope === 'full') {
        const cp = latestCheckpoint();
        if (cp) {
          const cpAgeMin = Math.round((Date.now() - Number(cp.t || 0)) / 60000);
          if (cpAgeMin >= 0 && cpAgeMin <= 72 * 60) {
            const cpAge = cpAgeMin < 60 ? `${cpAgeMin} 分钟前` : cpAgeMin < 1440 ? `${Math.round(cpAgeMin / 60)} 小时前` : `${Math.round(cpAgeMin / 1440)} 天前`;
            parts.push(`【你自己写的上下文备忘】（${cpAge}写的，给现在的你）\n${String(cp.text).slice(0, 400)}`);
          }
        }
      }
      if (scope === 'full') {
        // 提醒排在记忆前面：整体超预算时优先保住「要到点做什么」，记忆可以被截。
        const upcoming = upcomingReminders();
        if (upcoming.length) {
          const fmt = (ms) => new Date(ms).toLocaleString('zh-CN', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
          parts.push(`【你设过的提醒】${upcoming.slice(0, 3).map((r) => `${fmt(r.at)}「${r.content}」`).join('；')}——到点系统会叫你，你也可以提前想到`);
        }
        // 分层记忆 + 按话题检索：focusText 由桥接传最近几条消息，用来挑「相关往事」。
        // 预算 1600：避免单条较长记忆在预算约束下无法入选。
        const layered = layeredMemory({ focusText, maxChars: 1600 });
        if (layered) parts.push(`【你记得的事】（这些是你记下来的事，括号里是「多久以前」——别当成刚刚发生）\n${layered}`);
      }

      const envBits = [];
      const w = weather({ cfgOverride: weatherCfg });
      if (w) {
        const wetBit = w.humidity != null ? `，湿度 ${w.humidity}%` : '';
        const windBit = w.wind ? `，${w.windDir || ''}${w.wind}` : '';
        const comfortBit = w.comfort?.hint ? `；舒适度：${w.comfort.hint}${w.comfort.desc ? `（${String(w.comfort.desc).slice(0, 40)}）` : ''}` : '';
        const rangeBit = w.tmin != null && w.tmax != null ? `（今天 ${w.tmin}~${w.tmax}°C）` : '';
        const rainBit = w.rainProb != null && w.rainProb >= 40 ? `，降雨概率 ${w.rainProb}%` : '';
        const obsBit = w.obsTime ? `，${w.obsTime} 观测` : '';
        envBits.push(`天气：${w.city ? w.city + '，' : ''}${w.desc} ${w.temp ?? '?'}°C${rangeBit}${wetBit}${windBit}${obsBit}${comfortBit}${rainBit}`);
      }
      if (scope === 'full') {
        const np = nowPlaying();
        // 数据年龄必须标出来：缓存只在建提示词时后台刷，当次拿到的可能是上一次唤醒时的歌。
        // 2026-10-26 实测旧到 8 分钟 —— 不标年龄她就会把老歌当成"他此刻在听"。
        const npAgeMin = np && Number(np.t) ? Math.round((Date.now() - Number(np.t)) / 60000) : null;
        const npAge = npAgeMin != null && npAgeMin >= 2
          ? `（这是 ${npAgeMin < 60 ? `${npAgeMin} 分钟` : `${Math.round(npAgeMin / 60)} 小时`}前的信息，可能已经切歌了，别当成此刻）`
          : '';
        if (np && np.playing && (np.title || np.artist)) {
          envBits.push(`他电脑正在放：${[np.title, np.artist].filter(Boolean).join(' - ')}${npAge}`);
        } else if (np && !np.playing && np.status && np.status !== 'Closed') {
          envBits.push(`他电脑的音乐暂停着${np.title ? `：${np.title}` : ''}${npAge}`);
        }
      }
      if (envBits.length) parts.push(`【你身边】${envBits.join('；')}`);

      // 钱：她心疼"这顿吃的是他的钱"时得报得出数字（2026-10-28 加的）。
      // 只给 scope==='full'（主人窗口）——访客窗口不该知道账上还有多少钱。
      if (scope === 'full' && opts.includeBalance !== false) {
        try {
          const b = readUsageBalance();
          if (b.ok && (b.balance != null || b.todayUsage != null)) {
            const bits = [];
            if (b.balance != null) bits.push(`还剩 ${formatMoney(b.balance)}`);
            if (b.todayUsage != null) bits.push(`今天花掉 ${formatMoney(b.todayUsage)}`);
            const run = estimateRunway(b.balance, b.history);
            if (run.empty) {
              bits.push('余额已经用完了');
            } else if (run.daysLeft != null) {
              const span = run.daysLeft >= 2 ? `${run.daysLeft.toFixed(1)} 天` : run.daysLeft >= 1 ? '一天多' : '不到一天';
              bits.push(`按最近 ${run.basis} 天日均 ${formatMoney(run.dailyAvg)} 算大概还能撑 ${span}`);
            }
            parts.push(`【钱】${bits.join('；')}（想细看用 qq_balance；这是照最近速度估的，不是准数）`);
          }
        } catch { /* 读不到钱不影响唤醒 */ }
      }

      let out = parts.join('\n\n');
      if (out.length > maxChars) out = `${out.slice(0, maxChars)}…`;
      return out;
    } catch {
      return '';
    }
  }

  // 异步版：MCP 工具用（当场等结果），桥接注入用同步缓存版
  function nowPlayingAsync() {
    return new Promise((resolve) => {
      if (!nowPlayingScript) { resolve(null); return; }
      const ps = process.env.SystemRoot
        ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
        : 'powershell';
      execFile(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', nowPlayingScript],
        { timeout: 8000, windowsHide: true },
        (err, stdout) => {
          if (err) { resolve(null); return; }
          try {
            const data = decodeNowPlaying(stdout);            if (!data) { resolve(null); return; }            writeEnvCache({ nowPlaying: { ...data, t: Date.now() } });            resolve({ ...data, t: Date.now() });
          } catch {
            resolve(null);
          }
        });
    });
  }

  async function weatherAsync(cfgOverride = {}, { maxAgeMs = 10 * 60 * 1000 } = {}) {
    // 之前每次都真去拉三个接口（实测 1.2~1.4s），她问一次天气就卡一下。
    // 观测站数据 10 分钟内不会有实质变化：缓存新鲜就直接给，只有过期才去拉。
    const cached = readEnvCache().weather;
    if (cached && Number(cached.t) && Date.now() - Number(cached.t) < maxAgeMs) return cached;
    await refreshWeather(cfgOverride);
    return readEnvCache().weather ?? null;
  }

  return {
    dir,
    getMood, setMood, moodStyleHint,
    readMemory, writeMemory, removeMemory, memoryDigest, layeredMemory, tidyMemory,
    writeCheckpoint, readCheckpoints, latestCheckpoint,
    saveWork, listWorks, readWork, workPath,
    addReminder, listReminders, cancelReminder, dueReminders, markReminderDone, upcomingReminders,
    nowPlaying, weather, refreshNowPlaying, refreshWeather, nowPlayingAsync, weatherAsync,
    promptContext,
  };
}

export default createLifeStore;