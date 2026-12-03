# 刷新 / 重启（dsh-reload-restart）

在 DeepSeek Harness 桌面应用**顶部菜单栏**（「应用 / 编辑」一栏的右侧）添加两个按钮：

- **刷新**：直接重新加载页面（重新拉取最新 HTML 与插件清单，不做事前拦截）。
- **重启**：确认后重启整个 DeepSeek Harness 桌面应用——界面随应用一起关闭，几秒后自动重新打开（无可见窗口、无错误弹窗）。

注：原生「应用」下拉菜单的内容由桌面主进程固定提供（`Menu.buildFromTemplate`），没有插件扩展点，因此按钮放在菜单栏（与「应用 / 编辑」并排）而不是下拉菜单里。

界面文案（按钮、确认框、错误提示）跟随应用语言：与桌面壳同一套语义——语言源是 `<html lang>`，命中壳支持的 8 种字典（zh / ja / es / fr / de / ru / pt，en 为兜底）时用对应文案，未命中回退英文；在应用内切换语言时按钮文案实时跟随。

## 工作原理

- 顶部菜单栏由桌面预加载脚本挂载为页面 DOM（`<div data-windows-menu>`，开放 Shadow DOM）。客户端半部找到该栏的 shadow root，向其 `[role=menubar]` 追加两个按钮，样式继承栏内既有的 `button {}` 规则；挂载点未就绪时由 MutationObserver 等待其出现，附着成功即停止观察（页面重载会重新附着），插件卸载时自动清理按钮与观察器。
- 「重启」先弹应用原生样式的确认框，再 `GET /dsh-reload-restart/ping` 探测宿主半边，最后 `POST /dsh-reload-restart/restart`（仅接受本机回环请求；非 POST 返回 405，可作存活探测）。确认框与错误提示都使用应用自带 UI 套件 `@deepseek-ai/dsh-client-ui-primitives` 的 `Modal` / `Button`（客户端 bundle 基础 require 表成员），样式随应用主题；组件缺失时回退到 `window.confirm` / `window.alert`。
- 主机半部收到重启请求后，**分离拉起 `assets/restart-app.mjs` 接手**（用应用 exe 自身以 `ELECTRON_RUN_AS_NODE=1` 运行——纯 Node 模式，全程无 cmd、无可见窗口）：

  1. 校验主进程身份并查询原始命令行（`assets/argv.mjs`，此刻主进程还活着；Windows 的 ExecutablePath 失配＝PID 复用证据，**直接中止整轮重启**，绝不误杀无关进程）；
  2. 等 0.2 秒（足够把 HTTP 响应交回去，避免用户看到连接被掐断）；
  3. **精准 kill Electron 主进程 PID**（宿主内核的 `process.ppid`）——主进程一死，内核收到 IPC 断开走自己的优雅收尾，而弹「致命错误」恢复框的逻辑在主进程里，所以没有任何框会弹出；Windows 上随即清理托盘幽灵图标（零侵入，不碰光标）：壳托盘的宿主窗口是 Electron 自建的 `Electron_NotifyIconHostWindow`，图标按 (hwnd, uID) 在 Explorer 登记，而 `Shell_NotifyIcon(NIM_DELETE)` 不校验调用者归属——杀壳前按 pid+类名找到宿主窗口，杀壳后对它逐 uID 发跨进程 NIM_DELETE 删掉死图标登记；查询或清理失败只记日志，绝不阻塞重启；
  4. 等 Web 端口释放（12 秒兜底补杀内核），避免新实例撞端口；
  5. 清理累积的 `dsh-auth-%` 会话 Cookie（桌面版每次启动换端口，Cookie 按域名累积，攒多了请求头超 16KB 会导致认证失败；超过 30 条时清理一次并先备份）；
  6. 摘掉 `ELECTRON_RUN_AS_NODE` 后重新拉起应用 exe（拉起参数为主进程的原始命令行参数，见下），确认进程稳定存活，失败自动重试一次。

