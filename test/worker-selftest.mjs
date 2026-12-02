#!/usr/bin/env node
/**
 * restart-app.mjs 跨平台自测 —— 在真实 Linux / macOS 环境里完整走一遍接手流程。
 *
 * 场景 0（全平台，含 Windows 本机）：
 *   splitArgv / sameExe 纯函数断言；再用 resolveOriginalArgs 对自己拉起的
 *   真实进程做一次查询冒烟（win=WMI、mac=ps、linux=/proc 全部走真路径）。
 *
 * 版本同步检查（全平台）：package.json 的 version 必须等于 client.js 的
 * CLIENT_VERSION（AGENTS.md 的「两处同步」纪律用断言锁死）。
 *
 * 场景 D（win32，PID 复用防护）：给 worker 传一个与假主进程不符的 exe 路径，
 * WMI 的 ExecutablePath 必然失配 → worker 必须中止重启（exit 1）且绝不杀掉
 * 假主进程。POSIX 的 argv[0] 失配是软失败（场景 A 顺带覆盖），不在此列。
 *
 * 场景 E（win32，托盘幽灵清理）：强杀壳后 Windows 托盘会残留死进程图标（悬停
 * 才消失）。worker 杀完壳先 UIA 找任务栏可见区同名幽灵；没找到再点溢出 chevron
 * 展开面板、按 40px 格子扫光标（溢出图标不进 UIA 树，用户实证悬停即清）。本场景：
 * 1) 静态断言生成的 PowerShell 命令结构
 * 正确（全平台）；2) 对真实桌面跑 probe 模式（只数图标不动光标，win32 本机/CI
 * 有桌面会话时执行）。nudge 生效与否只能靠用户肉眼验证托盘。
 *
 * 场景 A（全链路）：
 *   1. 在隔离的临时 HOME 下造一个假 Cookie 库（35 条 dsh-auth-* + 1 条无关
 *      Cookie）。worker 的 pruneAuthCookies 和本测试的 cookieRoot() 都用
 *      os.homedir() 定位库文件，POSIX 上 homedir() 优先读 $HOME——把整个自测
 *      （含拉起的 worker）重定向到临时目录，绝不碰本机真实用户数据目录；
 *   2. 起一个「假主进程」：持有选定端口的真实 node 进程（等价于桌面壳）；
 *   3. 以 ELECTRON_RUN_AS_NODE=1 启动 worker（与宿主接手时完全一致），参数
 *      <假主进程PID> <拉起脚本> <同PID> <端口> <日志> 300；
 *   4. 断言：worker 退出码 0；假主进程被杀；端口释放；dsh-auth Cookie 全被清
 *      而无关 Cookie 幸存；.bak 备份生成；拉起脚本写出了标记文件；且
 *      ELECTRON_RUN_AS_NODE 在被拉起进程的环境里确实被摘掉了（不变量 #2）。
 *      假主进程的 exe 与拉起脚本不同名，参数保留校验必然失败 → 顺带覆盖
 *      「查不到退回裸 exe 拉起」的回退路径。
 *
 * 场景 B（仅 Linux，AppImage 入口覆盖）：
 *   exe 传一个不存在的路径、APPIMAGE 环境变量指向真脚本 → launchTarget 必须
 *   走 APPIMAGE 分支才能拉起成功。
 *
 * 场景 C（参数保留端到端）：
 *   与真实场景同构：exe 传 process.execPath（真实场景 = Electron 主进程的
 *   argv[0]），假主进程 = 同一个 node 二进制跑带参数的脚本。断言被拉起的新
 *   实例收到与原进程一致的参数（新实例把自己的 argv 写进 ARGV_OUT，pid 与
 *   原进程不同可证明是重启产物）。
 *
 * Windows 上跑完场景 0、D、E 后跳过平台场景（win 分支由桌面应用实测覆盖）。
 */
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { mkdtempSync, writeFileSync, appendFileSync, mkdirSync, readFileSync, existsSync, readdirSync, chmodSync, rmSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

import { splitArgv, sameExe, resolveOriginalArgs } from '../assets/argv.mjs'
import { TRAY_GHOST_CS, TRAY_HOST_CLASS, TRAY_UID_SCAN_MAX, clearTrayGhostIcons, findTrayGhostHosts } from '../assets/tray-ghost.mjs'

const WORKER = fileURLToPath(new URL('../assets/restart-app.mjs', import.meta.url))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const ok = (name, condition) => {
  if (!condition) throw new Error(`FAIL: ${name}`)
  console.log(`  ✓ ${name}`)
}

// ---------- 场景 0：纯函数断言 + 真实查询冒烟（全平台，含 Windows 本机） ----------
function scenario0() {
  console.log('场景 0：splitArgv / sameExe / resolveOriginalArgs')
  ok('splitArgv 基本拆分', JSON.stringify(splitArgv('--flag value --b=c')) === JSON.stringify(['--flag', 'value', '--b=c']))
  ok('splitArgv 引号路径', JSON.stringify(splitArgv('"C:\\Program Files\\App.exe" --flag')) === JSON.stringify(['C:\\Program Files\\App.exe', '--flag']))
  ok('splitArgv 引号内空格', JSON.stringify(splitArgv('--name "a b"')) === JSON.stringify(['--name', 'a b']))
  ok('splitArgv 转义引号', JSON.stringify(splitArgv('--t "say \\"hi\\""')) === JSON.stringify(['--t', 'say "hi"']))
  ok('splitArgv 末尾反斜杠', JSON.stringify(splitArgv('C:\\dir\\')) === JSON.stringify(['C:\\dir\\']))
  ok('splitArgv 空串', JSON.stringify(splitArgv('')) === JSON.stringify([]))
  if (process.platform === 'win32') {
    ok('sameExe 大小写与斜杠等价', sameExe('C:/A/B/APP.EXE', 'C:\\a\\b\\app.exe') === true)
    ok('sameExe 不同路径拒绝', sameExe('C:\\x\\y.exe', 'C:\\a\\b\\app.exe') === false)
  } else if (process.platform === 'darwin') {
    ok('sameExe 文件名回退', sameExe('/Applications/App.app/Contents/MacOS/App', '/opt/other/App') === true)
    ok('sameExe 不同名拒绝', sameExe('/usr/bin/node', '/usr/bin/other') === false)
  } else {
    ok('sameExe 精确匹配', sameExe('/usr/bin/node', '/usr/bin/node') === true)
    ok('sameExe 不同路径拒绝', sameExe('/usr/bin/node', '/usr/bin/other') === false)
  }
  // 集成冒烟：对自己拉起的进程做一次真实查询（win=WMI、mac=ps、linux=/proc），
  // 参数只有 -e 和脚本串，断言 argv 重建正确。
  const dummy = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' })
  const resolved = new Promise((resolve) => {
    setTimeout(() => resolve(resolveOriginalArgs(dummy.pid, process.execPath)), 300)
  })
  return resolved.then((result) => {
    try {
      process.kill(dummy.pid)
    } catch {
      /* 已经退了就算了 */
    }
    ok('resolveOriginalArgs 查到参数', result.args !== null && result.how)
    ok('resolveOriginalArgs argv 重建正确', result.args !== null
      && result.args[0] === '-e'
      && result.args[1] === 'setInterval(()=>{},1000)')
  })
}

// ---------- 版本同步：package.json 与 client.js 的 CLIENT_VERSION（全平台） ----------
{
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const matched = readFileSync(new URL('../client.js', import.meta.url), 'utf8').match(/CLIENT_VERSION = '([^']+)'/)
  console.log('版本同步检查：package.json vs client.js CLIENT_VERSION')
  ok(`version 一致（${pkg.version}）`, Boolean(matched) && matched[1] === pkg.version)
}

