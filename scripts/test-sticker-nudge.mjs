// sticker-nudge（「多久没配图」账本 + 表情包提醒）的离线单测。
//
// 2026-10-26 的实测动机：主人会话连发 112 条纯文字、8 小时没配一张图，
// 而角色卡里早就写了「表情包别省着」。所以提醒必须按真实出站记录触发、
// 有冷却、能被关掉，并且附现成候选图 —— 这几条都要有断言兜着。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DEFAULTS, TEXT_VIAS, VISUAL_VIAS, createStickerNudge } from '../src/sticker-nudge.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sticker-nudge-test-'));
let tmpN = 0;
const tmpFile = (name) => path.join(tmpRoot, `${tmpN++}-${name}`);

const KEY = 'private:1234567890';

/** 假表情库：记录被调用几次，返回固定两张。 */
function fakeSearch() {
  const calls = [];
  const fn = async (opts) => {
    calls.push(opts);
    return {
      ok: true,
      items: [
        { name: '摸摸头', emotion: '安慰', tags: ['摸摸', '安慰'], desc: '大肥鱼伸出手轻轻摸头，眼神温和', url: 'https://example.com/a.gif' },
        { name: '无语', emotion: '无语', tags: ['无语'], desc: '大肥鱼半垂眼睛一脸嫌弃', url: 'https://example.com/b.gif' },
        { name: '得意', emotion: '得意', tags: ['得意'], desc: '大肥鱼叉腰仰头', url: 'https://example.com/c.gif' },
      ],
    };
  };
  return { fn, calls };
}

function makeNudge(over = {}) {
  const logs = [];
  const fake = fakeSearch();
  const n = createStickerNudge({
    receiptsFile: over.receiptsFile ?? '',
    searchMemes: fake.fn,
    log: (m) => logs.push(m),
    ...over,
  });
  return { n, logs, fake };
}

/** 连发 count 条纯文字 */
function sendTexts(n, count, key = KEY) {
  for (let i = 0; i < count; i++) n.note(key, 'tool', Date.now());
}

test('没到阈值不提醒，到阈值提醒一次', () => {
  const { n, logs } = makeNudge();
  sendTexts(n, DEFAULTS.afterTexts - 1);
  assert.equal(n.line(KEY), '', `连发 ${DEFAULTS.afterTexts - 1} 条不该提醒`);
  assert.equal(logs.length, 0);
  n.note(KEY, 'tool');
  const text = n.line(KEY);
  assert.match(text, /【配图提醒】/);
  assert.match(text, new RegExp(`连发了 ${DEFAULTS.afterTexts} 条纯文字`));
  assert.match(text, /单独一条消息/, '必须提醒图和字不能挤一个气泡');
  assert.match(text, /qq_send_meme/, '要给出一步到位的直发工具（2026-10-27：两步操作太啰嗦，她干脆不发）');
  assert.match(text, /qq_send_face/, '最轻的那一档也要提');
  assert.match(text, /不是任务/, '要留退路，别逼她硬发');
  assert.equal(logs.length, 1);
  assert.match(logs[0], /\[sticker-nudge\]/);
});

test('冷却按时间算：提过一次后要等 cool 分钟，但发图会立刻解除', () => {
  // 2026-10-28 复盘：冷却原来按「条数」算，对活跃聊天是反的 ——
  // 越热的时候越该提醒，结果她一整个中午都收不到提醒。
  const { n } = makeNudge();
  sendTexts(n, DEFAULTS.afterTexts);
  assert.match(n.line(KEY), /【配图提醒】/);
  sendTexts(n, 20);
  assert.equal(n.line(KEY), '', '冷却期内不该再提');
  // 她真发了一张 → 冷却立刻解除（明明照做了就不该继续被唠叨，也不该因此哑掉）
  n.note(KEY, 'sticker');
  sendTexts(n, DEFAULTS.afterTexts);
  assert.match(n.line(KEY), /【配图提醒】/, '发过图之后重新攒够，应当能再提');
});

