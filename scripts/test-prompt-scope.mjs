// 「私聊提示词里不许有群聊话术」回归。
//
// 2026-10-28：他明确说自己不做群聊，只要私聊。但 `buildWakePromptV2` 是私聊/群聊
// 共用的一套构建器，里面混着几句**纯群聊话术**：
//   · 【积极性】「群里有你能接的话题就主动参与，偶尔插一句别人的话题」
//   · 【行动前】「群里在聊什么？热闹还是冷清？如果群聊正热但没人叫你…」
//   · 【你的身份】「群名片可能与昵称不同」
//   · 【参与度参考】整个函数都是群指标（近 5 分钟群友发言 N 条 / M 人）
//
// 这些话在私聊里既没有对象（永远只有他一个），又会让她照着演群聊场景。
// 所以现在按会话类型分流 —— 这个文件就是钉住分流结果，以及**群聊路径不能被顺手弄丢**。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const PRIVATE = 'private:123';  // harness 默认白名单里的私聊
const GROUP = 'group:456';      // harness 默认白名单里的群

function promptOf(h, key, reason) {
  const p = h.buildWakePromptV2(key, reason);
  return typeof p === 'string' ? p : (p.text || '');
}

/** 数一个词在文本里出现几次 */
const count = (text, kw) => (text.match(new RegExp(kw, 'g')) || []).length;

test('私聊提示词里一个「群」字都不许有', async () => {
  const h = await bridgeHarness({ config: { socialV2: { sticker: { enabled: false } } } });
  try {
    h.setSelfIdentity('示例助手', '987654321');
    const text = promptOf(h, PRIVATE, 'private@seq1');
    assert.ok(text.length > 500, '提示词太短，构建器可能没跑');
    for (const kw of ['群聊', '群里', '群友', '群名片', '群消息', '群文化']) {
      assert.equal(count(text, kw), 0, `私聊提示词里不该出现「${kw}」：\n` + text.slice(Math.max(0, text.indexOf(kw) - 60), text.indexOf(kw) + 120));
    }
    // 「群」这个单字也不该有（上面那些词都含它，这里兜底）
    assert.equal(count(text, '群'), 0, '私聊提示词里连「群」字都不该出现');
  } finally { await h.close(); }
});

test('私聊的【积极性】说的是他，不是群', async () => {
  const h = await bridgeHarness({ config: { socialV2: { sticker: { enabled: false } } } });
  try {
    h.setSelfIdentity('示例助手', '987654321');
    const text = promptOf(h, PRIVATE, 'private@seq1');
    const i = text.indexOf('【积极性】');
    assert.ok(i >= 0, '私聊也该有【积极性】段（只是换了说法）');
    const seg = text.slice(i, i + 160);
    assert.match(seg, /他/, '私聊的【积极性】必须对着"他"说');
    assert.ok(!/群|潜水/.test(seg), `私聊【积极性】还在讲群/潜水：${seg}`);
  } finally { await h.close(); }
});

test('私聊的【行动前】问的是"他这句说完没"，不是"群里在聊什么"', async () => {
  const h = await bridgeHarness({ config: { socialV2: { sticker: { enabled: false } } } });
  try {
    h.setSelfIdentity('示例助手', '987654321');
    const text = promptOf(h, PRIVATE, 'private@seq1');
    const i = text.indexOf('【行动前】');
    assert.ok(i >= 0);
    const seg = text.slice(i, i + 180);
    assert.ok(!/群里在聊什么|群聊正热/.test(seg), `私聊【行动前】还是群聊话术：${seg}`);
    assert.match(seg, /他/, '私聊【行动前】该判断他的状态');
  } finally { await h.close(); }
});

test('私聊不注入【参与度参考】（那是群指标）', async () => {
  const h = await bridgeHarness({ config: { socialV2: { sticker: { enabled: false } } } });
  try {
    h.setSelfIdentity('示例助手', '987654321');
    // 就算把"很多人说话"的状态造出来，私聊也不该出现参与度段
    const st = h.getSocialV2State(PRIVATE);
    const now = Date.now();
    st.recentMessages = [];
    for (let i = 0; i < 12; i++) st.recentMessages.push({ text: 'x' + i, sender: '群友' + (i % 3), time: now - 60000, isSelf: false });
    const text = promptOf(h, PRIVATE, 'private@seq1');
    assert.ok(!text.includes('【参与度参考】'), '私聊里不该有【参与度参考】——那些"近5分钟N条/M人"在私聊里恒等于 1 人');
    assert.ok(!/群友发言/.test(text));
  } finally { await h.close(); }
});

// ══════════════════════ 群聊路径必须完好（他将来要做群聊时不用改回来）══════════════════════

test('群聊提示词保留原来的群聊话术', async () => {
  const h = await bridgeHarness({ config: { socialV2: { sticker: { enabled: false } } } });
  try {
    h.setSelfIdentity('示例助手', '987654321');
    const text = promptOf(h, GROUP, 'group@seq1');
    const pos = text.indexOf('【积极性】');
    assert.ok(pos >= 0);
    assert.match(text.slice(pos, pos + 160), /群里/, '群聊【积极性】必须还讲群');
    const act = text.indexOf('【行动前】');
    assert.ok(act >= 0);
    assert.match(text.slice(act, act + 180), /群里在聊什么|群聊正热/, '群聊【行动前】必须还是群聊判断');
  } finally { await h.close(); }
});

test('群聊热度够时照样注入【参与度参考】', async () => {
  const h = await bridgeHarness({ config: { socialV2: { sticker: { enabled: false } } } });
  try {
    h.setSelfIdentity('示例助手', '987654321');
    const st = h.getSocialV2State(GROUP);
    const now = Date.now();
    st.recentMessages = [];
    for (let i = 0; i < 8; i++) st.recentMessages.push({ text: 'x' + i, sender: '群友' + (i % 3), time: now - 60000, isSelf: false });
    st.recentMessages.push({ text: '我说的', time: now - 90000, isSelf: true });
    const text = promptOf(h, GROUP, 'group@seq1');
    assert.ok(text.includes('【参与度参考】'), '群聊热闹时应当有【参与度参考】');
    assert.match(text, /群友发言/, '群聊的参与度要数群友发言');
  } finally { await h.close(); }
});

test('isGroupKey 分得清 private / group（分流全靠它）', async () => {
  const h = await bridgeHarness({ config: { socialV2: { sticker: { enabled: false } } } });
  try {
    // 通过提示词行为反推：私聊无群字、群聊有群字，就证明判定生效
    h.setSelfIdentity('示例助手', '987654321');
    const priv = promptOf(h, PRIVATE, 'private@seq1');
    const grp = promptOf(h, GROUP, 'group@seq1');
    assert.equal(count(priv, '群'), 0);
    assert.ok(count(grp, '群') > 0, '群聊提示词里应当有群字');
  } finally { await h.close(); }
});
