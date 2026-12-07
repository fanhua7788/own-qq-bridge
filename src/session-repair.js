// session-repair.js · 「会话外科修复」的纯决策逻辑
//
// 为什么需要（2026-11-07 实测两天）：
//   会话历史里一旦混进一条**结构坏消息**，之后**每一个**请求都会
//   `400 INVALID_REQUEST`，人工只能「清空上下文」。
//
//   但实测排除了「上下文超限」这个流行解释：
//     · 出错时 pressure = 294,087（窗口 1,048,576 的 28%）
//     · max_tokens = 256,000（`settings` 里 namespaces.10/11 的实测值，不是 384k）
//     · 294k + 256k = 55 万，只占窗口 52%
//     · 同一天里 726,784 的输入曾经正常跑过 —— **更大的成功、更小的失败**
//     · 决定性验证：对死掉的会话按「最后一个正常回合」fork 后，
//       同样的请求（上下文 295,422，几乎没变）立刻恢复正常
//   ⇒ 与大小无关，是历史里的结构损坏。
//
//   所以正确解法是「从最后一个正常回合处 fork」：
//     之前全部历史原样保留，只丢掉坏掉的那一段。旧会话不删除（可回查）。
//
// 这个模块只放**纯函数**（不碰网络、不碰文件），方便单元测试；
// 真正的 fork RPC 和会话重映射在 bridge.js 里（那部分需要 api/state，无法纯测）。

/**
 * 从 turnOutline 里挑出「最后一个正常回合结束」处的事件 seq。
 *
 * 判据：turnOutline 每个回合都有 `seq`（该回合 prompt 的事件序号）和 `response`。
 *   找到最后一个 `response` 非空的回合 i，
 *   fork 点 = turns[i + 1].seq - 1
 *   即：保住第 i 个回合的提示与回复，切掉它之后的全部事件。
 *
 * 实测对照示例：
 *   turn 66 seq=1340 response="正常回复"     ← 最后一个正常回合
 *   turn 67 seq=1355 response=""            ← 从这里开始每个请求都 400
 *   → atSeq = 1355 - 1 = 1354；fork 后 66 个回合，最后一个回复完好。
 *
 * @param {Array<{turn?:number, seq?:number|string, response?:string}>} turns
 * @returns {{atSeq:number, lastGoodTurn:(number|null), droppedTurns:number} | null}
 *   null 表示「不该 fork」：没有回合 / 没有成功回合 / 最后一个回合本身是成功的。
 */
export function pickForkSeq(turns) {
  if (!Array.isArray(turns) || turns.length === 0) return null;

  // 最后一个 response 非空的回合
  let lastGood = -1;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    if (String(turns[i]?.response ?? '').trim()) { lastGood = i; break; }
  }
  // 一次都没成功过：没有值得保住的历史，交给上层走「重建」而不是 fork
  if (lastGood < 0) return null;
  // 最后一个回合就成功了 → 没有坏段可切。
  // 这种情况下的 400 很可能是配额/网络/临时故障，绝不能动历史。
  if (lastGood === turns.length - 1) return null;

  const nextSeq = Number(turns[lastGood + 1]?.seq);
  if (!Number.isSafeInteger(nextSeq) || nextSeq <= 1) return null;

  const rawTurn = turns[lastGood]?.turn;
  const turnValue = (rawTurn === null || rawTurn === undefined || rawTurn === '' || typeof rawTurn === 'boolean') ? NaN : Number(rawTurn);
  return {
    atSeq: nextSeq - 1,
    lastGoodTurn: Number.isSafeInteger(turnValue) ? turnValue : null,
    droppedTurns: turns.length - 1 - lastGood,
  };
}

/**
 * 要不要尝试修复。判据刻意收紧，避免把「配额/网络/瞬时抖动」当成需要动历史的病：
 *   · 必须是 provider 明确的 INVALID_REQUEST，由调用方判断（不在这里）
 *   · 连续失败达到阈值（默认 2 次；单次可能只是抖动）
 *   · 本会话累计尝试还没超过上限（默认 2 次；还修不好说明不是历史问题，交给人）
 *
 * @param {{streak:number, attempts:number, threshold?:number, limit?:number}} opts
 * @returns {boolean}
 */
export function shouldAttemptRepair({ streak, attempts, threshold = 2, limit = 2 }) {
  // 严格只认 number：这个项目里 `Number('2')`/`Number(null)===0` 的隐式转换已经
  // 咬过好几次（表情 id、金额、时间戳）。这里决定的是「要不要动历史」，宁可不动。
  if (typeof streak !== 'number' || typeof attempts !== 'number') return false;
  if (!Number.isFinite(streak) || !Number.isFinite(attempts)) return false;
  if (streak < threshold) return false;
  return attempts < limit;
}

/**
 * 从 provider 错误对象判断是不是「请求非法」类的 400。
 * DSH 的文案是兜底串（`DeepSeek Messages request failed (400)`），
 * 真实判据在 code/status 上。
 *
 * @param {any} error turn/end 里的 reason.error
 * @returns {boolean}
 */
export function isInvalidRequestError(error) {
  if (error === null || typeof error !== 'object') return false;
  if (Number(error.status) === 400) return true;
  return String(error.code ?? '') === 'INVALID_REQUEST';
}

export default { pickForkSeq, shouldAttemptRepair, isInvalidRequestError };
