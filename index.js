/**
 * Host half of @local/dsh-reload-restart.
 *
 * Registers loopback HTTP routes on the GUI web server. The client half pings
 * and POSTs to arm the restart:
 *
 *   GET  /dsh-reload-restart/ping     liveness probe (client checks before restart)
 *   POST /dsh-reload-restart/restart  hands the restart to the detached worker
 *   POST /dsh-reload-restart/restart?dryrun=1
 *                                     dry run: full diagnostics, kills nothing
 *
 *   Real restarts are refused with 409 { error: "installing" } while a plugin
 *   install runs (phase events + fresh lockfile + pnpm process probe).
 *
 * Restart model ("close the shell, not the kernel"):
 *   The desktop main process treats ANY host-kernel exit as fatal (error dialog).
 *   So we never exit the kernel ourselves on the happy path. Instead the worker
 *   (assets/restart-app.mjs, run by process.execPath with ELECTRON_RUN_AS_NODE=1 —
 *   no cmd, no window) kills the Electron MAIN process (our ppid): the kernel
 *   then sees its IPC disconnect and shuts down gracefully on its own, and with
 *   the main process gone nothing can pop the recovery dialog. The worker waits
 *   for the web port to be released, prunes accumulated auth cookies, and
 *   relaunches the exe (retrying once).
 *
 *   Fallback: if the worker cannot be spawned, we emit the kernel's own shutdown
 *   message and exit — this DOES pop the recovery dialog, whose 重启 button is
 *   the app's native restart; ugly but never stuck.
 */
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROUTE = '/dsh-reload-restart/restart'
const PING_ROUTE = '/dsh-reload-restart/ping'
const WORKER = fileURLToPath(new URL('./assets/restart-app.mjs', import.meta.url))

// 一次性闸：接手进程已在路上时，重复 POST 不再拉新的 worker。
let restartArmed = false

export const name = 'dsh-reload-restart'
export const inject = ['webServer']

/** 桌面端＝宿主进程本身跑在 Electron 运行时里（process.versions.electron 存在），才有可拉起的应用壳。 */
function isDesktop() {
  return typeof process.versions?.electron === 'string' && process.versions.electron !== ''
}

// ---------- 安装进行中拒绝重启（防「装到一半被重启腰斩」） ----------
// 插件安装/更新在内核里跑 pnpm；重启会把它拦腰砍断，留下半写的 node_modules。
// 三个独立信号，任一为真即视为忙；全查不到则 fail-open（宁可放过，不可误拦）：
//   1) 内核事件 plugin-manager/install-state 的 installing/cancelling/applying 相位
//      ——唯一能看见「安装正在跑」的信号，但内核从不播报「完成」，相位须自行
//      过期：installing/cancelling 给 10 分钟（下载可合法地花几分钟），applying
//      只给 15 秒（最后一小步，装完还拦就惹人烦）。
//   2) profile 清单刚被写过（pnpm 最后写 lockfile——抓「刚装完」的瞬间）。
//   3) 进程表里的「pnpm 安装命令」（兜底：老内核不发事件、或用户手工装的场景）。
//      只认安装类子命令（add/install/i/up/update/remove/rm/uninstall/link），
//      长驻的 pnpm dev、路径恰好含 pnpm 的进程都不算忙——探针拦错方向是
//      「误拦」，宁可放过不可误拦。
//      后台探针 30 秒刷一次缓存，POST 同步路径零开销——PowerShell 起进程要
//      几百毫秒到 4 秒，绝不能塞进重启点击的关键路径。
const INSTALL_PHASE_STALE_MS = 10 * 60 * 1000
const APPLYING_STALE_MS = 15 * 1000
const INSTALL_WINDOW_MS = 10 * 1000
const INSTALL_PROBE_INTERVAL_MS = 30 * 1000
const INSTALL_PROBE_TIMEOUT_MS = 4000
// 故意避开 exit 1 当「忙」信号：PowerShell 自身出错（比如 Get-CimInstance 被拒）
// 也退出 1，误读会把「查不动」当成「在装」。3 是自定义约定，只有探针代码会写。
const PROBE_BUSY_EXIT = 3
// 「pnpm <安装类子命令>」的命令行形状：pnpm、pnpm.cjs（corepack/脚本直跑）、
// node_modules/.bin/pnpm 都能命中；pnpm dev、pnpm-store 之类的路径不命中。
// 用 [.] 和 [ ] 代替 \. 和 \s——正则要原样穿过 JS 字符串字面量进 PowerShell /
// pgrep，字符类写法免去两层转义歧义；结尾 ([ ]|$) 挡住 pnpm init 这类前缀撞车。
const PNPM_INSTALL_CMD_PATTERN =
  '(pnpm([.]cjs)?[ ]+(add|install|i|up|update|remove|rm|uninstall|link)([ ]|$))'

