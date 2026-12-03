# AGENTS.md — 给 AI 代理的项目说明

本目录是 DeepSeek Harness (DSH) 桌面版插件 **dsh-reload-restart** 的源码（实际版本以 package.json 为准）：顶部菜单栏的「刷新 / 重启」按钮。已通过 `pnpm link` 安装进当前 profile——**本目录的文件就是运行中的文件**。

## 文件地图

| 文件 | 角色 |
| --- | --- |
| `index.js` | 宿主半边（真实 Node ESM）。注册回环路由 `GET /dsh-reload-restart/ping` 与 `POST /dsh-reload-restart/restart`，接手时 detached 拉起 worker |
| `client.js` | 客户端半边（`window.__ModuleLoader__.load`）。往 preload 建的菜单栏 shadow root 里挂按钮；确认框用应用自带 `@deepseek-ai/dsh-client-ui-primitives` 的 `Modal`/`Button` |
| `assets/restart-app.mjs` | 独立接手进程：查并校验主进程身份 → 保留原命令行 → 关壳（强杀）→ 清托盘幽灵图标（win32）→ 等端口释放 → 清 Cookie → 按原参数拉起 exe |
| `assets/argv.mjs` | 命令行查询助手（WMI/ps//proc）：`resolveOriginalArgs` 查父进程原始 argv，`sameExe` 校验可执行文件身份（防 PID 复用），`isFatalExeMismatch` 判定必须中止重启的强失配 |
| `assets/tray-ghost.mjs` | 托盘幽灵清理助手（win32）：杀壳前按 pid+类名找 Electron 自建的 `Electron_NotifyIconHostWindow` 宿主窗口，杀壳后对它逐 uID 发跨进程 `Shell_NotifyIcon(NIM_DELETE)` 删掉 Explorer 里的死图标登记（零侵入，不碰光标）；`findTrayGhostHosts` / `clearTrayGhostIcons`，C# 源 `TRAY_GHOST_CS` 可静态断言 |
| `package.json` / `cordis.patch.yml` / `locale/*.json` / `icon.svg` / `docs/DETAIL.md` | bundle 元数据与文档 |

DSH 插件机制参考：工作区根目录的 `PLUGIN-AI-GUIDE.md`（完整开发指南，含 bundle 骨架、slot、UI→宿主桥接、环境陷阱与已否决方案）；官方文档在 app.asar 内 `dsh/docs/`，社区文档见 deepseekplugins.org/zh/docs。

## 架构不变量（改代码前必读，违反会直接破坏功能）

