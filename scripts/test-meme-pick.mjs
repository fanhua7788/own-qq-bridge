// 表情包「她挑得准 / 敢发」的回归。
//
// 2026-10-27 19:28 实况，这才是她 17 小时不发表情的根因：
//   她发了 2 张动图 → 他问「就是想问问你为啥挑这两张」→
//   她「第一张是替你无语这水课」→ 他「第一张不是在擦手机吗？？」→
//   她立刻改口「对，那张名字叫有脏东西…我看那动作，确实像在擦屏」→ 之后 17 小时 0 张。
//
//   原因是她**看不见自己发的图**：库里每张都有逐帧画面描述（desc），
//   但 formatMemeLine 从来没把 desc 给她，她只能照名字猜。挑错了被问住，
//   她学到的是「发图有风险」，于是不发了。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatMemeLine } from '../src/meme-library.js';

const root = fileURLToPath(new URL('..', import.meta.url));

const ITEM = {
  name: '擦手机',
  emotion: '无语',
  tags: ['擦屏幕', '看不下去'],
  use: '看到离谱内容时',
  desc: '大肥鱼低头反复擦着手机屏幕，擦完抬头一脸嫌弃。',
  url: 'https://kiriyuki.com/media/gif/x.gif',
};

test('formatMemeLine 必须给出画面描述（她挑图前得先看见）', () => {
  const line = formatMemeLine(ITEM);
  assert.match(line, /擦手机/, '名字要有');
  assert.match(line, /无语/, '情绪要有');
  assert.match(line, /画面：/, '★ 画面描述必须有 —— 没有它她只能照名字猜，挑错就被问住');
  assert.match(line, /擦着手机屏幕/, '画面描述的内容要在');
  assert.match(line, /https:\/\//, '地址要在（不然发不出去）');
});

test('没有 desc 时不硬编画面（宁可没有，不能瞎写）', () => {
  const line = formatMemeLine({ ...ITEM, desc: '' });
  assert.ok(!line.includes('画面：'), '没描述就别伪造一行「画面：」');
  assert.match(line, /擦手机/, '其他字段照常给');
});

test('画面描述长度有上限（别让三行描述撑爆提示词）', () => {
  const long = formatMemeLine({ ...ITEM, desc: '啊'.repeat(500) });
  // 只取「画面：」到行尾那一行，别把后面的 URL 也算进来
  const descLine = long.split('\n').find((l) => l.includes('画面：')) || '';
  const descText = descLine.replace(/^\s*画面：/, '');
  assert.ok(descText.length <= 160, `画面描述过长：${descText.length} 字符`);
  assert.ok(descText.length > 0);
});

test('qq_send_meme 会把「挑中那张的画面」回给她（被问一句要答得上来）', () => {
  // 直接读 MCP 源码做契约断言：这个工具的结果里必须带 desc，
  // 否则她发完还是不知道自己发了什么（上次就是这么翻车的）。
  const src = fs.readFileSync(path.join(root, 'src/mcp-snowluma-safe.js'), 'utf8');
  const start = src.indexOf("'qq_send_meme'");
  const end = src.indexOf("server.tool(", start + 20);
  const block = src.slice(start, end > 0 ? end : src.length);
  assert.match(block, /picked\.desc/, 'qq_send_meme 的结果里要带 picked.desc');
  assert.match(block, /画面：/, '要把画面写进返回文案');
  assert.match(block, /previewOnly/, '要支持只列候选不发（她想自己挑时用）');
});

test('qq_send_meme 不再整库乱撒（先按相关度取前几张，再从中挑）', () => {
  const src = fs.readFileSync(path.join(root, 'src/mcp-snowluma-safe.js'), 'utf8');
  const start = src.indexOf("'qq_send_meme'");
  const end = src.indexOf("server.tool(", start + 20);
  const block = src.slice(start, end > 0 ? end : src.length);
  // 旧实现是 searchMemes(random:true) 后全池随机 → 挑到不搭的概率很高
  assert.ok(!/searchMemes\(\{[^}]*random: true[^}]*\}\)/.test(block), '不该整池随机（会挑到不搭的，正是她上次被问住的原因）');
  assert.match(block, /shortlist\.slice\(0, Math\.min\(2/, '要从最相关的前两张里挑');
});
