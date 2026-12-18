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
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createApi, declareDpiAwareness, readWorkArea } from './win32.mjs'
import { createWindowKit, runLoop } from './window.mjs'
import { createGestureDetector } from './gesture.mjs'
import { createSelectionReader, readClassName, readClipboardText } from './selection.mjs'
import { createScreenshotKit } from './screenshot.mjs'
import { createImageStore, loadImageBytes } from './image.mjs'
import { collectMathItems, renderMathBatch } from './mathtex.mjs'
import { createFontCache, drawPanel, drawToolbar, layoutPanel, layoutToolbar, panelHitTest, panelIsClickable, setGdiplus, toolbarHitTest } from './paint.mjs'

import { createGdiplus } from './gdiplus.mjs'
import { sleep } from './util.mjs'

const TOOLBAR_TIMEOUT_MS = 12_000

/** 插件版本号（由宿主通过 DSH_QA_VERSION 传进来），只用于日志标记。 */
const VERSION = process.env.DSH_QA_VERSION ?? 'unknown'

const api = createApi()
const dpiAware = declareDpiAwareness(api)
/** GDI+ 只用来画抗锯齿圆角；失败也不影响可用性（会退回 GDI 硬边）。 */
let gdiplus = null
try {
  gdiplus = createGdiplus(api)
  setGdiplus(gdiplus)
} catch (error) {
  console.error(`[quick-ask] GDI+ unavailable, rounded corners will be aliased: ${error instanceof Error ? error.message : String(error)}`)
}

const kit = createWindowKit(api)
const fonts = createFontCache(api)
/** 图片仓库：截图预览 + 回答里的 Markdown 图片。 */
const images = createImageStore(api)
const reader = createSelectionReader(api)
/** 截图：抓屏 → 冻结 → 拖选区 → 裁成 PNG。 */
const screenshot = createScreenshotKit(api, kit, { log, fonts })

/** 当前划词状态。 */
let selection = null
/** 鼠标悬在工具条的哪一半：null / 'primary'（发给 Agent）/ 'secondary'（追问）。 */
let toolbarHover = null
let toolbarVisible = false
let toolbarShownAt = 0
/** 工具条的屏幕矩形，用来判断点击是不是落在外面。 */
let toolbarRect = null
/** 工具条出现时的前台窗口，切走就收起。 */
let toolbarForeground = ''

/** 手型光标（IDC_HAND），可点区域用。 */
let handCursor
try {
  handCursor = api.LoadCursorW(null, 32649)
} catch {
  handCursor = undefined
}

/**
 * 文本光标（IDC_IBEAM），追问输入框用。
 *
 * 输入框是一块自己画的矩形，不是真的 EDIT 控件，所以系统不知道
 * 「这里可以打字」——光标得自己换。悬停进去换成 I 型，
 * 点了之后保持 I 型（输入框获得焦点）。
 */
let ibeamCursor
try {
  ibeamCursor = api.LoadCursorW(null, 32513 /* IDC_IBEAM */)
} catch {
  ibeamCursor = undefined
}

/** 缩放光标（按边/角）。 */
const resizeCursors = {}
function resizeCursor(edge) {
  if (resizeCursors[edge] !== undefined) return resizeCursors[edge]
  const id =
    edge === 'left' || edge === 'right'
      ? 32644 // IDC_SIZEWE
      : edge === 'top' || edge === 'bottom'
        ? 32645 // IDC_SIZENS
        : edge === 'top-left' || edge === 'bottom-right'
          ? 32642 // IDC_SIZENWSE
          : 32643 // IDC_SIZENESW
  try {
    resizeCursors[edge] = api.LoadCursorW(null, id)
  } catch {
    resizeCursors[edge] = undefined
  }
  return resizeCursors[edge]
}

/** 判断某个客户区坐标落在哪条边/哪个角上（用于缩放）；不在边缘返回 null。 */
function resizeEdgeAt(point) {
  const scale = panelScale()
  // 抓取区给宽一点：8px 缩放下约 10px，贴着边就能抓到。
  const band = Math.max(6, Math.round(8 * scale))
  const w = answerWindow.width
  const h = answerWindow.height
  const left = point.x <= band
  const right = point.x >= w - band
  const top = point.y <= band
  const bottom = point.y >= h - band
  if (top && left) return 'top-left'
  if (top && right) return 'top-right'
  if (bottom && left) return 'bottom-left'
  if (bottom && right) return 'bottom-right'
  if (left) return 'left'
  if (right) return 'right'
  if (top) return 'top'
  if (bottom) return 'bottom'
  return null
}

/** 按当前鼠标位置套用一次缩放。 */
function applyResize(point) {
  const r = panel.resize
  if (r === null) return
  const scale = panelScale()
  const minW = Math.round(380 * scale)
  const minH = Math.round(240 * scale)
  const dx = point.x - r.startX
  const dy = point.y - r.startY

  let x = r.originX
  let y = r.originY
  let width = r.width
  let height = r.height

  if (r.edge.includes('left')) {
    width = Math.max(minW, r.width - dx)
    x = r.originX + (r.width - width)
  }
  if (r.edge.includes('right')) width = Math.max(minW, r.width + dx)
  if (r.edge.includes('top')) {
    height = Math.max(minH, r.height - dy)
    y = r.originY + (r.height - height)
  }
  if (r.edge.includes('bottom')) height = Math.max(minH, r.height + dy)

  if (width === answerWindow.width && height === answerWindow.height && x === answerWindow.x && y === answerWindow.y) {
    return
  }
  panel.userSized = true
  log(`resize -> ${x},${y} ${width}x${height} (edge=${r.edge})`)
  answerWindow.show(x, y, width, height, Math.round(10 * scale))
}

/** 回答窗口的状态。 */
const panel = {
  visible: false,
  /**
   * 对话回合列表。每一项是 `{ kind, text }`：
   *   - `kind: 'answer'`  → 一次回答（首问的回答、追问的回答）
   *   - `kind: 'question'` → 一次追问（用户自己打的那句话）
   *
   * 为什么不用一个扁平字符串：追问的回答直接拼在后面的话，
   * 面板上根本分不清「一开始的回答」和「追问的回答」，
   * 对话历史里也是一团。这里保留成列表，每一项单独渲染成一个对话框。
   */
  turns: [],
  selection: '',
  sessionId: '',
  requestId: '',
  status: '',
  error: false,
  scroll: 0,
  input: '',
  inputFocused: false,
  /** 插入点（字符下标）与选区锚点（-1 = 没有选区）。 */
  caret: 0,
  selAnchor: -1,
  /** 输入框内部的纵向滚动（第几行起显示），由绘制时按光标位置自动修正。 */
  inputScroll: 0,
  /** 上一次绘制留下的输入框排版（行、行高、每字符宽度），点击定位要用。 */
  inputLayout: null,
  /** 鼠标在输入框里按下并拖动选择中。 */
  inputDragging: false,
  expanded: false,
  /** 当前悬停的可点区域 id（null = 不在任何可点区域上）。 */
  hover: null,
  /** 上一次绘制算出的滚动几何（滚动条命中与拖动共用）。 */
  flow: undefined,
  /** 拖动滚动条时，按下点相对 thumb 顶部的偏移；null = 没在拖。 */
  dragThumb: null,
  /** 正在拖边缘缩放时的起始状态；null = 没在拖。 */
  resize: null,
  /** 用户是否手动拖边调整过大小。 */
  userSized: false,
  /** 这次查询是否要被保留（不随面板关闭而删除）。 */
  keep: false,
  /**
   * 面板是不是被收在任务栏里（最小化）。
   *
   * 最小化**不**释放会话、也不清内容：用户从任务栏点回来，
   * 要能看到上一次的提问和回答。
   */
  minimized: false,
  /**
   * 等待宿主的 answer-start 时先记下的提问回合。
   *
   * 新会话的 answer-start 会把 turns 整个清空（同一会话追问才追加），
   * 截图提问就是在 answer-start 之前先塞了「我的截图」回合，
   * 不记在这里就会被清掉。answer-start 时补回 turns。
   */
  pendingTurn: undefined,
}

