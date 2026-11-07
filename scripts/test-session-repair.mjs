// 会话「外科修复」决策逻辑回归（src/session-repair.js）。
//
// 背景（2026-11-07，两天实测）：会话历史里混进一条结构坏消息后，之后**每个**请求
// 都 400 INVALID_REQUEST，人工只能清空上下文。实测排除了「超限」：
//   出错时 pressure=294,087（窗口 28%）、max_tokens=256,000、合计 55 万（52%）；
//   同一天 726,784 的输入曾正常跑过（更大的成功、更小的失败）。
// 决定性验证：对死会话按「最后一个正常回合」fork 后，同样大小的上下文立刻恢复。
//
// 这个测试钉住三件事：
//   ① fork 点算得对（保住最后一个正常回合、切掉它之后的全部）
//   ② 该不该修的判据足够保守（不把瞬时故障当成历史损坏）
//   ③ 认 400 靠 code/status，不靠 DSH 那句兜底文案
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isInvalidRequestError, pickForkSeq, shouldAttemptRepair } from '../src/session-repair.js';

// 真实数据（session-example 的 turnOutline 片段，2026-11-07 17:39 出事那次）
const REAL_TURNS = [
  { turn: 64, seq: 1304, response: '17 字回复' },
  { turn: 65, seq: 1325, response: '9 字回复' },
  { turn: 66, seq: 1340, response: '正常回复' },
  { turn: 67, seq: 1355, response: '' },
  { turn: 68, seq: 1369, response: '' },
  { turn: 69, seq: 1377, response: '' },
];

// ══════════════════════════ fork 点计算 ══════════════════════════

test('pickForkSeq：真实故障数据 → 切在 turn 67 之前（atSeq=1354）', () => {
  const r = pickForkSeq(REAL_TURNS);
  assert.ok(r, '应该给出 fork 点');
  assert.equal(r.atSeq, 1354, 'turn67.seq(1355) - 1');
  assert.equal(r.lastGoodTurn, 66, '应保住 turn 66「正常回复」');
  assert.equal(r.droppedTurns, 3, '切掉 turn 67/68/69 三个坏回合');
});

test('pickForkSeq：切点必须能保住最后一个正常回合的回复', () => {
  const r = pickForkSeq(REAL_TURNS);
  // atSeq 必须 >= 最后正常回合的 seq（否则连它的 prompt 都保不住）
  assert.ok(r.atSeq >= 1340, 'atSeq 不能小于最后正常回合的 seq');
  // 必须 < 下一个（坏）回合的 seq（否则坏回合又被带进来）
  assert.ok(r.atSeq < 1355, 'atSeq 必须小于第一个坏回合的 seq');
});

test('pickForkSeq：全部回合都成功 → 不 fork（400 可能是配额/网络，别动历史）', () => {
  assert.equal(pickForkSeq([
    { turn: 1, seq: 5, response: '好' },
    { turn: 2, seq: 20, response: '嗯' },
  ]), null);
});

test('pickForkSeq：一次都没成功过 → 不 fork（没有可保住的历史）', () => {
  assert.equal(pickForkSeq([
    { turn: 1, seq: 5, response: '' },
    { turn: 2, seq: 20, response: '  ' },
  ]), null);
});

test('pickForkSeq：空 / 非数组 / 缺字段 → 一律 null，绝不抛错', () => {
  for (const bad of [null, undefined, [], 'x', 42, {}, [null], [{}]]) {
    assert.equal(pickForkSeq(bad), null, `${JSON.stringify(bad)} 应返回 null`);
  }
});

test('pickForkSeq：response 只有空白也算「没回复」', () => {
  const r = pickForkSeq([
    { turn: 1, seq: 5, response: '有回复' },
    { turn: 2, seq: 20, response: '   \n\t ' },
  ]);
  assert.equal(r.atSeq, 19);
  assert.equal(r.lastGoodTurn, 1);
});

