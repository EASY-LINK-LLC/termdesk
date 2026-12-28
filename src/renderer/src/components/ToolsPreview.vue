<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue'
import {
  Activity, ArrowLeft, ArrowLeftRight, Binary, BookOpen, Braces, Brackets, CalendarClock, Calculator,
  CaseSensitive, Clock3, CodeXml, Container, Database, FileCheck, FileCode, FileDiff,
  FileText, Fingerprint, FolderOpen, GitBranch, Globe, HardDrive, Hash,
  Image, KeyRound, Layers, LayoutGrid, Link2, ListFilter, Lock, Network, Palette, Plug,
  QrCode, Regex, Route, ScanLine, Search, Server, ShieldCheck, Terminal, TextCursor,
  Timer, Wifi,
} from '@lucide/vue'
import ToolPanel from '../tools/ToolPanel.vue'
import Button from './ui/Button.vue'
import LibrarySidebarTitle from './ui/LibrarySidebarTitle.vue'

const groups = [
  {
    name: '网络诊断', icon: Network,
    tools: [
      { id: 'ping', icon: Activity, name: 'Ping', detail: '查看往返延迟与丢包率' },
      { id: 'tcp', icon: Plug, name: 'TCP 连通性', detail: '检查主机指定端口能否连接' },
      { id: 'dns', icon: Search, name: 'DNS 查询', detail: '查询域名的解析记录' },
      { id: 'trace', icon: Route, name: 'Traceroute', detail: '查看到目标主机的逐跳路径' },
      { id: 'http', icon: Timer, name: 'HTTP 检测', detail: '查看响应状态码和请求耗时' },
      { id: 'tls', icon: ShieldCheck, name: 'SSL 证书检查', detail: '查看证书域名、签发者和有效期' },
    ],
  },
  {
    name: '运维工具', icon: Server,
    tools: [
      { id: 'cron', icon: CalendarClock, name: 'Cron 解析', detail: '解读定时规则与下次执行时间' },
      { id: 'chmod', icon: Calculator, name: 'Chmod 计算器', detail: '在读写执行权限与八进制数之间转换' },
      { id: 'subnet', icon: Network, name: '子网计算器', detail: '计算子网掩码和可用地址范围' },
      { id: 'port', icon: Plug, name: '端口占用查询', detail: '查找占用端口的进程' },
      { id: 'linux', icon: Terminal, name: 'Linux 命令速查', detail: '查阅常用命令、参数和示例' },
      { id: 'docker', icon: Container, name: 'Docker 命令速查', detail: '查阅容器、镜像和卷管理命令' },
      { id: 'capacity', icon: HardDrive, name: '磁盘容量换算', detail: '换算 GB、GiB 等容量单位' },
    ],
  },
  {
    name: '格式化', icon: Braces,
    tools: [
      { id: 'json', icon: Braces, name: 'JSON 格式化', detail: '缩进与压缩 JSON 文本' },
      { id: 'xml', icon: CodeXml, name: 'XML 格式化', detail: '按节点层级整理 XML 缩进' },
      { id: 'yaml', icon: Layers, name: 'YAML 格式化', detail: '整理配置项和列表的缩进' },
      { id: 'sql', icon: Database, name: 'SQL 格式化', detail: '按查询子句分行和缩进' },
      { id: 'html', icon: FileCode, name: 'HTML 格式化', detail: '按标签嵌套关系整理 HTML' },
      { id: 'css', icon: Palette, name: 'CSS 格式化', detail: '整理选择器和样式声明' },
      { id: 'js', icon: Brackets, name: 'JavaScript 格式化', detail: '统一脚本的缩进和换行' },
    ],
  },
  {
    name: '编码转换', icon: ArrowLeftRight,
    tools: [
      { id: 'base64', icon: Binary, name: 'Base64 编解码', detail: '文本与 Base64 字符串互转' },
      { id: 'url', icon: Link2, name: 'URL 编解码', detail: '编码与还原 URL 参数' },
      { id: 'unicode', icon: TextCursor, name: 'Unicode 编解码', detail: '字符与 Unicode 转义序列互转' },
      { id: 'entities', icon: CodeXml, name: 'HTML 转义', detail: '特殊字符与 HTML 实体互转' },
      { id: 'radix', icon: Calculator, name: '进制转换', detail: '二、八、十和十六进制互转' },
      { id: 'timestamp', icon: Clock3, name: '时间戳转换', detail: 'Unix 时间戳与日期时间互转' },
      { id: 'timezone', icon: Globe, name: '时区转换', detail: '对照同一时刻在各地的时间' },
    ],
  },
  {
    name: '加密与安全', icon: ShieldCheck,
    tools: [
      { id: 'password', icon: KeyRound, name: '密码生成', detail: '按指定长度和字符集生成随机密码' },
      { id: 'uuid', icon: Fingerprint, name: 'UUID 生成', detail: '生成唯一标识符' },
      { id: 'hash', icon: Hash, name: 'Hash 计算', detail: '计算文本的哈希摘要' },
      { id: 'jwt', icon: Braces, name: 'JWT 解析', detail: '查看令牌头部和载荷字段' },
      { id: 'aes', icon: Lock, name: 'AES 加解密', detail: '使用对称密钥加密或解密文本' },
      { id: 'rsa', icon: KeyRound, name: 'RSA 密钥生成', detail: '生成 RSA 公钥和私钥对' },
    ],
  },
  {
    name: '文本处理', icon: FileText,
    tools: [
      { id: 'diff', icon: FileDiff, name: '文本对比', detail: '逐行查看两段文本的差异' },
      { id: 'regex', icon: Regex, name: '正则测试', detail: '查看正则表达式匹配结果和分组' },
      { id: 'unique', icon: ListFilter, name: '文本去重', detail: '移除重复行并保留原有顺序' },
      { id: 'stats', icon: Hash, name: '文本统计', detail: '统计字符数、行数和字节数' },
      { id: 'case', icon: CaseSensitive, name: '大小写转换', detail: '批量转换字母大小写' },
    ],
  },
  {
    name: '开发工具', icon: CodeXml,
    tools: [
      { id: 'git', icon: GitBranch, name: 'Git 速查', detail: '查阅分支、提交和合并命令' },
      { id: 'status', icon: BookOpen, name: 'HTTP 状态码', detail: '查阅响应状态码含义' },
      { id: 'mime', icon: FileCode, name: 'MIME 类型', detail: '对照文件扩展名和媒体类型' },
      { id: 'parseUrl', icon: Link2, name: 'URL 解析', detail: '拆分协议、主机、路径和查询参数' },
      { id: 'markdown', icon: FileText, name: 'Markdown 预览', detail: '对照 Markdown 源文和排版效果' },
      { id: 'ws', icon: Wifi, name: 'WebSocket 调试', detail: '查看连接状态和收发消息' },
    ],
  },
  {
    name: '图片与文件', icon: FolderOpen,
    tools: [
      { id: 'qr', icon: QrCode, name: '二维码生成', detail: '将文本或链接转为二维码' },
      { id: 'scan', icon: ScanLine, name: '二维码识别', detail: '读取图片中的二维码内容' },
      { id: 'compress', icon: Image, name: '图片压缩', detail: '调整图片质量以减小文件体积' },
      { id: 'checksum', icon: FileCheck, name: '文件校验', detail: '比对文件摘要与预期校验值' },
    ],
  },
]