let installPhase = null
let installPhaseAt = 0
let pnpmBusyCache = false
let probeTimer = null

/** 记录内核播报的安装相位；phase 非法或空一律清空。export 供测试驱动。 */
export function noteInstallPhase(phase) {
  installPhase = typeof phase === 'string' && phase !== '' ? phase : null
  installPhaseAt = Date.now()
}

function systemPowerShellPath() {
  return join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

/**
 * 探测进程表里有没有「pnpm 安装命令」在跑：win 用 PowerShell 查 node 进程的
 * 命令行（exit 3=忙、0=不忙），POSIX 用 pgrep -f（exit 0=忙、1=不忙）。两边用
 * 同一个命令形状正则 PNPM_INSTALL_CMD_PATTERN。结果走 exit code 而不是
 * stdout；探针跑不起来/超时必须读成「不忙」（fail-open）。
 */
function probePnpmBusy() {
  return new Promise((resolve) => {
    let settled = false
    let child
    const finish = (busy) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(busy)
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* 已经退了就算了 */ }
      finish(false)
    }, INSTALL_PROBE_TIMEOUT_MS)
    try {
      child = process.platform === 'win32'
        ? spawn(systemPowerShellPath(), ['-NoProfile', '-NonInteractive', '-Command',
            'if ((Get-CimInstance Win32_Process -Filter "Name=\'node.exe\'" | ' +
            "Where-Object { $_.CommandLine -match '" + PNPM_INSTALL_CMD_PATTERN + "' } | Measure-Object).Count -gt 0) { exit " +
            `${PROBE_BUSY_EXIT} } else { exit 0 }`],
            { stdio: 'ignore', windowsHide: true })
        : spawn('pgrep', ['-f', PNPM_INSTALL_CMD_PATTERN], { stdio: 'ignore' })
    } catch {
      finish(false)
      return
    }
    child.on('error', () => finish(false))
    child.on('exit', (code) => {
      finish(process.platform === 'win32' ? code === PROBE_BUSY_EXIT : code === 0)
    })
  })
}

function refreshPnpmProbe() {
  probePnpmBusy().then((busy) => { pnpmBusyCache = busy }).catch(() => {})
}

/** 信号 2：profile 清单刚被包管理器写过（pnpm 最后写 lockfile）。清单不存在＝这个信号不投票。 */
function installManifestBusy() {
  const cwd = process.cwd()
  const profile = process.env.DSH_PROFILE_DIR || (existsSync(join(cwd, 'pnpm-lock.yaml')) ? cwd : null)
  if (!profile) return false
  const now = Date.now()
  for (const manifest of [join(profile, 'pnpm-lock.yaml'), join(profile, 'node_modules', '.modules.yaml')]) {
    try {
      if (now - statSync(manifest).mtimeMs < INSTALL_WINDOW_MS) return true
    } catch {
      /* 清单不存在＝不投票 */
    }
  }
  return false
}

// 内核可能播的「没在装」相位：收到即立即解锁，不靠时效过期（否则内核若在
// 安装结束后补一条 idle/done，我们反而把「刚装完」误拦满 10 分钟）。
const INSTALL_IDLE_PHASES = new Set(['idle', 'ready', 'done', 'complete', 'completed'])

/**
 * 三个信号取或：相位未过期、清单刚写、进程在跑，任一命中即「安装中」。
 * 返回命中信号的短名（'phase:installing' / 'manifest' / 'pnpm-probe'），
 * null=不忙——调用方拿它给 diag 精确归因；真值判断兼容旧的布尔用法。
 */
export function installBusy() {
  if (installPhase) {
    if (INSTALL_IDLE_PHASES.has(installPhase)) {
      installPhase = null // 明确的空闲相位：立即解锁
    } else {
      const staleMs = installPhase === 'applying' ? APPLYING_STALE_MS : INSTALL_PHASE_STALE_MS
      if (Date.now() - installPhaseAt < staleMs) return `phase:${installPhase}`
      installPhase = null // 过期相位清掉，别留着误导 diag
    }
  }
  if (installManifestBusy()) return 'manifest'
  return pnpmBusyCache ? 'pnpm-probe' : null
}