// ---------- 场景 D：PID 复用防护（win32；ExecutablePath 强失配 → 中止重启） ----------
async function scenarioD() {
  if (process.platform !== 'win32') return
  console.log('场景 D：ExecutablePath 失配中止重启（PID 复用防护）')
  const dir = mkdtempSync(join(tmpdir(), 'dsh-restart-d-'))
  const log = join(dir, 'worker.log')
  const dummy = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' })
  await sleep(300) // 等进程就绪，WMI 才查得到
  try {
    // exe 传一个必然不匹配的路径：WMI 的 ExecutablePath 是 OS 记录的实际映像
    // 路径，失配＝PID 复用证据 → worker 必须中止（exit 1）且绝不碰假主进程。
    const code = await runWorker([String(dummy.pid), join(dir, 'no-such-exe'), String(dummy.pid), '0', log, '300'])
    const logText = readFileSync(log, 'utf8')
    ok('worker exit 1（中止）', code === 1)
    ok('假主进程未被误杀', alive(dummy.pid))
    ok('日志记录了失配中止', logText.includes('possible pid reuse, aborting restart'))
  } finally {
    try {
      process.kill(dummy.pid)
    } catch {
      /* 已经退了就算了 */
    }
  }
}

// ---------- 场景 E：托盘幽灵清理（结构断言全平台；真跑仅 win32） ----------
async function scenarioE() {
  console.log('场景 E：托盘幽灵清理')
  ok('宿主窗口按 pid+类名查找（EnumWindows+Electron_NotifyIconHostWindow）', TRAY_GHOST_CS.includes('EnumWindows') && TRAY_GHOST_CS.includes(TRAY_HOST_CLASS) && TRAY_HOST_CLASS === 'Electron_NotifyIconHostWindow')
  ok('跨进程 NIM_DELETE 删登记条目', TRAY_GHOST_CS.includes('const uint NIM_DELETE = 2') && TRAY_GHOST_CS.includes('Shell_NotifyIcon(NIM_DELETE, ref d)'))
  ok('uID 扫描有界（0..63，(hwnd,uID) 是壳专属不会误伤别人）', TRAY_GHOST_CS.includes('id < 64') && TRAY_UID_SCAN_MAX === 64)
  ok('零侵入：C# 源无光标/键击/面板操作', !TRAY_GHOST_CS.includes('SetCursorPos') && !TRAY_GHOST_CS.includes('keybd_event') && !TRAY_GHOST_CS.includes('mouse_event'))
  if (process.platform !== 'win32') return
  // 真跑只验证链路可用，不碰真实托盘：find 用自身 pid（node 没有 Electron
  // 窗口，应得 []，且不得报 lookup failed——[] 也是失败路径的返回值，必须看
  // 日志区分）；clear 用假 hwnd（64 次 NIM_DELETE 全落空，PowerShell 与 C#
  // 编译链路完整走一遍）。
  const findLogs = []
  const hosts = await findTrayGhostHosts(process.pid, (line) => findLogs.push(line))
  ok('find 真跑成功（自身 pid 应无宿主窗口且无失败日志）', Array.isArray(hosts) && hosts.length === 0 && findLogs.some((l) => l.includes('0 host window(s)')) && !findLogs.some((l) => l.includes('failed')))
  const clearLogs = []
  await clearTrayGhostIcons([987654321], (line) => clearLogs.push(line))
  ok('clear 真跑成功（假 hwnd 全落空，链路完好）', clearLogs.some((l) => l.includes('removed 0 icon entries')) && !clearLogs.some((l) => l.includes('failed')))
}

