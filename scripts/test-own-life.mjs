// own-life（定时静默唤醒）+ 活动账本的离线单测。
//
// 为什么 2026-10-26 补这套测试：
//   ① 固定 2.5h 间隔让她每件事都卡在投递那一刻做（实测 18:39 投递 → 18:39 写日记），
//      说说/日记的时间戳整齐得不像人 → 间隔要带抖动，且要能证明抖动落在设定范围内；
//   ② 原来每次投的都是同一段固定文案，她永远挑第一件 → 改成按「今天做过几次」加权抽建议，
//      起始等概率、做多了概率降、每天 0 点归零，这三条都要有断言兜着。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createOwnLife, DEFAULT_TEXT_DAY } from '../src/own-life.js';
import {
  ACTIVITIES,
  NOTHING_LABEL,
  buildOwnLifeText,
  createActivityLedger,
  dayKey,
} from '../src/own-life-activities.js';

const HOUR = 3600 * 1000;
const MIN = 60 * 1000;
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'own-life-test-'));
let tmpN = 0;
const tmpFile = (name) => path.join(tmpRoot, `${tmpN++}-${name}`);
// 基准时间：2026-10-26 10:00（不在安静时段 3–8，也没过半夜档 23:30）
const T0 = new Date(2026, 9, 26, 10, 0, 0, 0).getTime();
const at = (h, m = 0, day = 26) => new Date(2026, 9, day, h, m, 0, 0).getTime();

function makeOwnLife(over = {}) {
  const sent = [];
  const ol = createOwnLife({
    key: 'private:1',
    statePath: tmpFile('own-life.json'),
    deliver: async (text) => {
      if (over.failDeliver) throw new Error('投递被拒绝');
      sent.push(text);
    },
    log: () => {},
    ...over,
  });
  return { ol, sent };
}

function makeLedger(over = {}) {
  return createActivityLedger({ statePath: tmpFile('activity.json'), log: () => {}, ...over });
}

// ══════════════════════════ 触发时机 ══════════════════════════

test('没到间隔不投，到点就投', async () => {
  const { ol, sent } = makeOwnLife({ intervalMs: 2 * HOUR, jitterRatio: 0 });
  assert.equal((await ol.tick(T0)).ok, true, '首次应当立刻投（lastFiredAt=0）');
  assert.equal(sent.length, 1);
  assert.equal((await ol.tick(T0 + 2 * HOUR - MIN)).skipped, 'not-yet');
  assert.equal(sent.length, 1, '差一分钟不该投');
  assert.equal((await ol.tick(T0 + 2 * HOUR)).ok, true);
  assert.equal(sent.length, 2);
});

test('jitterRatio=0 是固定间隔；>0 时严格落在 ±ratio 边界内', async () => {
  const fixed = makeOwnLife({ intervalMs: 2 * HOUR, jitterRatio: 0 });
  await fixed.ol.tick(T0);
  assert.equal(fixed.ol.snapshot().nextFireAt - T0, 2 * HOUR);

  const lo = makeOwnLife({ intervalMs: 2 * HOUR, jitterRatio: 0.35, rng: () => 0 });
  await lo.ol.tick(T0);
  assert.equal(lo.ol.snapshot().nextFireAt - T0, Math.round(2 * HOUR * 0.65), 'rng=0 应当是下界 1.2h');

  const hi = makeOwnLife({ intervalMs: 2 * HOUR, jitterRatio: 0.35, rng: () => 1 });
  await hi.ol.tick(T0);
  assert.equal(hi.ol.snapshot().nextFireAt - T0, Math.round(2 * HOUR * 1.35), 'rng=1 应当是上界 2.8h');

  const mid = makeOwnLife({ intervalMs: 2 * HOUR, jitterRatio: 0.35, rng: () => 0.5 });
  await mid.ol.tick(T0);
  assert.equal(mid.ol.snapshot().nextFireAt - T0, 2 * HOUR, 'rng=0.5 应当正好等于基准间隔');
});

