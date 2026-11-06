// 「她知道还剩多少钱」回归。
//
// 2026-10-28 的场景：她嘴里会说"这顿吃的是你的钱"，却报不出一个数字。
// 余额就在本机 DSH 的用量统计里（lastBalance / todayUsage），读出来给她即可。
//
// 这里钉住的都是**真实会踩的坑**：
//   · DSH 正在写文件 → 半截 JSON（读坏不能崩，也不能编一个余额出来）
//   · 字段是 null / 字符串 / 负数 → 不能直接当真
//   · 访客窗口不能看到账上有多少钱
//   · 余额很小时不能显示成 ¥0.00
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { estimateRunway, formatMoney, readUsageBalance, resolveUsageFile } from '../src/usage-balance.js';
import { createLifeStore } from '../src/life-store.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-balance-test-'));
let n = 0;
const tmpFile = (name, content) => {
  const p = path.join(tmpRoot, `${n++}-${name}`);
  if (content !== undefined) fs.writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content), 'utf8');
  return p;
};

const SAMPLE = {
  date: '2026-10-28',
  lastBalance: 8.82779,
  todayUsage: 6.971404,
  dayStart: 15.799194,
  history: { '2026-10-26': 3.447046, '2026-10-27': 5.827991, '2026-10-28': 6.971404 },
  events: [{ ts: 1793180900000, model: 'deepseek-flash', cost: 0.1, tokens: 1000 }],
};

test('读真实结构：余额/今天花费/历史/最后事件都拿到', () => {
  const b = readUsageBalance({ file: tmpFile('usage.json', SAMPLE) });
  assert.equal(b.ok, true);
  assert.equal(b.balance, 8.82779);
  assert.equal(b.todayUsage, 6.971404);
  assert.equal(b.date, '2026-10-28');
  assert.equal(b.history.length, 3);
  assert.deepEqual(b.history.map((r) => r.day), ['2026-10-26', '2026-10-27', '2026-10-28'], '历史要按日期排好');
  assert.equal(b.lastEventAt, 1793180900000);
});

test('文件不存在：安静返回失败，不抛', () => {
  const b = readUsageBalance({ file: tmpFile('不存在.json') });
  assert.equal(b.ok, false);
  assert.match(b.error, /读不到/);
  assert.equal(b.balance, null);
});

test('半截 JSON（DSH 正在写）：当不知道，绝不编余额', () => {
  const b = readUsageBalance({ file: tmpFile('half.json', '{"date":"2026-10-28","lastBalance":8.8') });
  assert.equal(b.ok, false);
  assert.equal(b.balance, null, '半截 JSON 里就算看到 8.8 也不能当数');
  assert.match(b.error, /半截/);
});

test('金额字段是 null/字符串/负数：一律不认', () => {
  const b = readUsageBalance({ file: tmpFile('weird.json', { lastBalance: null, todayUsage: 'abc', history: { a: -5, b: 'x', c: 1.5 } }) });
  assert.equal(b.ok, false);
  assert.equal(b.balance, null);
  assert.equal(b.todayUsage, null);
  assert.deepEqual(b.history.map((r) => r.day), ['c'], '只留合法金额的那天');
});

test('只有花费没有余额：算"拿到部分信息"，不报错也不编余额', () => {
  const b = readUsageBalance({ file: tmpFile('usageonly.json', { todayUsage: 1.2, history: {} }) });
  assert.equal(b.ok, true);
  assert.equal(b.balance, null);
  assert.equal(b.todayUsage, 1.2);
});

test('resolveUsageFile 认 DSH_HOME 和默认 ~/.dsh', () => {
  assert.match(resolveUsageFile({ env: { DSH_HOME: 'C:\\x' } }), /C:\\x.*dshw-usage\.json/);
  assert.match(resolveUsageFile({ env: { USERPROFILE: 'C:\\Users\\a', HOME: 'C:\\Users\\a' } }), /Users\\a.*\.dsh.*dshw-usage\.json/);
});

