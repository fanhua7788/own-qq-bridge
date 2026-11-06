// 「补发不能重复注入已经看过的消息」回归。
//
// 2026-10-29 真实故障（19:30-19:35 那段）：
//   19:30:29  她挂起等待 → 整个回合占着 pendingWakeKey
//   19:30:38  他发「吃得好爽」(seq317)        → 会话繁忙，暂存
//   19:30:50  他发「膝盖没疼的感觉了」(seq318) → 会话繁忙，暂存
//   19:30:58  她结束等待，用回合开头看到的上下文回了话
//   19:33:06  她 mark_read throughSeq=317（317 已读走）
//   19:33:08  补发 seq317 → **却又被注入一次**
//   19:35:46  补发 seq318 → 判「已被处理，跳过」
//
// 同一批消息一次补发一次跳过 = 他看到的「我后面说的话变成了她的下一轮」。
//
// 根因：`stillRelevant` 原来写成 `unread.some(m => m.seq >= item.seq)`，
// 把"队列里有比它新的消息"误当成"它还需要处理"。318>=317 成立 → 补发了已读过的 317。
//
// 修法（① + A）：
//   · ① 必须**这条本身**；不是"有更新的"；
//   · A 再加一条：她已经看过/水位已越过这条 ⇒ 也不补（等待返回的 newMessages
//     已经把它呈现给她了，再补就是把同一句话再说一遍）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const KEY = 'private:123';

/** 造一个「繁忙期间暂存了唤醒」的状态，再调用补发 */
function setupPending(h, { pending, unread, watermark = 0, seen = [] }) {
  const st = h.getSocialV2State(KEY);
  st.pendingWakeReasons = pending;
  st.unread = unread;
  st.lastReadThroughSeq = watermark;
  st.lastUnreadSeq = Math.max(0, ...unread.map((m) => Number(m.seq) || 0));
  st.modelSeenSeqs = new Set(seen);
  return st;
}

const msg = (seq, text = 'x') => ({ seq, text, time: Date.now(), isSelf: false, messageId: String(seq) });

test('① 核心：队列里有更新的消息，不能因此补发一条已经读过的', async () => {
  const h = await bridgeHarness({ config: { socialV2: { sticker: { enabled: false } } } });
  try {
    // 复现 19:33:08：unread 只剩 318，要补的是 317（已被 mark_read 读走，水位 317）
    setupPending(h, { pending: [{ reason: 'private', seq: 317 }], unread: [msg(318)], watermark: 317 });
    const r = h.replayPendingWakeReasonsV2(KEY);
    // 关键是**不能**是 'replayed'：317 已经读过了，再补就是把同一句话再说一遍。
    // 具体归类为 already-seen（水位越过）而不是 skipped，两者都不补发，都正确。
    assert.notEqual(r.action, 'replayed', `317 已读走，绝不能补发；实际 ${JSON.stringify(r)}`);
    assert.equal(r.action, 'already-seen');
    assert.equal(h.getSocialV2State(KEY).pendingWakeReasons.length, 0, '处理过的队列项要弹出');
  } finally { await h.close(); }
});

test('② 真正还没读到的消息，必须正常补发', async () => {
  const h = await bridgeHarness({ config: { socialV2: { sticker: { enabled: false } } } });
  try {
    setupPending(h, { pending: [{ reason: 'private', seq: 318 }], unread: [msg(318)], watermark: 317 });
    const r = h.replayPendingWakeReasonsV2(KEY);
    assert.equal(r.action, 'replayed', '318 还在 unread 且没读过，必须补发');
  } finally { await h.close(); }
});

test('A：她已经在本回合看过（modelSeenSeqs 命中）就不重复注入', async () => {
  const h = await bridgeHarness({ config: { socialV2: { sticker: { enabled: false } } } });
  try {
    // 场景：等待返回把 317 放在 newMessages 里给她了（记进 modelSeenSeqs），
    // 但她还没 mark_read（所以 317 仍在 unread）。这时补发同样是重复。
    setupPending(h, { pending: [{ reason: 'private', seq: 317 }], unread: [msg(317)], watermark: 0, seen: [317] });
    const r = h.replayPendingWakeReasonsV2(KEY);
    assert.equal(r.action, 'already-seen', `她已看过 317，不该再注入；实际 ${JSON.stringify(r)}`);
  } finally { await h.close(); }
});

test('A：水位（持久化的 lastReadThroughSeq）越过这条也算看过', async () => {
  const h = await bridgeHarness({ config: { socialV2: { sticker: { enabled: false } } } });
  try {
    // modelSeenSeqs 重启就丢，所以还要认持久化水位
    setupPending(h, { pending: [{ reason: 'private', seq: 300 }], unread: [msg(300)], watermark: 300, seen: [] });
    const r = h.replayPendingWakeReasonsV2(KEY);
    assert.equal(r.action, 'already-seen', '水位已到 300，说明她读过');
  } finally { await h.close(); }
});

test('连发两条、她只看到第一条 → 第二条仍要补发（不能一锅端）', async () => {
  const h = await bridgeHarness({ config: { socialV2: { sticker: { enabled: false } } } });
  try {
    setupPending(h, {
      pending: [{ reason: 'private', seq: 317 }, { reason: 'private', seq: 318 }],
      unread: [msg(317), msg(318)],
      watermark: 317,
      seen: [317],
    });
    const first = h.replayPendingWakeReasonsV2(KEY);
    assert.equal(first.action, 'already-seen', '317 看过了应跳过');
    const second = h.replayPendingWakeReasonsV2(KEY);
    assert.equal(second.action, 'replayed', '★ 318 还没看过，必须补发（别把整批都吞掉）');
  } finally { await h.close(); }
});

test('定时器类唤醒与未读无关，不受这条判断影响', async () => {
  const h = await bridgeHarness({ config: { socialV2: { sticker: { enabled: false } } } });
  try {
    setupPending(h, { pending: [{ reason: 'replyCheck', seq: 0 }], unread: [], watermark: 5 });
    const r = h.replayPendingWakeReasonsV2(KEY);
    assert.equal(r.action, 'timer', 'replyCheck 是定时器类，必须走 timer 分支');
  } finally { await h.close(); }
});

test('空队列时安静返回 null（不炸）', async () => {
  const h = await bridgeHarness({ config: { socialV2: { sticker: { enabled: false } } } });
  try {
    const st = h.getSocialV2State(KEY);
    st.pendingWakeReasons = [];
    assert.equal(h.replayPendingWakeReasonsV2(KEY), null);
    st.pendingWakeReasons = undefined;
    assert.equal(h.replayPendingWakeReasonsV2(KEY), null);
  } finally { await h.close(); }
});
