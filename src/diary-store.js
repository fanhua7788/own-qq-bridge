// 日记本存储（bridge 与 mcp-diary 共用，零第三方依赖）
//
// 格式与 ai-companion-kit 的 packages/companion/src/diary.js 一致：
//   <dir>/index.jsonl      一条一行，追加写（机器读）
//   <dir>/YYYY-MM-DD.md    当天条目的可读版（人直接翻）
//
// 安全边界：目录只允许落在仓库内（默认 data/日记）；config 里写绝对路径或含 .. 的
// 相对路径都会被忽略、退回默认值 —— 日记工具因此不可能写到系统目录去。
import fs from 'node:fs';
import path from 'node:path';

const pad = (n) => String(n).padStart(2, '0');
export const dayOf = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const clockOf = (d = new Date()) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

/** 解析日记目录：环境变量 > config.diaryDir > data/日记；不安全的值一律忽略。 */
export function resolveDiaryDir({ root, dir, envVar = 'QQ_DIARY_DIR' } = {}) {
  const base = path.resolve(root || '.');
  const fromEnv = String(process.env[envVar] ?? '').trim();
  if (fromEnv) return path.resolve(fromEnv);
  const fromCfg = String(dir ?? '').trim();
  if (fromCfg) {
    const candidate = path.resolve(base, fromCfg);
    const rel = path.relative(base, candidate);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) return candidate;
  }
  return path.resolve(base, 'data', '日记');
}

export function createDiaryStore({ dir, maxChars = 2000, maxPerDay = 20 } = {}) {
  if (!dir) throw new Error('createDiaryStore 需要 dir');
  const indexPath = () => path.join(dir, 'index.jsonl');
  const mdPath = (day) => path.join(dir, `${day}.md`);

  function readAll() {
    let raw = '';
    try { raw = fs.readFileSync(indexPath(), 'utf8').replace(/^\uFEFF/, ''); } catch { return []; }
    const rows = [];
    for (const line of raw.split('\n')) {
      const s = line.trim();
      if (!s) continue;
      try { rows.push(JSON.parse(s)); } catch { /* 坏行跳过，不炸整本 */ }
    }
    return rows;
  }

  function appendMd(entry) {
    const p = mdPath(entry.day);
    const head = fs.existsSync(p) ? '' : `# ${entry.day}\n`;
    const bits = [`\n## ${entry.time}${entry.mood ? ' · ' + entry.mood : ''}\n`];
    if (entry.title) bits.push(`**${entry.title}**\n\n`);
    bits.push(entry.text.trim() + '\n');
    if (entry.tags?.length) bits.push(`\n\`${entry.tags.join('` `')}\`\n`);
    fs.appendFileSync(p, head + bits.join(''), 'utf8');
  }

  function add({ text, mood, title, tags } = {}) {
    const body = String(text ?? '').trim();
    if (!body) throw new Error('日记正文是空的');
    if (body.length > maxChars) throw new Error(`日记太长（${body.length} > ${maxChars} 字），删短一点再写`);
    const now = new Date();
    const day = dayOf(now);
    const todayCount = readAll().filter((r) => r.day === day).length;
    if (todayCount >= maxPerDay) throw new Error(`今天已经写了 ${todayCount} 条，够了，明天再写`);
    const row = {
      t: now.getTime(),
      day,
      time: clockOf(now),
      title: title ? String(title).slice(0, 40) : '',
      mood: mood ? String(mood).slice(0, 8) : '',
      tags: Array.isArray(tags) ? tags.slice(0, 8).map((s) => String(s).slice(0, 20)) : [],
      text: body,
    };
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(indexPath(), JSON.stringify(row) + '\n', 'utf8');
    appendMd(row);
    return { row, todayCount: todayCount + 1 };
  }

  function recent(n = 10) {
    const all = readAll();
    return all.slice(Math.max(0, all.length - n));
  }

  function day(dayKey) {
    return readAll().filter((r) => r.day === dayKey);
  }

  function stats() {
    const all = readAll();
    if (!all.length) return { count: 0, firstDay: null, lastT: null, days: 0 };
    const days = new Set(all.map((r) => r.day));
    return { count: all.length, firstDay: all[0].day, lastT: all[all.length - 1].t, days: days.size };
  }

  /** 渲染成能塞进提示词的一段（只给最近几天，别变成第二本记忆账本）。 */
  function context(n = 3, days = 3) {
    const all = readAll();
    if (!all.length) return '';
    const keepDays = [...new Set(all.map((r) => r.day))].slice(-days);
    const rows = all.filter((r) => keepDays.includes(r.day)).slice(-n);
    if (!rows.length) return '';
    const lines = rows.map((r) => {
      const head = `${r.day.slice(5)} ${r.time}${r.mood ? '（' + r.mood + '）' : ''}`;
      const title = r.title ? `「${r.title}」` : '';
      return `· ${head} ${title}\n  ${String(r.text).replace(/\n/g, '\n  ')}`;
    });
    return '【你自己最近写的日记】（你写的，不是别人替你写的；别装作不记得）\n' + lines.join('\n');
  }

  return { dir, add, recent, day, stats, context, readAll };
}

export default createDiaryStore;