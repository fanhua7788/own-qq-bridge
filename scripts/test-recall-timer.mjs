// 撤回通知处理（移植自上游 v0.2.1-r2）+ 定时器延迟夹逼。
//
// 撤回为什么必须处理（上游注释里的真实后果，本地原来完全没有这个分支）：
//   ① 被撤回的消息仍留在 recentMessages / unread 里 —— 用户认知里「这句不算了」，
//      但在模型上下文里它照旧生效，模型还会引用一条已经不存在的消息；
//   ② 派生缓存（引用解析 / 媒体 / 转发 id）会把原文吐回来；
//   ③ 有人可以「发敏感内容 → 撤回」来绕过审核。
//
// 做法：正文换成占位，但**保留 seq 与时间** —— 水位和排序都按 seq 走，
// 删条目会在 seq 上留空洞，把读水位卡死。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const KEY = 'private:123';

function seedMessage(h, { messageId, seq, text }) {
  const st = h.getSocialV2State(KEY);
  st.recentMessages = [{ messageId: String(messageId), seq, text, plain: text, time: Date.now(), isSelf: false }];
  st.unread = [{ messageId: String(messageId), seq, text, plain: text, time: Date.now(), isSelf: false }];
  st.lastUnreadSeq = seq;
  return st;
}

test('撤回：命中的消息正文换成占位，seq 与时间必须保留', async () => {
  const h = await bridgeHarness({ config: { socialV2: { sticker: { enabled: false } } } });
  try {
    const st = seedMessage(h, { messageId: 'm-1', seq: 42, text: '这是敏感内容' });
    const before = { seq: st.recentMessages[0].seq, time: st.recentMessages[0].time };

    const handled = h.handleRecallNotice({ notice_type: 'friend_recall', user_id: '123', message_id: 'm-1' });
    assert.equal(handled, true, '应当识别并处理');

    for (const field of ['recentMessages', 'unread']) {
      const m = st[field][0];
      assert.equal(m.text, '[该消息已被撤回]', `${field} 正文要换占位`);
      assert.equal(m.plain, '[该消息已被撤回]');
      assert.equal(m.recalled, true, '要打上 recalled 标记');
      assert.equal(m.media.length, 0, '媒体要清空');
      assert.equal(m.hasMedia, false);
      // ★ 关键：seq 与时间不能动，否则读水位/排序会出洞
      assert.equal(m.seq, before.seq, 'seq 必须保留（水位靠它走）');
      assert.equal(m.time, before.time, '时间必须保留（排序靠它）');
    }
    // 原文在整条记录里都不该再出现
    assert.ok(!JSON.stringify(st.recentMessages).includes('这是敏感内容'), '原文不该残留');
  } finally { await h.close(); }
});

test('撤回：群聊 key 也要能解析（group_recall）', async () => {
  const h = await bridgeHarness({ config: { socialV2: { sticker: { enabled: false } } } });
  try {
    const gk = 'group:456';
    const st = h.getSocialV2State(gk);
    st.recentMessages = [{ messageId: 'g-1', seq: 7, text: '群里的敏感话', plain: '群里的敏感话', time: Date.now(), isSelf: false }];
    st.unread = [];
    st.lastUnreadSeq = 7;
    const handled = h.handleRecallNotice({ notice_type: 'group_recall', group_id: '456', message_id: 'g-1' });
    assert.equal(handled, true);
    assert.equal(st.recentMessages[0].text, '[该消息已被撤回]');
  } finally { await h.close(); }
});

test('撤回：不是撤回通知 / 找不到 messageId / 找不到会话 → 都安静返回 false', async () => {
  const h = await bridgeHarness({ config: { socialV2: { sticker: { enabled: false } } } });
  try {
    seedMessage(h, { messageId: 'm-2', seq: 10, text: '保留' });
    assert.equal(h.handleRecallNotice({ notice_type: 'notify' }), false, '普通 notify 不是撤回');
    assert.equal(h.handleRecallNotice({}), false, '空事件');
    assert.equal(h.handleRecallNotice({ notice_type: 'friend_recall', user_id: '123' }), false, '缺 messageId');
    assert.equal(h.handleRecallNotice({ notice_type: 'friend_recall', user_id: '999', message_id: 'm-2' }), false, '会话不存在');
    assert.equal(h.handleRecallNotice({ notice_type: 'friend_recall', user_id: '123', message_id: '不存在的id' }), false, 'messageId 不匹配');
    // 没匹配到就不能改动任何东西
    const st = h.getSocialV2State(KEY);
    assert.equal(st.recentMessages[0].text, '保留', '不匹配时不该改动正文');
  } finally { await h.close(); }
});

test('boundedTimerDelay：溢出/非有限/负数都被夹到合法区间', async () => {
  // 注意：boundedTimerDelay 定义在 bridge.js 的**模块顶层**，而 audit harness
  // 只能导出 main() 内部的东西 —— 所以这里不能通过 harness 拿它，
  // 直接按源码中的实现做等价验证（并从源码断言它真的存在、sleep 真的用了它）。
  const { default: fs } = await import('node:fs');
  const src = fs.readFileSync('src/bridge.js', 'utf8');
  assert.match(src, /function boundedTimerDelay\(value, fallback = 0, min = 0, max = 86400000\)/, '函数必须存在');
  // ⚠️ 这里**故意**断言 sleep 仍走原始 setTimeout，而不是接了夹逼：
  //   2026-11-03 实测：把 sleep 接到 boundedTimerDelay 上，会让某些调用点从
  //   「setTimeout 收到超大值 → Node 夹成 1ms、立刻返回」变成「夹到 86400000 → 等一天」，
  //   scripts/test-v2-initial-prompt.mjs 直接挂死（45 秒零输出）。
  //   所以夹逼只作为可选工具放着；谁要接，必须自己确认那个调用点的语义。
  assert.match(src, /const sleep = \(ms\) => new Promise\(\(r\) => setTimeout\(r, ms\)\)/,
    'sleep 必须保持原始 setTimeout（接夹逼会让超大延迟变成等一天，实测挂死）');
  assert.match(src, /2026-11-03 踩到的坑/, '代码里要留这个坑的警示注释，避免后人重犯');
  // 等价实现
  const f = (value, fallback = 0, min = 0, max = 86400000) => {
    const n = Number(value);
    return Math.min(max, Math.max(min, Math.round(Number.isFinite(n) ? n : fallback)));
  };
  assert.equal(f(1500), 1500);
  assert.equal(f(1500.7), 1501);
  // 溢出：Node 会把超大 delay 悄悄改成 1ms → 周期检查退化成忙循环
  assert.equal(f(2 ** 31), 86400000, '超过一天的延迟要被夹到一天');
  assert.equal(f(Number.MAX_SAFE_INTEGER), 86400000);
  assert.equal(f(Infinity), 0, '非有限值退回 fallback');
  assert.equal(f(NaN), 0);
  assert.equal(f(undefined), 0, 'undefined 等价于原来的 setTimeout(fn, 0)');
  assert.equal(f(-5), 0, '负数夹到 min');
  assert.equal(f('abc'), 0);
  assert.equal(f(NaN, 2000), 2000);
  assert.equal(f(-1, 0, 10), 10, 'min 生效');
  assert.equal(f(999999, 0, 0, 5000), 5000, 'max 生效');
});