/**
 * 待删除的会话 id。
 *
 * 用户希望「保留前一次对话的内容直到进行新的划词询问，
 * 再将旧的、未保存的会话删除」。所以关闭面板时**不**马上删，
 * 只是记在这里，等下一次划词询问时统一清理。
 */
const pendingDelete = []

/** 当前正在流入正文的那个回答回合（没有则为 undefined）。 */
function currentAnswerTurn() {
  for (let i = panel.turns.length - 1; i >= 0; i--) {
    if (panel.turns[i].kind === 'answer') return panel.turns[i]
  }
  return undefined
}

/** 面板里所有回答回合拼起来的纯文本（复制按钮用）。 */
function answerPlainText() {
  return panel.turns
    .filter((turn) => turn.kind === 'answer')
    .map((turn) => turn.text)
    .join('\n\n')
}

/**
 * 回答文本里的 Markdown 图片（`![alt](src)`）地址。
 * 每个地址只请求一次，成功解码后重绘面板。
 */
const requestedImages = new Set()

/** 扫描一个回合里的 Markdown 图片并异步加载。 */
function requestTurnImages(turn) {
  if (turn === undefined || turn === null || typeof turn.text !== 'string') return
  const pattern = /!\[[^\]]*\]\(([^)\n]+?)\)/g
  let match
  while ((match = pattern.exec(turn.text)) !== null) {
    const src = match[1].replace(/\s+["'][^"']*["']\s*$/, '').trim()
    if (src === '' || requestedImages.has(src) || images.has(src)) continue
    requestedImages.add(src)
    void loadMarkdownImage(src)
  }
}