test('连续几次的间隔不全相等（她不像闹钟）', async () => {
  let seed = 7;
  const rng = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const { ol } = makeOwnLife({ intervalMs: 2 * HOUR, jitterRatio: 0.35, rng });
  const gaps = [];
  let now = T0;
  for (let i = 0; i < 6; i++) {
    await ol.tick(now);
    const s = ol.snapshot();
    gaps.push(s.nextFireAt - s.lastFiredAt);
    now = s.nextFireAt;
  }
  assert.equal(gaps.length, 6);
  assert.ok(new Set(gaps).size >= 4, `间隔种类太少：${gaps.join(',')}`);
  for (const g of gaps) {
    assert.ok(g >= 2 * HOUR * 0.65 - 2 && g <= 2 * HOUR * 1.35 + 2, `间隔 ${g}ms 超出 1.2~2.8h`);
  }
});

test('安静时段（3:00–8:00）不叫', async () => {
  const { ol, sent } = makeOwnLife({ intervalMs: 2 * HOUR, quiet: [3, 8] });
  assert.equal((await ol.tick(at(4, 30))).skipped, 'quiet');
  assert.equal((await ol.tick(at(7, 59))).skipped, 'quiet');
  assert.equal(sent.length, 0);
  assert.equal((await ol.tick(at(8, 0))).ok, true, '8 点整应当可以叫');
});

test('每天上限挡住，跨天归零后又能叫', async () => {
  const { ol, sent } = makeOwnLife({ intervalMs: 10 * MIN, maxPerDay: 3, jitterRatio: 0 });
  let now = T0;
  for (let i = 0; i < 3; i++) {
    assert.equal((await ol.tick(now)).ok, true);
    now = ol.snapshot().nextFireAt;
  }
  assert.equal(sent.length, 3);
  assert.equal((await ol.tick(now)).skipped, 'daily-cap');
  assert.equal((await ol.tick(at(10, 0, 27))).ok, true, '第二天应当重新能叫');
  assert.equal(ol.snapshot().firedToday, 1);
});

test('半夜那句一天只发一次，且优先于普通间隔', async () => {
  const { ol, sent } = makeOwnLife({ intervalMs: 2 * HOUR, midnightAt: '23:30', jitterRatio: 0 });
  const r = await ol.tick(at(23, 40));
  assert.equal(r.kind, 'midnight');
  assert.match(sent[0], /半夜/);
  const r2 = await ol.tick(at(23, 50));
  assert.notEqual(r2.kind, 'midnight', '同一天不该再发半夜那句');
  // 第二天还能再来一次
  const r3 = await ol.tick(at(23, 40, 27));
  assert.equal(r3.kind, 'midnight');
});

test('投递失败不计次数（下次还会再试）', async () => {
  const { ol, sent } = makeOwnLife({ intervalMs: 2 * HOUR, failDeliver: true });
  const r = await ol.tick(T0);
  assert.equal(r.ok, false);
  assert.equal(ol.snapshot().firedToday, 0);
  assert.equal(ol.snapshot().lastFiredAt, 0);
  assert.equal(sent.length, 0);
});

test('断电续得上：重启后按状态文件里的 nextFireAt，不补发一堆', async () => {
  const sp = tmpFile('own-life.json');
  const a = makeOwnLife({ intervalMs: 2 * HOUR, jitterRatio: 0, statePath: sp });
  await a.ol.tick(T0);
  assert.ok(fs.existsSync(sp));

  const b = makeOwnLife({ intervalMs: 2 * HOUR, jitterRatio: 0, statePath: sp });
  assert.equal((await b.ol.tick(T0 + 30 * MIN)).skipped, 'not-yet', '重启后不该立刻补发');
  assert.equal((await b.ol.tick(T0 + 2 * HOUR)).ok, true);
  assert.equal(b.sent.length, 1);
});

test('老状态文件没有 nextFireAt 时退回「上次 + 固定间隔」', async () => {
  const sp = tmpFile('own-life.json');
  fs.writeFileSync(sp, JSON.stringify({ lastFiredAt: T0, lastDay: dayKey(T0), firedToday: 1, lastMidnightDay: '' }), 'utf8');
  const { ol, sent } = makeOwnLife({ intervalMs: 2 * HOUR, jitterRatio: 0.35, statePath: sp });
  assert.equal((await ol.tick(T0 + HOUR)).skipped, 'not-yet');
  assert.equal((await ol.tick(T0 + 2 * HOUR)).ok, true);
  assert.equal(sent.length, 1);
});