const total = groups.reduce((sum, group) => sum + group.tools.length, 0)
const categories = [
  { name: '全部工具', icon: LayoutGrid, count: total },
  ...groups.map(({ name, icon, tools }) => ({ name, icon, count: tools.length })),
]
const sidebar = ref(true)
const active = shallowRef<(typeof groups)[number]['tools'][number]>()
const query = ref('')
const selected = ref(categories[0].name)
const visibleGroups = computed(() => {
  const q = query.value.trim().toLowerCase()
  return groups.filter(group => selected.value === categories[0].name || group.name === selected.value)
    .map(group => ({ ...group, tools:group.tools.filter(tool => [tool.name,tool.detail,group.name].join(' ').toLowerCase().includes(q)) }))
    .filter(group => group.tools.length)
})
function selectCategory(name:string) {
  selected.value = name
  active.value = undefined
  query.value = ''
}
</script>

<template>
  <section class="vm-console toolbox" aria-label="工具集">
    <header class="library-toolbar">
      <LibrarySidebarTitle v-model="sidebar" title="工具集" panel="工具分类"/>
      <Button v-if="active" variant="ghost" @click="active=undefined"><ArrowLeft/>返回列表</Button>
      <input v-else v-model="query" type="search" class="input tool-search" placeholder="搜索工具" aria-label="搜索工具">
      <span class="region">{{ groups.length }} 个分类 · {{ total }} 个工具</span>
    </header>
    <div class="console-layout">
      <nav v-if="sidebar" class="console-nav" aria-label="工具分类">
        <button v-for="category in categories" :key="category.name" type="button"
          :title="category.name" :aria-label="category.name"
          :aria-current="selected === category.name ? 'true' : undefined"
          @click="selectCategory(category.name)">
          <component :is="category.icon" aria-hidden="true"/>
          <span>{{ category.name }}</span>
          <small>{{ category.count }}</small>
        </button>
      </nav>
      <div v-if="active" class="console-content workspace">
        <div class="tool-heading"><component :is="active.icon"/><h2>{{ active.name }}</h2><p>{{ active.detail }}</p></div>
        <ToolPanel :key="active.id" :id="active.id"/>
      </div>
      <div v-else :key="selected" class="console-content">
        <p v-if="!visibleGroups.length">未找到匹配的工具</p>
        <section v-for="group in visibleGroups" :key="group.name">
          <h2>{{ group.name }}<small>{{ group.tools.length }}</small></h2>
          <ul class="saved-card-list">
            <li v-for="tool in group.tools" :key="tool.id">
              <button class="saved-card" :aria-label="tool.name" @click="active=tool">
                <div class="saved-card-icon"><component :is="tool.icon" aria-hidden="true"/></div>
                <div><h3>{{ tool.name }}</h3><p>{{ tool.detail }}</p></div>
              </button>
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
.toolbox { flex: 1; min-width: 0; min-height: 0; font-size: 13px }
h2, h3, p { margin: 0 }
header { flex-wrap:wrap }
.tool-search { margin-left:auto; width:min(220px,40%); height:34px }
.region { margin-left:0 }
header .button { height:34px; margin-left:auto }
.workspace { display:flex; flex-direction:column; gap:18px; container-type:inline-size }
.tool-heading { display:flex; align-items:center; flex-wrap:wrap; gap:10px }
.tool-heading svg { color:var(--primary) }
.tool-heading h2,.tool-heading p { margin:0 }
.saved-card-list li { min-width:0 }
.saved-card:hover { border-color:var(--primary); background:color-mix(in srgb,var(--primary) 5%,var(--card)) }
@container (max-width: 610px) { .region { display:none } }
.console-layout { grid-template-columns: 162px minmax(0, 1fr) }
.console-content:only-child { grid-column: 1 / -1 }
.console-nav button { flex: none }
.console-nav small { margin-left: auto; font-variant-numeric: tabular-nums }
.console-nav button:not([aria-current]) small, h2 small { color: var(--muted-foreground) }
.console-content section + section { margin-top: 24px }
h2 { display: flex; align-items: baseline; gap: 8px; margin-bottom: 12px; font-size: 17px; font-weight: 600 }
h2 small { font-size: 12px; font-weight: 500 }
.saved-card-list { grid-template-columns: repeat(auto-fill, minmax(min(100%, 264px), 1fr)); gap: 12px }
.saved-card { width:100%; height:100%; text-align:left; display: flex; align-items: center; gap: 12px; padding: 15px; overflow-wrap: anywhere }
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
</style>