1. **绝不直接杀宿主内核**：桌面主进程把内核退出无条件当致命故障（弹恢复框）。正确路径只有一条：worker 杀 Electron **主进程**（内核的 `process.ppid`）→ 内核 IPC 断开自行优雅收尾，且没有进程能弹框。
2. **worker 重新拉起 exe 前必须从环境里删掉 `ELECTRON_RUN_AS_NODE`**（worker 自己靠它跑在 Node 模式；漏删则新实例变裸 node，应用关了不回来）。
3. **HTTP handler 永远不 await worker**：spawn + unref 后立即回 200；`restart-app.mjs` 开头 sleep（现 200ms）就是给响应刷回留的余量。
4. **一次性闸 `restartArmed`**：POST 处理是同步 check-arm-send，无双重 worker 竞态；worker `exit` 码非 0 必须 `restartArmed = false`（接手失败时允许重试，否则按钮变砖，只会拿到静默 `mode:'already'`）。
5. **安全三件套**：回环校验（`isLocal`）→ POST-only → 自定义头 `x-dsh-reload-restart: restart`。缺一不可。另有第四道 `Sec-Fetch-Site` 判据（跨站 fetch 必带 `cross-site`，浏览器强制附加、JS 不可伪造；桌面壳 `dsh-app://` 页面不带此头，缺失一律放行）。
6. **杀进程前必须校验主进程身份**：worker 先查父进程 ExecutablePath（argv.mjs），win32 失配＝PID 复用证据 → 中止重启（exit 1，一次性闸重开可重试），绝不误杀无关进程；ExecutablePath **查不到**（受保护进程/权限不足）不算失配；POSIX 的 argv[0] 失配是软失败（wrapper 改写 argv[0] 合法），退回裸 exe 拉起照常重启。
7. **确认框按钮放 `Modal` 的 children 里，不放 footer 插槽**（footer 位于 Modal 的「外部点击」判定区外，点击会先触发 onClose）。
8. **弹窗 Promise 结算顺序**：`settle()` 必须**先 `dialogState = null` 再 `publishDialog(null)`**——否则 publishDialog 的「顶掉旧弹窗」逻辑会抢先用 false 结算当前 Promise（v1.4.7 修过的真实 bug：所有按钮点击都静默变「取消」）。
9. **刷新不做任何预检**：`location.reload()` 本身就是纠正过期插件清单快照的手段；v1.4.3 删掉过启动快照探测（会造成「旧客户端拦住刷新、只能重启」的死锁）。
10. **界面文案一律走 `client.js` 的 `LOCALES` 字典**，不许硬编码中文。语言语义与桌面壳一致（preload 的 `resolveDesktopLocale`，壳共 8 种字典：en 基座 + zh/ja/es/fr/de/ru/pt）：源是 `<html lang>`，主子标签匹配，命中字典用对应文案（`zh` → zh-CN），未命中回退 en；`apply()` 里的 MutationObserver 监听 lang 属性变化实时刷新按钮文案。新增语言时同步加 `locale/<lang>.json` 并入 `package.json` 的 `files` 白名单。
11. **强杀是唯一关壳方式，托盘幽灵靠事后清理**：壳的优雅退出在 Electron 44 下走不通——`WM_ENDSESSION` 处理器在 `!Browser::Get()->is_quitting()` 时直接 `TerminateCurrentProcessImmediately(0)`（native_window_views_win.cc），而壳的 `session-end` 处理器只置位不 quit；`WM_CLOSE` 只会触发「隐藏到托盘」。所以 worker 一律直接 `process.kill` 主进程。托盘幽灵清理（win32，零侵入）：壳托盘的宿主窗口是 Electron 自建的 `Electron_NotifyIconHostWindow`，图标按 (hwnd, uID) 在 Explorer 登记，`Shell_NotifyIcon(NIM_DELETE)` 不校验调用者归属——**杀壳前**按 pid+类名找到宿主窗口（杀完 pid 就查不到归属了），**杀壳后**对它逐 uID 0..63 发跨进程 NIM_DELETE；hwnd 是壳专属，不会误删别的进程的图标。清理失败只记日志，绝不阻塞重启。
12. **安装进行中拒绝重启，但三信号全部 fail-open**：插件安装/更新在内核里跑 pnpm，重启会腰斩它留下半写的 node_modules。`installBusy()` 取三信号之或：①内核事件 `plugin-manager/install-state` 的 installing/cancelling/applying 相位（内核**从不播完成**，相位自行过期：installing/cancelling 10 分钟、applying 15 秒）；②profile 清单（pnpm-lock.yaml / node_modules/.modules.yaml）mtime 10 秒内；③pnpm 进程探针——后台 `setInterval` 30 秒刷缓存，**绝不进 POST 同步路径**（PowerShell 起进程几百毫秒到 4 秒，会拖慢重启点击）；探针只认 pnpm 的**安装类子命令**（`add/install/i/up/update/remove/rm/uninstall/link`，win/POSIX 同一形状正则），长驻的 `pnpm dev` 或路径恰好含 pnpm 的进程不算忙。查不到＝不忙（宁可放过不可误拦）。`installBusy()` 返回命中信号名（`phase:…`/`manifest`/`pnpm-probe`，null=不忙），409 的 diag 日志据此精确归因。演练请求（`?dryrun=1`）**不受此闸拦截**——演练就是要报告「现在能不能重启」。dryrun 的 worker 失败/`error` 事件**绝不触发兜底关壳**，也不解锁一次性闸。
13. **演练模式（dryrun）只读不改**：worker 收到 `DSH_RESTART_DRYRUN=1` 后走全流程诊断（参数解析、身份校验、托盘窗口查找、Cookie 只读计数）但跳过一切破坏性动作（杀壳、NIM_DELETE 清扫、端口等待与补刀、Cookie 备份删除、重新拉起），结尾报 `[dryrun] ok` 后 exit 0。NIM_DELETE 清扫在演练里**绝对禁止**——图标还活着，删了托盘就真空了。身份 fatal 失配在演练里仍中止（exit 1，诊断目的）。

## 修改与发布流程

0. **绝不自行 commit/push/npm publish**：实现+验证完成后停下来向用户汇报，用户明确说「提交/推送/发布」才执行对应动作。
1. 改本目录文件（installed bundle 是 link，无需拷贝）。
2. **版本号两处同步**：`package.json` 的 `version` + `client.js` 的 `CLIENT_VERSION` 常量（用于 diag 上报核对客户端实际加载版本）。
3. 语法检查：`node --check index.js client.js assets/restart-app.mjs assets/argv.mjs assets/tray-ghost.mjs`。
4. 更新安装：`plugin_manager remove_bundle dsh-reload-restart` → `plugin_manager install_bundle <本目录绝对路径>`（直接重装会报 already-installed）。
5. 生效时机：宿主半边**热应用**（装完即生效）；客户端半边要**刷新页面**才加载；worker 每次重启时从磁盘现读，装完下次重启即用新版。

## 验证手段

- 路由存活：`curl http://127.0.0.1:<port>/dsh-reload-restart/ping` → `{"ok":true}`。**端口每次重启都会变**，以系统上下文里的 Web GUI URL 为准。
- 完整重启验证要用户自己点（不要替用户重启应用）；需要代测时用带头的 curl：
  `curl -X POST -H "x-dsh-reload-restart: restart" http://127.0.0.1:<port>/dsh-reload-restart/restart`
