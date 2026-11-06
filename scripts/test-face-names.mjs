// 小黄脸（face 段）可读性回归。
//
// 2026-10-27 真实事故：用户发送 /流泪 表情，桥接只给模型
// 「[表情5]」——她读不懂，回了一句「示例消息」。
//
// 两个独立的毛病，各自钉住：
//   ① 名字问题：face 段只输出数字 id（[表情5]），模型无从推断含义；
//   ② 图片问题：fetch_face_entity 返回的 url 是 **zip 包**，直接喂给
//      acceptImageBuffer 会被拒（sniffImage 返回 null），所以她连表情长什么样都看不到。
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { test } from 'node:test';
import { FACE_NAMES, faceName, facePlaceholder, upgradeFacePlaceholders } from '../src/qq-face-names.js';
import { firstPngFromZip } from '../src/face-zip.js';

// ══════════════════════════ 名字表 ══════════════════════════

test('经典小黄脸都有名字，且她真的读得懂', () => {
  // 事故里的那几个必须点得到名
  assert.match(faceName(5), /流泪/);
  assert.match(faceName(178), /斜眼笑/);
  assert.match(faceName(182), /笑哭/);
  assert.match(faceName(212), /托腮/);
  assert.match(faceName(14), /微笑/);
  assert.match(faceName(0), /惊讶/);
  assert.ok(Object.keys(FACE_NAMES).length > 140, `表太小：${Object.keys(FACE_NAMES).length}`);
  // 表里不该有空名字（空就是没翻出来）
  for (const [id, name] of Object.entries(FACE_NAMES)) {
    assert.ok(String(name).trim().length > 0, `id ${id} 名字为空`);
    assert.ok(!String(name).startsWith('/'), `id ${id} 名字带着 QQ 的斜杠前缀：${name}`);
  }
});

test('没有 id / 不认识的 id 不会瞎猜', () => {
  assert.equal(faceName(999), '');
  assert.equal(faceName('abc'), '');
  // ★ 这里以前会出事：Number(null)=0、Number('')=0，而 0 是真表情「惊讶」。
  //   不挡住的话「没有 faceId」会被念成「惊讶」——比没有名字更糟。
  assert.equal(faceName(null), '');
  assert.equal(faceName(undefined), '');
  assert.equal(faceName(''), '');
  assert.equal(faceName(false), '');
  assert.equal(facePlaceholder(null), '[表情]');
  assert.equal(facePlaceholder(999), '[表情#999]');
});

test('占位符格式统一成「[表情:名字]」', () => {
  assert.equal(facePlaceholder(5), '[表情:流泪]');
  assert.equal(facePlaceholder('178'), '[表情:斜眼笑（意味深长地笑）]');
  assert.equal(facePlaceholder(14), '[表情:微笑]');
});

test('旧存档里的「[表情5]」也能就地翻成名字（回顾/查历史读的是旧文本）', () => {
  // 真实案例：state/social-v2.json 里 seq132 至今写着「[表情5]」
  assert.equal(upgradeFacePlaceholders('[表情5]'), '[表情:流泪]');
  assert.equal(upgradeFacePlaceholders('[表情#5]'), '[表情:流泪]');
  assert.equal(upgradeFacePlaceholders('今天好累[表情5]还挺得意'), '今天好累[表情:流泪]还挺得意');
  // 已经是好文本的不能动
  assert.equal(upgradeFacePlaceholders('[表情:给你糖吃]'), '[表情:给你糖吃]');
  assert.equal(upgradeFacePlaceholders('普通文字'), '普通文字');
  // 不认识的 id 保留原样，别编名字
  assert.equal(upgradeFacePlaceholders('[表情9999]'), '[表情9999]');
  // 正常文字里的方括号别误伤
  assert.equal(upgradeFacePlaceholders('[图片][链接]'), '[图片][链接]');
});

// ══════════════════════════ zip 拆包 ══════════════════════════

// 造一个最小 zip：entries = [{name, data, method}]
function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const raw = Buffer.from(e.data);
    const method = e.method ?? 8;
    const body = method === 0 ? raw : zlib.deflateRawSync(raw);
    const nameBuf = Buffer.from(e.name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0, 10); // time/date
    local.writeUInt32LE(0, 14); // crc（解析端不校验）
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(0, 12);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt32LE(0, 36);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + body.length;
  }
  const localBuf = Buffer.concat(locals);
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(localBuf.length, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([localBuf, centralBuf, eocd]);
}

// 真的 1×1 PNG：acceptImageBuffer 会校验 IHDR/尺寸，只用魔数+filler 的假 PNG 会被拒。
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+k3ioAAAAASUVORK5CYII=',
  'base64'
);
// 体积更大的版本（super 表情的大图），用来验证「取最大那张」
const BIGGER_PNG = Buffer.concat([PNG, Buffer.alloc(256, 0x20)]);

test('从 QQ 表情 zip 里取出 PNG（这是她能看到表情的前提）', () => {
  // 真实结构：5/png/5.png（经典）+ 5/png/5_0.png（super 的大图）
  const zip = makeZip([
    { name: '5/png/5.png', data: PNG },
    { name: '5/png/5_0.png', data: BIGGER_PNG },
  ]);
  const got = firstPngFromZip(zip);
  assert.ok(got, 'zip 里明明有 PNG，却没取出来');
  assert.equal(got.data.length, BIGGER_PNG.length, '应当挑体积最大的那张');
  assert.ok(got.data.slice(0, 8).equals(PNG.slice(0, 8)), '取出来的不是 PNG');
  assert.equal(got.name, '5/png/5_0.png');
});