- 日志写入 `DSH_HOME\logs\dsh-reload-restart-restart.log`；另有诊断日志 `DSH_HOME\logs\dsh-reload-restart-diag.log`（记录客户端版本上报与重启点击各阶段探针，便于远程排查）。
- 接手失败的兜底：内核发出自身 shutdown 消息后退出——这会弹应用原生的恢复对话框，其中「重启」按钮即是应用自己的重启路径（丑但不卡死）。
- 应用可执行文件来自宿主进程自身的 `process.execPath`（桌面端即应用 exe）。
- 重启保留原始命令行参数：worker 在杀主进程前查询其创建时的完整命令行（Windows 用 WMI `Win32_Process`，macOS 用 `ps`，Linux 直接读 `/proc/<pid>/cmdline`），校验可执行文件确实是本应用后按原参数重新拉起——带自定义参数（快捷方式参数、调试开关等）启动的应用重启后不丢参数。查询失败一律退回裸 exe 拉起，绝不阻塞重启；唯一例外是 Windows 的 ExecutablePath 失配（OS 记录的映像路径不是目标 exe，即 PID 复用证据）：视为身份校验失败，worker 直接中止重启（exit 1，宿主重开一次性闸可重试）；ExecutablePath 查询不到（受保护进程/权限不足）不算失配，与 POSIX 的 argv[0] 失配一样只是软失败（脚本 / wrapper 改写 argv[0] 属正常），照常重启。解析逻辑在 `assets/argv.mjs`，与 `test/worker-selftest.mjs` 共用同一份实现（场景 0 单元断言、版本同步断言、场景 D 复用防护、场景 E 托盘幽灵链路在 Windows 本机即可跑，场景 C 端到端覆盖参数保留）。
- **安装进行中拒绝重启**：插件安装/更新在内核里跑 pnpm，重启会把安装腰斩、留下半写的 node_modules。宿主用三个独立信号判定「安装中」，任一为真即以 409 `{ error: "installing" }` 拒绝真实重启（客户端换「等装完再试」文案，不算异常失败）：①内核事件 `plugin-manager/install-state` 的 installing/cancelling/applying 相位——内核从不播报「完成」，相位自行过期（installing/cancelling 10 分钟、applying 15 秒）；②profile 清单（`pnpm-lock.yaml` / `node_modules/.modules.yaml`）10 秒内被写过——抓「刚装完」的瞬间；③pnpm 进程探针（Windows 用 PowerShell `Get-CimInstance` 查 node 进程命令行含 `pnpm`，约定 exit 3=忙以避开 PowerShell 自身错误的 exit 1；POSIX 用 `pgrep -f pnpm`）——后台 30 秒刷一次缓存，POST 同步路径零开销（探针起进程要几百毫秒到 4 秒，不能拖慢重启点击）。三个信号全查不到＝放行（fail-open：宁可放过一次危险点击，不可永远拦住正常重启）。
- **演练模式（dry run）**：`POST /restart?dryrun=1` 走完整诊断流程但绝不杀壳、绝不重新拉起——worker 只做参数解析、主进程身份校验、托盘宿主窗口查找（不清扫，图标还活着）、Cookie 只读计数，逐项报进日志后以 `[dryrun] ok: report complete` 收尾 exit 0。演练不受安装中闸拦截（它就是要报告「现在能不能重启」）、不解锁一次性闸、失败绝不触发兜底关壳。排查「点了重启没动静」时先用它。

## 注意事项

- 重启按「关壳、让内核优雅退出」的顺序收尾；不会等后台任务确认收尾，会话数据由会话持久化保留。
- 该路由只接受本机回环请求；重启接口还要求自定义请求头 `x-dsh-reload-restart: restart`（浏览器跨站表单带不了这个头，跨站 fetch 带自定义头会被 CORS 预检拦下），并有第四道判据 `Sec-Fetch-Site`：跨站 fetch 必带 `Sec-Fetch-Site: cross-site`（浏览器强制附加、JS 不可伪造），带非同源值直接 403——桌面壳的 `dsh-app://` 页面不带此头，缺失一律放行。多重防线防止恶意网页从浏览器直接触发重启。仍请注意勿将 Web 界面暴露到不可信网络。
- 卸载本插件即移除按钮与路由；日志与 Cookie 备份分别保留在 `DSH_HOME\logs` 与 `%APPDATA%\@deepseek-ai\dsh-desktop\Network` 下，可手动删除。

## 平台

- Windows：完整验证（本插件的开发环境即 Windows）。直接强杀关壳；v1.12.0 的「先投 `WM_QUERYENDSESSION`+`WM_CLOSE` 优雅退出」方案已撤销——实测 Electron 44 的 `WM_ENDSESSION` 处理器在非退出状态下会直接硬杀进程，壳自己的 `session-end` 处理器只置位不退出，`WM_CLOSE` 只会「隐藏到托盘」，三条路都到不了完整清理；v1.14.0 起强杀后 worker 立即跨进程 `NIM_DELETE` 清理托盘幽灵图标（杀壳前找 `Electron_NotifyIconHostWindow`、杀壳后逐 uID 删登记，见「工作原理」步骤 3；v1.12–v1.13 的 UIA 悬停/扫光标方案因影响体验已废弃），极少数清理失败时图标悬停即消失，无功能影响。
- macOS / Linux：1.10.0 起走同一条重启流水线；差异点仅两处——Chromium 用户数据目录（mac = `~/Library/Application Support/@deepseek-ai/dsh-desktop`，linux = `~/.config/@deepseek-ai/dsh-desktop`；数据目录被重定位时 worker 遵循 `%APPDATA%` / `$XDG_CONFIG_HOME`，未设置则用上述默认）和拉起入口（Linux AppImage 用 `APPIMAGE` 环境变量，其余平台直接拉起宿主内核的 `process.execPath`）。`process.kill` 在 mac/linux 上是 SIGTERM，主进程会优雅退出。未实机验证，问题请提 issue。
- Web 版没有应用壳，重启路由返回 400；「刷新」不受影响。