test('buildText 优先于固定文案；它抛错时退回默认文案', async () => {
  const seen = [];
  const a = makeOwnLife({
    intervalMs: 2 * HOUR,
    maxPerDay: 8,
    buildText: (kind, info) => {
      seen.push(info);
      return `自定义·${kind}·第${info.fireIndex}次·下次${Math.round(info.gapMs / MIN)}分后`;
    },
  });
  await a.ol.tick(T0);
  assert.equal(a.sent[0], '自定义·day·第1次·下次120分后');
  assert.equal(seen[0].kind, 'day');
  assert.equal(seen[0].maxPerDay, 8);
  assert.equal(seen[0].gapMs, 2 * HOUR, 'gapMs 必须和真正落盘的 nextFireAt 是同一个数');
  assert.equal(a.ol.snapshot().nextFireAt - T0, seen[0].gapMs);

  const b = makeOwnLife({ intervalMs: 2 * HOUR, buildText: () => { throw new Error('账本炸了'); } });
  await b.ol.tick(T0);
  assert.equal(b.sent[0], DEFAULT_TEXT_DAY, 'buildText 抛错必须退回默认文案');
});

// ══════════════════════════ 活动账本 ══════════════════════════

test('起始状态：每件事概率完全一样', () => {
  const led = makeLedger();
  const rows = led.weights(T0);
  assert.equal(rows.length, ACTIVITIES.length);
  assert.equal(new Set(rows.map((r) => r.weight)).size, 1, '起始权重必须全等');
  assert.ok(rows.every((r) => r.count === 0));
  const sum = rows.reduce((s, r) => s + r.pct, 0);
  assert.ok(Math.abs(sum - 100) < 1.5, `百分比之和 ${sum} 应当接近 100`);
});

test('做过就降概率：weight = 1/(1+今天次数)', () => {
  const led = makeLedger();
  assert.equal(led.record('mcp__qzone__qzone_post', T0), 'qzone');
  led.record('mcp__qzone__qzone_post', T0);
  const rows = led.weights(T0);
  const q = rows.find((r) => r.id === 'qzone');
  const d = rows.find((r) => r.id === 'diary');
  assert.equal(q.count, 2);
  assert.ok(q.weight < d.weight);
  assert.ok(q.pct < d.pct);
  assert.ok(Math.abs(q.weight / d.weight - 1 / 3) < 1e-9, '做过 2 次应当降到 1/3');
});

test('每天结束（跨天）重置回等概率', () => {
  const led = makeLedger();
  led.record('mcp__qq-diary__qq_write_diary', T0);
  led.record('mcp__qzone__qzone_post', T0);
  assert.equal(led.countOf('diary', T0), 1);
  const nextDay = at(0, 30, 27);
  assert.equal(led.countOf('diary', nextDay), 0, '跨天计数必须归零');
  assert.equal(led.countOf('qzone', nextDay), 0);
  assert.equal(new Set(led.weights(nextDay).map((r) => r.weight)).size, 1, '跨天后回到等概率');
});

test('聊天工具不计进任何活动（qq_send_message 不能刷爆「甩表情包」）', () => {
  const led = makeLedger();
  for (const t of ['mcp__snowluma__qq_send_message', 'mcp__snowluma__qq_wait_for_messages', 'mcp__snowluma__qq_get_unread_messages', 'mcp__snowluma__qq_reply']) {
    assert.equal(led.record(t, T0), null, `${t} 不该被记账`);
  }
  assert.deepEqual(led.counts(T0), Object.fromEntries(ACTIVITIES.map((a) => [a.id, 0])));
  assert.equal(led.record('mcp__snowluma__qq_send_image', T0), 'sticker', '发图才算「甩表情包」');
  assert.equal(led.countOf('sticker', T0), 1);
});

test('每个工具只归属一类活动', () => {
  const seen = new Map();
  for (const a of ACTIVITIES) {
    assert.ok(Array.isArray(a.tools) && a.tools.length, `${a.id} 没有 tools`);
    for (const t of a.tools) {
      assert.equal(seen.has(t), false, `工具 ${t} 同时被归到 ${seen.get(t)} 和 ${a.id}`);
      seen.set(t, a.id);
    }
  }
  assert.ok(seen.size >= ACTIVITIES.length);
});

