// 「她会发表情」的三条链路回归。
//
// 2026-10-27 实况：他一天跟她说了 92 条，她回了 92 条纯文字、**一张图都没发**，
// 虽然配图提醒在 4 次唤醒里都插进去了。查下来是两个真问题：
//   ① 摩擦：发表情要两步（qq_meme_search 搜出地址 → 再把地址贴给 qq_send_image），
//      她连搜都没搜过（今天 qq_meme_search 调用 0 次）。→ 加一步到位的 qq_send_meme。
//   ② 缺档位：她只有「图片气泡 / 市场表情包」，发不了 QQ 自带小黄脸（face 段）。
//      而「嗯」「哦」「无语」这种最轻的回应，图片发出来反而更重。→ 加 qq_send_face。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bridgeHarness } from './audit-bridge-harness.mjs';

// 1×1 PNG（acceptImageBuffer 会校验 IHDR，不能用假魔数）
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+k3ioAAAAASUVORK5CYII=';
const KEY = 'private:123'; // harness 默认白名单里的私聊

/** harness 自带的 fakeFetch 会把每次请求记进 calls.http —— 直接拿它断言发出去的段 */
function sendsTo(h, action) {
  return h.calls.http.filter((c) => String(c.url).split('/').pop() === action);
}

function textOf(seg) {
  return seg?.type === 'face' ? `face:${seg.data?.id}` : seg?.type;
}

// ══════════════════════ 小黄脸（face 段） ══════════════════════

test('sendFaceV2 发的是真正的 face 段，不是图片', async () => {
  const h = await bridgeHarness({ config: { socialV2: { sticker: { enabled: false } } } });
  try {
    const r = await h.sendFaceV2(KEY, 5, {});
    assert.equal(r.faceId, 5);
    assert.match(r.name, /流泪/);
    const sends = sendsTo(h, 'send_private_msg');
    assert.ok(sends.length, '没有发出消息');
    const msg = sends.at(-1).body.message;
    assert.deepEqual(msg, [{ type: 'face', data: { id: '5' } }], '必须是 face 段，不能塞成 image');
    assert.equal(sends.at(-1).body.user_id, 123);
  } finally { await h.close(); }
});

test('sendFaceV2 带引用时，reply 段在 face 前面', async () => {
  const h = await bridgeHarness({ config: { socialV2: { sticker: { enabled: false } } } });
  try {
    await h.sendFaceV2(KEY, 178, { replyToMessageId: '-123' });
    const msg = sendsTo(h, 'send_private_msg').at(-1).body.message;
    assert.equal(msg.length, 2);
    assert.equal(msg[0].type, 'reply');
    assert.equal(msg[0].data.id, '-123');
    assert.equal(msg[1].type, 'face');
    assert.equal(msg[1].data.id, '178');
  } finally { await h.close(); }
});

test('sendFaceV2 挡住非法 id —— 0 是合法表情（惊讶），不能被当成空值', async () => {
  const h = await bridgeHarness({ config: { socialV2: { sticker: { enabled: false } } } });
  try {
    // 0 必须能发出去（Number(‘’) === 0 这个坑就在这）
    const r0 = await h.sendFaceV2(KEY, 0, {});
    assert.equal(r0.faceId, 0);
    assert.match(r0.name, /惊讶/);
    assert.deepEqual(sendsTo(h, 'send_private_msg').at(-1).body.message, [{ type: 'face', data: { id: '0' } }], 'id 0 必须是字符串 "0"，不能丢');

    for (const bad of [-1, 525, 1.5, 'abc', null, undefined, '', false]) {
      await assert.rejects(() => h.sendFaceV2(KEY, bad, {}), /小黄脸 id 必须是/, `id=${bad} 应当被拒`);
    }
    await assert.rejects(() => h.sendFaceV2('badkey', 5, {}), /key 格式/);
  } finally { await h.close(); }
});

test('sendFaceV2 接收失败时如实抛错（不静默丢）', async () => {
  const h = await bridgeHarness({
    config: { socialV2: { sticker: { enabled: false } } },
    globals: {
      // 只让 send_* 失败，其余照常
      fetch: async (url, init = {}) => {
        const action = String(url).split('/').pop();
        if (action === 'send_private_msg' || action === 'send_group_msg') {
          return { ok: true, status: 200, json: async () => ({ status: 'failed', retcode: 1200, wording: '风控' }) };
        }
        return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: {} }) };
      },
    },
  });
  try {
    await assert.rejects(() => h.sendFaceV2(KEY, 5, {}), /失败|风控/);
  } finally { await h.close(); }
});

// ══════════════════════ 市场表情包 ══════════════════════

test('sendImageByUrlV2 走 image 段（表情包这条路的底层）', async () => {
  const h = await bridgeHarness({
    config: { socialV2: { sticker: { enabled: false } } },
    globals: { safeFetchBuffer: async () => ({ buffer: Buffer.from(PNG_B64, 'base64'), mimeType: 'image/png' }) },
  });
  try {
    const r = await h.sendImageByUrlV2(KEY, 'https://kiriyuki.com/media/gif/x.png', {});
    assert.ok(r.messageId, '应当返回 messageId');
    const msg = sendsTo(h, 'send_private_msg').at(-1).body.message;
    assert.equal(msg[0].type, 'image');
    assert.match(String(msg[0].data.file), /^base64:\/\//);
  } finally { await h.close(); }
});

// ══════════════════════ 名字反查（qq_send_face 的 name 参数） ══════════════════════

test('名字可以反查成 id，别名/半截名也认得', async () => {
  const { FACE_NAMES } = await import('../src/qq-face-names.js');
  const plain = (s) => String(s).replace(/（[^）]*）/g, '').trim();
  const index = Object.entries(FACE_NAMES)
    .map(([id, name]) => ({ id: Number(id), name: String(name) }))
    .sort((a, b) => a.id - b.id);
  const resolve = (raw) => {
    const q = String(raw ?? '').trim().replace(/^\//, '');
    if (!q) return null;
    return index.find((e) => e.name === q || plain(e.name) === q)
      || index.find((e) => plain(e.name).includes(q) || e.name.includes(q))
      || null;
  };
  assert.equal(resolve('流泪')?.id, 5);
  assert.equal(resolve('/流泪')?.id, 5, 'QQ 原名带斜杠也要认');
  assert.equal(resolve('斜眼笑')?.id, 178);
  assert.equal(resolve('斜眼')?.id, 178, '半截名应当能反查到');
  assert.equal(resolve('托腮')?.id, 212);
  assert.equal(resolve('不存在的名字'), null);
});
