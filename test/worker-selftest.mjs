#!/usr/bin/env node
/**
 * restart-app.mjs 跨平台自测 —— 在真实 Linux / macOS 环境里完整走一遍接手流程。
 *
 * 场景 A（全链路）：
 *   1. 造一个假 Cookie 库（35 条 dsh-auth-* + 1 条无关 Cookie）放在当前平台的
 *      Chromium 用户数据目录下；
 *   2. 起一个「假主进程」：持有选定端口的真实 node 进程（等价于桌面壳）；
 *   3. 以 ELECTRON_RUN_AS_NODE=1 启动 worker（与宿主接手时完全一致），参数
 *      <假主进程PID> <拉起脚本> <同PID> <端口> <日志> 300；
 *   4. 断言：worker 退出码 0；假主进程被杀；端口释放；dsh-auth Cookie 全被清
 *      而无关 Cookie 幸存；.bak 备份生成；拉起脚本写出了标记文件；且
 *      ELECTRON_RUN_AS_NODE 在被拉起进程的环境里确实被摘掉了（不变量 #2）。
 *
 * 场景 B（仅 Linux，AppImage 入口覆盖）：
 *   exe 传一个不存在的路径、APPIMAGE 环境变量指向真脚本 → launchTarget 必须
 *   走 APPIMAGE 分支才能拉起成功。
 *
 * Windows 上直接跳过（win 分支由桌面应用实测覆盖）。
 */
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, existsSync, readdirSync, chmodSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const WORKER = fileURLToPath(new URL('../assets/restart-app.mjs', import.meta.url))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const ok = (name, condition) => {
  if (!condition) throw new Error(`FAIL: ${name}`)
  console.log(`  ✓ ${name}`)
}

if (process.platform === 'win32') {
  console.log('skip: windows 分支由桌面应用实测覆盖，CI 只测 linux/macos')
  process.exit(0)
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

const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }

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
  ok('无关 Cookie 幸存', cookieCount('%') >= 0 && cookieCount('dsh-auth-%') === 0
    && (() => {
      const db = new DatabaseSync(dbPath)
      const n = db.prepare("select count(*) as n from cookies where host_key = 'example.com'").get().n
      db.close()
      return n === 1
    })())
  const baks = readdirSync(join(cookieRoot(), '@deepseek-ai', 'dsh-desktop', 'Network'))
    .filter((name) => name.startsWith('Cookies.bak-'))
  ok('.bak 备份已生成', baks.length === 1)
  const logText = readFileSync(log, 'utf8')
  ok('日志含清 Cookie 记录', logText.includes('cookies pruned 35 -> 0'))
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

try {
  await scenarioA()
  await scenarioB()
  console.log('ALL PASS')
} catch (error) {
  console.error(String(error))
  process.exit(1)
}