- 排查「重启为什么没动静」用演练端点（走全诊断、绝不杀壳不拉起，不解锁一次性闸）：
  `curl -X POST -H "x-dsh-reload-restart: restart" "http://127.0.0.1:<port>/dsh-reload-restart/restart?dryrun=1"`
- 日志：`%DSH_HOME%\logs\dsh-reload-restart-restart.log`（worker 轨迹，成功结尾 `ok: app is back`；演练结尾 `[dryrun] ok: report complete`）、`dsh-reload-restart-diag.log`（阶段探针）。
- 跨平台自测：push 触发 GitHub Actions 在 ubuntu/macos/windows 真机上跑 `node test/worker-selftest.mjs`（见 `.github/workflows/selftest.yml`，覆盖杀壳/参数保留/端口释放/Cookie 清理/APPIMAGE 入口）。本机也能跑该脚本：场景 0（纯函数+真实查询冒烟）、版本同步断言、场景 F（8 语言资产完整性）、场景 D（PID 复用防护）、场景 E（托盘幽灵）默认执行；平台场景（A/B/C 全链路）在本机默认跳过、CI 覆盖（CI=true 使 windows runner 也全量跑；本机强制全量设 `DSH_RESTART_SELFTEST_WIN=1`）。
- 诊断探针模式：客户端在关键阶段 `fetch(ping?stage=xxx)`，宿主把 ping/restart 每个请求记入 diag 日志——「用户说没反应」时先看这里定位断在哪一步（v1.4.4–1.4.7 就是这样定位出弹窗结算 bug 的）。

## 环境陷阱（本机工具链）

- **edit 工具参数是原样文本**：文件里是 `\n`（单反斜杠）转义时，old_string 就写单反斜杠；`ops_inspect` 的显示会把反斜杠 repr 成 `\\`，照抄显示文本会匹配失败。
- 本机 bash 是 winuxcmd：`cmd /c` 用**单斜杠**；`cmd //c` 会进交互模式。
- 读 DSH 源码需自行从 app.asar 提取（工作区根目录的 `asar_tool.py` 提取脚本已随工作区清理删除；重新写一个即可，asar 格式：8 字节头 + JSON 索引，按 size 偏移定位）。
- `cordis_inspect_query` 的目录类调用必须**完全省略 input**；带 input 会报 "input must be an object"。
- 桌面 GUI 有认证，外部浏览器打不开（只显示 authentication required）；视觉验证只能靠用户截图。
- **PS 5.1（Windows 自带）的 Add-Type 三连坑**：①CodeDom 只认老版 C#——不能用 lambda / `var`；②临时 .cs 按 ANSI(GBK) 落盘再交 csc——C# 源**必须纯 ASCII**（UTF-8 中文注释的多字节序列会把换行吞掉、连带吃掉下一行签名，编译必炸）；③数字字面量没有 `u` 后缀（PS 7 语法，PS 5.1 直接 parse error）。另：PS 进程里自己 RegisterClassW 建窗口会被拒（动态模块伪 hInstance 过不了类查找），要建窗口用系统自带类如 `Static`。
- 安装产物在 `%DSH_HOME%\profiles\desktop\.plugin-manager\`，不要手改。

## 已否决方案（别再提）

- 原生「应用」下拉菜单加项——`Menu.buildFromTemplate` 固定，无扩展点。
- `window.dshDesktop.restartHarness()` 之类的 API——**不存在**（全 asar grep 无 restartHarness）；preload 暴露面里没有任何重启 IPC。
- 路由 Origin 校验——本机进程可伪造，相比回环+自定义头无增益。
- 重启过渡画面——窗口整个关闭，无处显示。
- 动态（dynamic cordis）插件形态——客户端半部不持久（刷新即丢），必须用文件 bundle。
- CMD 脚本 / wscript 中转拉起——会留可见窗口或行为不可靠，已被「exe 自身 ELECTRON_RUN_AS_NODE 跑 worker」取代。
- 向壳投 Windows 消息做优雅退出（`WM_QUERYENDSESSION` / `WM_ENDSESSION` / `WM_CLOSE`）——Electron 44 的 `WM_ENDSESSION` 处理器在 `!is_quitting()` 时直接 `TerminateCurrentProcessImmediately(0)` 硬杀自己，壳的 `session-end` 处理器只置位不 quit，`WM_CLOSE` 只会「隐藏到托盘」；三条路都到不了 `finishQuit` 的完整清理（实测 + native_window_views_win.cc 源码取证，v1.12.0 试过已撤销）。
- UIA 悬停 / 溢出面板扫光标清托盘幽灵（v1.12–v1.13）——「能动光标」本身就影响用户体验，被否决；且 Win11 26200 溢出图标不进 UIA 树、flyout 水合后只剩 aid=1504 的空 pane，按名定位根本不可行。已被跨进程 NIM_DELETE 取代（零侵入，v1.14.0）。
