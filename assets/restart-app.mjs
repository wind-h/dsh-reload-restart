#!/usr/bin/env node
/**
 * 接手重启的独立脚本 —— 由插件宿主 detached 拉起，独立于应用进程树存活。
 *
 * 为什么「先关界面壳」而不是内核自己退出：
 * 桌面主进程把内核退出无条件当致命故障（child close -> fail -> 弹恢复框），
 * 内核自己 exit 必弹框。反过来：先杀掉 Electron 主进程，内核收到 IPC 断开会走
 * 自己的优雅收尾（dsh-desktop-host 的 process.once('disconnect')），且没有任何
 * 进程能弹框。随后本脚本把应用 exe 重新拉起。
 *
 * 「壳自己优雅退出」走不通，已实测否决：Electron 收到 WM_ENDSESSION 时若
 * !Browser::Get()->is_quitting() 会立即 TerminateCurrentProcessImmediately(0)
 * 硬杀自己（native_window_views_win.cc 的 case WM_ENDSESSION），而壳的
 * session-end 处理器只置位标志不调 app.quit()，外部消息永远凑不齐 is_quitting。
 * WM_QUERYENDSESSION+WM_CLOSE 则会被壳当成普通关窗（藏托盘）。所以本脚本维持
 * 立即强杀，代价只是托盘残留一张死图标——由下面的托盘幽灵清理解决。
 *
 * win32 托盘幽灵清理（best-effort，零侵入）：强杀的进程没机会发 NIM_DELETE，
 * Explorer 会留着一张死图标。壳托盘的宿主窗口是 Electron 自建的
 * Electron_NotifyIconHostWindow，图标按 (hwnd, uID) 在 Explorer 登记，而
 * NIM_DELETE 不校验调用者归属——杀壳前按 pid+类名找到宿主窗口，杀壳后对它
 * 逐 uID 发跨进程 NIM_DELETE 删干净。不动光标、不弹面板；宿主窗口是壳专属，
 * 扫描不会误删其他进程的图标（见 tray-ghost.mjs 头注释）。查询/清理失败一律
 * 只记日志，绝不阻塞重启。
 *
 * 本脚本必须用应用的 exe 以 ELECTRON_RUN_AS_NODE=1 方式运行（父进程传好环境），
 * 全程 detached，没有 cmd、没有可见窗口。
 *
 * 跨平台：Windows / macOS / Linux 桌面版走同一条流程（process.kill 在 win 上是
 * TerminateProcess，在 mac/linux 上是 SIGTERM 优雅退出，正好合适）；差异点只有
 * 三处——Chromium 用户数据目录位置（见 pruneAuthCookies）、拉起入口（Linux
 * AppImage 必须用 APPIMAGE 变量，见 launchTarget）和托盘幽灵清理（仅 win32）。
 * mac/Linux 已由 CI 真机自测覆盖（test/worker-selftest.mjs，ubuntu/macos 真内核
 * 跑全链路）；与真实桌面应用的端到端目前仅在 Windows 实测过。
 *
 * 参数：node restart-app.mjs <主进程PID> <exe路径> <内核PID> <web端口> <日志路径> <延迟ms>
 * exe 路径传宿主内核的 process.execPath（macOS 即 <app>.app/Contents/MacOS/<二进制>）。
 * 拉起前会在主进程还活着时查它的原始命令行（Win32_Process / ps / /proc，见 argv.mjs），
 * 按原参数重新拉起；查不到就退回裸 exe 拉起，绝不因查询失败阻塞重启。唯一例外：
 * win32 ExecutablePath 失配＝PID 复用证据，中止重启（exit 1），绝不误杀无关进程。
 *
 * 演练模式（DSH_RESTART_DRYRUN=1，宿主半边经 POST /restart?dryrun=1 传入）：
 * 走完整个诊断流程——查原始参数、身份校验、托盘窗口查询、端口状态、Cookie
 * 计数——但不杀进程、不清 Cookie、不拉起。用于「这次重启能不能成」的预检与
 * 「点了没反应」的故障定位。身份失配（PID 复用）在演练里同样报错退出，因为
 * 那是真重启也会中止的问题。
 */

