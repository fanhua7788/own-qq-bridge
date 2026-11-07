// 记忆沉淀定时器（src/memory-consolidation.js）回归。
//
// 背景：她的记忆不能只活在上下文里——上下文会被压缩、被 fork 切段、极端时还会坏掉；
// 而 data/生活/memory.json 在磁盘上。所以每天 23:40 递一句话，让她自己判断
// 「今天有什么值得长期留着」并写进记忆。
//
// 这个测试钉住四件事：
//   ① 一天只投一次（幂等），跨天才再投
//   ② 补发窗口内补投、太晚不补（不能凌晨三点突然叫她写记忆）
//   ③ 投递失败不记已投（下次还会重试）
//   ④ 提示词里必须写明「一条一句话、写短」——
//      因为 layeredMemory 是硬截断：一条超长条目在 900 预算下会被**整条丢弃**（实测）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createMemoryConsolidation, defaultText } from '../src/memory-consolidation.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-consolidation-test-'));
let seq = 0;
const tmpFile = (name) => path.join(tmpRoot, `${seq++}-${name}`);

const at = (y, mo, d, h, mi = 0) => new Date(y, mo - 1, d, h, mi, 0, 0).getTime();

function make(over = {}) {
  const sent = [];
  const m = createMemoryConsolidation({
    statePath: tmpFile('state.json'),
    deliver: async (text) => { sent.push(text); },
    log: () => {},
    ...over,
  });
  return { m, sent };
}

// ══════════════════════════ 触发时机 ══════════════════════════

test('到点投一次（默认 23:40）', async () => {
  const { m, sent } = make();
  const r = await m.tick(at(2026, 11, 7, 23, 40));
  assert.equal(r.ok, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /记忆沉淀/, '文案要有醒目的标题');
});

test('一天只投一次：之后同一天多次 tick 都不重复', async () => {
  const { m, sent } = make();
  await m.tick(at(2026, 11, 7, 23, 40));
  for (const h of [23, 23]) {
    const r = await m.tick(at(2026, 11, 7, h, 55));
    assert.equal(r.skipped, 'done-today');
  }
  assert.equal(sent.length, 1, '同一天不许重复投递');
});

test('跨天再投', async () => {
  const { m, sent } = make();
  await m.tick(at(2026, 11, 7, 23, 40));
  const r = await m.tick(at(2026, 11, 8, 23, 40));
  assert.equal(r.ok, true);
  assert.equal(sent.length, 2);
});

test('没到点不投', async () => {
  const { m, sent } = make();
  const r = await m.tick(at(2026, 11, 7, 22, 0));
  assert.equal(r.skipped, 'not-yet');
  assert.equal(sent.length, 0);
});

test('跨过午夜不补发前一天的（避免凌晨突然叫她写记忆）', async () => {
  const { m, sent } = make({ graceMs: 3 * 3600000 });
  // 注意：跨过午夜后 slotTs 会算到「当天」的 23:40，所以要测同一天内的窗口
  const r = await m.tick(at(2026, 11, 7, 23, 40) + 2.5 * 3600000); // 次日 02:10
  // 次日 02:10 还没到次日的 23:40，所以是 not-yet —— 这是刻意行为（不半夜叫人）
  assert.equal(r.ok, false);
  assert.equal(sent.length, 0, '跨过午夜后不该补发前一天的（避免半夜打扰）');
});

test('同一天内超出补发窗口 → 不补，且标记今天已过', async () => {
  const { m, sent } = make({ graceMs: 3 * 3600000, at: '18:00' });
  const r = await m.tick(at(2026, 11, 7, 22, 30)); // 18:00 + 4.5h > 3h
  assert.equal(r.skipped, 'too-late');
  assert.equal(sent.length, 0);
  // 标记之后同一天不再尝试
  const again = await m.tick(at(2026, 11, 7, 23, 0));
  assert.equal(again.skipped, 'done-today');
});

test('enabled=false 完全不工作', async () => {
  const { m, sent } = make({ enabled: false });
  const r = await m.tick(at(2026, 11, 7, 23, 40));
  assert.equal(r.skipped, 'disabled');
  assert.equal(sent.length, 0);
});

test('投递失败不记已投（下次还会重试）', async () => {
  const { m } = make({
    deliver: async () => { throw new Error('投递被拒绝'); },
  });
  const r = await m.tick(at(2026, 11, 7, 23, 40));
  assert.equal(r.ok, false);
  assert.equal(m.snapshot().lastDay, '', '失败不能记成已投');
});

test('状态落盘：重启后知道今天已经沉淀过', async () => {
  const sp = tmpFile('shared.json');
  const a = make({ statePath: sp });
  await a.m.tick(at(2026, 11, 7, 23, 40));
  assert.ok(fs.existsSync(sp));

  const b = make({ statePath: sp });
  const r = await b.m.tick(at(2026, 11, 7, 23, 50));
  assert.equal(r.skipped, 'done-today');
  assert.equal(b.sent.length, 0);
});

// ══════════════════════════ 文案 ══════════════════════════

test('文案必须强调「一条一句话、写短」——长条目会被整条丢弃', () => {
  const t = defaultText({ now: at(2026, 11, 7, 23, 40) });
  assert.match(t, /一条就一句话|一句话/, '要明确要求短');
  assert.match(t, /整条丢掉|白记|被整条/, '要说明为什么必须短（否则她不知道后果）');
});

test('文案要指导写到哪个分类，并且不硬写', () => {
  const t = defaultText({ now: at(2026, 11, 7, 23, 40) });
  for (const cls of ['promises', 'events', 'people', 'boundaries', 'preferences']) {
    assert.ok(t.includes(cls), `文案应提到 ${cls} 分类`);
  }
  assert.match(t, /别硬写|不用记|没什么值得记/, '要有「不要硬写」的出口，避免记忆被废话灌满');
});

test('文案不带日期以外的时间噪声，长度可控（别把提示词本身写成小作文）', () => {
  const t = defaultText({ now: at(2026, 11, 7, 23, 40) });
  assert.ok(t.length < 1200, `提示词不该过长（当前 ${t.length} 字符）`);
  assert.match(t, /11月7日/, '应点出今天日期，给她时间感');
});

test('buildText 抛错 → 记为失败，不静默成功', async () => {
  const { m, sent } = make({ buildText: () => { throw new Error('炸了'); } });
  const r = await m.tick(at(2026, 11, 7, 23, 40));
  assert.equal(r.ok, false);
  assert.equal(sent.length, 0);
  assert.equal(m.snapshot().lastDay, '');
});