test('金额显示：小钱不能被显示成 ¥0.00', () => {
  assert.equal(formatMoney(8.82779), '¥8.83');
  assert.equal(formatMoney(0.005), '¥0.0050', '一分钱以下要多给几位，否则看起来像"没钱了"');
  assert.equal(formatMoney(0.5), '¥0.50');
  assert.equal(formatMoney(null), '');
});

test('还能撑几天：按最近几天日均算，没有历史就不瞎估', () => {
  const r = estimateRunway(9, [{ day: 'a', cost: 3 }, { day: 'b', cost: 3 }, { day: 'c', cost: 3 }]);
  assert.equal(r.dailyAvg, 3);
  assert.equal(r.daysLeft, 3);
  assert.equal(r.basis, 3);

  const none = estimateRunway(9, []);
  assert.equal(none.daysLeft, null, '没历史就不给天数，别编');

  const free = estimateRunway(9, [{ day: 'a', cost: 0 }]);
  assert.equal(free.daysLeft, null, '花费全为 0 不能除以 0，也不能算成"能撑无限久"');

  assert.equal(estimateRunway(null, [{ day: 'a', cost: 1 }]).daysLeft, null);

  // 余额已经见底：不说"还能撑 0.0 天"这种空话
  const empty = estimateRunway(0, [{ day: 'a', cost: 3 }]);
  assert.equal(empty.daysLeft, 0);
  assert.equal(empty.empty, true);

  // 花费 0 的日子不能混进均值（否则天数被吹大）
  const mixed = estimateRunway(9, [{ day: 'a', cost: 3 }, { day: 'b', cost: 0 }, { day: 'c', cost: 3 }]);
  assert.equal(mixed.dailyAvg, 3, '0 花费的日子不参与均值');
  assert.equal(mixed.daysLeft, 3);
});

// ══════════════════════ 注入不进访客窗口（钱是隐私）══════════════════════

test('【钱】只出现在主人窗口，访客窗口一个字都不能提', () => {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'life-'));
  const usage = tmpFile('usage-full.json', SAMPLE);
  // 让 life-store 指向我们造的用量文件（DSH_HOME 上没有这个文件，测试不能依赖真机）
  const oldHome = process.env.DSH_HOME;
  const fakeHome = fs.mkdtempSync(path.join(tmpRoot, 'home-'));
  fs.copyFileSync(usage, path.join(fakeHome, '.dshw-usage.json'));
  process.env.DSH_HOME = fakeHome;
  try {
    const store = createLifeStore({ dir, log: () => {} });
    const full = store.promptContext({ scope: 'full', maxChars: 4000 });
    assert.match(full, /【钱】/, '主人窗口必须有【钱】');
    assert.match(full, /还剩 ¥8\.83/);
    assert.match(full, /qq_balance/, '要告诉她细看用哪个工具');
    assert.match(full, /不是准数/, '必须标明这是估算，不能当账务事实');

    const guest = store.promptContext({ scope: 'guest', maxChars: 4000 });
    assert.ok(!guest.includes('【钱】'), '★ 访客窗口绝不能看到账上有多少钱');
    assert.ok(!guest.includes('¥'), '访客窗口连金额符号都不该出现');
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome;
  }
});

test('读不到用量文件时，主人窗口安静地少一行（不破坏整个提示词）', () => {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'life2-'));
  const oldHome = process.env.DSH_HOME;
  process.env.DSH_HOME = fs.mkdtempSync(path.join(tmpRoot, 'emptyhome-'));
  try {
    const store = createLifeStore({ dir, log: () => {} });
    const full = store.promptContext({ scope: 'full', maxChars: 4000 });
    assert.ok(!full.includes('【钱】'), '没有数据就不该有【钱】段');
    assert.ok(!full.includes('还剩 ¥'), '不能编一个余额出来');
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome;
  }
});
