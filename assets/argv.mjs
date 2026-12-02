/**
 * 主进程原始命令行解析 —— 供 restart-app.mjs 在杀进程前查询原始启动参数，
 * 并被 test/worker-selftest.mjs 直接 import 做断言（单一实现，测试不复制逻辑）。
 *
 * 重启保留原命令行的意义：用户可能带自定义参数启动桌面版（快捷方式参数、
 * 调试开关等），重启不得悄悄丢掉。查询必须在主进程还活着的时候做；失败一律
 * 返回 args=null，worker 退回「裸 exe 拉起」的历史行为，绝不因查询失败阻塞重启。
 *
 * 平台差异：
 *   linux  — /proc/<pid>/cmdline 直接给精确 argv 数组（NUL 分隔），零解析；
 *   darwin — ps -o command= 只能给按空格拼接的命令行，用 CommandLineToArgvW
 *            规则反解（尽力而为；含空格的参数在 darwin 上无法无损还原）；
 *   win32  — WMI Win32_Process 给进程创建时的完整命令行 + ExecutablePath。
 *            用后者校验目标确实是待重启的 exe（防 PID 复用误关联），
 *            PowerShell 输出强制 UTF-8，避免非 ASCII 路径被 OEM 代码页打碎。
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** 上限保护：异常超长的命令行（>32KB）直接放弃保留。 */
const MAX_CMDLINE = 32768

/**
 * 按 Microsoft C 运行时（CommandLineToArgvW）规则把命令行拆回 argv：
 * - 引号在偶数个反斜杠后切换引用态；奇数个反斜杠 + 引号 = n/2 个反斜杠 + 字面引号；
 * - 引号外的空格/制表符结束当前参数。
 */
export function splitArgv(line) {
  const argv = []
  let cur = ''
  let inQuotes = false
  let slashes = 0
  if (line.trim() === '') return []   // 空串/纯空白：argv 为空
  for (const ch of line) {
    if (ch === '\\') {
      slashes += 1
      continue
    }
    if (ch === '"') {
      cur += '\\'.repeat(Math.floor(slashes / 2))
      if (slashes % 2 === 1) cur += '"'   // \" → 字面引号，不改变引用态
      else inQuotes = !inQuotes
      slashes = 0
      continue
    }
    cur += '\\'.repeat(slashes)
    slashes = 0
    if (!inQuotes && (ch === ' ' || ch === '\t')) {
      argv.push(cur)
      cur = ''
      continue
    }
    cur += ch
  }
  cur += '\\'.repeat(slashes)
  argv.push(cur)
  if (argv.length > 1 && argv[argv.length - 1] === '') argv.pop()
  return argv
}

/**
 * 候选 exe（argv[0] 或 WMI 的 ExecutablePath）是否就是目标 exe。
 * win 不分大小写、正反斜杠等价；POSIX 精确比对，darwin 退回文件名比对
 * （ps 输出与 execPath 可能差符号链接/大小写形态）。
 */
export function sameExe(candidate, exePath) {
  if (typeof candidate !== 'string' || typeof exePath !== 'string' || candidate === '' || exePath === '') return false
  if (process.platform === 'win32') {
    const norm = (p) => p.replace(/\//g, '\\').toLowerCase()
    return norm(candidate) === norm(exePath)
  }
  if (candidate === exePath) return true
  if (process.platform === 'darwin') {
    const base = (p) => p.split('/').pop()
    return base(candidate) === base(exePath)
  }
  return false
}

/**
 * 「进程还在，但跑的已不是目标 exe」是否属于必须中止重启的强失配证据。
 * 只有 win32 的 ExecutablePath 失配算数：那是 OS 记录的进程实际映像路径，
 * 失配几乎必然是 PID 复用（原主进程已死、pid 被无关进程占走），杀下去会
 * 误杀无辜进程。POSIX 的 argv[0] 只是启动方传入的字符串——脚本/wrapper
 * 合法改写 argv[0] 很常见（假主进程测试就是这么构造的）——失配只作软失败
 * （退回裸 exe 拉起），绝不据此中止重启。
 */
export function isFatalExeMismatch(why) {
  return why === 'ExecutablePath mismatch'
}

/**
 * 查询 pid 的原始启动参数。返回：
 *   { args: string[], how: string }  查到（args 可能为 []，表示原本就无参数）
 *   { args: null,  why: string }     查不到（含平台不支持），worker 退回裸 exe 拉起；
 *                                    why 命中 isFatalExeMismatch 时除外（中止重启）
 */
export function resolveOriginalArgs(pid, exePath) {
  if (!Number.isInteger(pid) || pid <= 0) return { args: null, why: 'bad pid' }
  if (typeof exePath !== 'string' || exePath === '') return { args: null, why: 'no exe path' }
  try {
    if (process.platform === 'linux') {
      const raw = readFileSync(`/proc/${pid}/cmdline`, 'utf8')
      const argv = raw.split('\0').filter((part) => part !== '')
      if (argv.length >= 1 && sameExe(argv[0], exePath)) return { args: argv.slice(1), how: '/proc/<pid>/cmdline' }
      return { args: null, why: argv.length >= 1 ? 'argv[0] mismatch' : 'empty /proc cmdline' }
    }
    if (process.platform === 'darwin') {
      const r = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 3000 })
      const line = String(r.stdout || '').trim()
      if (r.status !== 0 || line === '') return { args: null, why: 'ps query failed' }
      const argv = splitArgv(line)
      if (argv.length >= 1 && sameExe(argv[0], exePath)) return { args: argv.slice(1), how: 'ps command' }
      return { args: null, why: 'argv[0] mismatch' }
    }
    if (process.platform === 'win32') {
      const root = process.env.SystemRoot || process.env.windir
      const ps = root && existsSync(join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'))
        ? join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
        : 'powershell.exe'
      const cmd = '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;'
        + ` (Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'`
        + ' | Select-Object -Property CommandLine,ExecutablePath | ConvertTo-Json -Compress)'
      const r = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-Command', cmd], {
        encoding: 'utf8', timeout: 5000, windowsHide: true,
      })
      const text = String(r.stdout || '').trim()
      if (r.status !== 0 || text === '') return { args: null, why: `WMI query failed (${r.status})` }
      const info = JSON.parse(text)
      const line = typeof info?.CommandLine === 'string' ? info.CommandLine : ''
      const exeFromOs = typeof info?.ExecutablePath === 'string' ? info.ExecutablePath : ''
      if (line === '' || line.length > MAX_CMDLINE) return { args: null, why: 'empty or oversized CommandLine' }
      const argv = splitArgv(line)
      if (argv.length >= 1 && (sameExe(exeFromOs, exePath) || sameExe(argv[0], exePath))) {
        return { args: argv.slice(1), how: 'Win32_Process' }
      }
      // ExecutablePath 拿不到（受保护进程/权限不足）≠ 失配证据：只有「拿到了
      // 且确实不同」才算 PID 复用的强证据，否则软失败退回裸 exe 拉起。
      if (exeFromOs === '') return { args: null, why: 'ExecutablePath unavailable' }
      return { args: null, why: 'ExecutablePath mismatch' }
    }
  } catch (error) {
    return { args: null, why: error.message }
  }
  return { args: null, why: `unsupported platform ${process.platform}` }
}
