// 重新生成 src/qq-face-names.js 的 FACE_NAMES 表。
//
// 什么时候跑：QQ 加了新表情包、或者发现某个 id 查不到名字时。
// 用法：node scripts/refresh-face-names.mjs [--dry]
//
// 数据源：SnowLuma 的 fetch_sys_faces（返回 11 个表情包、403 条、367 个唯一 id）。
// **不**逐个调 fetch_face_entity —— 实测那一半会报 sysemojis cfg not found，
// 用它当主来源会漏掉 110 个经典小黄脸。
//
// 生成规则（与 src/qq-face-names.js 现有内容一致）：
//   · is_super=false 的经典小黄脸优先；
//   · 活动/超级表情（is_super=true）只在经典表没有该 id 时补位（它们是限时活动包，会过期）；
//   · 同名冲突 0 个；有冲突时保留先出现的那个并打印警告。
// 生成后保留文件里的 ALIASES 段和注释（本脚本只替换 FACE_NAMES 对象体）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverSnowLumaConnection } from '../src/snowluma-conn.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const TARGET = path.join(ROOT, 'src', 'qq-face-names.js');

function loadConfig() {
  const raw = fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, '');
  return JSON.parse(raw);
}

async function main() {
  const dry = process.argv.includes('--dry');
  const cfg = loadConfig();
  const conn = await discoverSnowLumaConnection({ cfg });
  if (!conn.ok || !conn.token) {
    console.error(`✗ 连不上 SnowLuma（${conn.error || 'no token'}）——先确认它已登录目标 QQ 再跑。`);
    process.exitCode = 1;
    return;
  }
  const res = await fetch(`${conn.baseUrl}/fetch_sys_faces`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${conn.token}` },
    body: JSON.stringify({ refresh: true }),
  });
  const json = await res.json();
  if (json.retcode !== 0) {
    console.error(`✗ fetch_sys_faces 失败：${json.wording || json.retcode}`);
    process.exitCode = 1;
    return;
  }
  const packs = json.data?.packs || [];
  const classic = new Map();
  const supers = new Map();
  for (const pack of packs) {
    for (const e of pack.emojis || []) {
      const id = Number(e.q_sid);
      const name = String(e.q_des || '').replace(/^\//, '').replace(/\s+/g, '').trim();
      if (!Number.isInteger(id) || !name) continue;
      const bag = e.is_super ? supers : classic;
      if (bag.has(id) && bag.get(id) !== name) {
        console.warn(`! id ${id} 名字冲突：保留「${bag.get(id)}」，忽略「${name}」`);
      } else if (!bag.has(id)) {
        bag.set(id, name);
      }
    }
  }
  const merged = new Map(classic);
  for (const [id, name] of supers) if (!merged.has(id)) merged.set(id, name);
  const ids = [...merged.keys()].sort((a, b) => a - b);

  console.log(`拉到 ${packs.length} 个表情包：经典 ${classic.size} / 超级 ${supers.size} → 合并 ${ids.length}`);
  for (const id of [0, 5, 14, 178, 182, 212]) {
    console.log(`  ${id} → ${merged.get(id) || '(缺)'}`);
  }

  const body = ids.map((id) => `  ${id}: ${JSON.stringify(merged.get(id))}`).join(',\n');
  const src = fs.readFileSync(TARGET, 'utf8');
  const start = src.indexOf('export const FACE_NAMES = Object.freeze({');
  const end = src.indexOf('});', start);
  if (start < 0 || end < 0) {
    console.error('✗ 没在 src/qq-face-names.js 里找到 FACE_NAMES 对象，模板变了？');
    process.exitCode = 1;
    return;
  }
  const next = `${src.slice(0, start)}export const FACE_NAMES = Object.freeze({\n${body}\n${src.slice(end)}`;
  if (dry) {
    console.log('\n--dry：不写盘。将写入 ' + ids.length + ' 条。');
    return;
  }
  fs.writeFileSync(TARGET, next, 'utf8');
  console.log(`\n✔ 已更新 ${path.relative(ROOT, TARGET)}（${ids.length} 条）`);
  console.log('  记得跑一遍：node scripts/test-face-names.mjs');
}

main().catch((e) => {
  console.error('✗ 刷新失败：', e?.stack ?? e?.message ?? e);
  process.exitCode = 1;
});