test('冷却时长可配（分钟）', () => {
  const { n } = makeNudge();
  sendTexts(n, DEFAULTS.afterTexts);
  assert.match(n.line(KEY, { nudgeCooldownMinutes: 1 }), /【配图提醒】/);
  // 1 分钟很长，同一时刻不重复
  assert.equal(n.line(KEY, { nudgeCooldownMinutes: 1 }), '');
});

test('发了图/表情就清零，并记下「上次发图是多久前」', () => {
  const { n } = makeNudge();
  sendTexts(n, 20);
  const before = Date.now() - 95 * 60 * 1000; // 95 分钟前发过一张
  assert.equal(n.note(KEY, 'image', before), 'visual');
  assert.equal(n.peek(KEY).texts, 0);
  assert.equal(n.line(KEY), '', '刚发过图不该提醒');
  sendTexts(n, DEFAULTS.afterTexts);
  const text = n.line(KEY);
  assert.match(text, /你上一次发图\/表情是 2 小时前/, '超过 1 小时要用「小时」说');
  assert.equal(n.note(KEY, 'sticker'), 'visual', '收藏表情也算配了图');
  assert.equal(n.peek(KEY).texts, 0);
});

test('语音、拍一拍既不算图也不算纯文字', () => {
  const { n } = makeNudge();
  sendTexts(n, 3);
  assert.equal(n.note(KEY, 'voice'), 'ignored');
  assert.equal(n.note(KEY, 'poke'), 'ignored');
  assert.equal(n.peek(KEY).texts, 3);
  assert.equal(VISUAL_VIAS.has('voice'), false);
  assert.equal(TEXT_VIAS.has('poke'), false);
});

test('阈值可配 + nudge:false 一键关掉', () => {
  const { n } = makeNudge();
  sendTexts(n, 3);
  assert.match(n.line(KEY, { nudgeAfterTexts: 3 }), /【配图提醒】/);
  sendTexts(n, 30);
  assert.equal(n.line(KEY, { nudge: false }), '', 'nudge:false 必须彻底不提');
});

test('现成候选：附 url 和名字，候选张数可配，没预热时只给规则', async () => {
  const { n, fake } = makeNudge();
  sendTexts(n, DEFAULTS.afterTexts);
  const noCand = n.line(KEY);
  assert.ok(!noCand.includes('example.com'), '还没摇到候选时不该出现 url');
  assert.match(noCand, /【配图提醒】/);

  // 摇候选（同一个实例上继续测，用 nudgeCooldownMinutes 保证不被时间冷却挡住）
  const r = await n.refresh({ limit: 3, maxAgeMs: 0 });
  assert.equal(r.ok, true);
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0].random, true, '候选要随机摇，别每次都同两张');

  const text = n.line(KEY, { nudgeCandidates: 2, nudgeCooldownMinutes: 0 });
  assert.match(text, /现成的两张/);
  assert.match(text, /摸摸头/);
  assert.match(text, /qq_send_image/);
  // 每张都要带画面：她看不见图，只有名字就挑不准（2026-10-27 被问住的后遗症）
  assert.match(text, /画面：大肥鱼伸出手轻轻摸头/, '配图提醒里的候选必须带画面描述');
  const urls = text.match(/https:\/\/example\.com\/[abc]\.gif/g) || [];
  assert.equal(urls.length, 2, `nudgeCandidates=2 就该只附两张，实际 ${urls.length}`);
  assert.equal(n.snapshot().suggestions, 3);
});

