// 二代“对面没说完 / 结束前等待”逻辑测试。
// 验证：
// 1. looksLikeUnfinished 能识别常见"话说一半"的结尾；
// 2. 已说完的句子不会被误判；
// 3. 等待预算被**收紧**到合理范围（maxMs <= 3 分钟、观察窗口 <= 2 分钟）——
//    2026-10-28 省钱改的：每次等待返回都要重付整段上下文，长等待纯亏；
// 4. 提供了可用的催话短句。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  looksLikeUnfinished,
  UNFINISHED_PROMPT_REPLIES,
  END_ROUND_WAIT_MIN_MS,
  END_ROUND_WAIT_MAX_MS
} from '../src/v2-wait.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

let failed = 0;
function assert(cond, label) {
  if (cond) {
    console.log(`✅ ${label}`);
  } else {
    console.error(`❌ ${label}`);
    failed = 1;
  }
}

// 1. 未说完特征
const unfinishedCases = [
  '你知道',
  '等一下',
  '我跟你讲',
  '但是',
  '所以说',
  '然后',
  '那个',
  '就是',
  '我想说',
  '对了',
  '等我',
  '等等',
  '我看看',
  '还有',
  '再说',
  '主要是',
  '回头说',
  '待会',
  '再说吧',
  '你听我说，'
];
for (const text of unfinishedCases) {
  assert(looksLikeUnfinished(text) === true, `未说完判定 true: ${JSON.stringify(text)}`);
}

// 2. 已说完/普通消息不应误判
const finishedCases = [
  '',
  '好的',
  '今天好累',
  'B站搜猫踩奶视频 解压一绝',
  '那去看跳伞第一视角视频',
  '你再说一遍试试',
  '？',
  '哦牛批',
  '这么刺激',
  '你说完了。'
];
for (const text of finishedCases) {
  assert(looksLikeUnfinished(text) === false, `已说完/普通判定 false: ${JSON.stringify(text)}`);
}

// 3. 等待预算必须**收紧**（2026-10-28 省钱后改的断言）
//
// 旧断言要求 wait.maxMs >= 600000（10 分钟）。那条约束的问题在于：
// 每次等待返回都要把整段上下文重读一遍，等得越久、撞上他回话的概率越高，
// 于是"他发一句 → 她重付 26 万 token"反复发生。实测主人会话 88 次等待里
// 80 次是在"守着等回复"（只有 8 次是正经的沉睡前观察）。
// 所以现在反过来钉住上限：等待不该超过 3 分钟，且沉睡前观察不超过 2 分钟。
try {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
  const maxMs = Number(cfg.socialV2?.wait?.maxMs) || 0;
  const preSleepMs = Number(cfg.socialV2?.wake?.preSleepWaitMs) || 0;
  const defaultMs = Number(cfg.socialV2?.wait?.defaultMs) || 0;
  assert(maxMs > 0 && maxMs <= 3 * 60 * 1000, `wait.maxMs=${maxMs} 必须 <= 180000（长等待每次返回都重付上下文）`);
  assert(preSleepMs > 0 && preSleepMs <= 2 * 60 * 1000, `wake.preSleepWaitMs=${preSleepMs} 必须 <= 120000（观察窗口是纯成本）`);
  assert(defaultMs > 0 && defaultMs <= maxMs, `wait.defaultMs=${defaultMs} 必须 <= maxMs=${maxMs}`);
  // 同时别收得过头：等待太短会让她来不及看到"他正在补一句话"，反而多轮
  assert(maxMs >= 60 * 1000, `wait.maxMs=${maxMs} 不能低于 60000（否则每次都得等好几轮）`);
} catch (error) {
  console.error('❌ 读取 config.json 失败:', error.message);
  failed = 1;
}

// 4. 催话短句
assert(Array.isArray(UNFINISHED_PROMPT_REPLIES) && UNFINISHED_PROMPT_REPLIES.length > 0, '提供催话短句');
// 5. "结束前等待 5~10 分钟"那两个常量已确认是**死代码**（真实代码从不引用，只有本测试导入）。
// 保留_exists_ 的断言只为了将来有人清理时能看到它们的存在，不再校验数值。
assert(typeof END_ROUND_WAIT_MIN_MS === 'number' && typeof END_ROUND_WAIT_MAX_MS === 'number', '旧的"结束前等待"常量仍可导入（未被引用，属待清理死代码）');

if (failed) {
  console.error('\n❌ 测试失败');
  process.exit(1);
}
console.log('\n🎉 二代等待/结束回合逻辑测试通过');
