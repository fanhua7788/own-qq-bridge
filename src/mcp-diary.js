// QQ 日记 MCP server（stdio），由 DSH 的 MCP 客户端 spawn。
//
// 为什么单独做一个 MCP：qq-chat-v2 的仿真会话被 qq-tool-restrict 收走了所有本地
// 文件/执行工具（read/write/edit/pwsh…），她本来没有「写文件」这个能力。这里只
// 暴露两个专用动作 —— 写日记、翻日记 —— 落盘目录写死（默认 data/日记，可用
// config.json 的 diaryDir 或环境变量 QQ_DIARY_DIR 覆盖），不提供任何通用文件读写，
// 所以群友无论怎么套话都拿不到本机文件权限。
//
// 存储实现见 src/diary-store.js（与 bridge 的提示词注入共用）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { createDiaryStore, resolveDiaryDir } from './diary-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function loadConfig() {
  try {
    let text = fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return {};
  }
}

const cfg = loadConfig();
const DIARY_DIR = resolveDiaryDir({ root: ROOT, dir: cfg.diaryDir });

const MAX_CHARS = (() => {
  const n = Number(cfg.diaryMaxChars);
  return Number.isFinite(n) && n >= 50 ? Math.min(20000, Math.round(n)) : 2000;
})();

const store = createDiaryStore({ dir: DIARY_DIR, maxChars: MAX_CHARS });

function renderEntry(r) {
  const head = `${r.day} ${r.time}${r.mood ? `（${r.mood}）` : ''}${r.title ? ` 「${r.title}」` : ''}`;
  return `${head}\n  ${String(r.text).split('\n').join('\n  ')}`;
}

const server = new McpServer({ name: 'qq-diary', version: '0.2.1-r1' });

server.tool(
  'qq_write_diary',
  '写一条自己的日记（只写进自己的日记本，不会发到 QQ 聊天里）。就像手机备忘录里随手打的一条：第一人称、口语、短句，一到四句；写具体的事、具体的一句话、当时的动作或心情，别抽象概括。别起标题、别列关键词或标签、别写成总结汇报。想写才写，不想写就别写，别为了打卡硬写。',
  {
    content: z.string().describe('日记正文（第一人称、口语、短句，一到四句；写具体的事，别概括）'),
  },
  async ({ content }) => {
    try {
      const { row, todayCount } = store.add({ text: content });
      return {
        content: [{
          type: 'text',
          text: `写进日记了 · ${row.day} ${row.time}\n今天第 ${todayCount} 条 · 本子：${path.join(DIARY_DIR, `${row.day}.md`)}\n（这是你自己的本子，不用跟别人汇报）`,
        }],
      };
    } catch (error) {
      return { content: [{ type: 'text', text: `没写成：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_read_diary',
  '翻自己的日记本：不给 day 就是最近几条；给 day（YYYY-MM-DD）就是那一天写的全部。想不起来以前写过什么时用它，别装作不记得。',
  {
    n: z.number().optional().describe('最近几条，默认 3，最多 10'),
    day: z.string().optional().describe('看某一天，格式 YYYY-MM-DD'),
  },
  async ({ n, day }) => {
    try {
      const dayKey = day ? String(day).trim() : '';
      if (dayKey && !/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) {
        return { content: [{ type: 'text', text: '日期格式不对，要 YYYY-MM-DD（例如 2026-10-25）' }], isError: true };
      }
      const all = store.readAll();
      const rows = dayKey
        ? all.filter((r) => r.day === dayKey)
        : all.slice(Math.max(0, all.length - Math.min(10, Math.max(1, Math.round(Number(n) || 3)))));
      if (!rows.length) {
        return { content: [{ type: 'text', text: dayKey ? `${dayKey} 没写东西` : '（日记还是空的）' }] };
      }
      const head = all.length ? `（本子一共 ${all.length} 条，从 ${all[0].day} 开始）\n\n` : '';
      return { content: [{ type: 'text', text: head + rows.map(renderEntry).join('\n\n') }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `翻不开：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_diary_context',
  '把最近几天自己写的日记整理成一段（给自己看的回忆，不是给别人看的汇报）。',
  {},
  async () => {
    try {
      const text = store.context(3, 3);
      return { content: [{ type: 'text', text: text || '（还没有写过日记）' }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `打不开：${error?.message ?? error}` }], isError: true };
    }
  }
);

await server.connect(new StdioServerTransport());