// 场景 0 / 版本同步 / 场景 D / 场景 E 全平台必跑（D、E 仅 win32 有内容）；平台场景在其后才按平台取舍。
await scenario0()
await scenarioD()
await scenarioE()

if (process.platform === 'win32') {
  console.log('skip: windows 平台场景由桌面应用实测覆盖，CI 只测 linux/macos（场景 0、D、E 已先通过）')
  process.exit(0)
}

// ---------- 隔离：临时重定向 HOME ----------
// worker 的 pruneAuthCookies 和本测试的 cookieRoot() 都由 os.homedir() 推导
// Chromium 用户数据目录；POSIX 上 homedir() 优先 $HOME。把整个自测（包括拉起的
// worker 子进程，env 会继承）指到全新的临时 HOME：本机即使装着真实 DSH 桌面，
// 其 Cookies 库也绝不会被读写删。设 DSH_RESTART_SELFTEST_NO_ISOLATE=1 可在真实
// 目录下调试（此时若 Cookies 库已存在仍会拒绝执行，见 makeCookieDb）。
// linux 上 worker 还会尊重 XDG_CONFIG_HOME（Chromium 同款语义），测试与它对齐：
// 显式指到隔离目录，避免 CI 环境恰好设了 XDG 时两边各看各的目录。
const isolatedHome = process.env.DSH_RESTART_SELFTEST_NO_ISOLATE ? null : mkdtempSync(join(tmpdir(), 'dsh-restart-selftest-home-'))
if (isolatedHome) {
  process.env.HOME = isolatedHome
  if (process.platform === 'linux') process.env.XDG_CONFIG_HOME = join(isolatedHome, '.config')
  console.log(`isolation: HOME -> ${isolatedHome} XDG_CONFIG_HOME=${process.env.XDG_CONFIG_HOME ?? '-'}`)
}

