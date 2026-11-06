// `qq_wait_for_messages` 基线语义回归。
//
// 2026-10-29 真实故障（21:46-21:49，主人原话：「对话被中断、重新注入上下文开始新对话」）：
//
//   21:46:56  他发 seq322「没打完」
//   21:47:02  她被唤醒，开始回合
//   21:47:07  他发 seq323「明天给你冲白饭」  ← 进了 unread，**但她那时还没看到**
//   21:47:08  她发「行，那你打，打完跟我说一声」（只回应了 322）
//   21:47:12  她挂 qq_wait_for_messages(timeoutMs=120000)
//   21:49:18  等满 120 秒超时，才终于读到 seq323
//   21:49:25  开了新回合 —— 他后面的「好」又落进下一轮
//
// 根因：messages 等待的 baseline 用的是 `st.lastUnreadSeq`（此刻 = 323），
// 判断条件是 `nowSeq - baseline >= minNew` → `323 - 323 = 0`，**永远不成立**。
// 于是「开始等待时手上还没读过的话」被完全忽略，白等满整个预算。
//
// 修法：baseline 改用 `readThroughSeqV2(st)`（真正**交给她看过**的高水位）。
//
// 这里用「复刻判定 + 源码契约」两道验证：走真实 HTTP 不可行
// （startConsoleServer 是阻塞式监听，测试里起不来）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

/**
 * 复刻「等待要不要立刻返回」的核心判定。
 * 等待循环里的原始判据就是 `lastUnreadSeq - baseline >= minNew`。
 */
function shouldReturnImmediately({ readThroughSeq, lastUnreadSeq, minNew = 1, baselineMode }) {
  const baseline = baselineMode === 'old'
    ? lastUnreadSeq     // 旧：最新消息 seq
    : readThroughSeq;   // 新：交给她的水位
  return lastUnreadSeq - baseline >= minNew;
}

test('★ 核心：开始等待时已有未读，旧逻辑干等满、新逻辑立即返回', () => {
  // 21:47 那次的状态：他发的 323 已经在 unread，但她还没看过（水位 322）
  const state = { readThroughSeq: 322, lastUnreadSeq: 323, minNew: 1 };

  assert.equal(shouldReturnImmediately({ ...state, baselineMode: 'old' }), false,
    '旧逻辑：323-323=0 永不成立 —— 这就是白等 120 秒的原因');
  assert.equal(shouldReturnImmediately({ ...state, baselineMode: 'new' }), true,
    '新逻辑：323-322=1 成立 —— 立刻把没看过的话交给她');
});

test('确实没有未读时，新逻辑也不能退化成立即返回（否则等待等于没有）', () => {
  const state = { readThroughSeq: 323, lastUnreadSeq: 323, minNew: 1 };
  assert.equal(shouldReturnImmediately({ ...state, baselineMode: 'new' }), false,
    '没有未读时应当正常等待，不能立即返回');
});

test('等待期间来了新消息 → 新逻辑会返回（这才是"等到新消息"该有的行为）', () => {
  const state = { readThroughSeq: 323, lastUnreadSeq: 324, minNew: 1 };
  assert.equal(shouldReturnImmediately({ ...state, baselineMode: 'new' }), true,
    '水位 323、最新 324 → 有 1 条没看过，应当返回');
  // ★ 副发现：旧逻辑在这里**也是坏的** —— baseline=lastUnreadSeq=324 → 324-324=0 不成立。
  //   也就是说旧实现不是"等到新消息才返回"，而是"永远等满超时"，只靠超时兜底。
  //   这正是她每次都要等满 120 秒、然后你下一句又落进新回合的原因。
  assert.equal(shouldReturnImmediately({ ...state, baselineMode: 'old' }), false,
    '旧实现连"等待期间来新消息"都判不出来（只会等到超时）');
});

test('minNewMessages 仍按"比水位多出几条"计算', () => {
  // 手上已有 1 条未读，但他要 minNew=2 → 不该立刻返回
  assert.equal(shouldReturnImmediately({ readThroughSeq: 322, lastUnreadSeq: 323, minNew: 2, baselineMode: 'new' }), false,
    'minNew=2 时要等够 2 条');
  // 有 2 条未读 → 返回
  assert.equal(shouldReturnImmediately({ readThroughSeq: 322, lastUnreadSeq: 324, minNew: 2, baselineMode: 'new' }), true);
});

// ══════════════════════ 源码契约：必须真的改成水位 ══════════════════════

test('源码里 messages 等待的 baseline 已改用 readThroughSeqV2（不是 lastUnreadSeq）', () => {
  const src = fs.readFileSync(path.join(root, 'src/bridge.js'), 'utf8');
  const anchor = src.indexOf('const requestSeq = st.lastUnreadSeq || 0;');
  assert.ok(anchor > 0, '找不到 requestSeq 定义，模板变了？');
  const nearby = src.slice(anchor, anchor + 1200);
  assert.match(nearby, /const baseline = canReadBuffers \? readThroughSeqV2\(st\) : requestSeq/,
    'baseline 必须用 readThroughSeqV2 —— 用 lastUnreadSeq 会让"手上已有的未读"永远等不到');
  assert.ok(!/const baseline = replyWait && .*? : requestSeq;/.test(src),
    '旧的那行 `replyWait && … ? readThroughSeqV2 : requestSeq` 不该还在');
});

test('等到新消息后仍按 quietMs 收口（连续发消息时不能抢话）', () => {
  const src = fs.readFileSync(path.join(root, 'src/bridge.js'), 'utf8');
  assert.match(src, /while \(Date.now\(\) - lastNewAt < quietMs/, '等到新消息后仍要按 quietMs 静默再返回');
});
