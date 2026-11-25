/**
 * dsh-quick-ask 伴生进程。
 *
 * 职责：
 *  - 连上宿主（127.0.0.1 的 TCP + 一次性令牌），收发 NDJSON；
 *  - 监听全局划词手势，读出选区文本，弹出一条只有「发给 Agent」的工具条；
 *  - 点按钮后弹出一个回答窗口，把宿主推来的流式答案画出来。
 *
 * 它是一个**独立进程**：低级窗口操作和 FFI 崩了不会拖垮 DSH 宿主。
 */

import net from 'node:net'
import { createApi, declareDpiAwareness, readWorkArea } from './win32.mjs'
import { createWindowKit, runLoop } from './window.mjs'
import { createGestureDetector } from './gesture.mjs'
import { createSelectionReader } from './selection.mjs'
import { createFontCache, drawPanel, drawToolbar, layoutPanel, layoutToolbar } from './paint.mjs'
import { sleep } from './util.mjs'

const TOOLBAR_TIMEOUT_MS = 12_000

const api = createApi()
const dpiAware = declareDpiAwareness(api)

const kit = createWindowKit(api)
const fonts = createFontCache(api)
const reader = createSelectionReader(api)

/** 当前划词状态。 */
let selection = null
let toolbarHover = false
let toolbarVisible = false
let toolbarShownAt = 0

/** 回答窗口的状态。 */
const panel = {
  visible: false,
  answer: '',
  selection: '',
  sessionId: '',
  requestId: '',
  status: '',
  error: false,
  scroll: 0,
  input: '',
  inputFocused: false,
  expanded: false,
}

let socket = null
let socketReady = false

/* ------------------------------------------------------------------ */
/* 与宿主通信                                                          */
/* ------------------------------------------------------------------ */

function log(message) {
  console.log(`[quick-ask] ${message}`)
}