function logDir() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  const dir = join(home, 'logs')
  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    return tmpdir()
  }
  return dir
}

function logPath() {
  return join(logDir(), 'dsh-reload-restart-restart.log')
}

/**
 * 把重启交给独立脚本：延迟 0.2 秒（响应早已刷回客户端，这只是避免掐断
 * 连接的余量）后关壳再拉起。本进程不退出——壳一走，内核收到 IPC 断开自行优雅收尾。
 */
function handOffRestart(port, delayMs = 200, dryrun = false) {
  if (!existsSync(WORKER)) {
    diag('handoff failed: worker script missing')
    return false
  }
  const exe = process.execPath
  const parentPid = process.ppid
  let child
  try {
    child = spawn(process.execPath, [
      WORKER,
      String(parentPid),
      exe,
      String(process.pid),
      String(port ?? ''),
      logPath(),
      String(delayMs),
    ], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ...(dryrun ? { DSH_RESTART_DRYRUN: '1' } : {}) },
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    })
  } catch (error) {
    diag(`handoff failed: spawn worker threw: ${error && error.message ? error.message : error}`)
    return false
  }
  child.on('error', () => {
    // 演练失败不值得拿兜底关壳陪葬——演练的意义就是什么都不动。
    if (dryrun) return
    // spawn 异步失败＝接手进程没跑起来：退回内核自己退出的兜底（弹原生恢复框）。
    shutdownAndExit()
  })
  // 接手进程非零退出＝这轮交接失败（壳还活着）：解除一次性闸，
  // 否则闸永远卡死，之后每次点击都拿到静默的 mode:already，重启按钮变砖。
  child.on('exit', (code) => {
    if (code !== 0 && !dryrun) restartArmed = false
  })
  child.unref()
  return child.pid !== undefined
}

/** 兜底：走内核自己的 shutdown，跑完进程自然退出（会弹恢复框，框里有原生的「重启」）。 */
// 只许触发一次：spawn 同步成功但异步 error 时，error 监听器与路由里的 400ms
// 定时器会各调一次——两个独立闭包各发一条 shutdown 消息，加模块级闸防重。
let fallbackUsed = false
function shutdownAndExit() {
  if (fallbackUsed) return
  fallbackUsed = true
  let exited = false
  const hardExit = () => {
    if (exited) return
    exited = true
    process.exit(0)
  }
  try {
    process.emit('message', { type: 'shutdown' }, null)
  } catch {
    hardExit()
    return
  }
  setTimeout(hardExit, 3000)
}

function isLocal(req) {
  const addr = req.socket && req.socket.remoteAddress
  return typeof addr === 'string' && /^(::1|127\.|::ffff:127\.)/.test(addr)
}

function sendJson(res, code, value) {
  try {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(value))
  } catch {
    /* 客户端已断开就算了 */
  }
}

const DIAG_LOG = join(logDir(), 'dsh-reload-restart-diag.log')
// 日志上限 256KB：diag 会随每次页面加载/点击追加，不设上限会无限膨胀。
// 超限时把当前文件轮转为 .old（覆盖旧 .old），再从头写。
const LOG_CAP = 256 * 1024
function appendCapped(file, line) {
  try {
    try {
      if (statSync(file).size > LOG_CAP) renameSync(file, `${file}.old`)
    } catch {
      /* 文件还不存在＝直接追加 */
    }
    appendFileSync(file, line)
  } catch {
    /* 日志写不进去不影响功能 */
  }
}
function diag(line) {
  appendCapped(DIAG_LOG, `${new Date().toISOString()} ${line}\n`)
}

/** 防跨站触发第一道：浏览器表单/跨站 fetch 带不了这个自定义头（带了也会被 CORS 预检拦下）。 */
function hasGuardHeader(req) {
  return req.headers['x-dsh-reload-restart'] === 'restart'
}

/**
 * 防跨站触发第二道（不依赖第一道的间接性）：跨站 fetch 必带
 * Sec-Fetch-Site: cross-site，该头由浏览器强制附加、JS 无法伪造。同源 fetch
 * 带同源值；桌面壳的 dsh-app:// 页面实测不带此头——缺失一律放行。
 */
function isCrossSite(req) {
  const site = req.headers['sec-fetch-site']
  return typeof site === 'string'
    && site !== 'same-origin' && site !== 'same-site' && site !== 'none'
}

/** 演练请求：POST /restart?dryrun=1（或 true）——走全流程诊断但绝不杀壳/清 Cookie/拉起。 */
function isDryrunRequest(req) {
  try {
    const value = new URL(req.url, 'http://127.0.0.1').searchParams.get('dryrun')
    return value === '1' || value === 'true'
  } catch {
    return false
  }
}

