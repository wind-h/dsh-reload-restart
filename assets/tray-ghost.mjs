/**
 * 托盘幽灵清理（win32）—— 强杀的桌面壳来不及 tray.destroy()（内部最终也是
 * Shell_NotifyIcon(NIM_DELETE)），Explorer 的通知区会残留一张死图标，要等
 * 鼠标悬停触发 Explorer 的懒清理才消失。
 *
 * 壳托盘图标的宿主窗口是 Electron 自建的 `Electron_NotifyIconHostWindow`
 * （顶层、隐藏、归属壳主进程）。图标在 Explorer 里按 (hwnd, uID) 二元组登记，
 * 而 Shell_NotifyIcon(NIM_DELETE) 不校验调用者归属——对死进程的宿主窗口
 * 发 NIM_DELETE 也能删掉登记条目（独立宿主窗口跨进程双场景实测：活窗口
 * 可删、死窗口可删、删完后重复删除返回 False 证明真删除）。
 *
 * 因此零侵入清理，不碰光标、不弹任何面板：
 *   1. 杀壳前按 pid + 类名枚举出宿主窗口（findTrayGhostHosts）；
 *   2. 杀壳后对每个宿主 hwnd 逐 uID（0..63）发 NIM_DELETE
 *      （clearTrayGhostIcons）。hwnd 属于壳自己，扫描只影响壳登记的条目，
 *      不会误删任何其他进程的托盘图标。
 *
 * UIA 悬停 / 溢出面板扫光标的旧方案已否决（自动动光标影响用户体验，
 * 且 Win11 26200 溢出图标不进 UIA 树、flyout 水合后只剩空 pane，定位不可行）。
 * 任何失败只记日志返回 false，绝不阻塞重启。POSIX 直接空操作。
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import os from 'node:os'

export function powershellPath() {
  const root = process.env.SystemRoot || process.env.windir
  if (root && existsSync(join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'))) {
    return join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  }
  return 'powershell.exe'
}

// 常量独立导出，selftest 无须真跑 PowerShell 即可断言脚本形状。
export const TRAY_HOST_CLASS = 'Electron_NotifyIconHostWindow'
export const TRAY_UID_SCAN_MAX = 64

// 全部 Win32 调用收在一个 C# 类里（PowerShell 侧只调静态方法拿字符串——
// PS 对委托/结构体字段的编组不可靠，这是实验得出的纪律）。C# 源必须纯 ASCII：
// PS 5.1 会把临时 .cs 按 ANSI 落盘再交给 csc，UTF-8 中文注释的多字节序列会把
// 换行吞掉、连带吃掉下一行签名，编译必炸（中文 locale 实测）。
// 独立导出供 selftest 做结构断言（不用真跑 PowerShell 就能静态检查）。
export const TRAY_GHOST_CS = `
using System;
using System.Runtime.InteropServices;
public static class DshTrayGhost {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct NID {
    public int cbSize; public IntPtr hWnd; public uint uID;
    public uint uFlags; public uint uCallbackMessage; public IntPtr hIcon;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string tip;
    public int state; public int stateMask;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string info;
    public uint version;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string infoTitle;
    public int infoFlags;
  }
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, [MarshalAs(UnmanagedType.LPWStr)] System.Text.StringBuilder s, int max);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("shell32.dll")] public static extern bool Shell_NotifyIcon(uint msg, ref NID d);
  const uint NIM_DELETE = 2;
  // PS 5.1 Add-Type CodeDom only accepts old C#: no lambda, no var (verified).
  static uint wantPid;
  static System.Collections.Generic.List<long> hits;
  static bool OnEnum(IntPtr h, IntPtr l) {
    uint p;
    GetWindowThreadProcessId(h, out p);
    if (p == wantPid) {
      System.Text.StringBuilder sb = new System.Text.StringBuilder(256);
      GetClassNameW(h, sb, 256);
      if (sb.ToString() == "Electron_NotifyIconHostWindow") hits.Add(h.ToInt64());
    }
    return true;
  }
  // Return comma-separated host window hwnd list of pid ("" when none).
  public static string Find(uint pid) {
    wantPid = pid;
    hits = new System.Collections.Generic.List<long>();
    EnumWindows(OnEnum, IntPtr.Zero);
    return string.Join(",", hits.ToArray());
  }
  // Sweep uID 0..63 NIM_DELETE per host hwnd; return deleted entry count.
  public static int Clear(long[] hwnds) {
    int n = 0;
    foreach (long hw in hwnds) {
      for (uint id = 0; id < 64; id++) {
        NID d = new NID();
        d.cbSize = Marshal.SizeOf(typeof(NID));
        d.hWnd = (IntPtr)hw;
        d.uID = id;
        if (Shell_NotifyIcon(NIM_DELETE, ref d)) n++;
      }
    }
    return n;
  }
}
`

// 异步跑 PowerShell（30s 超时）。worker 里要与「等响应刷回」并行启动，
// spawnSync 会卡住事件循环，没法和 sleep(delayMs) 重叠。
const runPs = (command) => new Promise((resolve) => {
  const child = spawn(powershellPath(), [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command,
  ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  let out = ''
  let done = false
  const finish = (status) => {
    if (done) return
    done = true
    clearTimeout(timer)
    resolve({ status, stdout: String(out || '') })
  }
  const timer = setTimeout(() => {
    try { child.kill() } catch {}
    finish(-1)
  }, 30000)
  child.stdout.on('data', (d) => { out += d })
  child.on('error', () => finish(-1))
  child.on('close', (code) => finish(code ?? -1))
})

const basePs = `Add-Type -TypeDefinition @'\n${TRAY_GHOST_CS}\n'@\n`

const isWin = () => os.platform() === 'win32'

/** 杀壳前调用：找壳主进程 pid 的托盘宿主窗口，返回 hwnd 数组（找不到 = []）。 */
export async function findTrayGhostHosts(pid, log = () => {}) {
  if (!isWin()) return []
  try {
    // PS 5.1 没有 uint 字面量后缀（u 是 PS 7 语法），直接传数字，PS 自动转 uint。
    const r = await runPs(`${basePs}[DshTrayGhost]::Find(${Number(pid) || 0})`)
    if (r.status !== 0) {
      log(`tray ghost: host window lookup failed (powershell exit ${r.status})`)
      return []
    }
    const out = String(r.stdout || '').trim()
    const hosts = out ? out.split(',').map((s) => Number(s)).filter((n) => Number.isFinite(n) && n > 0) : []
    log(`tray ghost: ${hosts.length} host window(s) for pid ${pid}`)
    return hosts
  } catch (err) {
    log(`tray ghost: host window lookup failed: ${err.message}`)
    return []
  }
}

/** 杀壳后调用：对宿主窗口逐 uID 发 NIM_DELETE。空数组直接空操作。 */
export async function clearTrayGhostIcons(hosts, log = () => {}) {
  if (!isWin() || !Array.isArray(hosts) || hosts.length === 0) return
  try {
    const csv = hosts.map((h) => `${Number(h)}L`).join(',')
    const r = await runPs(`${basePs}[DshTrayGhost]::Clear(@(${csv})) | Write-Output`)
    const n = Number.parseInt(String(r.stdout || '').trim(), 10)
    if (r.status !== 0 || !Number.isFinite(n)) {
      log(`tray ghost cleanup failed: powershell exit ${r.status}`)
      return
    }
    log(`tray ghost cleanup: removed ${n} icon entr${n === 1 ? 'y' : 'ies'} from ${hosts.length} host window(s)`)
  } catch (err) {
    log(`tray ghost cleanup failed: ${err.message}`)
  }
}