function send(payload) {
  if (socket === null || socket.destroyed) return
  try {
    socket.write(`${JSON.stringify(payload)}\n`)
  } catch (error) {
    log(`send failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function connect() {
  const address = process.env.DSH_QA_SOCKET ?? ''
  const token = process.env.DSH_QA_TOKEN ?? ''
  const [host, port] = address.split(':')
  if (!host || !port) {
    log('missing DSH_QA_SOCKET / DSH_QA_TOKEN')
    return
  }
  const client = net.createConnection({ host, port }, () => {
    log(`connected to ${address}`)
    socket.write(`${JSON.stringify({ type: 'hello', token })}\n`)
  })
  client.setNoDelay(true)
  let buffer = ''
  client.on('data', (chunk) => {
    buffer += chunk.toString('utf8')
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      if (line.trim() === '') continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      handleHostMessage(message)
    }
  })
  client.on('error', (error) => {
    log(`socket error: ${error instanceof Error ? error.message : String(error)}`)
  })
  client.on('close', () => {
    socket = null
    socketReady = false
    log('socket closed')
  })
  socket = client
}

function handleHostMessage(message) {
  switch (message?.type) {
    case 'ready':
      socketReady = true
      log('host ready')
      break
    case 'answer-start': {
      // 追问复用同一条会话：答案追加在后面，不清空。
      const sameSession = message.sessionId === panel.sessionId && panel.answer !== ''
      if (!sameSession) {
        panel.answer = ''
        panel.scroll = 0
      }
      panel.sessionId = message.sessionId ?? ''
      panel.requestId = message.requestId ?? ''
      panel.status = '正在思考…'
      panel.error = false
      panel.visible = true
      showPanel()
      break
    }
    case 'delta':
      panel.answer += message.text ?? ''
      panel.status = '正在思考…'
      answerWindow?.repaint()
      break
    case 'done':
      panel.status = ''
      panel.answer += ''
      answerWindow?.repaint()
      break
    case 'error':
      panel.error = true
      panel.status = message.message ?? '出错了'
      answerWindow?.repaint()
      break
    default:
      break
  }
}

/* ------------------------------------------------------------------ */
/* 工具条                                                              */
/* ------------------------------------------------------------------ */

const toolbar = kit.create({
  className: 'DshQuickAskToolbar',
  width: 120,
  height: 40,
  onPaint({ hdc, width, height }) {
    drawToolbar(api, hdc, { width, height, scale: toolbarScale(), fonts, hovering: toolbarHover })
  },
  onHitTest() {
    return api.HTCLIENT
  },
  onDown(point) {
    log(`toolbar down at (${point.x},${point.y})`)
  },
  onClick(point) {
    // 整个工具条只有一个动作：点哪儿都算「发给 Agent」。
    // 不做按钮矩形判定——边缘点偏一格就变成"点了没反应"，不值得。
    log(`toolbar up at (${point.x},${point.y})`)
    onSendToAgent()
  },
})

function toolbarScale() {
  try {
    const dpi = Number(api.GetDpiForWindow(toolbar.hwnd))
    return dpi > 0 ? dpi / 96 : 1
  } catch {
    return 1
  }
}

function showToolbar(text, rect, anchor) {
  selection = { text, rect: rect ?? anchor }
  const scale = toolbarScale()
  const layout = layoutToolbar(scale)
  const width = Math.round(layout.button.right + layout.padding)
  const height = layout.height
  const position = toolbarPosition(rect, anchor, width, height, scale)
  toolbar.show(position.x, position.y, width, height)
  toolbarVisible = true
  toolbarShownAt = Date.now()
  log(`toolbar shown at (${position.x},${position.y}) size ${width}x${height} rect=${JSON.stringify(rect ?? null)} anchor=${JSON.stringify(anchor ?? null)}`)
}

/** 工具条落点：贴着选区右下角；选区矩形缺失时退回到鼠标松开的位置。 */
function toolbarPosition(rect, anchor, width, height, scale) {
  const gap = Math.round(8 * scale)
  const hasRect = rect !== undefined && rect !== null && typeof rect.width === 'number' && rect.width > 0
  const baseX = hasRect ? rect.x + rect.width : (anchor?.x ?? 0)
  const baseY = hasRect ? rect.y + rect.height : (anchor?.y ?? 0)
  let x = baseX + gap
  let y = baseY + gap

  const work = readWorkArea(api, baseX, baseY)
  if (work !== undefined) {
    if (x + width > work.right - 4) x = Math.max(work.left + 4, baseX - width - gap)
    if (y + height > work.bottom - 4) y = Math.max(work.top + 4, baseY - height - gap)
    if (x < work.left + 4) x = work.left + 4
    if (y < work.top + 4) y = work.top + 4
  }
  return { x: Math.round(x), y: Math.round(y) }
}

function hideToolbar() {
  if (!toolbarVisible) return
  toolbarVisible = false
  toolbar.hide()
}
/* ------------------------------------------------------------------ */
/* 回答窗口                                                            */
/* ------------------------------------------------------------------ */

const answerWindow = kit.create({
  className: 'DshQuickAskPanel',
  width: 460,
  height: 340,
  // 回答窗口要能接收键盘输入（追问框），所以不设 WS_EX_NOACTIVATE。
  activatable: true,
  onPaint({ hdc, width, height }) {
    drawPanel(api, hdc, { width, height, scale: panelScale(), fonts, state: panel })
  },
  onHitTest(point) {
    // 头部当作标题栏，交给系统处理拖动。
    const layout = layoutPanel(panelScale())
    if (point.y < layout.header) return api.HTCAPTION
    return api.HTCLIENT
  },
  onClick(point) {
    const layout = layoutPanel(panelScale())
    const width = answerWindow.width
    const height = answerWindow.height

    if (point.y < layout.header) {
      if (point.x >= width - layout.closeButton.right) {
        closePanel()
      }
      return
    }

    const footerTop = height - layout.footer
    const inputRect = {
      left: layout.pad,
      top: footerTop + Math.round(8 * panelScale()),
      right: width - layout.pad - Math.round(150 * panelScale()),
      bottom: height - Math.round(8 * panelScale()),
    }
    if (point.y >= inputRect.top && point.y <= inputRect.bottom && point.x <= inputRect.right) {
      panel.inputFocused = true
      // 只有要打字时才抢焦点。
      try {
        api.SetForegroundWindow(answerWindow.hwnd)
      } catch {
        /* ignore */
      }
      answerWindow.repaint()
      return
    }
    panel.inputFocused = false

    // 底部三个按钮：复制 / 放大 / 关闭
    const buttons = ['复制', '放大', '关闭']
    const buttonWidth = Math.round(46 * panelScale())
    let x = width - layout.pad
    for (let i = buttons.length - 1; i >= 0; i--) {
      x -= buttonWidth
      if (point.x >= x && point.x <= x + buttonWidth && point.y >= footerTop + Math.round(8 * panelScale())) {
        if (buttons[i] === '复制') copyAnswer()
        else if (buttons[i] === '放大') toggleExpand()
        else closePanel()
        return
      }
    }
  },
  onWheel(delta) {
    const layout = layoutPanel(panelScale())
    const answerHeight = answerWindow.height - layout.header - layout.selectionHeight - layout.gap * 2 - layout.footer
    panel.scroll = Math.max(0, panel.scroll - Math.sign(delta) * 48)
    void answerHeight
    answerWindow.repaint()
  },
  onKey(key) {
    if (!panel.inputFocused) return
    if (key === 0x08) {
      panel.input = panel.input.slice(0, -1)
    } else if (key === 0x0d) {
      submitFollowup()
      return
    } else if (key === 0x1b) {
      panel.inputFocused = false
    } else if (key >= 0x20 && key !== 0x7f) {
      panel.input += String.fromCharCode(key)
    }
    answerWindow.repaint()
  },
})

function panelScale() {
  try {
    const dpi = Number(api.GetDpiForWindow(answerWindow.hwnd))
    return dpi > 0 ? dpi / 96 : 1
  } catch {
    return 1
  }
}

function showPanel() {
  const scale = panelScale()
  const width = Math.round((panel.expanded ? 720 : 460) * scale)
  const height = Math.round((panel.expanded ? 560 : 340) * scale)
  const { x, y } = panelPosition(width, height)
  answerWindow.show(x, y, width, height)
  // 故意**不**抢焦点：用户可能正在别处打字。只有点进追问框时才要焦点。
}

/** 窗口落点：优先贴着选区，屏幕放不下就退回右下角。 */
function panelPosition(width, height) {
  const anchor = selection?.rect
  const work = readWorkArea(api, anchor?.x ?? 40, anchor?.y ?? 40)
  const fallbackX = (work?.right ?? 1920) - width - 24
  const fallbackY = (work?.bottom ?? 1080) - height - 24
  if (anchor === undefined || anchor.x === 0) {
    return { x: fallbackX, y: fallbackY }
  }
  let x = anchor.x
  let y = anchor.y + (anchor.height ?? 0) + 12
  if (work !== undefined) {
    if (x + width > work.right - 8) x = work.right - width - 8
    if (y + height > work.bottom - 8) y = anchor.y - height - 12
    if (y < work.top + 8) y = work.top + 8
    if (x < work.left + 8) x = work.left + 8
  }
  return { x, y }
}

function closePanel() {
  panel.visible = false
  answerWindow.hide()
}

function toggleExpand() {
  panel.expanded = !panel.expanded
  const scale = panelScale()
  answerWindow.resize(
    Math.round((panel.expanded ? 720 : 460) * scale),
    Math.round((panel.expanded ? 560 : 340) * scale),
  )
}

function copyAnswer() {
  try {
    if (api.OpenClipboard(null) === false) return
    try {
      api.EmptyClipboard()
      const payload = Buffer.from(`${panel.answer}\0`, 'utf16le')
      const handle = api.GlobalAlloc(api.GMEM_MOVEABLE, payload.length)
      const locked = api.GlobalLock(handle)
      if (locked !== null && locked !== undefined) {
        Buffer.from(locked.buffer ?? locked, locked.byteOffset ?? 0, payload.length).set(payload)
        api.GlobalUnlock(handle)
      }
      api.SetClipboardData(api.CF_UNICODETEXT, handle)
    } finally {
      api.CloseClipboard()
    }
    panel.status = '已复制'
    answerWindow.repaint()
  } catch {
    panel.status = '复制失败'
    answerWindow.repaint()
  }
}

/* ------------------------------------------------------------------ */
/* 划词 → 发送                                                        */
/* ------------------------------------------------------------------ */

let reading = false

async function onSelectionGesture(point) {
  if (reading) return
  reading = true
  try {
    const found = await reader.read()
    if (found === undefined) {
      log('selection gesture detected but no text could be read')
      return
    }
    const rect =
      typeof found.width === 'number' && found.width > 0
        ? { x: found.x, y: found.y, width: found.width, height: found.height }
        : undefined
    showToolbar(found.text, rect, point)
  } catch (error) {
    log(`read failed: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    reading = false
  }
}

function onSendToAgent() {
  if (selection === null) return
  const text = selection.text
  hideToolbar()
  panel.selection = text.length > 400 ? `${text.slice(0, 400)}…` : text
  panel.answer = ''
  panel.status = '正在思考…'
  panel.error = false
  panel.scroll = 0
  panel.visible = true
  showPanel()
  send({ type: 'ask', requestId: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, text })
}

function submitFollowup() {
  const question = panel.input.trim()
  if (question === '') return
  panel.input = ''
  send({
    type: 'ask',
    requestId: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    text: selection?.text ?? '',
    question,
    sessionId: panel.sessionId,
  })
  answerWindow.repaint()
}

const gesture = createGestureDetector(api, (point) => {
  void onSelectionGesture(point)
})

/* ------------------------------------------------------------------ */
/* 主循环                                                              */
/* ------------------------------------------------------------------ */

connect()

// 启动诊断：坐标系对不对全看这几个数（物理像素 vs DPI 虚拟化）。
{
  const cursor = [0, 0]
  api.GetCursorPos(cursor)
  const work = readWorkArea(api, Math.max(0, cursor[0]), Math.max(0, cursor[1]))
  log(
    `diagnostics: dpiAware=${dpiAware} cursor=${JSON.stringify(cursor)} work=${JSON.stringify(work ?? null)} ` +
      `screen=${JSON.stringify({ x: api.GetSystemMetrics(0), y: api.GetSystemMetrics(1) })}`,
  )
}

/**
 * 自测钩子：设置 DSH_QA_SELFTEST=1 后，3 秒自动弹工具条、再过 1.5 秒自动发送。
 * 用来在没有真实划词的情况下验证界面。
 */
if (process.env.DSH_QA_SELFTEST !== undefined) {
  setTimeout(() => {
    showToolbar('角动量守恒 angular momentum conservation', { x: 300, y: 260, width: 260, height: 20 })
  }, 3000)
  setTimeout(() => {
    onSendToAgent()
  }, 4500)
}

let lastTick = Date.now()
await runLoop(kit, async () => {
  const now = Date.now()
  if (!panel.visible) gesture.tick()
  if (toolbarVisible && now - toolbarShownAt > TOOLBAR_TIMEOUT_MS) hideToolbar()
  lastTick = now
}, 12)

void lastTick
