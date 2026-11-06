// 每周课表核对定时器（src/weekly-schedule.js）回归。
//
// 背景（2026-11-04）：他的课表是**按周次变化**的 —— 示例日程A 5-9 周、
// 示例日程B 9-16 周、示例日程C 6-9 周。
// 而她的记忆是静态快照：第 9 周记下的"今天有示例日程"，到第 10 周就不成立了。
// 她不会自己意识到周次翻篇，于是照旧记忆继续答错 —— 这是"记忆会出错"的另一半。
//
// 所以每周一早上给她一条静默提示：这周第几周 + 让她核对哪些课这周不开了。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DEFAULT_ANCHOR, createWeeklySchedule, defaultText, weekOf } from '../src/weekly-schedule.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-schedule-test-'));
let n = 0;
const tmpFile = (name) => path.join(tmpRoot, `${n++}-${name}`);

// 基准：2026-11-02（周一）是第 9 周
const MON_W9 = new Date(2026, 10, 2, 7, 50, 0, 0).getTime();   // 11/2 周一 07:50
const at = (y, mo, d, h, mi = 0) => new Date(y, mo - 1, d, h, mi, 0, 0).getTime();

function makeWs(over = {}) {
  const sent = [];
  const ws = createWeeklySchedule({
    statePath: tmpFile('weekly.json'),
    deliver: async (text) => { sent.push(text); },
    log: () => {},
    ...over,
  });
  return { ws, sent };
}

// ══════════════════════════ 周次计算 ══════════════════════════

test('weekOf：按基准点算周次，周一到周日同属一周', () => {
  // 2026-11-02 周一 ~ 11-08 周日 = 第 9 周
  assert.equal(weekOf(at(2026, 11, 2, 12)), 9);
  assert.equal(weekOf(at(2026, 11, 4, 12)), 9, '11/4 周三仍是第 9 周');
  assert.equal(weekOf(at(2026, 11, 8, 23)), 9, '11/8 周日仍是第 9 周');
  // 下一周
  assert.equal(weekOf(at(2026, 11, 9, 0)), 10, '11/9 周一起就是第 10 周');
  assert.equal(weekOf(at(2026, 11, 16, 12)), 11);
  assert.equal(weekOf(at(2026, 11, 23, 12)), 11 + 1);
  // ⚠️ 周日 23:59 不能滚到下一天（常见 off-by-one）
  assert.equal(weekOf(at(2026, 11, 8, 23, 59)), 9);
  assert.equal(weekOf(at(2026, 11, 9, 0, 1)), 10);
});

test('weekOf：学期开始前的过去周次也能算（可返回 < 基准周）', () => {
  assert.equal(weekOf(at(2026, 10, 26, 12)), 8, '10/26 那周是第 8 周');
  assert.equal(weekOf(at(2026, 10, 19, 12)), 7);
});

test('weekOf：自定义基准点生效', () => {
  const anchor = { weekStart: '2026-09-07', week: 1 };
  assert.equal(weekOf(at(2026, 9, 7, 12), anchor), 1, '基准那一周就是第 1 周');
  assert.equal(weekOf(at(2026, 11, 2, 12), anchor), 9, '9/7 起算，11/2 正好是第 9 周');
});

// ══════════════════════════ 触发时机 ══════════════════════════

test('不在设定那天不投递（默认周一）', async () => {
  const { ws, sent } = makeWs();
  // 周二到周日都不该投
  for (const d of [3, 4, 5, 6, 7, 8]) {
    const r = await ws.tick(at(2026, 11, d, 8));
    assert.equal(r.skipped, 'wrong-day', `11/${d} 不该投递`);
  }
  assert.equal(sent.length, 0);
});