// ---------- 通用工具 ----------
function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
    server.on('error', reject)
  })
}

function cookieRoot() {
  return process.platform === 'darwin'
    ? join(homedir(), 'Library', 'Application Support')
    : join(homedir(), '.config')
}

function makeCookieDb() {
  const dir = join(cookieRoot(), '@deepseek-ai', 'dsh-desktop', 'Network')
  mkdirSync(dir, { recursive: true })
  const dbPath = join(dir, 'Cookies')
  // 隔离模式下这里永远是空目录；能撞上已有文件只可能是 NO_ISOLATE 调试模式——
  // 那可能是真实 DSH 桌面的 Cookie 库，绝不覆盖（宁可测试失败）。
  if (existsSync(dbPath)) {
    throw new Error(`拒绝覆盖已存在的 Cookies 库（可能是真实用户数据）：${dbPath}；请先删除它，或去掉 DSH_RESTART_SELFTEST_NO_ISOLATE`)
  }
  const db = new DatabaseSync(dbPath)
  db.exec('create table cookies (host_key text, name text)')
  const insert = db.prepare('insert into cookies values (?, ?)')
  for (let i = 1; i <= 35; i += 1) insert.run('127.0.0.1', `dsh-auth-${i}`)
  insert.run('example.com', 'session') // 无关 Cookie，必须幸存
  db.close()
  return dbPath
}

function cookieCount(namePattern) {
  const db = new DatabaseSync(join(cookieRoot(), '@deepseek-ai', 'dsh-desktop', 'Network', 'Cookies'))
  const row = db.prepare('select count(*) as n from cookies where host_key = ? and name like ?')
    .get('127.0.0.1', namePattern)
  db.close()
  return row.n
}

// Network 目录下全部 Cookies.bak-*（不分时间），供「恰好新增一份」的差值断言用。
function existingBaks() {
  try {
    return readdirSync(join(cookieRoot(), '@deepseek-ai', 'dsh-desktop', 'Network'))
      .filter((name) => name.startsWith('Cookies.bak-'))
  } catch {
    return []
  }
}

// 被拉起的「应用」：写出两个标记后活 25 秒（waitAlive 需要它活着）。
// EAN_OUT 记录 ELECTRON_RUN_AS_NODE 的值——必须是空文件（不变量 #2）。
function makeRelaunchScript(dir, name) {
  const script = join(dir, name)
  writeFileSync(script, [
    '#!/bin/sh',
    'printenv ELECTRON_RUN_AS_NODE > "$EAN_OUT"',
    'echo spawned > "$MARKER_OUT"',
    'sleep 25',
    '',
  ].join('\n'))
  chmodSync(script, 0o755)
  return script
}

// 假主进程：持有端口的真实 node 进程（等价于桌面壳占着 web 端口）。
function spawnDummyParent(port) {
  const child = spawn(process.execPath, [
    '-e',
    `const net=require('net');` +
    `const s=net.createServer(()=>{});` +
    `s.listen(${port},'127.0.0.1',()=>console.log('ready'));` +
    `setInterval(()=>{},1000);` +
    `process.on('SIGTERM',()=>process.exit(0))`,
  ], { stdio: ['ignore', 'pipe', 'pipe'] })
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('dummy parent not ready in 5s')), 5000)
    child.stdout.on('data', (chunk) => {
      if (chunk.toString().includes('ready')) {
        clearTimeout(timer)
        resolve(child)
      }
    })
    child.on('exit', () => { clearTimeout(timer); reject(new Error('dummy parent exited early')) })
  })
}

function runWorker(args, extraEnv) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WORKER, ...args], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ...extraEnv },
      stdio: ['ignore', 'inherit', 'inherit'],
    })
    const timer = setTimeout(() => reject(new Error('worker did not finish in 60s')), 60000)
    child.on('exit', (code) => { clearTimeout(timer); resolve(code) })
    child.on('error', reject)
  })
}

// 函数声明（非箭头 const）：场景 D 在下方通用工具段落之前就要调用，靠提升拿到定义。
function alive(pid) { try { process.kill(pid, 0); return true } catch { return false } }

