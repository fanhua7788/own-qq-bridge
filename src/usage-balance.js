// usage-balance.js · 「她这台机器还剩多少钱」的只读数据源
//
// 为什么要这个（2026-10-28）：角色卡里已经有"白饭 = token"的梗（原群友版那段），
// 但示例助手从来不知道自己账上还剩多少 —— 她只能心疼"这顿吃的是你的钱"，却报不出数字。
// 数字其实就躺在本机：DSH 自己的用量统计文件里有 `lastBalance`（余额）和
// `todayUsage`（今天花掉多少），2026-10-28 实测该文件 17:55 还在更新，是活的。
//
// 设计原则：
//   · **只读**，绝不自己去算余额（算错比不知道更糟）。
//   · **读坏不抛**：文件可能被 DSH 正在写（半截 JSON），也可能根本没这个功能；
//     任何异常都退回 null，让调用方说"不知道"。
//   · 顺带把「今天花掉多少 / 历史每天花掉多少」也读出来 —— 她关心的是"今晚还能聊多久"，
//     不只是"还剩几块"。
//
// 数据来源：$DSH_HOME/.dshw-usage.json（默认 ~/.dsh/.dshw-usage.json）
//   { date, lastBalance, todayUsage, history: {"YYYY-MM-DD": 元}, events: [...], ... }
// 注意：这个文件是 DSH 的用量仪表盘插件写的，不是我们的文件。字段缺失时别瞎猜。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 找一个可能的 DSH_HOME（环境变量优先，其次 ~/.dsh）。 */
export function resolveUsageFile({ env = process.env, homeDir = '' } = {}) {
  const home = String(homeDir || env.DSH_HOME || path.join(env.USERPROFILE || env.HOME || os.homedir(), '.dsh'));
  return path.join(home, '.dshw-usage.json');
}

/**
 * 读余额快照。读不到就返回 { ok:false, error }，绝不抛。
 * @param {{file?: string, now?: number}} [opts]
 * @returns {{ok:boolean, balance:number|null, todayUsage:number|null, date:string,
 *            history:Array<{day:string, cost:number}>,
 *            lastEventAt:number|null, fileMtime:number|null, error?:string}}
 */
export function readUsageBalance(opts = {}) {
  const file = opts.file || resolveUsageFile();
  const out = {
    ok: false,
    balance: null,
    todayUsage: null,
    date: '',
    history: [],
    lastEventAt: null,
    fileMtime: null,
    error: '',
  };
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
    out.fileMtime = fs.statSync(file).mtimeMs;
  } catch (e) {
    out.error = `读不到 ${path.basename(file)}（${e?.code || e?.message || e}）`;
    return out;
  }
  let j = null;
  try {
    j = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    // DSH 正在写（半截 JSON）：这次当没有，下次再来。不吵不闹。
    out.error = '用量文件正被写入（半截 JSON），这次先当不知道';
    return out;
  }
  if (!j || typeof j !== 'object') {
    out.error = '用量文件结构不认识';
    return out;
  }
  // 金额一律走「有限非负数」校验：DSH 那边给出 null/字符串/负数都不能直接当真。
  // ★ 必须先挡 null/''/bool 再 Number()：Number(null)===0、Number('')===0，
  //   0 是个合法金额（当天没花钱），不挡的话「字段缺失」会被当成「花了 0 元」。
  const money = (v) => {
    if (v == null || v === '' || typeof v === 'boolean') return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  out.balance = money(j.lastBalance);
  out.todayUsage = money(j.todayUsage);
  out.date = typeof j.date === 'string' ? j.date : '';
  if (j.history && typeof j.history === 'object') {
    out.history = Object.entries(j.history)
      .map(([day, cost]) => ({ day: String(day), cost: money(cost) }))
      .filter((r) => r.cost != null)
      .sort((a, b) => a.day.localeCompare(b.day));
  }
  const events = Array.isArray(j.events) ? j.events : [];
  const lastTs = events.length ? Number(events[events.length - 1]?.ts) : 0;
  out.lastEventAt = Number.isFinite(lastTs) && lastTs > 0 ? lastTs : null;
  // 余额字段存在才算 ok；只有用量没有余额（插件没开账单同步）时也算拿到了部分信息
  out.ok = out.balance != null || out.todayUsage != null;
  if (!out.ok && !out.error) out.error = '用量文件里没有余额/花费字段';
  return out;
}

/** 金额 → 「¥12.34」（两位小数；很小的时候多给几位，别显示成 ¥0.00）。 */
export function formatMoney(n) {
  if (n == null || n === '' || typeof n === 'boolean') return '';
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return '';
  // 0.01 以下（含 0.005 这类）按四位小数：显示成 ¥0.00 会让人以为一分钱都没了
  if (v > 0 && v < 0.01) return `¥${v.toFixed(4)}`;
  return `¥${v.toFixed(2)}`;
}

/**
 * 余额的"够不够"判断：按最近几天的日均花费推还能撑几天。
 * 只用来帮她说话（「还能聊几天」），不是账务承诺。
 * @param {number} balance
 * @param {Array<{day:string,cost:number}>} history
 * @returns {{dailyAvg:number|null, daysLeft:number|null, basis:number}}
 */
export function estimateRunway(balance, history, { days = 7 } = {}) {
  // ★ 同样先挡 null/''/bool：Number(null)===0，不挡就把"余额未知"算成"余额是 0、撑 0 天"。
  if (balance == null || balance === '' || typeof balance === 'boolean') {
    return { dailyAvg: null, daysLeft: null, basis: 0 };
  }
  const bal = Number(balance);
  if (!Number.isFinite(bal) || bal < 0) return { dailyAvg: null, daysLeft: null, basis: 0 };
  // 花费为 0 的日子不算进均值：算进去会把日均拉低、把天数吹大（"还能撑 30 天"）。
  const rows = (Array.isArray(history) ? history : []).filter((r) => Number(r?.cost) > 0).slice(-Math.max(1, days));
  if (!rows.length) return { dailyAvg: null, daysLeft: null, basis: 0 };
  const sum = rows.reduce((s, r) => s + Number(r.cost), 0);
  const dailyAvg = sum / rows.length;
  if (!(dailyAvg > 0)) return { dailyAvg: null, daysLeft: null, basis: rows.length };
  const daysLeft = bal / dailyAvg;
  // 余额是 0 就别给"还能撑 0.0 天"这种空话，直接说没有了
  if (!(daysLeft > 0)) return { dailyAvg, daysLeft: 0, basis: rows.length, empty: true };
  return { dailyAvg, daysLeft, basis: rows.length };
}

export default readUsageBalance;