test('周一到点投递，并且文案里算好了周次', async () => {
  const { ws, sent } = makeWs();
  const r = await ws.tick(MON_W9);
  assert.equal(r.ok, true);
  assert.equal(r.week, 9);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /第 9 周/, '文案要写出第几周');
  assert.match(sent[0], /2026-11-02/, '要写出本周一日期');
  // 真正有价值的部分：提醒她核对哪些课会开/停
  assert.match(sent[0], /示例日程A/, '要点名会中途停的课');
  assert.match(sent[0], /示例日程B/);
  assert.match(sent[0], /memory_write|qq_life_memory/, '要告诉她怎么更新记忆');
});

test('一周只投一次（幂等），跨周才会再投', async () => {
  const { ws, sent } = makeWs();
  await ws.tick(MON_W9);
  assert.equal(sent.length, 1);
  // 同一周再 tick 多次都不该重复
  for (const h of [9, 12, 18, 23]) {
    const r = await ws.tick(at(2026, 11, 2, h));
    assert.equal(r.skipped, 'done-this-week');
  }
  assert.equal(sent.length, 1, '同一周不许重复投递');
  // 下周一的同一时刻 → 再投一次，且周次 +1
  const next = await ws.tick(at(2026, 11, 9, 7, 50));
  assert.equal(next.ok, true);
  assert.equal(next.week, 10);
  assert.equal(sent.length, 2);
});

test('错过当日时刻但在补发窗口内 → 补一次（周一 18:00 仍算）', async () => {
  const { ws, sent } = makeWs({ graceMs: 12 * 3600000 });
  const r = await ws.tick(at(2026, 11, 2, 18));
  assert.equal(r.ok, true, '12 小时窗口内应当补发');
  assert.equal(sent.length, 1);
});

test('超过补发窗口 → 这周跳过，不补（周三突然说"这周第几周"会很怪）', async () => {
  const { ws, sent } = makeWs({ graceMs: 12 * 3600000 });
  const r = await ws.tick(at(2026, 11, 2, 21)); // 07:50 + 12h = 19:50 之后
  assert.notEqual(r.ok, true);
  assert.equal(sent.length, 0, '超窗口不该补发');
});

test('投递失败不记已投（下次还会重试）', async () => {
  const { ws } = makeWs({
    statePath: tmpFile('w2.json'),
    deliver: async () => { throw new Error('投递被拒绝'); },
  });
  const r = await ws.tick(MON_W9);
  assert.equal(r.ok, false);
  assert.equal(ws.snapshot().lastWeekKey, '', '失败不能记成已投');
});

test('enabled=false 完全不工作', async () => {
  const { ws, sent } = makeWs({ enabled: false });
  const r = await ws.tick(MON_W9);
  assert.equal(r.skipped, 'disabled');
  assert.equal(sent.length, 0);
});

test('状态落盘：重启后知道这周投过了，不会补第二遍', async () => {
  const sp = tmpFile('w3.json');
  const a = makeWs({ statePath: sp });
  await a.ws.tick(MON_W9);
  assert.equal(a.sent.length, 1);
  assert.ok(fs.existsSync(sp), '状态文件要落盘');

  const b = makeWs({ statePath: sp });
  const r = await b.ws.tick(at(2026, 11, 2, 20));
  assert.equal(r.skipped, 'done-this-week', '重启后不该重复投递');
  assert.equal(b.sent.length, 0);
});

// ══════════════════════════ 文案 ══════════════════════════

test('defaultText 把周次和日期都算好；没有"第几周"的废话给他说', () => {
  const t = defaultText({ week: 10, monday: '2026-11-09' });
  assert.match(t, /第 10 周/);
  assert.match(t, /2026-11-09/);
  // 提醒她别把"第几周"讲给他听
  assert.match(t, /不用报|直接说/);
  // 空的周次也不能编
  assert.ok(t.includes('5-9周') || t.includes('5-9 周'), '要点名 5-9 周这类会停的课');
});

test('buildText 抛错不影响投递（退回默认文案）', async () => {
  const { ws, sent } = makeWs({ buildText: () => { throw new Error('炸了'); }, statePath: tmpFile('w4.json') });
  const r = await ws.tick(MON_W9);
  // 抛错时应记失败、不静默成功
  assert.equal(r.ok, false);
  assert.equal(sent.length, 0);
});