// ---------- 场景 A：全链路 ----------
async function scenarioA() {
  console.log('场景 A：杀壳 → 等端口释放 → 清 Cookie → 拉起 → 等活')
  const dir = mkdtempSync(join(tmpdir(), 'dsh-restart-a-'))
  const port = await freePort()
  const dbPath = makeCookieDb()
  const script = makeRelaunchScript(dir, 'fake-app.sh')
  const marker = join(dir, 'marker')
  const ean = join(dir, 'ean')
  const log = join(dir, 'worker.log')

  const parent = await spawnDummyParent(port)
  const baksBefore = existingBaks()
  const code = await runWorker(
    [String(parent.pid), script, String(parent.pid), String(port), log, '300'],
    { MARKER_OUT: marker, EAN_OUT: ean },
  )
  await sleep(500) // 给 detached 的假应用留写标记的时间

  ok('worker exit 0', code === 0)
  ok('假主进程已被杀', !alive(parent.pid))
  ok('拉起标记已写出', existsSync(marker) && readFileSync(marker, 'utf8').includes('spawned'))
  ok('ELECTRON_RUN_AS_NODE 已被摘掉', existsSync(ean) && readFileSync(ean, 'utf8').trim() === '')
  ok('dsh-auth Cookie 已清空', cookieCount('dsh-auth-%') === 0)
  ok('无关 Cookie 幸存', (() => {
    const db = new DatabaseSync(dbPath)
    const n = db.prepare("select count(*) as n from cookies where host_key = 'example.com'").get().n
    db.close()
    return n === 1
  })())
  // 差值断言：不受历史 .bak 残留影响（NO_ISOLATE 调试目录里可能有旧备份）。
  ok('.bak 备份已生成（恰好新增一份）', existingBaks().length === baksBefore.length + 1)
  const logText = readFileSync(log, 'utf8')
  ok('日志含清 Cookie 记录', logText.includes('cookies pruned 35 -> 0'))
  // 假主进程的 exe 与拉起脚本不同名 → argv[0] 失配（POSIX 软失败）→ 参数回退路径。
  ok('日志记录了参数回退', logText.includes('original args unavailable'))
  ok('日志含成功结尾', logText.includes('ok: app is back'))
}

// ---------- 场景 B：AppImage 入口覆盖（仅 Linux） ----------
async function scenarioB() {
  if (process.platform !== 'linux') {
    console.log('场景 B 跳过（AppImage 分支仅 Linux）')
    return
  }
  console.log('场景 B：APPIMAGE 覆盖 launchTarget')
  const dir = mkdtempSync(join(tmpdir(), 'dsh-restart-b-'))
  const script = makeRelaunchScript(dir, 'fake-appimage.sh')
  const marker = join(dir, 'marker')
  const ean = join(dir, 'ean')
  const log = join(dir, 'worker.log')
  // exe 传不存在的路径；只有 APPIMAGE 分支生效才能拉起成功
  const code = await runWorker(
    ['999999', join(dir, 'no-such-exe'), '999999', '0', log, '300'],
    { APPIMAGE: script, MARKER_OUT: marker, EAN_OUT: ean },
  )
  await sleep(500)
  ok('worker exit 0', code === 0)
  ok('APPIMAGE 分支拉起成功', existsSync(marker) && readFileSync(marker, 'utf8').includes('spawned'))
  ok('日志含成功结尾', readFileSync(log, 'utf8').includes('ok: app is back'))
}