import { spawn } from 'node:child_process'
import { connect } from 'node:net'
import { isFatalExeMismatch, resolveOriginalArgs } from './argv.mjs'
import { clearTrayGhostIcons, findTrayGhostHosts } from './tray-ghost.mjs'
import { appendFileSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const [parentPid, exePath, hostPid, portArg, logPath, delayArg] = process.argv.slice(2)
// Number() 对非数字串得 NaN：sleep(NaN) 会立即触发（掐断响应）、端口比对永不
// 匹配白等 12 秒。参数来自宿主半边不会错，但这里做防御性守卫。
const toNumber = (value, fallback) => {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}
const port = toNumber(portArg, 0)
const delayMs = Math.min(600000, Math.max(0, toNumber(delayArg, 1200)))
// 演练模式：只诊断不动手（不杀、不清、不拉起）。宿主半边经 env 传入。
const dryrun = process.env.DSH_RESTART_DRYRUN === '1'

// 日志上限 256KB，超限轮转为 .old（与宿主半边的 diag 日志同策略）。
const LOG_CAP = 256 * 1024
function log(line) {
  try {
    try {
      if (statSync(logPath).size > LOG_CAP) renameSync(logPath, `${logPath}.old`)
    } catch {
      /* 文件还不存在＝直接追加 */
    }
    appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`)
  } catch {
    /* 日志写不进去不影响重启 */
  }
}

function portOpen() {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port })
    let settled = false
    const timer = setTimeout(() => done(false), 300)
    const done = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve(value)
    }
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

// win = TerminateProcess（立即）；mac/linux = SIGTERM（主进程会优雅退出，正好）。
function kill(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return
  try {
    process.kill(pid)
  } catch (error) {
    log(`kill ${pid} failed: ${error.message}`)
  }
}

log(`start parent=${parentPid} host=${hostPid} exe=${exePath} delay=${delayMs}ms${dryrun ? ' [dryrun]' : ''}`)

// 没有可拉起的 exe 就在动手之前中止：绝不能先把壳杀了才发现拉不回来
// （宿主半边传的是 process.execPath，正常永远非空；这是防御性守卫）。
if (typeof exePath !== 'string' || exePath === '') {
  log('no exe path, stop before killing anything')
  process.exit(1)
}

// win32 托盘宿主窗口查询最先起跑：PowerShell 起进程+编译 C# 要几百毫秒，
// 正好与下面 WMI 查参数的同步阻塞重叠（实测能省 ~0.5s 杀壳延迟）；杀完 pid
// 就查不到窗口归属了，hwnd 必须在杀壳前拿到。
const trayHostsPromise = process.platform === 'win32'
  ? findTrayGhostHosts(Number(parentPid), log)
  : Promise.resolve([])

// 0) 抢在杀进程之前查主进程的原始命令行：重启后按原参数拉起（用户带自定义
//    参数启动的应用，重启后不得悄悄丢掉）。此刻进程还活着，WMI/ps//proc 都
//    拿得到；查询失败绝不阻塞重启——退回「裸 exe 拉起」的历史行为。
//    唯一例外：win32 ExecutablePath 失配＝OS 记录的映像路径不是目标 exe，
//    几乎必然是 PID 复用（原主进程已死、pid 被无关进程占走），杀下去是误杀
//    无辜——中止整轮重启（exit 1，宿主半边的 exit 非 0 钩子会重开一次性闸，
//    用户可以直接再点一次）。
const original = resolveOriginalArgs(Number(parentPid), exePath)
const launchArgs = original.args ?? []
if (original.args === null) {
  if (isFatalExeMismatch(original.why)) {
    log(`parent pid ${parentPid} no longer runs ${exePath} (${original.why}) — possible pid reuse, aborting restart`)
    process.exit(1)
  }
  log(`original args unavailable (${original.why}); relaunching bare exe`)
} else {
  log(`original args preserved via ${original.how}: ${JSON.stringify(original.args)}`)
}

// 1) 等调用方把 HTTP 响应交回去（否则用户会看到连接被掐断）。
await sleep(delayMs)

// 2) 关掉界面壳：主进程一没，内核 IPC 断开自动优雅收尾，也没有东西能弹恢复框。
//    托盘查询正常几百毫秒就回来；但系统病态时 PowerShell 可能一路卡到 30s
//    超时，不能让杀壳跟着等——race 5s 封顶，到点先杀。迟到的查询结果照常用
//    于清理：Find 在 PS 进程内早已完成，拿到的是杀壳前捕获的 hwnd，跨进程
//    NIM_DELETE 对死 hwnd 照样有效（独立窗口矩阵实验验证过）。
{
  const pid = Number(parentPid)
  const trayHosts = await Promise.race([trayHostsPromise, sleep(5000).then(() => [])])
  if (dryrun) {
    // 演练：只报告「会杀谁、托盘清扫是否就绪」，绝不清扫——图标还热着。
    log(`[dryrun] would kill parent ${pid}${trayHosts.length ? `, tray ghost cleanup ready (${trayHosts.length} host window(s))` : ''}; kill/NIM_DELETE skipped`)
  } else {
    kill(pid)
    // 强杀后壳来不及 NIM_DELETE，Explorer 留一张死图标。杀完立刻清扫，条目还
    // 热着。不 await：让端口轮询先跑起来；worker 活到拉起校验之后，远长于清理
    // 耗时。race 超时路径下这里拿到的是迟到的 hwnd 列表（空数组＝没查到，空跑）。
    trayHostsPromise.then((hosts) => clearTrayGhostIcons(hosts, log)).catch(() => {})
  }
}

// 3) 等端口释放（内核收尾 + 退出）；150ms 步进轮询（12 秒总时限不变，只是
//    平均快 ~350ms），迟迟不放就补一刀内核，避免新实例撞端口起不来。
let released = false
if (dryrun) {
  // 演练：只报当前端口开合，不等待、不补刀。
  if (port > 0) {
    const open = await portOpen()
    log(`[dryrun] port ${port} currently ${open ? 'open (app still running)' : 'closed'}; release wait skipped`)
  } else {
    log('[dryrun] no port signal; release wait skipped')
  }
} else if (port > 0) {
  for (let i = 0; i < 80; i += 1) {
    await sleep(150)
    if (!(await portOpen())) {
      released = true
      break
    }
  }
  if (!released) {
    log('port still busy after 12s, killing host')
    kill(Number(hostPid))
    for (let i = 0; i < 80; i += 1) {
      await sleep(150)
      if (!(await portOpen())) {
        released = true
        break
      }
    }
  }
  log(`port ${released ? 'released' : 'STILL BUSY'}`)
}

// 4) 清理累积的会话 Cookie。桌面版每次启动换端口，认证 Cookie 名里编着端口、
//    却按域名存储不分端口，每重启一次多一条；堆到约 70 条时请求头超 16KB，下次
//    启动会认证失败。此刻应用必须已完全退出（端口已释放），数据库才没人占着。
// Chromium 用户数据目录按平台（数据目录被重定位时遵循标准环境变量，缺省再落回 home）：
// win = %APPDATA%，linux = $XDG_CONFIG_HOME（Chromium 的配置目录本身尊重它）；
// mac = ~/Library/Application Support（无环境变量覆盖机制）
async function cookieDbPath() {
  const { join } = await import('node:path')
  const { homedir } = await import('node:os')
  const dataRoot = process.platform === 'win32'
    ? (process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'))
    : process.platform === 'darwin'
      ? join(homedir(), 'Library', 'Application Support')
      : (process.env.XDG_CONFIG_HOME || join(homedir(), '.config'))
  return join(dataRoot, '@deepseek-ai', 'dsh-desktop', 'Network', 'Cookies')
}

// 演练模式专用的只读计数：readOnly 连接，绝不写备份、绝不动数据。
async function reportCookieCount() {
  try {
    const { DatabaseSync } = await import('node:sqlite')
    const { existsSync } = await import('node:fs')
    const dbPath = await cookieDbPath()
    if (!existsSync(dbPath)) {
      log('[dryrun] cookie db missing; nothing to prune')
      return
    }
    const db = new DatabaseSync(dbPath, { readOnly: true })
    const n = db.prepare(
      "select count(*) as n from cookies where host_key = '127.0.0.1' and name like 'dsh-auth-%'",
    ).get().n
    db.close()
    log(`[dryrun] cookies ${n}; would ${n > 30 ? 'prune (backup + delete + vacuum)' : 'skip (<= 30)'}`)
  } catch (error) {
    // 应用活着时 Chromium 独占锁着 Cookies 库（SQLITE_CANTOPEN），演练期读不到是
    // 预期现象；真实重启在杀壳后才读，那时锁已释放。把原因写清楚，别让用户慌。
    log(`[dryrun] cookie count unavailable (${error.message}; the live app holds the cookie db lock — real restarts read it after the app exits)`)
  }
}

async function pruneAuthCookies() {
  try {
    const { DatabaseSync } = await import('node:sqlite')
    const { join } = await import('node:path')
    const { existsSync, copyFileSync } = await import('node:fs')
    const dbPath = await cookieDbPath()
    if (!existsSync(dbPath)) {
      log('cookie db missing, skip')
      return
    }
    const db = new DatabaseSync(dbPath)
    const count = () => db.prepare(
      "select count(*) as n from cookies where host_key = '127.0.0.1' and name like 'dsh-auth-%'",
    ).get().n
    const before = count()
    if (before <= 30) {
      db.close()
      log(`cookies ${before} <= 30, skip`)
      return
    }
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
    copyFileSync(dbPath, `${dbPath}.bak-${stamp}`)
    db.exec("delete from cookies where host_key = '127.0.0.1' and name like 'dsh-auth-%'")
    db.exec('vacuum')
    const after = count()
    db.close()
    log(`cookies pruned ${before} -> ${after}`)
    // 备份只留最近 2 份，别让 .bak 永久堆积。
    const dir = join(dbPath, '..')
    const baks = readdirSync(dir).filter((name) => name.startsWith('Cookies.bak-')).sort()
    for (const name of baks.slice(0, Math.max(0, baks.length - 2))) {
      try {
        unlinkSync(join(dir, name))
      } catch {
        /* 删不掉就算了 */
      }
    }
  } catch (error) {
    // 清不了不影响重启：重启本身必须先完成。
    log(`cookie prune skipped: ${error.message}`)
  }
}
// 只有确认端口已释放（内核确实退了）才清理 Cookie：绝不动一个可能还活着
// 的应用的库。没有端口信号（port<=0）同样视为未确认。重启本体不受影响，
// 继续往下走拉起流程（撞锁的实例会退出，还有重试兜底）。
if (dryrun) {
  await reportCookieCount()
} else if (released) {
  await pruneAuthCookies()
} else {
  log(port > 0 ? 'port STILL BUSY, skip cookie prune' : 'no port signal, skip cookie prune')
}

// 5) 重新拉起应用。必须把 ELECTRON_RUN_AS_NODE 从环境里摘掉：本脚本就是靠它在
//    Node 模式下跑的，继承下去被拉起的 exe 也会变成裸 node（症状：应用关了不回来）。
//    （exePath 为空的守卫已在最开头做过——绝不在杀壳之后才发现拉不回来。）
// Linux AppImage 场景：宿主的 process.execPath 指向挂载点内部（/tmp/.mount_*），
// 应用被杀后挂载点消失、该路径失效；AppImage 运行时导出的 APPIMAGE 变量才是
// 稳定入口（Electron 规范行为）。其余平台直接用 exe（macOS 上是 .app 内的二进制，
// Electron 自家的 app.relaunch() 也是这么拉起的，Dock 激活正常）。
function launchTarget() {
  if (process.platform === 'linux' && process.env.APPIMAGE) return process.env.APPIMAGE
  return exePath
}
function launchApp(label) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(launchTarget(), launchArgs, { detached: true, stdio: 'ignore', windowsHide: false, env })
  child.on('error', (error) => log(`${label} spawn failed: ${error.message}`))
  child.unref()
  log(`${label} spawned exe pid=${String(child.pid)}`)
  return child
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// 等进程稳定活着：先等 2.5 秒（撞单实例锁的实例这时已经退了），再等满总时限复查一次。
async function waitAlive(pid, ms) {
  const early = Math.min(2500, ms)
  await sleep(early)
  if (!alive(pid)) return false
  await sleep(Math.max(0, ms - early))
  return alive(pid)
}

if (dryrun) {
  // 演练终点：报告「会拉起什么」，然后就此打住——真重启从这里开始动手。
  log(`[dryrun] would launch ${launchTarget()} with args ${JSON.stringify(launchArgs)} (ELECTRON_RUN_AS_NODE would be stripped)`)
  log('[dryrun] ok: report complete, nothing was killed or launched')
  process.exit(0)
}
const first = launchApp('first launch')

// 6) 起来了吗？起不来就再试一次（第二次失败只能让用户手动开）。
if (await waitAlive(first.pid, 8000)) {
  log(`ok: app is back (pid ${first.pid} alive)`)
  process.exit(0)
}
log('first launch did not stay alive, retry once')
const retry = launchApp('retry')
await sleep(8000)
if (alive(retry.pid)) {
  log(`ok after retry (pid ${retry.pid} alive)`)
  process.exit(0)
}
log('FAILED: app did not come back')
process.exit(1)
