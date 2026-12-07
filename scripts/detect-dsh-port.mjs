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
import { fileURLToPath } from 'node:url';
// 探测实现统一放在 src/dsh-port-discovery.js，桥接运行时自愈也用同一份
// （2026-11-07 抽出：之前这里和 bridge.js 各写一份，容易漂移）。
import { firstDshPort, localListeningPorts as scanListeningPorts } from '../src/dsh-port-discovery.js';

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
  return scanListeningPorts();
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
    cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    console.error(`❌ 读取/解析 ${CONFIG} 失败：${error.message}`);
    process.exit(1);
  }
  const old = cfg?.dsh?.baseUrl;
  if (old === baseUrl) {
    console.log(`config.json 的 dsh.baseUrl 已是 ${baseUrl}，无需改动`);
  } else {
    cfg.dsh = { ...(cfg.dsh ?? {}), baseUrl };
    const tmp = `${CONFIG}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const body = `${JSON.stringify(cfg, null, 2)}\n`;
    fs.writeFileSync(tmp, body, 'utf8');
    try { fs.renameSync(tmp, CONFIG); } catch {
      fs.writeFileSync(CONFIG, body, 'utf8');
      try { fs.unlinkSync(tmp); } catch {}
    }
    console.log(`✅ 已更新 ${CONFIG}: dsh.baseUrl ${old} -> ${baseUrl}`);
  }
}
console.log(`DSH_PORT=${port}`);
process.exit(0);