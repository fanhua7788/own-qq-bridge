// dsh-port-discovery.js · 在本机监听端口里找出「真正的 DSH Web」
//
// 为什么需要单独一个模块（2026-11-07）：
//   DSH 桌面版启动 Host 时用 `--port 0`（系统随机分配），**每次重启 DSH 端口都会变**。
//   桥接的 `api` 是用 config.json 里的固定 baseUrl 建的，端口一变就永远连不上：
//     · checkDsh() 每 5 秒探测**旧端口** → 永远 false
//     · dshReady 一直 false → 所有投递入队，她等于哑了
//     · 只能人工重启桥接（start.bat 里 detect-dsh-port.mjs 会写回新端口）
//
//   实测事故（2026-11-06 23:35）：DSH 从 14595 换到 12704，桥接侧报
//   `DeepSeek Messages transport failed`，必须人工重启桥接才恢复。
//
//   这个模块把那套「扫端口 + 用 settings/describe 验证」的探测逻辑抽出来，
//   让 **scripts/detect-dsh-port.mjs**（启动时用）和 **src/bridge.js**（运行时自愈用）
//   共用同一份实现，避免两处逻辑漂移。
//
// 探测判据：只有**真的 DSH Web** 才会在抵押权鉴权下让 `settings/describe` 返回 result.ok。
// 所以「连得上」不等于「是 DSH」——必须过 RPC 才算。

import { spawnSync } from 'node:child_process';
import { NodeApiClient } from './dsh-client.js';

/**
 * 本机所有处于 LISTENING 的 TCP 端口（只收本机回环/全接口绑定）。
 * @returns {number[]} 升序端口列表；netstat 不可用时返回 []
 */
export function localListeningPorts() {
  const r = spawnSync('netstat', ['-ano'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  if (r.status !== 0 || !r.stdout) return [];
  const ports = new Set();
  for (const line of String(r.stdout).split(/\r?\n/)) {
    if (!/LISTENING/i.test(line)) continue;
    const m = line.match(/\s(?:127\.0\.0\.1|\[::1\]|0\.0\.0\.0|\[::\]):(\d+)\s/);
    if (m) {
      const port = Number(m[1]);
      if (Number.isInteger(port) && port > 0 && port < 65536) ports.add(port);
    }
  }
  return [...ports].sort((a, b) => a - b);
}

/**
 * 用桥接自己的客户端铸 Cookie 去调一个一元 RPC：只有真正的 DSH Web 会返回 result.ok === true。
 * @param {number|string} port
 * @param {{ timeoutMs?: number }} [opts]
 * @returns {Promise<boolean>}
 */
export async function isDsh(port, { timeoutMs = 1200 } = {}) {
  try {
    const api = new NodeApiClient(`http://127.0.0.1:${port}`, timeoutMs, { tokenExplicit: false });
    const reply = await api.callUnary('settings/describe', {});
    return reply?.result?.ok === true;
  } catch {
    return false;
  }
}

/**
 * 在候选端口里并发找第一个真正的 DSH。找到即停，不再试探其余端口。
 * @param {number[]} ports
 * @param {{ concurrency?: number, timeoutMs?: number }} [opts]
 * @returns {Promise<number>} 端口号；没找到返回 0
 */
export async function firstDshPort(ports, { concurrency = 8, timeoutMs = 1200 } = {}) {
  const queue = [...ports];
  let found = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, queue.length)) }, async () => {
    while (queue.length && !found) {
      const port = queue.shift();
      if (await isDsh(port, { timeoutMs })) { found = port; return; }
    }
  });
  await Promise.all(workers);
  return found;
}

/**
 * 一步到位：扫本机端口并返回可用的 DSH baseUrl。
 *
 * @param {object} [opts]
 * @param {string[]} [opts.hintPorts] 优先试探的端口（例如当前配置里那个、以及 DSH 侧栏 URL 里那个）
 * @param {number} [opts.concurrency]
 * @param {number} [opts.timeoutMs]
 * @returns {Promise<{ baseUrl: string, port: number } | null>}
 */
export async function discoverDshBaseUrl({ hintPorts = [], concurrency = 8, timeoutMs = 1200 } = {}) {
  // 先把 hint 里的端口排到最前面：绝大多数情况一次就命中，不必扫全表。
  const hints = hintPorts
    .map((p) => Number(p))
    .filter((p) => Number.isInteger(p) && p > 0 && p < 65536);
  const scanning = localListeningPorts();
  const ordered = [...new Set([...hints, ...scanning])];
  if (!ordered.length) return null;
  const port = await firstDshPort(ordered, { concurrency, timeoutMs });
  if (!port) return null;
  return { baseUrl: `http://127.0.0.1:${port}`, port };
}

export default discoverDshBaseUrl;
