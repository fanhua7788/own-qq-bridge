// qq-tool-restrict-guest.mjs · 客人会话守卫（非管理员会话专用）
//
// 和 qq-tool-restrict.mjs 是同一份实现，只是钉死 guest: true：
//   · 注册期：额外把主人专属工具（日记/说说/相册/生活状态/直发工具）从 schema 隐藏；
//   · 执行期：只放行基础聊天闭环 + 网页搜索。
// 名单与理由都在 qq-tool-restrict.mjs 的「客人会话专用名单」区块。
import { applyWithMode } from './qq-tool-restrict.mjs'

export const name = 'qq-tool-restrict-guest'

export const inject = ['tools']

export function apply(ctx) {
  return applyWithMode(ctx, { guest: true })
}
