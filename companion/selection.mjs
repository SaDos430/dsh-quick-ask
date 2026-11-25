/**
 * 读出当前选区文本。
 *
 * 两条路：
 *  1. **UI Automation**（首选）：常驻的 PowerShell 进程读
 *     `AutomationElement.FocusedElement` 的 `TextPattern.GetSelection()`，
 *     顺带拿到选区矩形（工具条就挂在它旁边）。
 *     之所以常驻而不是每次起一个 powershell：冷启动一次约 1.5 秒。
 *  2. **剪贴板兜底**：注入 Ctrl+C 再读剪贴板。UIA 在部分应用里读不到
 *     （WPS/Office 的画布、某些 Qt 程序），这时只能走这条路。
 *     代价是会动全局剪贴板，所以读完要还原，并且绝不碰终端窗口
 *     （终端里 Ctrl+C 是中断信号）。
 */

import { spawn } from 'node:child_process'
import { wideString } from './win32.mjs'

const RESIDENT_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
try { Add-Type -AssemblyName UIAutomationClient } catch { }
try { Add-Type -AssemblyName UIAutomationTypes } catch { }
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $out = @{ ok = $false }
  try {
    $focused = [System.Windows.Automation.AutomationElement]::FocusedElement
    if ($null -ne $focused) {
      $pattern = $null
      if ($focused.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$pattern)) {
        $ranges = @($pattern.GetSelection())
        if ($ranges.Length -ge 1) {
          $text = $ranges[0].GetText(4000)
          if (-not [string]::IsNullOrWhiteSpace($text)) {
            $out = @{ ok = $true; text = $text; pid = $focused.Current.ProcessId }
            $rects = @($ranges[0].GetBoundingRectangles())
            if ($rects.Length -ge 4) {
              $out.x = $rects[0]; $out.y = $rects[1]; $out.width = $rects[2]; $out.height = $rects[3]
            }
          }
        }
      }
    }
  } catch { $out = @{ ok = $false; reason = 'error' } }
  $out | ConvertTo-Json -Compress
}
`

/** 终端类窗口：里面 Ctrl+C 是中断信号，绝不能注入。 */
const TERMINAL_CLASSES = new Set([
  'ConsoleWindowClass',
  'CASCADIA_HOSTING_WINDOW_CLASS',
  'CASCADIA_CASCADIA_HOSTING_WINDOW_CLASS',
  'mintty',
  'PuTTY',
  'ConEmu',
  'Windows.UI.Core.CoreWindow',
])

/** 一次读选的等待上限（毫秒）。UIA 打到卡住的应用上会挂住。 */
const READ_TIMEOUT_MS = 1200

export function createSelectionReader(api) {
  let child = null
  let pending = null
  let restarting = false

  function startResident() {
    if (child !== null) return
    const encoded = Buffer.from(RESIDENT_SCRIPT, 'utf16le').toString('base64')
    const proc = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', encoded],
      { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true },
    )
    child = proc
    let buffer = ''
    proc.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (line === '') continue
        const resolve = pending
        pending = null
        if (resolve === null) continue
        try {
          resolve(JSON.parse(line))
        } catch {
          resolve({ ok: false, reason: 'bad-json' })
        }
      }
    })
    proc.on('exit', () => {
      child = null
      const resolve = pending
      pending = null
      if (resolve !== null) resolve({ ok: false, reason: 'reader-exited' })
    })
    proc.on('error', () => {
      child = null
    })
  }

  function stopResident() {
    if (child === null) return
    try {
      child.stdin?.end()
    } catch {
      /* ignore */
    }
    try {
      child.kill()
    } catch {
      /* ignore */
    }
    child = null
    pending = null
  }

  /** 读一次 UI Automation 的选区。 */
  function readViaUia() {
    startResident()
    if (child === null) return Promise.resolve(undefined)
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        // UIA 打到卡住的应用上会永远不返回：只能把读进程换掉。
        pending = null
        stopResident()
        resolve(undefined)
      }, READ_TIMEOUT_MS)
      pending = (answer) => {
        clearTimeout(timer)
        if (answer?.ok !== true) {
          resolve(undefined)
          return
        }
        resolve({
          text: String(answer.text ?? ''),
          ...typeof answer.x === 'number' ? { x: answer.x, y: answer.y } : {},
          ...typeof answer.width === 'number' ? { width: answer.width, height: answer.height } : {},
          ...typeof answer.pid === 'number' ? { pid: answer.pid } : {},
        })
      }
      try {
        child.stdin?.write('read\n')
      } catch {
        clearTimeout(timer)
        pending = null
        stopResident()
        resolve(undefined)
      }
    })
  }

  /** 读剪贴板里的文本（不注入按键）。 */
  function readClipboardText() {
    try {
      if (api.OpenClipboard(null) === false) return undefined
      try {
        const handle = api.GetClipboardData(api.CF_UNICODETEXT)
        if (handle === null || handle === undefined) return undefined
        const locked = api.GlobalLock(handle)
        if (locked === null || locked === undefined) return undefined
        try {
          const size = Math.max(0, Number(api.GlobalSize(handle)) - 2)
          const buffer = Buffer.alloc(size + 2)
          Buffer.from(buffer.buffer).write(locked, 0, 'utf16le')
          return buffer.toString('utf16le', 0, size)
        } finally {
          api.GlobalUnlock(handle)
        }
      } finally {
        api.CloseClipboard()
      }
    } catch {
      return undefined
    }
  }

  /** 往剪贴板写文本（用于还原用户原来的剪贴板）。 */
  function writeClipboardText(text) {
    try {
      if (api.OpenClipboard(null) === false) return
      try {
        api.EmptyClipboard()
        const payload = wideString(text)
        const handle = api.GlobalAlloc(api.GMEM_MOVEABLE, payload.length)
        if (handle === null || handle === undefined) return
        const locked = api.GlobalLock(handle)
        if (locked === null || locked === undefined) return
        try {
          Buffer.from(locked.buffer ?? locked, locked.byteOffset ?? 0, payload.length).set(payload)
        } finally {
          api.GlobalUnlock(handle)
        }
        api.SetClipboardData(api.CF_UNICODETEXT, handle)
      } finally {
        api.CloseClipboard()
      }
    } catch {
      /* ignore */
    }
  }

  /** 注入 Ctrl+C。带扫描码，否则 Chromium/WebView2 一类不认合成按键。 */
  function sendCopyShortcut() {
    const ctrlScan = Number(api.MapVirtualKeyW(api.VK_CONTROL, 0))
    const cScan = Number(api.MapVirtualKeyW(api.VK_C, 0))
    api.keybd_event(api.VK_CONTROL, ctrlScan, api.KEYEVENTF_SCANCODE, 0)
    api.keybd_event(api.VK_C, cScan, api.KEYEVENTF_SCANCODE, 0)
    api.keybd_event(api.VK_C, cScan, api.KEYEVENTF_SCANCODE | api.KEYEVENTF_KEYUP, 0)
    api.keybd_event(api.VK_CONTROL, ctrlScan, api.KEYEVENTF_SCANCODE | api.KEYEVENTF_KEYUP, 0)
  }

  /** 兜底：注入 Ctrl+C，再读剪贴板。 */
  async function readViaClipboard() {
    const foreground = api.GetForegroundWindow()
    const className = readClassName(api, foreground)
    if (TERMINAL_CLASSES.has(className)) return undefined

    const previous = readClipboardText()
    const sequenceBefore = Number(api.GetClipboardSequenceNumber())
    sendCopyShortcut()

    const deadline = Date.now() + 900
    while (Date.now() < deadline) {
      await sleep(40)
      const sequence = Number(api.GetClipboardSequenceNumber())
      if (sequence === sequenceBefore) continue
      const text = readClipboardText()
      if (typeof text === 'string' && text.trim() !== '') {
        // 用户自己写的东西优先保留，别把别人的剪贴板冲掉。
        if (previous !== undefined && readClipboardText() === previous) {
          // 剪贴板没被我们改成功（可能被别的程序抢了），也不还原。
        }
        return { text }
      }
    }
    if (previous !== undefined) writeClipboardText(previous)
    return undefined
  }

  return {
    /** 读当前选区；UIA 失败再试剪贴板。 */
    async read() {
      const viaUia = await readViaUia()
      if (viaUia !== undefined && viaUia.text.trim() !== '') return viaUia
      const viaClipboard = await readViaClipboard()
      if (viaClipboard !== undefined && viaClipboard.text.trim() !== '') return viaClipboard
      return undefined
    },
    dispose() {
      stopResident()
    },
  }
}

/** 读窗口类名。 */
function readClassName(api, hwnd) {
  try {
    const buffer = Buffer.alloc(512)
    const length = api.GetClassNameW(hwnd, buffer, 256)
    if (length <= 0) return ''
    return buffer.toString('utf16le', 0, length * 2)
  } catch {
    return ''
  }
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}