test('stored(0) 压缩也能取；非 PNG 条目跳过', () => {
  const zip = makeZip([
    { name: 'readme.txt', data: Buffer.from('hello') },
    { name: '5/png/5.png', data: PNG, method: 0 },
  ]);
  const got = firstPngFromZip(zip);
  assert.ok(got);
  assert.equal(got.data.length, PNG.length);
});

test('本来就是 PNG / 坏数据 / 空缓冲时安静返回 null', () => {
  // 有些表情直链就是 png，不该被当成 zip 拒绝
  assert.equal(firstPngFromZip(PNG).data.length, PNG.length);
  assert.equal(firstPngFromZip(Buffer.alloc(0)), null);
  assert.equal(firstPngFromZip(Buffer.from('PK\x03\x04 这不是真的 zip')), null);
  assert.equal(firstPngFromZip(Buffer.alloc(500, 0xff)), null);
  // 完全没有 png 的合法 zip → null（让调用方退回文本）
  assert.equal(firstPngFromZip(makeZip([{ name: 'a.txt', data: Buffer.from('x') }])), null);
});

test('压缩数据损坏时不抛，退回 null', () => {
  const zip = makeZip([{ name: '5/png/5.png', data: PNG }]);
  // 把第一段压缩数据改坏（本地头之后就是数据）
  const broken = Buffer.from(zip);
  broken[30 + '5/png/5.png'.length + 2] ^= 0xff;
  assert.doesNotThrow(() => firstPngFromZip(broken));
});

// ══════════════════════════ 端到端：她看到的是什么 ══════════════════════════

test('端到端：segmentsToText 输出「[表情:流泪]」而不是「[表情5]」', async () => {
  const { bridgeHarness } = await import('./audit-bridge-harness.mjs');
  const h = await bridgeHarness({ config: { socialV2: { sticker: { enabled: false } } } });
  try {
    assert.equal(await h.segmentsToText([{ type: 'face', data: { id: 5 } }]), '[表情:流泪]');
    assert.equal(await h.segmentsToText([{ type: 'face', data: { id: '178' } }]), '[表情:斜眼笑（意味深长地笑）]');
    // 混合消息里也要翻
    const text = await h.segmentsToText([
      { type: 'text', data: { text: '今天排这么满' } },
      { type: 'face', data: { id: 5 } },
    ]);
    assert.match(text, /今天排这么满/);
    assert.match(text, /\[表情:流泪\]/);
    // 不认识的 id 至少保留数字，不能凭空编一个名字
    assert.match(await h.segmentsToText([{ type: 'face', data: { id: 999 } }]), /\[表情#999\]/);
  } finally { await h.close(); }
});

test('端到端：表情能作为图片进模型上下文（zip 被解开）', async () => {
  const { bridgeHarness } = await import('./audit-bridge-harness.mjs');
  // 模拟网关：fetch_face_entity 返回带 zip url 的实体；safeFetchBuffer 把 zip 递回来。
  // 真实现里 bot 是 SnowLumaWebSocketClient 实例，这里用 globals 换成一个假网关。
  const zip = makeZip([{ name: '5/png/5.png', data: PNG }]);
  class FaceBot {
    async getImage() { throw new Error('不该走 get_image'); }
    async fetchFaceEntity(id) {
      return { q_sid: String(id), q_des: '/流泪', url: 'https://face.invalid/5_base_178.zip' };
    }
    on() { return () => {}; }
  }
  const h = await bridgeHarness({
    config: { socialV2: { sticker: { enabled: false } } },
    globals: {
      SnowLumaWebSocketClient: FaceBot,
      safeFetchBuffer: async (url) => ({ buffer: zip, mimeType: 'application/zip' }),
    },
  });
  try {
    const parts = await h.resolveMediaList([{ kind: 'face', faceId: '5', url: '' }]);
    const img = parts.find((p) => p.type === 'image');
    assert.ok(img, `zip 没被解开，模型拿不到表情图片：${JSON.stringify(parts).slice(0, 200)}`);
    assert.equal(img.mediaType, 'image/png');
    assert.ok(Buffer.from(img.data, 'base64').slice(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])), '塞进去的不是 PNG');
    // 名字也要跟着给，不然她看到图也不知道那叫「流泪」
    const texts = parts.filter((p) => p.type === 'text').map((p) => p.text).join(' ');
    assert.match(texts, /流泪/);
  } finally { await h.close(); }
});

test('端到端：zip 拆不开时退回文本，不能崩', async () => {
  const { bridgeHarness } = await import('./audit-bridge-harness.mjs');
  class FaceBot {
    async getImage() { throw new Error('不该走 get_image'); }
    async fetchFaceEntity(id) { return { q_sid: String(id), url: 'https://face.invalid/broken.zip' }; }
    on() { return () => {}; }
  }
  const h = await bridgeHarness({
    config: { socialV2: { sticker: { enabled: false } } },
    globals: {
      SnowLumaWebSocketClient: FaceBot,
      safeFetchBuffer: async () => ({ buffer: Buffer.from('不是 zip 也不是 png'), mimeType: 'application/octet-stream' }),
    },
  });
  try {
    const parts = await h.resolveMediaList([{ kind: 'face', faceId: '178' }]);
    const texts = parts.filter((p) => p.type === 'text').map((p) => p.text).join(' ');
    assert.match(texts, /斜眼笑/, '取不到图也必须给出可读的表情名');
  } finally { await h.close(); }
});