// ---------- 场景 C：参数保留端到端 ----------
// 与真实场景同构：exe 传 process.execPath（真实场景 = Electron 主进程的
// argv[0]），假主进程 = 同一个 node 二进制跑带参数的脚本。断言被拉起的新
// 实例收到与原进程一致的参数（新实例把自己的 argv 写进 ARGV_OUT，pid 与
// 原进程不同可证明是重启产物；参数刻意不含空格，darwin 的 ps 反解才能无损）。
async function scenarioC() {
  console.log('场景 C：重启保留原始命令行参数')
  const dir = mkdtempSync(join(tmpdir(), 'dsh-restart-c-'))
  const port = await freePort()
  const script = join(dir, 'parent.mjs')
  writeFileSync(script, [
    "import { writeFileSync } from 'node:fs'",
    "import { createServer } from 'node:net'",
    "writeFileSync(process.env.ARGV_OUT, JSON.stringify({ pid: process.pid, args: process.argv.slice(2) }))",
    "const s = createServer(() => {})",
    "s.listen(Number(process.argv[2]), '127.0.0.1', () => console.log('ready'))",
    'setInterval(() => {}, 1000)',
    'setTimeout(() => process.exit(0), 30000)',
    '',
  ].join('\n'))
  const argvOut = join(dir, 'argv.json')
  const log = join(dir, 'worker.log')
  // 端口必须占据 extraArgs[0]：parent.mjs 用 process.argv[2] 监听端口（等价
  // 桌面壳占住 web 端口，worker 的端口释放循环才有信号）。之前端口靠 argv[2]
  // 传入而 extraArgs 以 flag 开头，listen(NaN) 直接把假主进程炸掉——CI 必挂。
  const extraArgs = [String(port), '--selftest-flag', 'value2']

  // ARGV_OUT 必须传给原始 parent：parent.mjs 首行就写 argvOut（之后 worker 拉起的
  // 新实例经 worker env 覆写）。漏传则 writeFileSync(undefined) 秒崩 →
  // 'parent exited early'——run #8 CI 双平台真实翻车点。
  const parent = spawn(process.execPath, [script, ...extraArgs], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ARGV_OUT: argvOut },
  })
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('parent not ready in 5s')), 5000)
    parent.stdout.on('data', (chunk) => {
      if (chunk.toString().includes('ready')) {
        clearTimeout(timer)
        resolve()
      }
    })
    parent.on('exit', () => { clearTimeout(timer); reject(new Error('parent exited early')) })
  })

  const code = await runWorker(
    [String(parent.pid), process.execPath, String(parent.pid), String(port), log, '300'],
    { ARGV_OUT: argvOut },
  )
  await sleep(500)

  ok('worker exit 0', code === 0)
  ok('原进程已被杀', !alive(parent.pid))
  const record = JSON.parse(readFileSync(argvOut, 'utf8'))
  ok('新实例参数与原进程一致', JSON.stringify(record.args) === JSON.stringify(extraArgs))
  ok('记录来自重启后的新实例', record.pid !== parent.pid)
  ok('日志记录了参数保留', readFileSync(log, 'utf8').includes('original args preserved'))
  // 收尾：新实例自带 30 秒自灭，断言完主动杀掉——别把占着端口的孤儿进程
  // 和未关闭的 stdio 管道留给 CI runner。
  try {
    process.kill(record.pid)
  } catch {
    /* 已经退了就算了 */
  }
}

// 捕获每个场景的失败：打印完整 worker 日志与隔离环境到 stderr——CI 的
// ::error:: 诊断步骤靠它把失败现场带出来（annotations 只给 exit code）。
async function runScenario(name, fn) {
  try {
    await fn()
  } catch (error) {
    const failMsg = String(error && error.message ? error.message : error)
    console.error(`\n=== FAIL in ${name}: ${failMsg} ===`)
    // 同步写一份到文件：CI 的 ::error:: 步骤从这里取失败原因（stderr 本身进不了 annotation）。
    try {
      appendFileSync(join(tmpdir(), 'dsh-restart-fail-diag.txt'), `\n=== FAIL in ${name}: ${failMsg} ===\n`)
    } catch { /* 诊断文件写不进就算了 */ }
    for (const dir of readdirSync(tmpdir()).filter((n) => n.startsWith('dsh-restart-'))) {
      const logFile = join(tmpdir(), dir, 'worker.log')
      if (!existsSync(logFile)) continue
      console.error(`---- ${logFile} ----`)
      console.error(readFileSync(logFile, 'utf8'))
    }
    console.error(`---- env ---- HOME=${process.env.HOME} XDG_CONFIG_HOME=${process.env.XDG_CONFIG_HOME ?? '-'} TMPDIR=${tmpdir()}`)
    throw error
  }
}

try {
  await runScenario('A', scenarioA)
  await runScenario('B', scenarioB)
  await runScenario('C', scenarioC)
  console.log('ALL PASS')
} catch (error) {
  console.error(String(error))
  process.exit(1)
} finally {
  // 通过后清掉临时 HOME（失败时保留现场便于排查；process.exit 不触发 finally，正合适）。
  if (isolatedHome) rmSync(isolatedHome, { recursive: true, force: true })
}