async function loadMarkdownImage(src) {
  try {
    const bytes = await loadImageBytes(src)
    images.set(src, bytes)
    log(`image loaded ${src.slice(0, 80)}`)
    answerWindow?.repaint()
  } catch (error) {
    log(`image load failed (${src.slice(0, 80)}): ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** 已请求过渲染的公式键；同一个公式不重复启动 Edge。 */
const requestedMath = new Set()

/**
 * 扫描回答里的公式并用 KaTeX 渲染成透明 PNG。
 * 渲染在后台进行，完成后塞进图片仓库并重绘；渲染失败则布局层自动回退成
 * latexToText 的 Unicode 近似，不会让回答消失。
 */
function requestTurnMath(turn) {
  if (turn === undefined || turn === null || typeof turn.text !== 'string') return
  const items = collectMathItems(turn.text)
  const missing = []
  for (const item of items) {
    if (images.has(item.key) || requestedMath.has(item.key)) continue
    requestedMath.add(item.key)
    missing.push(item)
  }
  if (missing.length === 0) return
  void (async () => {
    let rendered = []
    try {
      rendered = await renderMathBatch(missing)
    } catch (error) {
      log(`math render failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    let loaded = 0
    for (const part of rendered) {
      try {
        images.set(part.key, part.png)
        loaded += 1
      } catch (error) {
        log(`math decode failed ${part.key}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    for (const item of missing) {
      if (!images.has(item.key)) requestedMath.delete(item.key)
    }
    if (loaded > 0) {
      log(`math rendered ${loaded}/${missing.length}`)
      answerWindow?.repaint()
    }
  })()
}


let socket = null
let socketReady = false

/**
 * 文件日志。
 *
 * 装进 DSH 后伴生进程的 stdout 会被宿主接管（宿主侧用 ctx.logger 输出），
 * 出了问题不好翻。这里额外写一份到 %TEMP%，方便排查，超过 256KB 就滚一次。
 */
/**
 * 伴生进程连上来后，第一条消息必须是 hello。
 */
const LOG_FILE = process.env.DSH_QA_LOG ?? path.join(os.tmpdir(), 'dsh-quick-ask-companion.log')

function appendLog(line) {
  try {
    try {
      const stat = fs.statSync(LOG_FILE)
      if (stat.size > 256 * 1024) fs.renameSync(LOG_FILE, `${LOG_FILE}.1`)
    } catch {
      /* 文件还不存在 */
    }
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`)
  } catch {
    /* 日志失败不影响功能 */
  }
}

/** 与宿主通信 */
function log(message) {
  const line = `[quick-ask@${VERSION}] ${message}`
  console.log(line)
  appendLog(line)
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
  if (message?.type !== 'delta') log(`host -> ${message?.type ?? 'unknown'}`)
  try {
    dispatchHostMessage(message)
  } catch (error) {
    log(`handler failed for ${message?.type}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}

function dispatchHostMessage(message) {
  switch (message?.type) {
    case 'ready':
      socketReady = true
      log('host ready')
      break
    case 'answer-start': {
      // 追问复用同一条会话：答案追加在后面，不清空。
      const sameSession = message.sessionId === panel.sessionId && panel.turns.length > 0
      if (!sameSession) {
        panel.turns = []
        panel.scroll = 0
      }
      panel.sessionId = message.sessionId ?? ''
      panel.requestId = message.requestId ?? ''
      panel.status = '正在思考…'
      panel.error = false
      panel.visible = true
      // 面板可能正收在任务栏里：答案进来了要把它叫回来。
      panel.minimized = false
      // 新会话会清空 turns：把 answer-start 之前先塞进去的提问回合
      // （截图提问）补回来。
      if (panel.pendingTurn !== undefined) {
        panel.turns.push(panel.pendingTurn)
        panel.pendingTurn = undefined
      }
      // 开一个新的「回答」回合，正文往它里面流。
      panel.turns.push({ kind: 'answer', text: '' })
      showPanel()
      break
    }
    case 'delta': {
      const turn = currentAnswerTurn()
      if (turn !== undefined) {
        turn.text += message.text ?? ''
        requestTurnImages(turn)
      }
      panel.status = '正在思考…'
      answerWindow?.repaint()
      break
    }

    case 'done': {
      panel.status = ''
      const turn = currentAnswerTurn()
      if (turn !== undefined) requestTurnMath(turn)
      answerWindow?.repaint()
      break
    }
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
  // 分层窗口：圆角由逐像素 alpha 遮罩实现，边缘才有抗锯齿。
  layered: true,
  onPaint({ hdc, width, height }) {
    drawToolbar(api, hdc, {
      width,
      height,
      scale: toolbarScale(),
      fonts,
      hover: toolbarHover,
      followupEnabled: panel.sessionId !== '',
    })
  },
  onHitTest() {
    return api.HTCLIENT
  },
  onMouseMove(point) {
    const hover = toolbarHitTest(toolbarScale(), toolbar.width, toolbar.height, point)
    if (toolbarHover === hover) return
    toolbarHover = hover
    log(`toolbar hover ${hover}`)
    toolbar.repaint()
  },
  onMouseLeave() {
    if (toolbarHover === null) return
    toolbarHover = null
    log('toolbar hover off')
    toolbar.repaint()
  },
  onDown(point) {
    log(`toolbar down at (${point.x},${point.y})`)
  },
  onClick(point) {
    // 胶囊切成三段：左「发给 Agent」开新会话，中「追问」在原会话上继续，
    // 右「截图」抓一块屏幕区域交给 agent。
    const id = toolbarHitTest(toolbarScale(), toolbar.width, toolbar.height, point)
    log(`toolbar up at (${point.x},${point.y}) segment=${id}`)
    toolbarHover = null
    if (id === 'secondary') onFollowupFromToolbar()
    else if (id === 'tertiary') onScreenshotFromToolbar()
    else onSendToAgent()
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
  const width = layout.width
  const height = layout.height
  const position = toolbarPosition(rect, anchor, width, height, scale)
  // 圆角半径直接交给窗口：分层窗口用它生成 alpha 遮罩。
  toolbar.show(position.x, position.y, width, height, Math.round(height / 2))
  toolbarRect = { x: position.x, y: position.y, width, height }
  toolbarVisible = true
  toolbarShownAt = Date.now()
  toolbarForeground = currentForeground()
  snapshotKeys()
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

function hideToolbar(reason = 'manual') {
  if (!toolbarVisible) return
  toolbarVisible = false
  toolbarRect = null
  toolbar.hide()
  log(`toolbar hidden (${reason})`)
}

/* ---- 收起工具条的三个信号：点别处 / 按键 / 前台切换 ---- */

function currentForeground() {
  try {
    return String(api.GetForegroundWindow())
  } catch {
    return ''
  }
}

/**
 * 需要监视的键：只要有任何一个在工具条出现之后**新按下**，就收起工具条。
 *
 * 不用 `GetKeyboardState`：它只反映「本线程消息队列上次处理到的」状态，
 * 后台进程没有输入队列，读出来基本永远是空的。`GetAsyncKeyState` 才是全局的。
 *
 * 刻意**不监视修饰键**（Shift/Ctrl/Alt/Win）：划词时经常正按着 Ctrl/Shift
 * （Shift 扩展选区、Ctrl 点选），而且这几个键的实际状态容易被别的进程干扰，
 * 误报一次就等于工具条闪一下就没。
 */
const WATCHED_KEYS = [
  0x08, 0x09, 0x0d, 0x1b, 0x20, // Backspace Tab Enter Esc Space
  0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, // PgUp PgDn End Home 方向键
  0x2d, 0x2e, // Insert Delete
  ...Array.from({ length: 26 }, (_, i) => 0x41 + i), // A-Z
  ...Array.from({ length: 10 }, (_, i) => 0x30 + i), // 0-9
]

/** 上一次轮询时各键是否处于按下状态（只记被监视的键）。 */
let lastKeyState = new Map()

/** 记录当前全部被监视键的状态，作为基线（工具条出现时调用）。 */
function snapshotKeys() {
  lastKeyState = new Map()
  for (const key of WATCHED_KEYS) {
    lastKeyState.set(key, (Number(api.GetAsyncKeyState(key)) & 0x8000) !== 0)
  }
}

/**
 * 与上一次快照比较，返回「这次新按下」的键；没有则 -1。
 *
 * 用最高位（当前是否按下）而不是最低位（自上次调用后是否按过）：后者是
 * 「自本线程上次调用以来」的语义，在后台进程里会残留、造成误判。
 */
function pollNewKey() {
  let hit = -1
  for (const key of WATCHED_KEYS) {
    const down = (Number(api.GetAsyncKeyState(key)) & 0x8000) !== 0
    const was = lastKeyState.get(key) === true
    if (down && !was && hit < 0) hit = key
    lastKeyState.set(key, down)
  }
  return hit
}

/** 每 tick 调用：工具条可见时检查是否该收起。 */
function checkToolbarDismissal() {
  if (!toolbarVisible) return
  const foreground = currentForeground()
  if (foreground !== '' && foreground !== toolbarForeground && foreground !== String(toolbar.hwnd)) {
    hideToolbar('foreground-changed')
    return
  }
  const key = pollNewKey()
  if (key >= 0) hideToolbar(`key:0x${key.toString(16)}`)
}

/** 鼠标按下时：落在工具条外面就收起（取消选中、点空白处都算）。 */
function onPointerDown(point) {
  if (!toolbarVisible || toolbarRect === null) return
  const inside =
    point.x >= toolbarRect.x &&
    point.x <= toolbarRect.x + toolbarRect.width &&
    point.y >= toolbarRect.y &&
    point.y <= toolbarRect.y + toolbarRect.height
  log(
    `pointer down (${point.x},${point.y}) rect=${toolbarRect.x},${toolbarRect.y},${toolbarRect.width},${toolbarRect.height} inside=${inside}`,
  )
  if (!inside) hideToolbar('click-outside')
}
/* ------------------------------------------------------------------ */
/* 回答窗口                                                            */
/* ------------------------------------------------------------------ */

const answerWindow = kit.create({
  className: 'DshQuickAskPanel',
  width: 460,
  height: 340,
  // 分层窗口：圆角由逐像素 alpha 遮罩实现，边缘才有抗锯齿。
  layered: true,
  minWidth: 380,
  minHeight: 260,
  // 回答窗口要能接收键盘输入（追问框），所以不设 WS_EX_NOACTIVATE。
  activatable: true,
  // 任务栏按钮：面板可以收进任务栏，之后从任务栏点回来。
  taskbar: true,
  onMinimized() {
    // 收进任务栏：内容保留，会话也保留（不 release）。
    panel.minimized = true
    log('panel minimized to taskbar')
  },
  onRestored() {
    panel.minimized = false
    log('panel restored from taskbar')
  },
  onPaint({ hdc, width, height }) {
    drawPanel(api, hdc, { width, height, scale: panelScale(), fonts, state: panel, images })
  },
  onHitTest(point) {
    // 只在头部返回 HTCAPTION 交给系统拖动；边缘缩放由我们在客户区自己处理
    // （没有 WS_THICKFRAME 的 WS_POPUP 上，DefWindowProc 的 SC_SIZE 会被忽略）。
    const id = panelHitTest(panelScale(), answerWindow.width, answerWindow.height, point, panel.flow)
    return id === 'header' ? api.HTCAPTION : api.HTCLIENT
  },
  onMouseMove(point) {
    // 在输入框里按住拖动：实时把插入点挪过去，形成选区。
    if (panel.inputDragging) {
      const caret = inputCaretFromPoint(point)
      if (caret !== null && caret !== panel.caret) {
        panel.caret = caret
        answerWindow.repaint()
      }
      return
    }
    // 正在拖边缘缩放：按位移改尺寸，左上方向同步移动原点。
    if (panel.resize !== null) {
      applyResize(point)
      return
    }
    // 拖滚动条 thumb：按纵向位移换算滚动位置。
    if (panel.dragThumb !== null) {
      const flow = panel.flow
      if (flow?.track !== undefined && flow.thumb !== undefined) {
        const trackHeight = flow.track.bottom - flow.track.top
        const thumbHeight = flow.thumb.bottom - flow.thumb.top
        const span = Math.max(1, trackHeight - thumbHeight)
        const targetTop = point.y - panel.dragThumb
        const ratio = Math.max(0, Math.min(1, (targetTop - flow.track.top) / span))
        panel.scroll = Math.round(ratio * flow.maxScroll)
        answerWindow.repaint()
      }
      return
    }
    const id = panelHitTest(panelScale(), answerWindow.width, answerWindow.height, point, panel.flow)
    const hover = id ?? null
    if (hover === panel.hover) return
    panel.hover = hover
    answerWindow.repaint()
  },
  onMouseLeave() {
    if (panel.dragThumb !== null || panel.resize !== null) return
    // 鼠标离开窗口时输入框仍然保持焦点：
    // 光标（I 型）要留着，让人知道还能接着打字。
    if (panel.hover === null) return
    panel.hover = null
    answerWindow.repaint()
  },
  onResize(width, height) {
    // 用户拖边改了大小：之后 showPanel 要保留这个尺寸，而不是弹回默认值。
    panel.userSized = true
    log(`panel resized to ${width}x${height}`)
  },
  cursorFor(point) {
    const edge = resizeEdgeAt(point)
    if (edge !== null) return resizeCursor(edge)
    const id = panelHitTest(panelScale(), answerWindow.width, answerWindow.height, point, panel.flow)
    if (id === 'header') return undefined
    // 追问输入框：I 型光标。这是「这里能打字」最直观的提示，
    // 输入框是自绘矩形，没有系统控件替我们表达这件事。
    if (id === 'input') return ibeamCursor ?? undefined
    return panelIsClickable(id) ? handCursor : undefined
  },
  onCaptureLost() {
    // 抓取被别处抢走：拖动选字也要作废，否则光标会一直跟着鼠标。
    panel.inputDragging = false
    if (panel.resize !== null) {
      log('resize cancelled (capture lost)')
      panel.resize = null
    }
    panel.dragThumb = null
  },
  onDown(point) {
    const edge = resizeEdgeAt(point)
    log(`panel down (${point.x},${point.y}) edge=${edge ?? 'none'} size=${answerWindow.width}x${answerWindow.height}`)
    if (edge !== null) {
      panel.resize = {
        edge,
        startX: point.x,
        startY: point.y,
        originX: answerWindow.x,
        originY: answerWindow.y,
        width: answerWindow.width,
        height: answerWindow.height,
      }
      // 抓住鼠标：拖出窗口边界后仍然能收到移动和松手。
      answerWindow.capture()
      return
    }
    const id = panelHitTest(panelScale(), answerWindow.width, answerWindow.height, point, panel.flow)
    if (id === 'scroll-thumb' && panel.flow?.thumb !== undefined) {
      // 记下按下点相对 thumb 顶部的偏移，拖动时 thumb 不会突然跳到光标下。
      panel.dragThumb = point.y - panel.flow.thumb.top
      answerWindow.capture()
      return
    }
    if (id === 'scroll-track' && panel.flow?.track !== undefined) {
      const page = Math.max(40, Math.round(panel.flow.viewHeight * 0.9))
      const up = point.y < (panel.flow.thumb?.top ?? panel.flow.track.top)
      panel.scroll = Math.max(0, Math.min(panel.flow.maxScroll, panel.scroll + (up ? -page : page)))
      answerWindow.repaint()
      return
    }
    if (id === 'input') {
      // 按下就把插入点挪到鼠标处，并开始拖动选择。
      panel.inputFocused = true
      const caret = inputCaretFromPoint(point)
      if (caret !== null) {
        panel.caret = caret
        panel.selAnchor = caret
        panel.inputDragging = true
        answerWindow.capture()
      }
      try {
        api.SetForegroundWindow(answerWindow.hwnd)
      } catch {
        /* 抢不到焦点也不影响后续点击 */
      }
      answerWindow.repaint()
    }
  },
  onClick(point) {
    if (panel.inputDragging) {
      panel.inputDragging = false
      answerWindow.releaseCapture()
      // 单击（没有拖动）时锚点等于光标，等于没有选区，保持干净。
      if (panel.selAnchor === panel.caret) panel.selAnchor = -1
      answerWindow.repaint()
      return
    }
    if (panel.resize !== null) {
      panel.resize = null
      answerWindow.releaseCapture()
      return
    }
    if (panel.dragThumb !== null) {
      panel.dragThumb = null
      answerWindow.releaseCapture()
      return
    }
    const id = panelHitTest(panelScale(), answerWindow.width, answerWindow.height, point, panel.flow)
    if (id === 'closeX') {
      closePanel()
      return
    }
    if (id === 'minimizeX') {
      minimizePanel()
      return
    }
    if (id === 'maximizeX') {
      toggleExpand()
      return
    }
    if (id === 'header' || id === 'scroll-thumb' || id === 'scroll-track') return
    if (id === 'input') {
      panel.inputFocused = true
      // 只有要打字时才抢焦点。
      try {
        api.SetForegroundWindow(answerWindow.hwnd)
      } catch {
        /* ignore */
      }
      log(
        `input focused; foreground=${currentForeground()} panel=${String(answerWindow.hwnd)} ` +
          `match=${currentForeground() === String(answerWindow.hwnd)}`,
      )
      answerWindow.repaint()
      return
    }
    panel.inputFocused = false
    answerWindow.repaint()
    if (id === 'copy') copyAnswer()
    else if (id === 'keep') toggleKeep()
    else if (id === 'close') closePanel()
  },
  onBlur() {
    // 窗口失去键盘焦点：输入框不再收字，I 型光标也要灭掉。
    if (!panel.inputFocused) return
    panel.inputFocused = false
    answerWindow.repaint()
  },
  onWheel(delta) {
    const flow = panel.flow
    const maxScroll = flow?.maxScroll ?? 0
    if (maxScroll <= 0) return
    // delta > 0 = 向上滚（内容往下走）
    const step = Math.round(56 * panelScale())
    panel.scroll = Math.max(0, Math.min(maxScroll, panel.scroll - Math.sign(delta) * step))
    answerWindow.repaint()
  },
  onChar(char) {
    if (!panel.inputFocused) return
    if (char === 0x08) {
      deleteBackward()
    } else if (char === 0x0d) {
      // 回车统一在 WM_KEYDOWN 里处理，这里忽略，避免提交两次。
      return
    } else if (char === 0x1b) {
      panel.inputFocused = false
    } else if (char === 0x16) {
      // Ctrl+V
      pasteIntoInput()
      return
    } else if (char >= 0x20 && char !== 0x7f) {
      insertText(String.fromCharCode(char))
    } else {
      return
    }
    answerWindow.repaint()
  },
  onKey(key) {
    if (!panel.inputFocused) return
    // 回车走 KEYDOWN：部分发送方式（含 SendKeys 的 {ENTER}）不产生 WM_CHAR 0x0D。
    if (key === 0x0d) {
      submitFollowup()
      return
    }
    const shift = isKeyDown(0x10 /* VK_SHIFT */)
    const ctrl = isKeyDown(0x11 /* VK_CONTROL */)
    // Ctrl+V 在部分输入法/键盘布局下也不产生 WM_CHAR。
    if (key === 0x56 && ctrl) {
      pasteIntoInput()
      return
    }
    if (key === 0x41 && ctrl) {
      // Ctrl+A：全选
      panel.selAnchor = 0
      panel.caret = panel.input.length
      answerWindow.repaint()
      return
    }
    // 方向键 / Home / End / Delete 都不产生 WM_CHAR，只能在这儿处理。
    let handled = true
    if (key === 0x25) moveCaretBy(-1, shift) // VK_LEFT
    else if (key === 0x27) moveCaretBy(1, shift) // VK_RIGHT
    else if (key === 0x26) moveCaretVertically(-1, shift) // VK_UP
    else if (key === 0x28) moveCaretVertically(1, shift) // VK_DOWN
    else if (key === 0x24) moveCaretTo(ctrl ? 0 : lineStartOf(panel.caret), shift) // VK_HOME
    else if (key === 0x23) moveCaretTo(ctrl ? panel.input.length : lineEndOf(panel.caret), shift) // VK_END
    else if (key === 0x2e) deleteForward() // VK_DELETE
    else handled = false
    if (handled) answerWindow.repaint()
  },
})

function isKeyDown(vk) {
  try {
    return (Number(api.GetAsyncKeyState(vk)) & 0x8000) !== 0
  } catch {
    return false
  }
}

/** 追问框最多收多少字（多行，比原来的单行宽松一些）。 */
const INPUT_MAX = 1000

/** 当前选区 [from, to)；没有选区返回 null。 */
function selectionRange() {
  const anchor = panel.selAnchor ?? -1
  if (anchor < 0 || anchor === panel.caret) return null
  return anchor < panel.caret ? [anchor, panel.caret] : [panel.caret, anchor]
}

/** 删掉选区；删了返回 true。 */
function deleteSelection() {
  const range = selectionRange()
  if (range === null) return false
  const [from, to] = range
  panel.input = panel.input.slice(0, from) + panel.input.slice(to)
  panel.caret = from
  panel.selAnchor = -1
  clampCaret()
  return true
}

function clampCaret() {
  panel.caret = Math.max(0, Math.min(panel.input.length, panel.caret ?? 0))
}

/** 在光标处插入文字（有选区就先删选区）。 */
function insertText(text) {
  if (typeof text !== 'string' || text === '') return
  deleteSelection()
  clampCaret()
  const next = panel.input.slice(0, panel.caret) + text + panel.input.slice(panel.caret)
  panel.input = next.slice(0, INPUT_MAX)
  panel.caret = Math.min(panel.caret + text.length, panel.input.length)
  panel.selAnchor = -1
}

function deleteBackward() {
  if (deleteSelection()) return
  clampCaret()
  if (panel.caret <= 0) return
  panel.input = panel.input.slice(0, panel.caret - 1) + panel.input.slice(panel.caret)
  panel.caret -= 1
}

function deleteForward() {
  if (deleteSelection()) return
  clampCaret()
  if (panel.caret >= panel.input.length) return
  panel.input = panel.input.slice(0, panel.caret) + panel.input.slice(panel.caret + 1)
}

/** 左右移动光标；shift 为真时扩展选区（锚点不动）。 */
function moveCaretBy(delta, shift) {
  if (!shift && selectionRange() !== null) {
    // 没有 shift 时按方向键 = 取消选区并跳到选区某一端（和系统编辑框一致）。
    const range = selectionRange()
    panel.caret = delta < 0 ? range[0] : range[1]
    panel.selAnchor = -1
    return
  }
  if (shift && panel.selAnchor < 0) panel.selAnchor = panel.caret
  panel.caret = Math.max(0, Math.min(panel.input.length, panel.caret + delta))
  if (!shift) panel.selAnchor = -1
}

function moveCaretTo(index, shift) {
  if (shift && panel.selAnchor < 0) panel.selAnchor = panel.caret
  panel.caret = Math.max(0, Math.min(panel.input.length, index))
  if (!shift) panel.selAnchor = -1
}

/** 上下移动光标：按上次绘制的排版换行（没有排版信息就退化成行首/行尾）。 */
function moveCaretVertically(direction, shift) {
  const layout = panel.inputLayout
  if (layout === null || layout === undefined) {
    moveCaretTo(direction < 0 ? 0 : panel.input.length, shift)
    return
  }
  const { lines } = layout
  let row = 0
  for (let i = 0; i < lines.length; i++) {
    if (panel.caret <= lines[i].end) {
      row = i
      break
    }
    row = i
  }
  const line = lines[row]
  const column = Math.max(0, Math.min(panel.caret - line.start, line.offsets.length - 1))
  const x = line.offsets[column] ?? 0
  const target = row + direction
  if (target < 0) {
    moveCaretTo(0, shift)
    return
  }
  if (target >= lines.length) {
    moveCaretTo(panel.input.length, shift)
    return
  }
  // 目标行里找和当前列最接近的那个字符边界。
  const next = lines[target]
  let best = 0
  for (let i = 0; i < next.offsets.length; i++) {
    const value = next.offsets[i]
    if (value <= x) best = i
    else {
      // 过了中点就算后一个边界（手感更接近系统的上下键）。
      if (value - x < x - (next.offsets[best] ?? 0)) best = i
      break
    }
  }
  moveCaretTo(next.start + best, shift)
}

function lineStartOf(caret) {
  const layout = panel.inputLayout
  if (layout === null || layout === undefined) return 0
  for (const line of layout.lines) {
    if (caret <= line.end) return line.start
  }
  return 0
}

function lineEndOf(caret) {
  const layout = panel.inputLayout
  if (layout === null || layout === undefined) return panel.input.length
  for (const line of layout.lines) {
    if (caret <= line.end) return line.end
  }
  return panel.input.length
}

/**
 * 鼠标位置 → 插入点（字符下标）。
 *
 * 用上次绘制留下的 `panel.inputLayout` 反查：先按 y 找行，
 * 再在该行的 `offsets`（每字符左边界）里二分。
 */
function inputCaretFromPoint(point) {
  const layout = panel.inputLayout
  if (layout === null || layout === undefined) return null
  const lines = layout.lines
  const row = Math.floor((point.y - layout.textTop) / layout.lineHeight) + layout.scroll
  if (row < 0) return 0
  if (row >= lines.length) return panel.input.length
  const line = lines[row]
  const x = point.x - layout.textLeft
  let index = 0
  for (let i = 0; i < line.offsets.length; i++) {
    if (line.offsets[i] <= x) index = i
    else {
      // 过了字符中点就贴到右边那个边界。
      const left = line.offsets[index] ?? 0
      if (line.offsets[i] - x < x - left) index = i
      break
    }
  }
  return Math.min(panel.input.length, line.start + index)
}

/** 把剪贴板文本插进追问框（多行：换行原样保留）。 */
function pasteIntoInput() {
  const text = readClipboardText(api)
  if (typeof text !== 'string' || text === '') {
    answerWindow.repaint()
    return
  }
  insertText(text.replace(/\r\n?/g, '\n'))
  answerWindow.repaint()
}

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
  // 用户拖边调过大小就尊重它的尺寸**和位置**：新回答不该把窗口挪回去。
  const width = panel.userSized
    ? answerWindow.width
    : Math.round((panel.expanded ? 720 : 460) * scale)
  const height = panel.userSized
    ? answerWindow.height
    : Math.round((panel.expanded ? 560 : 340) * scale)
  const position = panel.userSized
    ? { x: answerWindow.x, y: answerWindow.y }
    : panelPosition(width, height)
  const { x, y } = position
  // 从任务栏收起来的面板被再次叫回来时：
  // 位置和尺寸保持不变，内容也保持不变（上一次的提问和回答都在）。
  answerWindow.show(x, y, width, height, Math.round(10 * scale))
  log(`panel shown at (${x},${y}) size ${width}x${height} hwnd=${String(answerWindow.hwnd)}`)
  // 新窗口刚出现时光标可能已经停在某个控件上，这里清一下等下一次 WM_MOUSEMOVE。
  panel.hover = null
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

/** 切换「保留这次」：保留时关闭面板不删会话。 */
function toggleKeep() {
  panel.keep = !panel.keep
  log(`keep = ${panel.keep}`)
  if (panel.sessionId !== '') {
    send({ type: 'keep', sessionId: panel.sessionId, keep: panel.keep })
  }
  panel.status = panel.keep ? '这次查询会被保留在侧栏' : ''
  answerWindow.repaint()
}

function closePanel() {
  panel.visible = false
  panel.hover = null
  panel.inputFocused = false
  // 追问框里的内容只属于这一次面板：关掉就清空，
  // 否则下次打开（或者下一次划词）还留着上次粘贴的半截话。
  panel.input = ''
  panel.caret = 0
  panel.selAnchor = -1
  panel.inputScroll = 0
  panel.inputLayout = null
  // 通知宿主：这条会话用完了。keep=true 时只释放不删文件。
  //
  // 注意：这里**不**删除「上一次」会话的内容 —— 删除推迟到下一次划词询问。
  // 理由是用户希望「保留前一次对话的内容直到进行新的划词询问」。
  // 所以这里只把 keep=true 的会话交回宿主（保留），未保留的会话
  // 标记为待删除，由下一次划词时统一清理。
  if (panel.sessionId !== '') {
    if (panel.keep) {
      send({ type: 'keep', sessionId: panel.sessionId, keep: true })
      log(`kept session ${panel.sessionId}`)
    } else {
      // 不保留的会话：记下来，等下一次划词再删。
      pendingDelete.push(panel.sessionId)
      log(`session ${panel.sessionId} marked for deletion (on next ask)`)
    }
  }
  panel.sessionId = ''
  panel.keep = false
  panel.status = ''
  panel.minimized = false
  answerWindow.hide()
}

/**
 * 把面板收进任务栏。
 *
 * 与 closePanel 的区别：内容、会话都留着，
 * 用户从任务栏点回来还能看到上一次的提问与回答。
 */
function minimizePanel() {
  panel.minimized = true
  panel.hover = null
  panel.inputFocused = false
  answerWindow.minimize()
  log('panel minimized')
}

/**
 * 从任务栏把面板叫回来。
 *
 * 恢复时要重新 show：最小化之后窗口位置/尺寸还在，
 * 但分层窗口的像素是 UpdateLayeredWindow 推上去的，
 * 所以 restore() 内部会重推一帧。
 */
function restorePanel() {
  panel.minimized = false
  answerWindow.restore()
  log('panel restored')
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
    if (api.OpenClipboard(null) === false) {
      panel.status = '复制失败：剪贴板被占用'
      answerWindow.repaint()
      return
    }
    try {
      api.EmptyClipboard()
      const payload = Buffer.from(`${answerPlainText()}\0`, 'utf16le')
      const handle = api.GlobalAlloc(api.GMEM_MOVEABLE, payload.length)
      if (handle === null || handle === undefined) throw new Error('GlobalAlloc failed')
      const locked = api.GlobalLock(handle)
      if (locked === null || locked === undefined) throw new Error('GlobalLock failed')
      try {
        // 必须用 koffi.encode 写原生内存：GlobalLock 返回的是指针，
        // 不是 Buffer，`Buffer.from(pointer)` 会直接抛错（之前复制失败就是这个）。
        api.koffi.encode(locked, 'uint8_t', payload, payload.length)
      } finally {
        api.GlobalUnlock(handle)
      }
      if (api.SetClipboardData(api.CF_UNICODETEXT, handle) === null) {
        api.GlobalFree(handle)
        throw new Error('SetClipboardData failed')
      }
    } finally {
      api.CloseClipboard()
    }
    panel.status = '已复制'
    answerWindow.repaint()
  } catch (error) {
    log(`copy failed: ${error instanceof Error ? error.message : String(error)}`)
    panel.status = '复制失败'
    answerWindow.repaint()
  }
}

/* ------------------------------------------------------------------ */
/* 划词 → 发送                                                        */
/* ------------------------------------------------------------------ */

let reading = false
/** 读取进行中又来了新的划词：记下最后一次，读完补做。 */
let pendingGesture = null

/**
 * 读不到选区时打一行诊断。
 *
 * 「划了没反应」最难查的就是不知道卡在哪一类应用上，所以把前台窗口类名、
 * 以及是否命中终端白名单一起记下来。日志里一眼就能看出是 UIA 读不到，
 * 还是剪贴板兜底被跳过。
 */
function logSelectionFailure(point) {
  let className = ''
  let foreground = ''
  try {
    foreground = String(api.GetForegroundWindow())
    className = readClassName(api, Number(foreground))
  } catch {
    /* ignore */
  }
  log(
    `selection gesture at (${point?.x},${point?.y}) but no text could be read ` +
      `foreground=${foreground} class=${className === '' ? '<unknown>' : className}`,
  )
}

async function onSelectionGesture(point) {
  if (reading) {
    // 一次读取最坏要 1~2 秒，这期间的划词不能直接丢掉 ——
    // 用户快速连划两次时，第二次往往才是他真正想要的那次。
    pendingGesture = point
    return
  }
  reading = true
  try {
    const found = await reader.read()
    if (found === undefined) {
      logSelectionFailure(point)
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
    if (pendingGesture !== null) {
      const next = pendingGesture
      pendingGesture = null
      // 排队的那次补做一次；放进微任务，避免在 finally 里同步递归。
      void Promise.resolve().then(() => onSelectionGesture(next))
    }
  }
}

function onSendToAgent() {
  if (selection === null) return
  const text = selection.text
  hideToolbar()
  beginNewQuery(text)
  send({ type: 'ask', requestId: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, text })
}

/**
 * 开始一次**新的**查询：把上一条会话释放掉，再把面板清干净。
 *
 * 「发给 Agent」和「截图」两条路都要走这一步，所以单独拎出来。
 * `header` 是面板顶上那一行显示的东西（划词时是选区文字，
 * 截图时是「屏幕截图 800×600」这种描述）。
 */
function beginNewQuery(header) {
  // 上一次面板的会话如果还开着，先释放掉，避免划词会话越堆越多。
  if (panel.sessionId !== '') {
    send({ type: 'release', sessionId: panel.sessionId })
    log(`released previous session ${panel.sessionId}`)
    panel.sessionId = ''
  }
  // 新的划词询问开始了：这时候才把之前那些「没保存、已关闭」的会话删掉。
  // （关闭面板时只是标记，不删——用户要求保留前一次对话直到新的划词。）
  flushPendingDelete()
  panel.selection = header.length > 400 ? `${header.slice(0, 400)}…` : header
  // 新的一次查询从「不保留」开始，状态也清空。
  panel.keep = false
  panel.status = ''
  // 追问框是上一次面板的残留，新查询不该带着它。
  panel.input = ''
  panel.caret = 0
  panel.selAnchor = -1
  panel.inputScroll = 0
  panel.inputLayout = null
  panel.inputFocused = false
  panel.turns = []
  panel.pendingTurn = undefined
  // 新一轮查询：上一轮的截图、公式图和链接图都不再显示，直接清掉省内存。
  // 这只是伴生进程里的图片缓存，和 DSH 的会话（包括「保留」的会话）无关。
  images.clear()
  requestedImages.clear()
  requestedMath.clear()
  panel.status = '正在思考…'
  panel.error = false
  panel.scroll = 0
  panel.visible = true
  panel.minimized = false
  showPanel()
}

/**
 * 工具条上的「截图」：抓一块屏幕区域，连同选区文字一起交给 agent。
 *
 * 流程跟微信/QQ 的截图一样：
 *  1. 先把胶囊藏掉 —— 不藏的话它会被截进画面里；
 *  2. 铺一层压暗的冻结画面，用户左键拖出选区；
 *  3. 松手后裁成 PNG 交给宿主，宿主再把它入到对话里。
 */
async function onScreenshotFromToolbar() {
  if (selection === null) return
  const contextText = selection.text
  hideToolbar('screenshot')
  // 胶囊刚藏掉的那一瞬间，合成器可能还留着它 —— 抓屏是从屏幕 DC 取的，
  // 这一帧要是把它截进去，用户看到的就是「我截了个胶囊」。
  await sleep(180)
  const started = screenshot.start({
    onDone(result) {
      beginNewQuery(`屏幕截图 ${result.width}×${result.height}`)
      // 把这张截图解码进内存，在「我的截图」回合里直接显示。
      const shotKey = `shot:${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      try {
        images.set(shotKey, result.png)
      } catch (error) {
        log(`screenshot preview decode failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      const turn = {
        kind: 'question',
        label: '我的截图',
        text: contextText,
        images: [{ key: shotKey, alt: '屏幕截图' }],
      }
      panel.turns.push(turn)
      panel.pendingTurn = turn
      send({
        type: 'ask',
        requestId: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        text: contextText,
        image: {
          mediaType: 'image/png',
          data: result.png.toString('base64'),
          width: result.width,
          height: result.height,
        },
      })
    },
    onCancel() {
      log('screenshot cancelled')
    },
  })
  if (!started) log('screenshot could not start')
}

/**
 * 工具条上的「追问」：不新开会话，把这次划出来的文字接在上一轮对话后面问。
 *
 * 与「发给 Agent」的区别只有一个——带不带 sessionId。带上就复用原来那个
 * agent 的上下文；不带就让宿主新建一个。
 */
function onFollowupFromToolbar() {
  if (selection === null) return
  const text = selection.text
  hideToolbar()
  if (panel.sessionId === '') {
    // 上一次的会话已经释放了（面板被 × 关掉过），没有上下文可接。
    // 这里退化成一次新提问：点了「追问」却什么都不发生更让人困惑。
    log('followup requested without a live session; falling back to a new ask')
    onSendToAgent()
    return
  }
  panel.selection = text.length > 400 ? `${text.slice(0, 400)}…` : text
  // 和输入框追问一样，先把「我问了什么」摆进对话里，别等回答回来才显示。
  const turn = { kind: 'question', text }
  panel.turns.push(turn)
  requestTurnImages(turn)
  panel.status = '正在思考…'
  panel.error = false
  panel.scroll = 0
  panel.visible = true
  panel.minimized = false
  showPanel()
  send({
    type: 'ask',
    requestId: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    text,
    question: '',
    // 让宿主把它渲染成「用户又划了一段文字」，而不是「用户补了半句话」。
    fromSelection: true,
    sessionId: panel.sessionId,
  })
  answerWindow.repaint()
}

/**
 * 真正把之前标记待删的会话删掉。
 *
 * 只删「没点保留、且面板已经关了」的那些；
 * keep=true 的会话早就交回宿主保留了，不在这里动。
 */
function flushPendingDelete() {
  if (pendingDelete.length === 0) return
  for (const sessionId of pendingDelete) {
    send({ type: 'release', sessionId, keep: false })
    log(`deleted pending session ${sessionId}`)
  }
  pendingDelete.length = 0
}

function submitFollowup() {
  const question = panel.input.trim()
  if (question === '') return
  panel.input = ''
  panel.caret = 0
  panel.selAnchor = -1
  panel.inputScroll = 0
  panel.inputLayout = null
  // 立刻把这条追问记进对话里：不等回答回来，面板上就该能看到「我问了什么」。
  // 后面宿主回的 answer-start 会再追加一个回答回合。
  const turn = { kind: 'question', text: question }
  panel.turns.push(turn)
  requestTurnImages(turn)
  panel.status = '正在思考…'
  send({
    type: 'ask',
    requestId: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    text: selection?.text ?? '',
    question,
    sessionId: panel.sessionId,
  })
  answerWindow.repaint()
}

const gesture = createGestureDetector(
  api,
  (point) => {
    void onSelectionGesture(point)
  },
  (point) => {
    onPointerDown(point)
  },
)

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
 *
 * 另外设 DSH_QA_SELFTEST_FOCUS=1 会在面板弹出后再点一下追问框，
 * 用来检查聚焦态（蓝框 + I 型光标）。
 *
 * DSH_QA_SELFTEST_FOLLOWUP=1 会再自动追问一次，
 * 用来检查「首问回答 / 我的追问 / 追问的回答」三个对话框是否分得开。
 *
 * DSH_QA_SELFTEST_MINIMIZE=1 会把面板收进任务栏，再过一会儿叫回来，
 * 用来检查「最小化 → 从任务栏恢复，内容还在」。
 */
if (process.env.DSH_QA_SELFTEST !== undefined) {
  // 自测默认用「真实节奏」（3 秒起工具条、4.5 秒问、6~9 秒做后续动作）。
  // 想更快地看某一步，可以用 DSH_QA_SELFTEST_DELAY_MS 把 3 秒这一档整体压小，
  // 后面几档按比例一起提前（截图核对时很有用：不用等十秒）。
  const speedup = (() => {
    const raw = Number(process.env.DSH_QA_SELFTEST_DELAY_MS ?? '')
    if (!Number.isFinite(raw) || raw <= 0) return 1
    return Math.max(0.15, raw / 3000)
  })()
  const at = (ms) => Math.round(ms * speedup)
  setTimeout(() => {
    showToolbar('角动量守恒 angular momentum conservation', { x: 300, y: 260, width: 260, height: 20 })
  }, at(3000))
  if (process.env.DSH_QA_SELFTEST_TOOLBAR === undefined) {
    setTimeout(() => {
      onSendToAgent()
    }, at(4500))
  }
  if (process.env.DSH_QA_SELFTEST_FOCUS !== undefined) {
    setTimeout(() => {
      panel.inputFocused = true
      answerWindow.repaint()
      log('selftest: input focused')
    }, at(6000))
  }
  if (process.env.DSH_QA_SELFTEST_INPUT !== undefined) {
    setTimeout(() => {
      // 只填不提交：用来截图核对「多行折行 + 光标 + 选区」的渲染。
      // 文字故意长到要折三行（输入框只有三行高）。
      panel.input =
        '角动量守恒的条件是什么？请对比线动量守恒，并举例说明花样滑冰运动员收臂加速的原理，' +
        '最后总结两条守恒定律在什么参考系下成立。'
      panel.caret = 24
      panel.selAnchor = 8
      panel.inputFocused = true
      answerWindow.repaint()
      log(`selftest: input filled (len=${panel.input.length} caret=${panel.caret} anchor=${panel.selAnchor})`)
    }, at(9000))
  }
  if (process.env.DSH_QA_SELFTEST_FOLLOWUP !== undefined) {
    setTimeout(() => {
      // 多行输入框自测：故意打一段会折行的长文字，光标停在中间，
      // 顺便验证「换行 + 光标在中间 + 选区」这条链路。
      panel.input =
        '那它和线动量守恒有什么区别？顺便解释一下角动量守恒在什么条件下成立，' +
        '以及为什么花样滑冰运动员收臂会转得更快。'
      panel.caret = panel.input.length
      panel.selAnchor = -1
      submitFollowup()
      log('selftest: followup submitted')
    }, at(9000))
  }
  if (process.env.DSH_QA_SELFTEST_EDIT !== undefined) {
    setTimeout(() => {
      // 纯逻辑自测：在光标处插入、中间插入、删选区、点击反查。
      // 不依赖真实按键，跑完把每项结果打到日志里（true = 通过）。
      const report = []
      panel.input = 'abcdef中文测试'
      panel.caret = panel.input.length
      panel.selAnchor = -1
      insertText('!')
      report.push(`insertEnd=${panel.input === 'abcdef中文测试!'}`)
      panel.caret = 8
      insertText('X')
      report.push(`insertMid=${panel.input === 'abcdef中文X测试!'}`)
      panel.selAnchor = 0
      panel.caret = 6
      deleteBackward()
      report.push(`deleteSelection=${panel.input === '中文X测试!'}`)
      panel.selAnchor = -1
      panel.caret = 2
      deleteForward()
      report.push(`deleteForward=${panel.input === '中文测试!'}`)
      panel.input = '这是一段要折行的长文字，用来验证光标定位在行中间时的行为是否正确。'
      panel.caret = 26
      panel.selAnchor = -1
      panel.inputFocused = true
      answerWindow.repaint()
      const layout = panel.inputLayout
      report.push(`layout=${layout !== null && layout !== undefined && layout.lines.length > 1}`)
      if (layout) {
        const line = layout.lines[0]
        const mid = Math.round((line.start + line.end) / 2)
        const x = layout.textLeft + (line.offsets[mid - line.start] ?? 0) + 1
        const y = layout.textTop + Math.floor(layout.lineHeight / 2)
        const hit = inputCaretFromPoint({ x, y })
        report.push(`hitTest=${hit === mid}(${hit}/${mid})`)
        panel.caret = mid
        moveCaretVertically(1, false)
        report.push(`down=${panel.caret > line.end}(${panel.caret})`)
        const second = layout.lines[1]
        report.push(`line2=${second.start}<${panel.caret}<${second.end}`)
      }
      log(`selftest: edit ${report.join(' ')}`)
    }, at(9000))
  }
  if (process.env.DSH_QA_SELFTEST_MINIMIZE !== undefined) {
    setTimeout(() => {
      minimizePanel()
      log('selftest: minimized')
    }, at(12000))
    setTimeout(() => {
      restorePanel()
      log('selftest: restored')
    }, at(15000))
  }
}

/**
 * 收尾检查：如果正在拖滚动条/拖边缘，但左键其实已经松开，就结束拖动。
 *
 * 没有这一步的话：在窗口**外面**松手时收不到 WM_LBUTTONUP，
 * dragThumb/resize 会一直挂在那儿，之后光移动鼠标就会继续缩放窗口。
 */
function releaseStuckDrag() {
  if (panel.resize === null && panel.dragThumb === null) return
  const down = (Number(api.GetAsyncKeyState(0x01)) & 0x8000) !== 0
  if (down) return
  if (panel.resize !== null) {
    log('resize released (button up outside the window)')
    panel.resize = null
  }
  if (panel.dragThumb !== null) {
    panel.dragThumb = null
  }
  answerWindow.releaseCapture()
}

let lastTick = Date.now()
let gestureActive = true

/**
 * 调试/维护钩子：如果 %TEMP%\dsh-quick-ask-ask.txt 存在，就读出内容、删掉文件。
 *
 * 内容有两种形态：
 *  - 以 `{` 开头：JSON 维护指令，转给宿主（压缩会话、开新会话等）；
 *  - 其他：一段划词文本，直接当成一次划词发给宿主。
 *
 * 这样在没有可靠选区的情况下也能驱动宿主做开发维护。
 *
 * **这是个开发钩子，不是正式功能。** 触发文件在临时目录里，
 * 任何本机进程都能写 —— 所以 JSON 维护指令必须显式打开：
 * 设置 `DSH_QA_ADMIN=1` 才生效。
 * （纯文本那种「模拟一次划词」只是喂给宿主一段文字，没有副作用，
 *  但为了口径一致，一起受这个开关控制。）
 */
const ASK_TRIGGER = process.env.DSH_QA_TRIGGER ?? path.join(os.tmpdir(), 'dsh-quick-ask-ask.txt')
/** 维护通道开关：只有显式设成 '1' 才接受 JSON 指令。 */
const ADMIN_ENABLED = String(process.env.DSH_QA_ADMIN ?? '').trim() === '1'
let lastTriggerCheck = 0

function checkAskTrigger() {
  if (!ADMIN_ENABLED) return
  const now = Date.now()
  if (now - lastTriggerCheck < 800) return
  lastTriggerCheck = now
  let text
  try {
    text = fs.readFileSync(ASK_TRIGGER, 'utf8')
    fs.unlinkSync(ASK_TRIGGER)
  } catch {
    return
  }
  if (typeof text !== 'string' || text.trim() === '') return
  const trimmed = text.trim()
  if (trimmed.startsWith('{')) {
    let command
    try {
      command = JSON.parse(trimmed)
    } catch (error) {
      log(`admin trigger is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    log(`admin trigger: ${command.action ?? 'unknown'}`)
    send({ type: 'admin', ...command })
    return
  }
  log('debug ask trigger fired')
  selection = { text: trimmed, rect: undefined }
  onSendToAgent()
}

await runLoop(kit, async () => {
  const now = Date.now()
  // 截图遮罩盖住了整个屏幕：这时候手势检测必须让位，
  // 否则用户拖选区会被当成「划词」，划完还会弹一个胶囊出来。
  if (screenshot.active) {
    screenshot.tick()
    lastTick = now
    return
  }
  // 面板可见时暂停划词检测（避免在面板上拖拽/选字时误触发）。
  // 但**收进任务栏之后必须恢复**：minimizePanel() 不动 panel.visible，
  // 而 panel.minimized / answerWindow.isMinimized 这两本 JS 侧的账都不可靠
  // —— 最小化时窗口过程收不到 WM_SIZE(SIZE_MINIMIZED)（实测），两本账都还是
  // false。所以再问系统一次 IsIconic：它是唯一准确反映「窗口真缩在任务栏里」
  // 的判据（实测显示时 false、最小化后 true）。
  const iconic = Boolean(api.IsIconic(answerWindow.hwnd))
  const active = !panel.visible || panel.minimized || iconic
  if (active !== gestureActive) {
    gestureActive = active
    log(
      `selection detection ${active ? 'resumed' : 'suspended'} ` +
        `(visible=${panel.visible} min=${panel.minimized} iconic=${iconic})`,
    )
  }
  if (active) gesture.tick()
  checkAskTrigger()
  checkToolbarDismissal()
  releaseStuckDrag()
  if (toolbarVisible && now - toolbarShownAt > TOOLBAR_TIMEOUT_MS) hideToolbar('timeout')
  lastTick = now
}, 12)

void lastTick
