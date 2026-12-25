<script setup lang="ts">
import { computed, ref } from 'vue'
import {
  Activity, ArrowLeftRight, Binary, BookOpen, Braces, Brackets, CalendarClock, Calculator,
  CaseSensitive, Clock3, CodeXml, Container, Database, FileCheck, FileCode, FileDiff,
  FileText, Fingerprint, FolderOpen, Gauge, GitBranch, Globe, HardDrive, Hash,
  Image, KeyRound, Layers, LayoutGrid, Link2, ListFilter, Lock, Network, Palette, Plug,
  QrCode, Regex, Route, ScanLine, Search, Server, ShieldCheck, Terminal, TextCursor,
  Timer, Wifi, Wrench,
} from '@lucide/vue'

const groups = [
  {
    name: '网络诊断', icon: Network,
    tools: [
      { icon: Activity, name: 'Ping', detail: '查看往返延迟与丢包率' },
      { icon: Plug, name: 'TCP 连通性', detail: '检查主机指定端口能否连接' },
      { icon: Search, name: 'DNS 查询', detail: '查询域名的解析记录' },
      { icon: Globe, name: 'IP 归属地', detail: '查询 IP 所在地区和运营商' },
      { icon: Route, name: 'Traceroute', detail: '查看到目标主机的逐跳路径' },
      { icon: Timer, name: 'HTTP 检测', detail: '查看响应状态码和请求耗时' },
      { icon: ShieldCheck, name: 'SSL 证书检查', detail: '查看证书域名、签发者和有效期' },
      { icon: Gauge, name: '网络测速', detail: '测量上传和下载速率' },
    ],
  },
  {
    name: '运维工具', icon: Server,
    tools: [
      { icon: CalendarClock, name: 'Cron 解析', detail: '解读定时规则与下次执行时间' },
      { icon: Calculator, name: 'Chmod 计算器', detail: '在读写执行权限与八进制数之间转换' },
      { icon: Network, name: '子网计算器', detail: '计算子网掩码和可用地址范围' },
      { icon: Plug, name: '端口占用查询', detail: '查找占用端口的进程' },
      { icon: Terminal, name: 'Linux 命令速查', detail: '查阅常用命令、参数和示例' },
      { icon: Container, name: 'Docker 命令速查', detail: '查阅容器、镜像和卷管理命令' },
      { icon: HardDrive, name: '磁盘容量换算', detail: '换算 GB、GiB 等容量单位' },
    ],
  },
  {
    name: '格式化', icon: Braces,
    tools: [
      { icon: Braces, name: 'JSON 格式化', detail: '缩进与压缩 JSON 文本' },
      { icon: CodeXml, name: 'XML 格式化', detail: '按节点层级整理 XML 缩进' },
      { icon: Layers, name: 'YAML 格式化', detail: '整理配置项和列表的缩进' },
      { icon: Database, name: 'SQL 格式化', detail: '按查询子句分行和缩进' },
      { icon: FileCode, name: 'HTML 格式化', detail: '按标签嵌套关系整理 HTML' },
      { icon: Palette, name: 'CSS 格式化', detail: '整理选择器和样式声明' },
      { icon: Brackets, name: 'JavaScript 格式化', detail: '统一脚本的缩进和换行' },
    ],
  },
  {
    name: '编码转换', icon: ArrowLeftRight,
    tools: [
      { icon: Binary, name: 'Base64 编解码', detail: '文本与 Base64 字符串互转' },
      { icon: Link2, name: 'URL 编解码', detail: '编码与还原 URL 参数' },
      { icon: TextCursor, name: 'Unicode 编解码', detail: '字符与 Unicode 转义序列互转' },
      { icon: CodeXml, name: 'HTML 转义', detail: '特殊字符与 HTML 实体互转' },
      { icon: Calculator, name: '进制转换', detail: '二、八、十和十六进制互转' },
      { icon: Clock3, name: '时间戳转换', detail: 'Unix 时间戳与日期时间互转' },
      { icon: Globe, name: '时区转换', detail: '对照同一时刻在各地的时间' },
    ],
  },
  {
    name: '加密与安全', icon: ShieldCheck,
    tools: [
      { icon: KeyRound, name: '密码生成', detail: '按指定长度和字符集生成随机密码' },
      { icon: Fingerprint, name: 'UUID 生成', detail: '生成唯一标识符' },
      { icon: Hash, name: 'Hash 计算', detail: '计算文本的哈希摘要' },
      { icon: Braces, name: 'JWT 解析', detail: '查看令牌头部和载荷字段' },
      { icon: Lock, name: 'AES 加解密', detail: '使用对称密钥加密或解密文本' },
      { icon: KeyRound, name: 'RSA 密钥生成', detail: '生成 RSA 公钥和私钥对' },
    ],
  },
  {
    name: '文本处理', icon: FileText,
    tools: [
      { icon: FileDiff, name: '文本对比', detail: '逐行查看两段文本的差异' },
      { icon: Regex, name: '正则测试', detail: '查看正则表达式匹配结果和分组' },
      { icon: ListFilter, name: '文本去重', detail: '移除重复行并保留原有顺序' },
      { icon: Hash, name: '文本统计', detail: '统计字符数、行数和字节数' },
      { icon: CaseSensitive, name: '大小写转换', detail: '批量转换字母大小写' },
    ],
  },
  {
    name: '开发工具', icon: CodeXml,
    tools: [
      { icon: GitBranch, name: 'Git 速查', detail: '查阅分支、提交和合并命令' },
      { icon: BookOpen, name: 'HTTP 状态码', detail: '查阅响应状态码含义' },
      { icon: FileCode, name: 'MIME 类型', detail: '对照文件扩展名和媒体类型' },
      { icon: Link2, name: 'URL 解析', detail: '拆分协议、主机、路径和查询参数' },
      { icon: FileText, name: 'Markdown 预览', detail: '对照 Markdown 源文和排版效果' },
      { icon: Wifi, name: 'WebSocket 调试', detail: '查看连接状态和收发消息' },
    ],
  },
  {
    name: '图片与文件', icon: FolderOpen,
    tools: [
      { icon: QrCode, name: '二维码生成', detail: '将文本或链接转为二维码' },
      { icon: ScanLine, name: '二维码识别', detail: '读取图片中的二维码内容' },
      { icon: Image, name: '图片压缩', detail: '调整图片质量以减小文件体积' },
      { icon: FileCheck, name: '文件校验', detail: '比对文件摘要与预期校验值' },
    ],
  },
]

