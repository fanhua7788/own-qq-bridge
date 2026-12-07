// 「沙箱漏注入」护栏。
//
// 背景（这条坑连着咬了两天）：
//   仓库里有三个把**真实源码**剥掉 import 行、再丢进 node:vm 的沙箱：
//   · scripts/audit-bridge-harness.mjs（被 10+ 个回归套件共用）
//   · scripts/test-audit-security-mcp.mjs（2 处：web / snowluma 两个 MCP）
//   VM 里没有 ESM，import 被剥掉后靠 context 注入提供绑定 —— 于是**模块顶层只要
//   新增一个 import，沙箱就会在加载期 ReferenceError**，一次炸掉整套断言。
//
//   2026-10-26：bridge.js 顶层加了 sticker-nudge → audit 从 37 掉到 28/37。
//   2026-10-27：mcp-snowluma-safe.js 顶层加了 qq-face-names → MCP 安全检查 6 红。
//
//   两次都是「写的人不知道还有第三个沙箱」。所以加这条静态检查：
//   把每个沙箱的 context 键收集起来，逐个比对 source 里被剥掉的 import 具名，
//   缺哪个就在这里报出来 —— 不用等跑崩才知道。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';

const root = fileURLToPath(new URL('..', import.meta.url));

/** 沙箱定义：源码路径 + 定义沙箱的那个脚本 */
const SANDBOXES = [
  { label: 'bridge.js → audit-bridge-harness.mjs', target: 'src/bridge.js', sandbox: 'scripts/audit-bridge-harness.mjs' },
  { label: 'mcp-snowluma-safe.js → test-audit-security-mcp.mjs', target: 'src/mcp-snowluma-safe.js', sandbox: 'scripts/test-audit-security-mcp.mjs' },
  { label: 'mcp-web-search-safe.js → test-audit-security-mcp.mjs', target: 'src/mcp-web-search-safe.js', sandbox: 'scripts/test-audit-security-mcp.mjs' },
];

/**
 * 从目标源码里抽出「被剥掉的顶层 import 的具名绑定」。
 * 返回 [{ from, names: [...] }]；默认导入（无花括号）不在检查范围内 ——
 * 它们没法从上下文按名字注入，历史上也没这么用过。
 */
function importedBindings(source) {
  const out = [];
  for (const m of source.matchAll(/^import\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"];?\s*$/gm)) {
    const clause = m[1];
    const from = m[2];
    const named = /\{([\s\S]*)\}/.exec(clause);
    if (!named) continue; // 默认导入 / 命名空间导入，跳过
    const names = named[1]
      .split(',')
      .map((s) => s.trim().split(/\s+as\s+/).pop().trim())
      .filter((s) => s && !s.startsWith('//'));
    if (names.length) out.push({ from, names });
  }
  return out;
}

/** 沙箱 context 里出现的所有键名（解析显式键、inline 键、以及 `...mod` 展开的真实导出） */
async function contextKeys(sandboxPath, sandboxSource) {
  const keys = new Set();
  const spreads = new Set();
  // 收集多行/单行键名（含同一行里多个逗号分隔的简写键 `a, b, c,` 和 `k: v,`）
  for (const line of sandboxSource.split(/\r?\n/)) {
    const trimmed = line.replace(/\/\/.*$/, '').trim();
    if (!trimmed || trimmed.startsWith('/*') || trimmed.startsWith('*')) continue;
    for (const m of trimmed.matchAll(/(?:^|,|\{)\s*([A-Za-z_$][\w$]*)\s*(?=[,:}])/g)) keys.add(m[1]);
  }
  for (const m of sandboxSource.matchAll(/\.\.\.([A-Za-z_$][\w$]*)/g)) spreads.add(m[1]);
  // 把 `import * as alias from '<spec>'` 且被 `...alias` 展开的模块真实导入，合并其所有导出名
  const namespaceImports = new Map();
  for (const m of sandboxSource.matchAll(/^import\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+['"]([^'"]+)['"];?\s*$/gm)) {
    namespaceImports.set(m[1], m[2]);
  }
  const sandboxDir = path.dirname(sandboxPath);
  for (const alias of spreads) {
    const spec = namespaceImports.get(alias);
    if (!spec || (!spec.startsWith('./') && !spec.startsWith('../'))) continue;
    const modPath = path.resolve(sandboxDir, spec);
    const mod = await import(pathToFileURL(modPath).href);
    for (const k of Object.keys(mod)) keys.add(k);
  }
  return keys;
}

test('每个 vm 沙箱都注入了目标模块的全部具名 import（少一个就是加载期崩）', async () => {
  for (const { label, target, sandbox } of SANDBOXES) {
    const targetSrc = fs.readFileSync(path.join(root, target), 'utf8');
    const sandboxAbs = path.join(root, sandbox);
    const sandboxSrc = fs.readFileSync(sandboxAbs, 'utf8');
    const keys = await contextKeys(sandboxAbs, sandboxSrc);

    const missing = [];
    for (const { from, names } of importedBindings(targetSrc)) {
      // 只检查本地相对模块（node_modules 依赖由各自沙箱另行处理，历史上也都注入过）
      if (!from.startsWith('./') && !from.startsWith('../')) continue;
      for (const n of names) {
        if (keys.has(n)) continue;
        missing.push(`${n} (from ${from})`);
      }
    }
    assert.deepEqual(
      missing,
      [],
      `${label} 的沙箱少了这些绑定：\n  ${missing.join('\n  ')}\n` +
      '解法：在沙箱的 vm context 里补上（`...mod` 或逐项），否则该模块一加载就 ReferenceError。'
    );
  }
});

test('护栏自己不能空转：它得真的看见那些具名 import', () => {
  // 防止将来把正则改坏、导致上面那条永远通过（一条永远绿的检查等于没有检查）
  const bridge = fs.readFileSync(path.join(root, 'src/bridge.js'), 'utf8');
  const all = importedBindings(bridge).flatMap((x) => x.names);
  assert.ok(all.length > 30, `只解析出 ${all.length} 个绑定，正则可能坏了`);
  assert.ok(all.includes('createStickerNudge'), '应当能看见 sticker-nudge 的具名导入');
  assert.ok(all.includes('facePlaceholder'), '应当能看见 qq-face-names 的具名导入');
});
