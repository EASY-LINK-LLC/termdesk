# RDP 原型输入与文件互通

正式应用与独立原型共用以下输入和文件互通规则；正式主机库、Vault、锁定及后端部署见 [RDP 正式接入](RDP.md)。0.1.6 双平台包已包含正式 RDP。

## 证书信任

Mac 首次连接自签名等需人工批准的证书时，点击“信任并连接”后保存地址、端口和 SHA256 指纹。后续指纹相同的重连及原型重启不再弹窗；地址或端口不同独立确认，指纹变化需明确更新信任。取消、暂停、关闭或切换标签后返回的旧确认结果不会批准连接，也不会覆盖信任记录。

正式信任库位于 `userData/known-rdp-certificates-v1.json`，各窗口共用同一进程串行存储实例，不导入原型信任记录。原型信任库位于 Electron `appData/TermDesk RDP Prototype/known-rdp-certificates-v1.json`，独立于每次运行后删除的原型 userData 和正式 SSH 信任库。仅保存端点与指纹，不保存密码；同进程串行读写、私有权限、临时文件原子替换，损坏或保存失败保留旧文件并停止连接。没有跨独立主进程写同一库的互斥保证。Windows 客户端仍由系统原生证书流程管理。

## 键盘与中文

点击远程桌面后捕获输入，普通按键、导航键、功能键及快捷键优先交给远端；应用菜单快捷键在捕获期间停用，返回本机后恢复。`Esc` 发给远端。`Ctrl+Alt+Shift` 释放按住的输入并返回本机工具，再点击桌面重新捕获；失焦、切换标签及暂停也释放按键。

Mac 将 Command 按 Ctrl 发送，便于使用常见编辑快捷键；物理按键和已提交文本分别发送。隐藏输入宿主接收中文输入法的 composition/beforeinput/input，完成后以 UTF-16 Unicode 键盘事件发送，不重复提交候选文本。每次提交最多 4096 个 UTF-16 单元，不接受 NUL 或孤立代理项。

Windows 下，指针移入已激活的原生远程桌面时由系统 RDP 控件处理客户区指针，移出后由本地窗口处理。不要锁定、隐藏或重新定位系统指针。真机检查时，在远程浏览器的链接、记事本文本区和空白背景间移动指针，各停留一秒，再移回本地工具栏和搜索框。「诊断」中的「桌面指针」仅报告 Windows 是否在远程控件范围内观察到指针句柄发生变化。它不能确认具体图案或网络报文。不会记录坐标或句柄。

Windows 使用系统控件的 `KeyboardHookMode=1`、Windows 键和加速键转发设置，保留原生 IME；新版系统额外请求文本处理重定向。`Ctrl+Alt+Del` 用工具栏按钮发送。系统安全键、Mac 的系统应用切换等由本机操作系统保留，原型不通过全局权限劫持它们。Windows 的控件焦点、组合键及中文仍须真机验证。

## RDP 全屏

在 macOS 或 Windows 上，点击 RDP 工具栏的「全屏」或使用系统全屏入口后，当前远程桌面铺满窗口。窗口已全屏时打开 RDP 标签也会进入此布局。工具栏默认固定在顶部中央。取消固定后，移开鼠标即可收起，移到屏幕顶边任意位置或用 Ctrl+Alt+Shift 返回本地工具可再次展开。「退出全屏」恢复窗口。

## 文本与文件复制

普通文本通过 CLIPRDR 双向同步，范围为当前获焦会话。Mac 的粘贴快捷键在收到格式发布确认后发送远端粘贴。

Mac 远端复制文件时，先记录本次复制意图和本机剪贴板变化计数；收到对应的新文件清单才下载到该会话的临时目录并写入本机文件剪贴板。准备完成后可到 Finder 粘贴。下载期间如果本机又复制了其他内容，保留本机新内容，不用晚到结果覆盖。图片、HTML、富文本暂不在本轮互通范围。