const total = groups.reduce((sum, group) => sum + group.tools.length, 0)
const categories = [
  { name: '全部工具', icon: LayoutGrid, count: total },
  ...groups.map(({ name, icon, tools }) => ({ name, icon, count: tools.length })),
]
const selected = ref(categories[0].name)
const visibleGroups = computed(() => selected.value === categories[0].name
  ? groups
  : groups.filter(group => group.name === selected.value))
</script>

<template>
  <section class="vm-console tools-preview" aria-label="工具集">
    <header class="console-head">
      <Wrench class="brand" aria-hidden="true"/>
      <h1>工具集</h1>
      <small>仅供预览</small>
      <span class="region">{{ groups.length }} 个分类 · {{ total }} 个工具</span>
    </header>
    <div class="console-layout">
      <nav class="console-nav" aria-label="工具分类">
        <button v-for="category in categories" :key="category.name" type="button"
          :title="category.name" :aria-label="category.name"
          :aria-current="selected === category.name ? 'true' : undefined"
          @click="selected = category.name">
          <component :is="category.icon" aria-hidden="true"/>
          <span>{{ category.name }}</span>
          <small>{{ category.count }}</small>
        </button>
      </nav>
      <div :key="selected" class="console-content">
        <section v-for="group in visibleGroups" :key="group.name">
          <h2>{{ group.name }}<small>{{ group.tools.length }}</small></h2>
          <ul class="saved-card-list">
            <li v-for="tool in group.tools" :key="tool.name" class="saved-card">
              <div class="saved-card-icon"><component :is="tool.icon" aria-hidden="true"/></div>
              <div><h3>{{ tool.name }}</h3><p>{{ tool.detail }}</p></div>
            </li>
          </ul>
        </section>
      </div>
    </div>
  </section>
</template>

<style scoped src="./ui/consoleLayout.css"></style>
<style scoped src="./ui/savedCards.css"></style>
<style scoped>
.tools-preview { flex: 1; min-width: 0; min-height: 0; font-size: 13px }
h1, h2, h3, p { margin: 0 }
h1 { font-size: 14px; font-weight: 600 }
header small { color: var(--console-secondary); background: var(--control-background); padding: 2px 8px; border-radius: 6px }
.console-layout { grid-template-columns: 162px minmax(0, 1fr) }
.console-nav button { flex: none }
.console-nav small { margin-left: auto; font-variant-numeric: tabular-nums }
.console-nav button:not([aria-current]) small, h2 small { color: var(--muted-foreground) }
.console-content section + section { margin-top: 24px }
h2 { display: flex; align-items: baseline; gap: 8px; margin-bottom: 12px; font-size: 17px; font-weight: 600 }
h2 small { font-size: 12px; font-weight: 500 }
.saved-card-list { grid-template-columns: repeat(auto-fill, minmax(min(100%, 264px), 1fr)); gap: 12px }
.saved-card { display: flex; align-items: center; gap: 12px; padding: 15px; overflow-wrap: anywhere }
.saved-card-icon { flex: none; width: 38px; height: 38px }
.saved-card-icon svg { width: 20px; height: 20px }
h3 { font-size: 14px; font-weight: 600; line-height: 20px }
p { margin-top: 3px; color: var(--console-secondary); font-size: 12px; line-height: 18px }
@container (max-width: 520px) {
  .console-layout { grid-template-columns: 54px minmax(0, 1fr) }
  .console-nav button { justify-content: center; padding: 0 }
  .console-nav span, .console-nav small { display: none }
  .console-content { padding: 14px }
}
@container (max-width: 340px) {
  .region { display: none }
}
</style>
