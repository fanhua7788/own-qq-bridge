// face-zip.js · 把 QQ 系统小黄脸（face 段）的 zip 取出里面的 PNG。
//
// 为什么需要（2026-10-27）：
//   fetch_face_entity 返回的 url 指向的是 **zip 包**（实测 /流泪 的 url 是
//   https://…/5_base_….zip，内容前 4 字节 `50 4b 03 04` = PK\x03\x04）。
//   桥接原来直接把这个 zip 丢给 acceptImageBuffer/sniffImage → 认不出是图片 →
//   一路降级成「[表情:…]」文本，她从来没见过表情长什么样。
//   zip 里其实就是 128x128 的 PNG（super 表情另有一个 240x240 的 `_0` 版本）。
//
// 只做「最小可用」的解析：读中央目录、支持 stored(0)/deflate(8)、取最大那张 PNG。
// 不追求完整 zip 规范（不支持 zip64、加密、分卷）—— 表情包用不到，遇到就返回 null。

import zlib from 'node:zlib';

const SIG_EOCD = 0x06054b50;
const SIG_CENTRAL = 0x02014b50;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * 从 zip 里取出体积最大的 PNG。
 * @param {Buffer} buf
 * @returns {{data: Buffer, name: string} | null} 取不到返回 null
 */
export function firstPngFromZip(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 30) return null;
  // 快路径：本来就是 PNG（部分表情直链就是 png），不用解 zip。
  if (buf.slice(0, 8).equals(PNG_MAGIC)) return { data: buf, name: 'face.png' };
  if (buf.readUInt32LE(0) !== 0x04034b50) return null;

  // 从尾部往前找 EOCD（zip 注释最长 64k）
  let eocd = -1;
  const minPos = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === SIG_EOCD) { eocd = i; break; }
  }
  if (eocd < 0) return null;

  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  if (!count || off >= buf.length) return null;

  let best = null;
  for (let n = 0; n < count; n++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== SIG_CENTRAL) break;
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.slice(off + 46, off + 46 + nameLen).toString('utf8');
    off += 46 + nameLen + extraLen + commentLen;

    if (!/\.png$/i.test(name)) continue;
    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) continue;
    // 本地头里的长度/扩展字段可能和中央目录不同，必须用本地头的
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lNameLen + lExtraLen;
    const end = start + compSize;
    if (end > buf.length || compSize <= 0) continue;

    let data = null;
    try {
      const comp = buf.slice(start, end);
      if (method === 0) data = comp;
      else if (method === 8) data = zlib.inflateRawSync(comp, { maxOutputLength: 10 * 1024 * 1024 });
      else continue;
    } catch {
      continue; // 坏条目跳过，别让整条消息的图片路径崩掉
    }
    if (!data || data.length < 8 || !data.slice(0, 8).equals(PNG_MAGIC)) continue;
    if (!best || data.length > best.data.length) best = { data, name };
  }
  return best;
}

export default firstPngFromZip;
