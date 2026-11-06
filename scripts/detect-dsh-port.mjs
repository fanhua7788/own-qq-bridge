#!/usr/bin/env node
// detect-dsh-port.mjs — 在桥接启动前自动发现本机 DSH Web 端口，并写回 config.json 的 dsh.baseUrl。
//
// 为什么需要：DSH 桌面版启动 Host 时硬编码 `--port 0`（由操作系统随机分配端口），
// 每次重启 DSH 端口都会变（例如这次是 49671），桥接里的静态 dsh.baseUrl 就会失效。
// start.bat 在每次启动/重启桥接前调用本脚本，端口就永远跟得上。
//
// 放法：scripts/detect-dsh-port.mjs（import 路径按 scripts/ 目录写）
// 用法：
//   node scripts\detect-dsh-port.mjs                 # 只打印发现的端口（不写文件）
//   node scripts\detect-dsh-port.mjs --write         # 同时写回 config.json 的 dsh.baseUrl
//   node scripts\detect-dsh-port.mjs --ports 49671   # 手工给候选端口（调试用）
// 退出码：0 = 找到；1 = 没找到（DSH 没启动或鉴权密钥不可用）。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { NodeApiClient } from '../src/dsh-client.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG = path.resolve(__dirname, '..', 'config.json');

const argv = process.argv.slice(2);
const wantWrite = argv.includes('--write');
const portsIdx = argv.indexOf('--ports');
const manualPorts = portsIdx >= 0 ? String(argv[portsIdx + 1] || '') : '';

function localListeningPorts() {
  if (manualPorts) {
    return [...new Set(manualPorts.split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0 && n < 65536))];
  }
  const r = spawnSync('netstat', ['-ano'], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0 || !r.stdout) return [];
  const ports = new Set();
  for (const line of r.stdout.split(/\r?\n/)) {
    if (!/LISTENING/i.test(line)) continue;
    const m = line.match(/\s(?:127\.0\.0\.1|\[::1\]|0\.0\.0\.0|\[::\]):(\d+)\s/);
    if (m) {
      const port = Number(m[1]);
      if (Number.isInteger(port) && port > 0 && port < 65536) ports.add(port);
    }
  }
  return [...ports].sort((a, b) => a - b);
}

// 用桥接自己的客户端铸 Cookie 去调一个一元 RPC：只有真正的 DSH Web 会返回 result.ok === true。
async function isDsh(port) {
  try {
    const api = new NodeApiClient(`http://127.0.0.1:${port}`, 1200, { tokenExplicit: false });
    const reply = await api.callUnary('settings/describe', {});
    return reply?.result?.ok === true;
  } catch {
    return false;
  }
}

async function firstDshPort(ports) {
  const queue = ports.slice();
  let found = 0;
  const workers = Array.from({ length: Math.min(8, queue.length) }, async () => {
    while (queue.length && !found) {
      const port = queue.shift();
      if (await isDsh(port)) { found = port; return; }
    }
  });
  await Promise.all(workers);
  return found;
}

const ports = localListeningPorts();
if (!ports.length) {
  console.error('❌ 没有读到任何本机监听端口（netstat 不可用？可用 --ports 手工指定）');
  process.exit(1);
}
const port = await firstDshPort(ports);
if (!port) {
  console.error(`❌ 在 ${ports.length} 个监听端口里没找到可通过鉴权的 DSH Web（DSH 没启动？）`);
  process.exit(1);
}
const baseUrl = `http://127.0.0.1:${port}`;
console.log(`✅ 发现 DSH Web: ${baseUrl}`);

if (wantWrite) {
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
  } catch (error) {
    console.error(`❌ 读取/解析 ${CONFIG} 失败：${error.message}`);
    process.exit(1);
  }
  const old = cfg?.dsh?.baseUrl;
  if (old === baseUrl) {
    console.log(`config.json 的 dsh.baseUrl 已是 ${baseUrl}，无需改动`);
  } else {
    cfg.dsh = { ...(cfg.dsh ?? {}), baseUrl };
    fs.writeFileSync(CONFIG, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
    console.log(`✅ 已更新 ${CONFIG}: dsh.baseUrl ${old} -> ${baseUrl}`);
  }
}
console.log(`DSH_PORT=${port}`);
process.exit(0);