test('pick 按权重抽：rng 卡边界 + 做过很多次的事几乎抽不到', () => {
  const led = makeLedger();
  assert.equal(led.pick(T0, () => 0).id, ACTIVITIES[0].id);
  assert.equal(led.pick(T0, () => 0.999999).id, ACTIVITIES[ACTIVITIES.length - 1].id);

  for (let i = 0; i < 40; i++) led.record('mcp__qzone__qzone_post', T0);
  let hits = 0;
  const N = 2000;
  for (let i = 0; i < N; i++) if (led.pick(T0, Math.random).id === 'qzone') hits++;
  // 41 件事里做过 40 次的那件权重 1/41 ≈ 2.4%，理论期望 ~49/2000；给到 3 倍上限兜底
  assert.ok(hits < N * 0.075, `做过 40 次的事还被抽到 ${hits}/${N} 次，衰减没生效`);
  const fresh = led.weights(T0).find((r) => r.id === 'diary');
  assert.ok(fresh.pct > 2, '没做过的事概率应当明显更高');
});

test('账本落盘，重新加载后当天计数还在', () => {
  const sp = tmpFile('activity.json');
  const a = createActivityLedger({ statePath: sp, log: () => {} });
  a.record('mcp__qq-life__qq_set_mood', T0);
  a.record('mcp__qq-life__qq_set_mood', T0);
  const b = createActivityLedger({ statePath: sp, log: () => {} });
  assert.equal(b.snapshot().day, dayKey(T0));
  assert.equal(b.countOf('mood', T0), 2);
});

test('backfill：把今天已经做过的事补进账本（不然刚上线时概率是假的）', () => {
  const sp = tmpFile('activity.json');
  const led = createActivityLedger({ statePath: sp, log: () => {} });
  const NOW = at(18, 0); // 假装现在是傍晚，白天那些都算「今天已经发生」
  const entries = [
    { tool: 'mcp__qq-diary__qq_write_diary', time: at(11, 10) },
    { tool: 'mcp__qq-diary__qq_write_diary', time: at(13, 43) },
    { tool: 'mcp__qzone__qzone_post', time: at(17, 9) },
    { tool: 'mcp__snowluma__qq_send_message', time: at(17, 10) },  // 聊天不记账
    { tool: 'mcp__qq-diary__qq_write_diary', time: at(23, 0, 25) }, // 昨天的不算
    { tool: 'mcp__qq-diary__qq_write_diary', time: at(23, 30) },    // 还没发生的不算
  ];
  const r = led.backfill(entries, NOW);
  assert.equal(r.added, 3);
  assert.equal(led.countOf('diary', NOW), 2);
  assert.equal(led.countOf('qzone', NOW), 1);
  const rows = led.weights(NOW);
  assert.ok(rows.find((x) => x.id === 'diary').weight < rows.find((x) => x.id === 'mood').weight, '补过的日记概率应当已经降下去');
  // 补完要落盘：重启后不该再补一遍，也不该丢掉
  const again = createActivityLedger({ statePath: sp, log: () => {} });
  assert.equal(again.countOf('diary', NOW), 2);
  assert.equal(again.backfill(entries, NOW).skipped, 'already-had-today');
  assert.equal(again.countOf('diary', NOW), 2, '重复补不得把计数翻倍');
});

test('backfill：空日志/坏输入安静返回，不抛', () => {
  const led = makeLedger();
  assert.equal(led.backfill([], T0).added, 0);
  assert.equal(led.backfill(null, T0).added, 0);
  assert.equal(led.backfill([{ tool: 'mcp__qq-diary__qq_write_diary' }], T0).added, 0, '没有时间戳的不算');
  assert.equal(led.backfill([{ tool: '不存在的工具', time: T0 }], T0).added, 0);
});

test('backfill 之后再 record，计数接着涨', () => {
  const led = makeLedger();
  led.backfill([{ tool: 'mcp__qzone__qzone_post', time: at(9, 0) }], T0);
  assert.equal(led.record('mcp__qzone__qzone_post', T0), 'qzone');
  assert.equal(led.countOf('qzone', T0), 2);
});

