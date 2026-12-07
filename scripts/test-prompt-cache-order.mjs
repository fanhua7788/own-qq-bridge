// 提示词段顺序的「缓存前缀稳定性」回归。
//
// 事故（2026-11-09）：缓存命中率从 99.5% 崩到 79.8%，未命中从 60 万涨到 834 万（13.9 倍）。
// 单轮从 3 秒变成 30 分钟 → 她的回合迟迟不结束 → 桥接判「会话繁忙」→
// 他发的三条消息全被暂存、一句都没回。
//
// 根因：provider 的 prompt cache 是**前缀匹配**，从第一条不同的 token 起，后面全部失效。
// 原来把「每轮都变」的内容放在第 7~11 位（配图提醒随机、剩余静默秒数每轮变），
// 一旦变化就把后面 12 段（记忆/日记/生活/时间感 ≈ 40 万 token）全部重算。
// 实测特征：hit 稳定在 ~24k（前面几段），miss 40 万（后面全部）。
//
// 这个测试**直接读 bridge.js 源码**，检查 base 的拼接顺序：
// 静态段必须排在动态段之前。这样以后有人调顺序会被立刻打回。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

const SRC = fs.readFileSync(new URL('../src/bridge.js', import.meta.url), 'utf8');

/** 从源码里取出提示词 `const base = roleLine + ...;` 那一段拼好的顺序 */
function baseOrder() {
  // ⚠️ 源码里有多个 `const base =`（语音库路径解析也有一个），必须按 roleLine 定位。
  // 拼接跨多行、中间还有注释，所以从 `const base = roleLine` 抓到第一个 `;` 为止。
  const start = SRC.indexOf('const base = roleLine');
  assert.ok(start >= 0, '必须能找到 `const base = roleLine ...`（提示词拼接）');
  const end = SRC.indexOf(';', start);
  assert.ok(end > start, 'base 拼接必须以便于 `;` 结束');
  const expr = SRC.slice(start, end);
  return (expr.match(/(\w+Line)\b/g) || []);
}

// 每轮都可能变的段：必须排在末尾
const VOLATILE = ['mediaNudgeLine', 'replyLine', 'statusLine', 'wakeLine', 'lifeLine', 'timeSenseLine'];
// 完全静态 / 每天级才变的段：必须排在前面
const STABLE = ['roleLine', 'identityLine', 'antiAiLine', 'proactiveLine', 'idleMenuLine', 'preSleepLine', 'stickerStrategyLine'];

test('base 里必须能找到拼接顺序（防源码结构变化后测试失效）', () => {
  const order = baseOrder();
  assert.ok(order.length >= 15, `拼接段数太少（${order.length}），可能解析失败`);
});

test('每轮都变的段必须全部排在「最后一个静态段」之后', () => {
  const order = baseOrder();
  // 找一个静态段的位置作为分界线（用 stickerStrategyLine，它是静态的且原来在第 7 位）
  const boundary = order.indexOf('stickerStrategyLine');
  assert.ok(boundary >= 0, 'stickerStrategyLine 必须在 base 里（静态段）');

  for (const name of VOLATILE) {
    const idx = order.indexOf(name);
    assert.ok(idx >= 0, `${name} 必须在 base 里`);
    assert.ok(idx > boundary,
      `${name} 是每轮都变的段，必须排在静态段之后（当前第 ${idx + 1} 位，分界在第 ${boundary + 1} 位）——`
      + `放在前面会让它之后的全部 token 缓存失效`);
  }
});

test('静态段必须排在动态段之前（整体方向不能反）', () => {
  const order = baseOrder();
  const firstVolatile = Math.min(...VOLATILE.map((n) => order.indexOf(n)).filter((i) => i >= 0));
  for (const name of STABLE) {
    const idx = order.indexOf(name);
    assert.ok(idx >= 0, `${name} 必须在 base 里`);
    assert.ok(idx < firstVolatile,
      `${name} 是稳定段，必须排在第一个动态段之前（当前第 ${idx + 1} 位，第一个动态段在第 ${firstVolatile + 1} 位）`);
  }
});

test('timeSenseLine 必须在最末尾（时间每轮都变，放最后失效范围最小）', () => {
  const order = baseOrder();
  assert.equal(order[order.length - 1], 'timeSenseLine',
    `最后一个拼接段应该是 timeSenseLine（当前是 ${order[order.length - 1]}）`);
});

test('sticker 已拆成「静态策略 + 动态候选」两段（不能再合成一段）', () => {
  // 合并成一段的话，候选表情一变就废掉后面全部缓存
  assert.ok(SRC.includes('stickerStrategyLine'), '应有静态的 stickerStrategyLine');
  assert.ok(SRC.includes('stickerContextLine'), '应有独立的 stickerContextLine');
  assert.ok(!/const base =[^;]*\bstickerLine\b/.test(SRC), 'base 里不该再有合并的 stickerLine');
});

test('mediaNudgeLine（配图提醒，随机候选）不能排在记忆/日记之前', () => {
  const order = baseOrder();
  const nudge = order.indexOf('mediaNudgeLine');
  for (const name of ['memoryLine', 'diaryLine']) {
    const idx = order.indexOf(name);
    if (idx < 0) continue; // 段可能被条件省略
    assert.ok(nudge > idx,
      `${name} 每天才变一次，应排在每轮都变的 mediaNudgeLine 之前（memory=${idx + 1}, nudge=${nudge + 1}）`);
  }
});