test('注入会话令牌后，候选是可直接照抄的一行命令（摩擦降到复制）', async () => {
  const { n } = makeNudge();
  await n.refresh({ limit: 2, maxAgeMs: 0 });
  sendTexts(n, DEFAULTS.afterTexts);
  const text = n.line(KEY, {
    nudgeCandidates: 2,
    _nudgeReady: { key: 'private:1234567890', token: 'tok-abc123' },
  });
  // 参数都填好了才算「照抄就能发」；只给 URL 她一次都没真发过（2026-10-27 实测）
  assert.match(text, /qq_send_image\{key:"private:1234567890", token:"tok-abc123", url:"https:\/\/example\.com\/a\.gif"\}/);
  assert.match(text, /照抄/);
  // 没注入令牌时退回成只提示工具名，不能编一个假 token
  const noTok = n.line(KEY, { nudgeCandidates: 1, nudgeCooldownMinutes: 0 });
  assert.ok(!noTok.includes('token:"'), '没有令牌就不该出现 token 字面量');
  assert.match(noTok, /qq_send_image/);
});

test('refresh 在新鲜期内不重复摇（省一次磁盘/网络）', async () => {
  const { n, fake } = makeNudge();
  await n.refresh({ limit: 3, maxAgeMs: 60000 });
  const again = await n.refresh({ limit: 3, maxAgeMs: 60000 });
  assert.equal(again.cached, true);
  assert.equal(fake.calls.length, 1);
  const forced = await n.refresh({ limit: 3, maxAgeMs: 0 });
  assert.equal(forced.cached, false);
  assert.equal(fake.calls.length, 2);
});

test('表情库挂了不影响提醒正文', async () => {
  const { n } = makeNudge({ searchMemes: async () => { throw new Error('网络炸了'); } });
  const r = await n.refresh({ maxAgeMs: 0 });
  assert.equal(r.ok, false);
  sendTexts(n, DEFAULTS.afterTexts);
  const text = n.line(KEY);
  assert.match(text, /【配图提醒】/);
  assert.ok(!text.includes('现成的'));
});

test('seed：从回执文件恢复计数，重启后不误判「她从没发过图」', () => {
  const f = tmpFile('send-receipts.jsonl');
  const t0 = Date.now() - 3600 * 1000;
  const rows = [];
  for (let i = 0; i < 7; i++) rows.push({ t: t0 + i * 1000, key: KEY, via: 'tool', ok: true });
  rows.push({ t: t0 + 8000, key: KEY, via: 'image', ok: true });
  for (let i = 0; i < 3; i++) rows.push({ t: t0 + 9000 + i * 1000, key: KEY, via: 'tool', ok: true });
  rows.push({ t: t0 + 12000, key: 'private:1357924680', via: 'tool', ok: true });
  rows.push('这行是坏的，不该让 seed 崩');
  fs.writeFileSync(f, `${rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n')}\n`, 'utf8');

  const { n } = makeNudge({ receiptsFile: f });
  const res = n.seed();
  assert.equal(res.ok, true);
  assert.equal(res.rows, 12);
  assert.equal(n.peek(KEY).texts, 3, '发过图之后又发了 3 条纯文字');
  assert.equal(n.peek(KEY).lastVisualAt, t0 + 8000);
  assert.equal(n.peek('private:1357924680').texts, 1);
  assert.equal(n.line(KEY), '', '才 3 条，还不到阈值 8');
});

test('seed：没有回执文件时安静返回，不抛', () => {
  const { n } = makeNudge({ receiptsFile: tmpFile('不存在的文件.jsonl') });
  assert.equal(n.seed().ok, false);
  const { n: n2 } = makeNudge();
  assert.equal(n2.seed().ok, false);
});

test('多会话互不干扰', () => {
  const { n } = makeNudge();
  sendTexts(n, DEFAULTS.afterTexts, KEY);
  sendTexts(n, 2, 'private:1357924680');
  assert.match(n.line(KEY), /【配图提醒】/);
  assert.equal(n.line('private:1357924680'), '');
  assert.equal(n.snapshot().keys.length, 2);
});

test('真实规模：112 条纯文字必然触发，且提醒里带出条数', () => {
  const { n } = makeNudge();
  sendTexts(n, 112);
  const text = n.line(KEY);
  assert.match(text, /连发了 112 条纯文字/);
});