test('pickForkSeq：seq 不是安全整数 → null（宁可不修，也不能切错位置）', () => {
  assert.equal(pickForkSeq([
    { turn: 1, seq: 5, response: '好' },
    { turn: 2, seq: 'abc', response: '' },
  ]), null);
  assert.equal(pickForkSeq([
    { turn: 1, seq: 5, response: '好' },
    { turn: 2, seq: NaN, response: '' },
  ]), null);
  assert.equal(pickForkSeq([
    { turn: 1, seq: 5, response: '好' },
    { turn: 2, seq: 1, response: '' },
  ]), null, 'seq<=1 时 atSeq 会变成 0 或负数，不可 fork');
});

test('pickForkSeq：中间有失败、但最后一次成功 → 仍不 fork（不需要动）', () => {
  const r = pickForkSeq([
    { turn: 1, seq: 5, response: '' },
    { turn: 2, seq: 20, response: '成功了' },
  ]);
  assert.equal(r, null, '最后回合是好的，说明链路已恢复，不该再切');
});

// ══════════════════════════ 该不该修 ══════════════════════════

test('shouldAttemptRepair：单次 400 不修（可能只是抖动）', () => {
  assert.equal(shouldAttemptRepair({ streak: 1, attempts: 0 }), false);
});

test('shouldAttemptRepair：连续 2 次才修', () => {
  assert.equal(shouldAttemptRepair({ streak: 2, attempts: 0 }), true);
  assert.equal(shouldAttemptRepair({ streak: 3, attempts: 0 }), true);
});

test('shouldAttemptRepair：修过 2 次仍失败就停手（不是历史问题，交给人）', () => {
  assert.equal(shouldAttemptRepair({ streak: 5, attempts: 2 }), false);
  assert.equal(shouldAttemptRepair({ streak: 5, attempts: 3 }), false);
});

test('shouldAttemptRepair：非法输入一律 false（不能因为 NaN 就去动历史）', () => {
  for (const bad of [
    { streak: NaN, attempts: 0 },
    { streak: 2, attempts: NaN },
    { streak: '2', attempts: '0' },
    { streak: undefined, attempts: undefined },
    {},
  ]) {
    assert.equal(shouldAttemptRepair(bad), false, JSON.stringify(bad));
  }
});

test('shouldAttemptRepair：阈值/上限可配', () => {
  assert.equal(shouldAttemptRepair({ streak: 1, attempts: 0, threshold: 1 }), true);
  assert.equal(shouldAttemptRepair({ streak: 9, attempts: 0, limit: 0 }), false);
});

// ══════════════════════════ 400 判据 ══════════════════════════

test('isInvalidRequestError：认 code/status，不认那句兜底文案', () => {
  assert.equal(isInvalidRequestError({ status: 400 }), true);
  assert.equal(isInvalidRequestError({ code: 'INVALID_REQUEST' }), true);
  assert.equal(isInvalidRequestError({ status: 400, code: 'INVALID_REQUEST', message: 'x' }), true);
  // 兜底文案本身不带 code/status —— 只凭它不能断定是「请求非法」
  assert.equal(isInvalidRequestError({ message: 'DeepSeek Messages request failed (400)' }), false);
});

test('isInvalidRequestError：别的错误码不能误判成 INVALID_REQUEST', () => {
  assert.equal(isInvalidRequestError({ status: 401, code: 'AUTH' }), false);
  assert.equal(isInvalidRequestError({ status: 429, code: 'RATE_LIMIT' }), false);
  assert.equal(isInvalidRequestError({ status: 402, code: 'QUOTA' }), false);
  assert.equal(isInvalidRequestError({ status: 413, code: 'INVALID_REQUEST' }), true, '413 也归到请求非法');
});

test('isInvalidRequestError：null/字符串/数字 → false，不抛错', () => {
  for (const bad of [null, undefined, '', 'error', 42, []]) {
    assert.equal(isInvalidRequestError(bad), false, String(bad));
  }
});
