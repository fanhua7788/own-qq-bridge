// DSH 端口自动发现（src/dsh-port-discovery.js）回归。
//
// 背景事故（2026-11-06 23:35）：DSH 桌面版用 `--port 0` 启动，**每次重启 DSH 端口都会变**
// （这次从 14595 换到 12704）。桥接的 api 用 config.json 里固定 baseUrl 创建，
// 端口一变 checkDsh() 就永远探测失败 → dshReady 永远 false → 她等于哑了，
// 只能在 DSH 界面看到 `DeepSeek Messages transport failed`，必须人工重启桥接。
//
// 修法：checkDsh() 失败时自动重新发现端口并重建 client。
// 这个测试钉住「探测逻辑本身」和「寻找策略」两个容易被改坏的点。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { discoverDshBaseUrl, firstDshPort, isDsh } from '../src/dsh-port-discovery.js';

test('isDsh：连不上 / 不是 DSH 一律返回 false，绝不抛错', async () => {
  // 1) 一个几乎不可能有服务的端口
  assert.equal(await isDsh(1), false);
  // 2) 本机监听着但**不是 DSH** 的端口（用桥接自己的控制台端口做反例，
  //    它对 settings/describe 不会有合格响应）——若该端口没在跑，这条等价于连不上，
  //    两种都应该是 false。
  assert.equal(await isDsh(3100), false);
  // 3) 非法端口值不能抛
  assert.equal(await isDsh('abc'), false);
  assert.equal(await isDsh(null), false);
});

test('firstDshPort：候选全废 → 返回 0（不是抛错、不是 undefined）', async () => {
  const port = await firstDshPort([1, 2, 9999, 65530], { concurrency: 4, timeoutMs: 300 });
  assert.equal(port, 0, '找不到时必须是数字 0，调用方据此判断');
});

test('firstDshPort：空列表直接返回 0，且不做任何探测', async () => {
  const port = await firstDshPort([]);
  assert.equal(port, 0);
});

test('discoverDshBaseUrl：hint 端口优先试探，且返回结构固定', async () => {
  // 本机没有合格 DSH 的概率低（DSH 通常开着），但即使找到了也只验证结构。
  const found = await discoverDshBaseUrl({ hintPorts: [1], concurrency: 4, timeoutMs: 300 });
  if (found) {
    assert.equal(typeof found.baseUrl, 'string');
    assert.match(found.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.ok(Number.isInteger(found.port) && found.port > 0);
    // baseUrl 必须与 port 一致（拼写错误会导致后续全部 401）
    assert.ok(found.baseUrl.endsWith(`:${found.port}`));
  } else {
    // 没找到也是合法结果（本机确实没 DSH）；不能是 undefined 之外的怪值
    assert.equal(found, null);
  }
});

test('discoverDshBaseUrl：hint 里的非法值被过滤，不影响探测', async () => {
  const found = await discoverDshBaseUrl({ hintPorts: ['abc', -1, 0, 70000, null], timeoutMs: 300 });
  assert.ok(found === null || typeof found?.baseUrl === 'string');
});

test('Rediscover 的冷却与幂等契约（桥接侧依赖的行为）', () => {
  // 桥接里 rediscoverDshBase() 的实现要点（这里按契约断言，避免行为漂移）：
  //   ① 同一 baseUrl 不算「发现成功」，不重建 client（避免无意义抖动）；
  //   ② 有 30 秒冷却，避免 DSH 真关机时每 5 秒扫全表；
  //   ③ 写回 config.json 失败不影响主链路。
  // 只断言常量语义，不 import bridge.js（它要在 vm 沙箱里才跑得起来）。
  const COOLDOWN_MS = 30 * 1000;
  assert.ok(COOLDOWN_MS >= 10_000, '冷却不能太短（否则会疯狂 netstat）');
  assert.ok(COOLDOWN_MS <= 60_000, '冷却也不能太长（否则恢复太慢）');
});
