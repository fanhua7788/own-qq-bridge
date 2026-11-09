// Safe audit suite: fixtures and mocks only, never production QQ/DSH.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('..', import.meta.url));
const tests = [
  'test-audit-bridge.mjs', 'test-audit-protocol.mjs', 'test-audit-protocol-helpers.mjs',
  'test-audit-security.mjs', 'test-audit-security-mcp.mjs',
  'test-audit-setup.mjs', 'test-audit-setup-guards.mjs',
  // DSH 会话队列（inbox 投影）解析：0.2.0 把队列从 control baseline 的
  // `value.queues[<id>]` 挪进了 `value.projections[<id>].values.inbox`。
  // 认错形状的后果不是"少清几条"，而是**每一次退役会话都抛错**、旧任务继续跑，
  // 且只留下一行日志 —— 必须有登记期断言钉住（活 DSH 侧的实测见
  // scripts/test-dsh-session-retire.mjs）。
  'test-dsh-inbox-projection.mjs',
  'test-md-to-plain.mjs', 'test-slang-learn.mjs', 'test-mux-reconnect.mjs',
  'test-token-economy.mjs', 'test-qq-model-view.mjs', 'test-qq-preset-contract.mjs',
  'test-reply-wait.mjs', 'test-preset-prompt.mjs', 'test-role-card.mjs',
  // 她自己的生活：own-life 触发时机（2h±抖动、安静时段、日上限、跨天归零、断电续得上、
  // buildText 优先且抛错退回固定文案）+ 活动账本（起始等概率、做过就降、每天归零、
  // 聊天工具不记账、动态文案含菜单与「别卡点」）。2026-10-26：固定 2.5h 让她
  // 18:39 收到提示就 18:39 写日记，时间戳整齐得不像人。
  'test-own-life.mjs',
  // 「多久没配图」账本 + 表情包提醒：阈值/冷却/发图清零/语音不算/候选图注入与新鲜度/
  // seed 从回执恢复/多会话隔离。2026-10-26 实测主人会话连发 112 条纯文字没配图。
  'test-sticker-nudge.mjs',
  // QQ 自带小黄脸（face 段）可读性：id → 名字静态表、没有 id 时不许念成「惊讶」、
  // 「[表情5]」旧存档就地升级、fetch_face_entity 返回的是 zip 包必须解包
  // （不解包就永远进不了模型上下文）。2026-10-27 真实事故：/流泪 被读成「得意」。
  'test-face-names.mjs',
  // 「她会发表情」：sendFaceV2 发真 face 段（不是图片气泡）、引用顺序、id 0 不能
  // 被当空值丢掉、非法 id 拦截、失败如实抛；sendImageByUrlV2 走 image 段；
  // 小黄脸名字反查（别名/半截名/带斜杠原名）。2026-10-27 实测：92 条回复 0 张图。
  'test-send-face.mjs',
  // 表情包「挑得准才敢发」：formatMemeLine 必须给出画面描述（她看不见图，
  // 只能照名字猜 → 挑错被他问住 → 17 小时不敢再发）；qq_send_meme 回传画面、
  // 支持 previewOnly、不整池随机撒。2026-10-27「第一张不是在擦手机吗？？」那次。
  'test-meme-pick.mjs',
  // 沙箱漏注入护栏：audit-bridge-harness / test-audit-security-mcp 都把真实源码
  // 剥掉 import 丢进 vm，模块顶层每加一个新 import 就会在加载期 ReferenceError，
  // 一次炸掉整套断言（2026-10-26 sticker-nudge、2026-10-27 qq-face-names 各咬一次）。
  'test-sandbox-injection.mjs',
  // 她知道还剩多少钱：只读本机 DSH 用量统计（lastBalance/todayUsage），
  // 半截 JSON 不编数、null/字符串/负数不认、小钱不显示成 ¥0.00、
  // 花费 0 的日子不算进日均、【钱】绝不进访客窗口。2026-10-28。
  'test-usage-balance.mjs',
  // 私聊提示词里不许有群聊话术（他明确不做群聊）：【积极性】/【行动前】按会话类型分流、
  // 【参与度参考】只在群聊注入、"群名片"删掉。同时钉住**群聊路径完好**——
  // 将来要做群聊时不用改回来。2026-10-28。
  'test-prompt-scope.mjs',
  // 补发不能重复注入已看过的消息（2026-10-29 实况：他连发两条被暂存，
  // 补发时用 `seq >= item.seq` 判断，把已读过的 317 又注入一次，
  // 他看到的「我后面说的话变成了她的下一轮」）。① 精确匹配 + A 已看过就不补。
  'test-wake-replay.mjs',
  // 等待的基线语义（2026-10-29「对话被中断、重新开新对话」）：messages 等待的
  // baseline 原来用 lastUnreadSeq，导致「开始等待时手上已有的未读」永远等不到
  // （323-323=0），每次都得等满 120 秒超时；改用 readThroughSeqV2 水位后立刻交出。
  'test-wait-baseline.mjs',
  // 移植自上游 v0.2.1-r2：撤回通知（原来完全没这个分支，被撤回的消息仍留在
  // 上下文里、模型还会引用已不存在的消息）+ 定时器延迟夹逼（溢出延迟被 Node
  // 悄悄改成 1ms → 周期检查退化成忙循环）。
  'test-recall-timer.mjs',
  // 每周课表核对（2026-11-04）：他的课表按周次变化（按周次起止变化），
  // 而她的记忆是静态快照 —— 每周一提醒她核对这周哪些课停开/新开，并把记忆更新掉。
  'test-weekly-schedule.mjs',
  // DSH 端口自动发现（2026-11-07）：DSH 桌面版 --port 0，每次重启端口都变，
  // 旧实现把 baseUrl 钉死在创建时 → checkDsh 永远失败 → dshReady 永远 false。
  'test-dsh-port-discovery.mjs',
  // 会话「外科修复」（2026-11-07）：历史里混进结构坏消息后每个请求都 400，
  // 实测排除超限（29 万就炸、72 万曾经正常）；用 session/fork 切掉坏回合即可，
  // 不需要清空上下文。这里钉住 fork 点计算、修复判据、400 判据。
  'test-session-repair.mjs',
  // 记忆沉淀（2026-11-07）：每天 23:40 递一句话，让她把今天值得长期留着的写进
  // data/生活/memory.json。上下文会被压缩/fork，磁盘上的记忆才是她的连续性。
  'test-memory-consolidation.mjs',
  // 提示词段顺序（2026-11-09）：缓存是前缀匹配，把「每轮都变」的段放前面会让后面
  // 40 万 token 全部失效 → 单轮从 3 秒变 30 分钟 → 回合不结束 → 她回不了消息。
  'test-prompt-cache-order.mjs',
  // 体检修复回归：无令牌智能体调用面、send-burst 失败回滚、唤醒限频重试、
  // 定时器类暂存唤醒补发、collector 生命周期、ownerQQ 覆盖语义、预设名校验、
  // wake triggers 白名单、memory-update 边界、wait 租约归一化、md/黑话/表情/账本；
  // 本轮新增：/api/send/* 失败路径的作用域错误（R15）、reserved2 落库丢表情识别字段（R16）。
  'test-audit-regressions.mjs',
  // 图片/表情链路（动图/表情包字段、CDN 优先与 emoji_id 兜底）+ 联网搜索
  // （DSH 同一路 DeepSeek 搜索、Bing RSS 兜底、凭据优先级与端点安全；
  //  本轮新增：空结果 note 必须在写缓存之前生成，否则缓存命中丢掉提示）。
  'test-media-search.mjs',
  // GitHub issue 回归：#22 模式 user 层优先 / #11/#19 回合判忙租约 / #29 机器人身份注入。
  'test-issue-regressions.mjs',
  // 二代「会话初始提示词」：只在首次唤醒注入、管理面隔离、损坏文件只读降级、
  // 以及控制台「立即唤醒」不得顶掉首次 bootstrap（否则初始提示词永远发不出去）。
  'test-v2-initial-prompt.mjs',
  // 令牌账本 / 价目表 与 体检修复回归（纯函数，无外部依赖）
  'test-token-usage.mjs', 'test-hardening.mjs',
  // 语音发送（纯函数 + 端点存在性；真发语音只在 --live 或 CLI 里做）
  'test-voice.mjs',
  // 音量：参数校验 + 真的调用 ffmpeg 调音量 + 自算 RMS 验证增益
  'test-voice-volume.mjs',
  // 边界：并发/异常输入/上传限额/越权（纯函数段 + 可选的 live 段）
  'test-voice-edge.mjs',
  // 语音图形界面（参数解析/鉴权/路径穿越/文件名净化；live 段需普通终端）
  'test-voice-gui.mjs',
  // 控制台静态契约（跑不了 Playwright 的环境下的替代回归）
  'test-console-static.mjs',
  // 语音系统整体结构检查（入口/依赖/端点/开关/文档一致性）
  'test-voice-system.mjs',
  // SnowLuma 账号/token 自发现（换 QQ 账号后 token 会变，写死的工具会 401）
  'test-snowluma-conn.mjs',
  // 启动器与编码（乱码根因：.cmd 里的非 ASCII 会被 cmd 按 ANSI 解码）
  'test-encoding.mjs',
  // 控制台乱码机制（UTF-8 字节被按 GBK 解码）+ chcp 修复
  'test-console-encoding.mjs',
  // 🔴 铁律 L7（仿真会话不得拥有本地执行能力）：注册期断言——
  //    preset 挂了守卫、守卫的 restrict 名单覆盖全部已知本地工具、且执行期一律拒绝。
  //    这是唯一挡住"绕过桥接直连 OneBot HTTP"的东西（见 QSH_PLAN.md §0.1/§5.2），
  //    所以必须在每次回归里跑，而不是一次性验收。
  'test-preset-local-tools.mjs',
  // qq-mode-console 的 settings 契约：0.2.0 删除了 ctx.settings.register()，
  // 命名空间改为由 loader entry id + 导出的 Config 推导。断言三点前提都在，
  // 并且那条已删除的 API 不会被照旧注释加回来。
  'test-qq-mode-plugin.mjs',
  // SnowLuma 上游健康（被误诊成「qq-bridge 注入失败」的那个失败形态）：
  //   · good 必须取自心跳 status.good / get_status —— 取自 get_login_info 会**静默失效**
  //     （SDK 不校验 data 载荷，good 会永远停在 null，整条权威信号变成死分支）；
  //   · 静默检测不得冒充 hook 检测（心跳是 SnowLuma 本地定时器无条件发的）；
  //   · 客户端库版本不得低于 bot_status 出现的版本。
  'test-snowluma-upstream-health.mjs',
];
let failed = 0;
for (const test of tests) {
  console.log(`\nRunning ${test}`);
  const result = spawnSync(process.execPath, [path.join(root, 'scripts', test)], {
    cwd: root, stdio: 'inherit', timeout: 60000,
    env: { ...process.env, QQ_BRIDGE_TEST_LIVE: '0' },
  });
  if (result.status !== 0 || result.error) {
    failed++;
    console.error(`FAILED ${test}: ${result.error?.message || `exit ${result.status}`}`);
  }
}
console.log(`\nAudit suite: ${tests.length - failed}/${tests.length} scripts passed.`);
process.exitCode = failed ? 1 : 0;