Windows 使用系统控件的[手动剪贴板接口](https://learn.microsoft.com/en-us/windows/win32/termserv/imsrdpclipboard)。本机复制 Unicode 文本后，在远程编辑器按 Ctrl+V 或右键触发同步。仅在当前桌面获焦且获得授权后发布格式。授权或接口暂未就绪时限时重试。右键只准备剪贴板，仍需在远程菜单中选「粘贴」。快捷键在本地同步调用成功后留出约 180 毫秒给通道传输，再发送一次 Ctrl+V。切换会话、失焦、锁定或剪贴板变化会取消待处理的粘贴。

「诊断 → 文本粘贴」显示本次会话最近的处理阶段。「已发送 Ctrl+V」表示系统控件已接收组合键，远程编辑器是否插入文本仍需在远端确认。只记录阶段，不记录剪贴板内容。该接口要求 Windows 10 1803 或更高版本。服务器禁用剪贴板或文件重定向时遵守其策略。系统 CLIPRDR 对单文件超过 2GiB 可能存在限制，见[微软说明](https://learn.microsoft.com/en-us/troubleshoot/windows-server/remote/copying-2-gb-file-by-clipboard-redirection-fails)。

## 文件拖入与拖出

- 本机文件或目录可直接拖到远程画面，也可拖到展开的工具栏。文件先经校验并发布到远端剪贴板，再由当前远端窗口执行粘贴。应先打开目标 Explorer 文件夹或桌面；这不是按画面中的某个文件夹图标计算目标路径。
- Windows 另外注册受控的原生 OLE 文件接收目标，只有注册成功才报告原生拖入能力；不覆盖控件已有的 OLE 目标。实际子窗口命中和拖入效果仍待 Windows 真机验收。
- 从远端复制文件后，展开工具栏，文件就绪后可从“拖到本机”入口拖到 Finder/Explorer。工具栏不显示剪贴板进度或文件名。Mac 使用原生文件承诺，目标落点确定后将已授权快照分块准备并独占写入；Windows 使用系统虚拟剪贴板对象和原生 OLE 拖拽。
- 远端画面中的任意文件图标直接跨窗口拖出尚未实现；图像和鼠标事件本身不包含文件对象。使用上述文件条或文件复制粘贴，不把模拟指针拖动当成文件传输成功。

文件内容通过 RDP 通道按不超过 64KiB 的块传递，不把大文件放入 JSON/Base64。每次最多 64 个根条目、512 个总条目、16 层、8GiB 总量；拒绝符号链接/重解析点、路径穿越、保留名和大小写碰撞。用户源文件不删除，已有本机目标不覆盖。文件清单代数变化、断开、暂停、超时均取消相应请求；失焦到 Finder/Explorer 后，已经明确授权的复制或拖出事务可继续完成。

临时文件仅供当前原型的剪贴板与拖出使用，退出后清理；已粘贴或拖到用户目标目录的文件保留。关闭原型前应完成本机粘贴。

## 验证范围

Mac 已有原生编译、命名隔离剪贴板、真实 loopback RDP/NLA/CLIPRDR 证据，覆盖 Unicode、双向文本、文件分块及内容校验、路径和取消边界。前端通过隔离浏览器检查输入法去重、快捷键、返回本机、复制意图和文件条交互。

主进程控制器与真实 helper/peer 的联合检查另验证：Ctrl+C 后立即切出仍能下载并准备本机文件剪贴板、本机已有新复制内容时不被晚到结果覆盖、失焦的工具栏显式粘贴等待真实发布 ACK 后再发 Ctrl+V。该检查的 OS 剪贴板为纯内存替身，不把真实协议证据扩大成实际 Finder/Explorer 操作已通过。

Windows helper 已用微软编译器交叉编译为 x64 PE，但没有 Windows 控件运行、原生输入法或 OLE 拖拽通过记录。真实 Windows Server 2019 / Windows 10、服务端策略、大文件、长传和跨洋性能仍按[Windows 测试步骤](../prototypes/rdp/native/windows/README.md)验收。

定向检查入口：

```bash
node --test prototypes/rdp/tests/*.check.cjs
./node_modules/.bin/vue-tsc --noEmit -p prototypes/rdp/tsconfig.json
node prototypes/rdp/native/macos/build-pasteboard.mjs
node --test prototypes/rdp/native/macos/tests/pasteboard.check.cjs
python3 prototypes/rdp/native/macos/tests/clipboard-smoke.py
node prototypes/rdp/testing/clipboard-controller.check.mjs
```

原生命名剪贴板测试只使用 `termdesk-rdp-test-*`，协议测试只使用临时证书、随机测试密码与合成文件，不读取用户实际剪贴板或连接用户服务器。
