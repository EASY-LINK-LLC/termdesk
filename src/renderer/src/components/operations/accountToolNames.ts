export const accountToolNames = {
  init:'一键初始化', accounts:'运维账号管理', port:'修改 SSH 端口',
  policy:'root 登录策略', password:'修改 root 密码', cleanup:'清理用户'
} as const
export type AccountTool = keyof typeof accountToolNames
export type LoginTool = Exclude<AccountTool,'cleanup'>