export function apply(ctx) {
  const webServer = ctx.webServer
  // 内核播报安装相位（installing/cancelling/applying；从不播「完成」，installBusy 靠时效过期）。
  ctx.on?.('plugin-manager/install-state', (progress) => {
    noteInstallPhase(progress?.phase)
  })
  // 后台忙探针：30 秒一刷，POST 同步路径只读缓存（探针本身可能要跑几秒）。
  refreshPnpmProbe()
  probeTimer = setInterval(refreshPnpmProbe, INSTALL_PROBE_INTERVAL_MS)
  if (typeof probeTimer.unref === 'function') probeTimer.unref()
  const dispose = webServer.register({
    kind: 'exact',
    path: ROUTE,
    // 0.3.0 起 webServer 路由 auth 默认 required（无 Peer 一律 401）。
    // 我们的鉴权边界是自己的四道校验（回环/POST/自定义头/Sec-Fetch-Site），
    // 不依赖 webserver 的 Peer 鉴权——显式声明 anonymous 恢复既有行为。
    auth: 'anonymous',
    handler(req, res) {
      res.on('error', () => {})
      req.resume()
      const dryrun = isDryrunRequest(req)
      diag(`${req.socket?.remotePort || '?'}->${req.method} ${req.url} guard=${hasGuardHeader(req) ? 1 : 0} site=${req.headers['sec-fetch-site'] ?? '-'}${dryrun ? ' dryrun=1' : ''}`)
      if (!isLocal(req)) return sendJson(res, 403, { ok: false, error: '只接受本机请求' })
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只支持 POST' })
      if (!hasGuardHeader(req)) return sendJson(res, 403, { ok: false, error: '缺少请求头 x-dsh-reload-restart: restart' })
      if (isCrossSite(req)) return sendJson(res, 403, { ok: false, error: '拒绝跨站请求' })
      if (!isDesktop()) {
        return sendJson(res, 400, { ok: false, error: '非桌面端没有可拉起的应用壳' })
      }
      // 安装进行中拒绝真实重启（客户端换「等装完再试」文案）；演练放行——
      // 演练就是要报告「现在能不能重启」，包括「不能，因为正在装」。
      // 相位快照必须在 installBusy() 之前抓：它会顺手清掉过期/空闲相位，
      // 之后再读就只剩 '-' 了；快照保留「检查那一刻」的完整现场。
      const phaseAtCheck = installPhase
      const busyReason = dryrun ? null : installBusy()
      if (busyReason) {
        diag(`blocked: install in progress (${busyReason}; phase at check=${phaseAtCheck ?? '-'}; probe=${pnpmBusyCache ? 1 : 0})`)
        return sendJson(res, 409, { ok: false, error: 'installing' })
      }
      if (restartArmed && !dryrun) return sendJson(res, 200, { ok: true, mode: 'already' })
      let handedOff = false
      try {
        handedOff = handOffRestart(webServer.port, 200, dryrun)
      } catch {
        handedOff = false
      }
      if (dryrun) {
        // 演练失败绝不触发兜底关壳——演练的意义就是不动手。
        refreshPnpmProbe() // 顺手刷新忙探针缓存，下次请求读到更新鲜的值
        return sendJson(res, 200, { ok: handedOff, mode: handedOff ? 'dryrun' : 'dryrun-failed', log: logPath() })
      }
      if (handedOff) restartArmed = true
      sendJson(res, 200, { ok: true, mode: handedOff ? 'relaunch' : 'exit' })
      // 接手失败就别干等：退回内核自己退出（弹恢复框，框里有原生「重启」可用）。
      if (!handedOff) setTimeout(shutdownAndExit, 400)
    },
  })
  ctx.effect(() => dispose)
  ctx.effect(() => () => {
    if (probeTimer) clearInterval(probeTimer)
    probeTimer = null
  })

  const disposePing = webServer.register({
    kind: 'exact',
    path: PING_ROUTE,
    auth: 'anonymous',
    handler(req, res) {
      res.on('error', () => {})
      req.resume()
      diag(`${req.socket?.remotePort || '?'}->${req.method} ${req.url}`)
      if (!isLocal(req)) return sendJson(res, 403, { ok: false, error: '只接受本机请求' })
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: '只支持 GET' })
      sendJson(res, 200, { ok: true })
    },
  })
  ctx.effect(() => disposePing)
}