test('backfill：工具日志里的 ISO 时间戳也认（桥接写的就是这种）', () => {
  const led = makeLedger();
  const NOW = at(18, 0);
  const isoLocal = (h, m) => new Date(2026, 9, 26, h, m).toISOString();
  const r = led.backfill([
    { tool: 'mcp__qq-diary__qq_write_diary', time: isoLocal(11, 10) },
    // UTC 09:09 = 本地 17:09（东八区）→ 算今天
    { tool: 'mcp__qzone__qzone_post', time: '2026-10-26T09:09:00.000Z' },
    // UTC 15:00（25 日）= 本地 25 日 23:00 → 昨天，不算
    { tool: 'mcp__qq-diary__qq_write_diary', time: '2026-10-25T15:00:00.000Z' },
    { tool: 'mcp__qq-diary__qq_write_diary', time: '不是时间' },
  ], NOW);
  assert.equal(r.added, 2, 'ISO 字符串时间必须能被解析');
  assert.equal(led.countOf('diary', NOW), 1);
  assert.equal(led.countOf('qzone', NOW), 1);
});

// ══════════════════════════ 动态文案 ══════════════════════════

test('白天文案：抽中的建议 + 账本 + 全菜单 + 别卡点', () => {
  const led = makeLedger();
  led.record('mcp__qzone__qzone_post', T0);
  const text = buildOwnLifeText({
    kind: 'day', ledger: led, now: T0, fireIndex: 3, maxPerDay: 8, rng: () => 0.5, delayMin: 10, delayMax: 40,
  });
  assert.match(text, /现在是你的时间，没人找你/);
  assert.match(text, /今天第 3 次叫你，一天最多 8 次/);
  assert.match(text, /【这次抽到的建议】/);
  assert.match(text, /起始概率一样/);
  assert.match(text, /0 点全部归零/);
  assert.match(text, /发条说说（今天 1 次）/, '菜单要显示今天做过几次');
  assert.match(text, /【别卡点】/);
  assert.match(text, /qq_remind_set/);
  assert.ok(text.includes(NOTHING_LABEL), '必须留着「什么都不干」这条退路');
  assert.match(text, /不用回我，也不用汇报/);
  for (const a of ACTIVITIES) {
    const head = a.label.split('（')[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(text, new RegExp(head), `菜单里少了「${a.label}」`);
  }
});

test('半夜文案：换成半夜口吻，不鼓励发给他，也不催「别卡点」', () => {
  const led = makeLedger();
  const text = buildOwnLifeText({ kind: 'midnight', ledger: led, now: at(23, 40), rng: () => 0.5 });
  assert.match(text, /半夜了/);
  assert.match(text, /别给他和别人发消息/);
  assert.ok(!text.includes('甩张表情包给他'), '半夜菜单里不该出现「甩表情包给他」');
  assert.ok(!text.includes('【别卡点】'), '半夜那次不用再讲别卡点');
  assert.match(text, /不用回我，也不用汇报/);
});

test('延迟建议落在 delayMin~delayMax 之间', () => {
  const led = makeLedger();
  for (const rng of [() => 0, () => 0.5, () => 0.999]) {
    const text = buildOwnLifeText({ kind: 'day', ledger: led, now: T0, rng, delayMin: 10, delayMax: 40 });
    const m = text.match(/过 (\d+) 分钟左右再做/);
    assert.ok(m, '没有「过 N 分钟再做」这句');
    const d = Number(m[1]);
    assert.ok(d >= 10 && d <= 40, `延迟 ${d} 分钟超出 10~40`);
  }
});

test('没有账本时返回空串（own-life 会退回固定文案）', () => {
  assert.equal(buildOwnLifeText({}), '');
  assert.equal(buildOwnLifeText({ kind: 'day' }), '');
});

test('端到端：own-life 投出去的就是带账本的动态文案', async () => {
  const led = makeLedger();
  led.record('mcp__qq-diary__qq_write_diary', T0);
  const { ol, sent } = makeOwnLife({
    intervalMs: 2 * HOUR,
    jitterRatio: 0.35,
    maxPerDay: 8,
    buildText: (kind, info) => buildOwnLifeText({
      kind, ledger: led, now: info.now, fireIndex: info.fireIndex, maxPerDay: info.maxPerDay,
    }),
  });
  await ol.tick(T0);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /【这次抽到的建议】/);
  assert.match(sent[0], /写日记（今天 1 次）/);
  // 她真去做了 → 账本记账 → 下次这件事概率更低
  assert.equal(led.record('mcp__qzone__qzone_post', T0 + MIN), 'qzone');
  await ol.tick(ol.snapshot().nextFireAt);
  assert.equal(sent.length, 2);
  assert.match(sent[1], /发条说说（今天 1 次）/);
});
