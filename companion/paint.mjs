/**
 * 绘制层：工具条与回答窗口。
 *
 * 视觉目标只有一个字：**简**。深色底、一个小圆角、一个按钮、一块正文。
 * 所有尺寸按显示器 DPI 缩放，坐标一律物理像素。
 */

import { wideString } from './win32.mjs'
import { renderMarkdown } from './markdown.mjs'

/**
 * 配色：纯黑底、白字、浅灰边框（用户指定）。
 *
 * 这里写的是**直觉上的 RGB**，由 `rgb()` 转成 Win32 的 COLORREF
 * （COLORREF 是 0x00BBGGRR，直接写十六进制会红蓝颠倒——踩过一次）。
 */
export const THEME = {
  bg: rgb(0x00, 0x00, 0x00),
  bgHover: rgb(0x1a, 0x1a, 0x1a),
  // 外框：黑底上要能看出是一条边，又不能亮到像白框。
  // 200 会读成白色（截图实测：200 + 100 的过渡像 1.5px 白边），压到 138。
  border: rgb(0x8a, 0x8a, 0x8a),
  borderDim: rgb(0x4a, 0x4a, 0x4a),
  text: rgb(0xff, 0xff, 0xff),
  muted: rgb(0xa0, 0xa0, 0xa0),
  selectionBg: rgb(0x1c, 0x1c, 0x1c),
  inputBg: rgb(0x12, 0x12, 0x12),
  // 追问框获得焦点：底色提亮 + 蓝色描边。
  // 蓝是整个面板里唯一的彩色，一眼就能和「只是鼠标悬停」区分开。
  inputFocusBg: rgb(0x1a, 0x1f, 0x28),
  focusBorder: rgb(0x4f, 0x9c, 0xff),
  // 追问区（composer）容器：比输入框更亮一档的底 + 稍亮的描边，
  // 让「输入框 + 按钮」整体读成一个独立的对话框，而不是答案区下面的散件。
  composerBg: rgb(0x0e, 0x0e, 0x0e),
  composerBorder: rgb(0x5a, 0x5a, 0x5a),
  composerAccent: rgb(0x4f, 0x9c, 0xff),
  codeBg: rgb(0x16, 0x16, 0x16),
  // 表格：表头一行加深一点底色，行之间一条细横线，竖线几乎看不见——
  // 跟 DSH 里的表格一个观感（靠横线分行，不靠网格线）。
  tableHeaderBg: rgb(0x1e, 0x1e, 0x1e),
  tableBorder: rgb(0x3a, 0x3a, 0x3a),
  tableHeaderText: rgb(0xf0, 0xf0, 0xf0),
  // 对话回合的对话框底色：
  //  - 回答用略亮一点的深灰 + 白标签，一眼看出是「AI 说的」；
  //  - 追问用带一点蓝的深色 + 蓝标签，一眼看出是「我问的」。
  turnAnswerBg: rgb(0x13, 0x13, 0x13),
  turnAnswerBorder: rgb(0x3c, 0x3c, 0x3c),
  turnAnswerLabel: rgb(0xd8, 0xd8, 0xd8),
  turnQuestionBg: rgb(0x10, 0x14, 0x1c),
  turnQuestionBorder: rgb(0x33, 0x4d, 0x70),
  turnQuestionLabel: rgb(0x7a, 0xb4, 0xf0),
  // 回合标题左边那一小段色条：回答是灰的，追问是蓝的。
  turnAnswerAccent: rgb(0x8a, 0x8a, 0x8a),
  turnQuestionAccent: rgb(0x4f, 0x9c, 0xff),
  // 悬停反馈：底色微微变浅、描边提亮。
  hoverBg: rgb(0x22, 0x22, 0x22),
  hoverBorder: rgb(0xb4, 0xb4, 0xb4),
  hoverText: rgb(0xff, 0xff, 0xff),
  scrollTrack: rgb(0x14, 0x14, 0x14),
  scrollThumb: rgb(0x5c, 0x5c, 0x5c),
  link: rgb(0x6a, 0xb0, 0xff),
  keepBorder: rgb(0x8f, 0xc8, 0x7a),
  error: rgb(0xff, 0x6b, 0x6b),
}

/** RGB 三元组 → Win32 COLORREF（0x00BBGGRR）。 */
export function rgb(r, g, b) {
  return ((b & 0xff) << 16) | ((g & 0xff) << 8) | (r & 0xff)
}

const FONT_UI = 'Microsoft YaHei UI'
const FONT_MONO = 'Cascadia Mono'

/** 字体缓存：同一把字体只创建一次。 */
export function createFontCache(api) {
  const cache = new Map()
  return {
    get(size, weight, family, italic = false, strike = false) {
      const key = `${size}|${weight}|${family}|${italic ? 1 : 0}|${strike ? 1 : 0}`
      const hit = cache.get(key)
      if (hit !== undefined) return hit
      const font = api.CreateFontW(
        -Math.round(size),
        0,
        0,
        0,
        weight,
        italic ? 1 : 0,
        0,
        strike ? 1 : 0,
        api.DEFAULT_CHARSET,
        api.OUT_DEFAULT_PRECIS,
        api.CLIP_DEFAULT_PRECIS,
        // 分层窗口是逐像素 alpha：ClearType 的次像素渲染会在文字边缘留下彩色描边，
        // 这里必须用灰度抗锯齿。
        api.ANTIALIASED_QUALITY,
        0,
        wideString(family),
      )
      cache.set(key, font)
      return font
    },
    dispose() {
      for (const font of cache.values()) {
        try {
          api.DeleteObject(font)
        } catch {
          /* ignore */
        }
      }
      cache.clear()
    },
  }
}

/**
 * 单个字符的宽度。
 *
 * 为什么要自己量：`DT_WORDBREAK` 只在**空格**处断行，中文整段没有空格，
 * 于是长句会直接溢出被裁掉。自己按字符累加宽度才能正确换行。
 * 量过的字符缓存起来，避免长文本反复调 GDI。
 */
const charWidthCache = new Map()

function charWidth(api, hdc, font, ch) {
  const key = `${font}|${ch}`
  const hit = charWidthCache.get(key)
  if (hit !== undefined) return hit
  const slot = api.koffi.alloc('QA_SIZE', 1)
  let width = 0
  const old = api.SelectObject(hdc, font)
  try {
    api.koffi.encode(slot, 'QA_SIZE', { cx: 0, cy: 0 })
    api.GetTextExtentPoint32W(hdc, wideString(ch), ch.length, slot)
    width = api.koffi.decode(slot, 'QA_SIZE').cx
  } catch {
    width = 0
  } finally {
    api.SelectObject(hdc, old)
    api.koffi.free(slot)
  }
  charWidthCache.set(key, width)
  return width
}

function fill(api, hdc, rect, color) {
  const brush = api.CreateSolidBrush(color)
  try {
    api.FillRect(hdc, rect, brush)
  } finally {
    api.DeleteObject(brush)
  }
}

function stroke(api, hdc, rect, color) {
  const pen = api.CreatePen(0 /* PS_SOLID */, 1, color)
  // NULL_BRUSH：只描边，不动内部。换成实体刷子会把整个矩形刷白。
  const brush = api.GetStockObject(5 /* NULL_BRUSH */)
  const oldPen = api.SelectObject(hdc, pen)
  const oldBrush = api.SelectObject(hdc, brush)
  try {
    api.Rectangle(hdc, rect.left, rect.top, rect.right, rect.bottom)
  } finally {
    api.SelectObject(hdc, oldPen)
    api.SelectObject(hdc, oldBrush)
    api.DeleteObject(pen)
  }
}

/** GDI+ 实例（由宿主注入；没注入时退回 GDI 的硬边绘制）。 */
let gdiplus = null

/** 注入 GDI+，用于抗锯齿圆角。 */
export function setGdiplus(instance) {
  gdiplus = instance
}

/** 圆角矩形：优先走 GDI+（抗锯齿），没有就退回 GDI 的 RoundRect（硬边）。 */
function roundRect(api, hdc, rect, radius, fillColor, borderColor) {
  if (gdiplus !== null) {
    if (fillColor !== undefined) gdiplus.fillRoundRect(hdc, rect, radius, fillColor)
    if (borderColor !== undefined) gdiplus.strokeRoundRect(hdc, rect, radius, borderColor, 1)
    return
  }
  const brush = fillColor === undefined ? api.GetStockObject(5) : api.CreateSolidBrush(fillColor)
  const pen = api.CreatePen(0 /* PS_SOLID */, 1, borderColor ?? fillColor ?? 0)
  const oldBrush = api.SelectObject(hdc, brush)
  const oldPen = api.SelectObject(hdc, pen)
  try {
    api.RoundRect(hdc, rect.left, rect.top, rect.right, rect.bottom, radius * 2, radius * 2)
  } finally {
    api.SelectObject(hdc, oldBrush)
    api.SelectObject(hdc, oldPen)
    api.DeleteObject(pen)
    if (fillColor !== undefined) api.DeleteObject(brush)
  }
}

/**
 * 铺一块**圆角**底色（可选描边）。
 *
 * 为什么不能先 `fill()` 再 `roundRect()`：GDI 的 FillRect 是硬矩形，
 * 会把圆角外的四个角也涂上底色。分层窗口的 alpha 只有外框一层，
 * 这些多涂出来的角就会变成「方块」，盖住面板的圆角。
 * 直接用 GDI+ 的圆角路径填充，角上本来就是背景色，形状自然对。
 */
function fillRound(api, hdc, rect, radius, fillColor, borderColor) {
  roundRect(api, hdc, rect, radius, fillColor, borderColor)
}

function drawText(api, hdc, font, text, rect, color, format = api.DT_LEFT) {
  api.SetBkMode(hdc, api.TRANSPARENT)
  api.SetTextColor(hdc, color)
  const old = api.SelectObject(hdc, font)
  try {
    const buffer = wideString(text)
    api.DrawTextW(hdc, buffer, text.length, rect, format)
  } finally {
    api.SelectObject(hdc, old)
  }
}

/** 量一段文字在给定宽度下需要多少高度（用于滚动与排版）。 */
function measureHeight(api, hdc, font, text, width, format) {
  api.SetBkMode(hdc, api.TRANSPARENT)
  const old = api.SelectObject(hdc, font)
  try {
    const buffer = wideString(text)
    const rect = { left: 0, top: 0, right: width, bottom: 0 }
    const flags = format | api.DT_CALCRECT
    api.DrawTextW(hdc, buffer, text.length, rect, flags)
    return rect.bottom - rect.top
  } finally {
    api.SelectObject(hdc, old)
  }
}

/* ------------------------------------------------------------------ */
/* 工具条                                                              */
/* ------------------------------------------------------------------ */

/** 工具条本身就是那颗「纯黑胶囊」：窗口大小 = 胶囊大小。 */
export const TOOLBAR_HEIGHT = 36
export const TOOLBAR_WIDTH = 124

export function layoutToolbar(scale) {
  const height = Math.round(TOOLBAR_HEIGHT * scale)
  const width = Math.round(TOOLBAR_WIDTH * scale)
  return {
    width,
    height,
    radius: Math.round(height / 2),
    fontSize: Math.round(14 * scale),
  }
}

export function drawToolbar(api, hdc, { width, height, scale, fonts, hovering }) {
  const layout = layoutToolbar(scale)
  const inset = Math.max(1, Math.round(scale))
  // 先用边框色铺满整窗：窗口的 alpha 遮罩会把四角圆掉，露出来的这一圈就是描边。
  fill(api, hdc, { left: 0, top: 0, right: width, bottom: height }, hovering ? THEME.hoverBorder : THEME.border)
  // 再内缩 1px 铺底色，得到干净的 1px 浅灰边；悬停时底色微微变浅。
  roundRect(
    api,
    hdc,
    { left: inset, top: inset, right: width - inset, bottom: height - inset },
    Math.max(1, Math.round((height - inset * 2) / 2)),
    hovering ? THEME.hoverBg : THEME.bg,
  )
  drawText(
    api,
    hdc,
    fonts.get(layout.fontSize, api.FW_BOLD, FONT_UI),
    '发给 Agent',
    { left: 0, top: 1, right: width - 1, bottom: height - 1 },
    THEME.text,
    api.DT_CENTER | api.DT_VCENTER | api.DT_SINGLELINE | api.DT_NOPREFIX,
  )
}

/* ------------------------------------------------------------------ */
/* 回答窗口                                                            */
/* ------------------------------------------------------------------ */

export function layoutPanel(scale) {
  const header = Math.round(38 * scale)
  // 状态行（答案下方的灰字）只占一行字的高度。
  const footer = Math.round(20 * scale)
  const gap = Math.round(10 * scale)
  const pad = Math.round(14 * scale)
  const selectionHeight = Math.round(46 * scale)
  // 追问区单独占一条带子：比普通行高一点，好让「输入框 + 按钮」整体
  // 读成一个对话框，而不是答案区下面随便挂着几块控件。
  const composerHeight = Math.round(34 * scale)
  // 追问区容器离面板底边的距离。
  // 必须 ≥ 面板圆角半径（10*scale），否则容器的直角会盖住面板底部的圆角。
  const composerMargin = Math.round(12 * scale)
  return {
    header,
    footer,
    gap,
    pad,
    selectionHeight,
    composerHeight,
    composerMargin,
    closeButton: {
      left: 0,
      top: 0,
      right: Math.round(34 * scale),
      bottom: header,
    },
    // 「最小化」按钮：紧挨着右上角的 ×，靠左。
    minimizeButton: {
      left: 0,
      top: 0,
      right: Math.round(30 * scale),
      bottom: header,
    },
    // 「最大化/还原」按钮：最小化按钮左边。
    maximizeButton: {
      left: 0,
      top: 0,
      right: Math.round(30 * scale),
      bottom: header,
    },
    input: {
      left: pad,
      top: 0,
      right: 0,
      bottom: Math.round(30 * scale),
    },
    copyButton: { left: 0, top: 0, right: 0, bottom: 0 },
    expandButton: { left: 0, top: 0, right: 0, bottom: 0 },
    answer: { left: pad, top: 0, right: 0, bottom: 0 },
  }
}

/** 滚动条槽位宽度（物理像素按 scale 缩放）。 */
export const SCROLLBAR_WIDTH = 8

/** 滚动条 thumb 的宽度（槽位内缩 1px 后的宽度）。 */
function thumbWidth(scale) {
  return Math.max(2, Math.round((SCROLLBAR_WIDTH - 2) * scale))
}

/**
 * 面板里各可点区域的实际几何。
 *
 * 绘制、命中测试、悬停判定**共用这一份**，避免出现「看起来在这儿、点了没反应」。
 */
export function panelGeometry(scale, width, height) {
  const layout = layoutPanel(scale)
  const inset = Math.max(1, Math.round(scale))
  const pad = layout.pad
  // 自下往上排（每一块都必须完整落在面板内，且不碰面板四角的圆角）：
  //   追问区容器 → 输入框/按钮那一行 → 状态行 → 正文区
  const composerMargin = layout.composerMargin
  const composerPad = Math.round(6 * scale)
  const composerBottom = height - composerMargin
  const composerTop = composerBottom - layout.composerHeight - composerPad * 2
  const rowTop = composerTop + composerPad
  const rowBottom = rowTop + layout.composerHeight
  const statusBottom = composerTop - Math.round(4 * scale)
  const statusTop = statusBottom - layout.footer
  const footerTop = statusTop - Math.round(4 * scale)
  const buttonWidth = Math.round(46 * scale)

  const buttons = []
  let x = width - pad
  // 从右往左排：关闭 / 保留 / 复制
  // （「放大」不在底部了，改到右上角头部，做成常见的方框图标。）
  const order = [
    { id: 'close', label: '关闭' },
    { id: 'keep', label: '保留' },
    { id: 'copy', label: '复制' },
  ]
  for (const button of order) {
    x -= buttonWidth
    buttons.push({ ...button, rect: { left: x, top: rowTop, right: x + buttonWidth, bottom: rowBottom } })
  }

  return {
    layout,
    inset,
    closeX: {
      left: width - layout.closeButton.right,
      top: 0,
      right: width - inset,
      bottom: layout.header,
    },
    // 最小化按钮：× 左边那一块。
    minimizeX: {
      left: width - layout.closeButton.right - layout.minimizeButton.right,
      top: 0,
      right: width - layout.closeButton.right,
      bottom: layout.header,
    },
    // 最大化/还原按钮：再往左一块。
    maximizeX: {
      left: width - layout.closeButton.right - layout.minimizeButton.right - layout.maximizeButton.right,
      top: 0,
      right: width - layout.closeButton.right - layout.minimizeButton.right,
      bottom: layout.header,
    },
    // 追问区容器：输入框和四个按钮都落在这一块里面，
    // 外面再套一圈底色 + 描边，整块读成一个对话框。
    composer: {
      left: composerMargin,
      top: composerTop,
      right: width - composerMargin,
      bottom: composerBottom,
    },
    // 「追问」标签：composer 左侧竖条右边的那一小块。
    composerLabel: {
      left: composerMargin + Math.round(8 * scale),
      top: rowTop,
      right: composerMargin + Math.round(42 * scale),
      bottom: rowBottom,
    },
    input: {
      // 输入框左边界要让开「追问」标签。
      left: composerMargin + Math.round(48 * scale),
      top: rowTop,
      // 输入框右边界要让开全部按钮（按钮数量变了这里自动跟着变）。
      right: width - pad - buttonWidth * order.length - Math.round(6 * scale),
      bottom: rowBottom,
    },
    buttons,
    // 状态行（答案下方的灰字）所在的那一条。
    status: {
      left: pad,
      top: statusTop,
      right: width - pad,
      bottom: statusBottom,
    },
    // 正文区下边界 = 状态行上方留 4px。
    footerTop,
  }
}

function inside(rect, point) {
  return point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom
}

/**
 * 命中测试：返回 'closeX' | 'minimizeX' | 'header' | 'copy' | 'expand' | 'close' |
 * 'input' | 'scroll-thumb' | 'scroll-track' | null。
 *
 * @param {number} scale
 * @param {number} width
 * @param {number} height
 * @param {{x:number,y:number}} point 客户区坐标
 * @param {{maxScroll:number, track?:any, thumb?:any}} [flow] 上一次绘制算出的滚动几何
 */
export function panelHitTest(scale, width, height, point, flow) {
  const geometry = panelGeometry(scale, width, height)
  if (inside(geometry.closeX, point)) return 'closeX'
  if (inside(geometry.minimizeX, point)) return 'minimizeX'
  if (inside(geometry.maximizeX, point)) return 'maximizeX'
  if (point.y < geometry.layout.header) return 'header'
  for (const button of geometry.buttons) {
    if (inside(button.rect, point)) return button.id
  }
  if (inside(geometry.input, point)) return 'input'
  if (flow !== undefined && flow.maxScroll > 0 && flow.track !== undefined) {
    if (inside(flow.track, point)) {
      return flow.thumb !== undefined && inside(flow.thumb, point) ? 'scroll-thumb' : 'scroll-track'
    }
  }
  return null
}

/** 哪些区域算可点（用来决定是否换成手型光标）。 */
export function panelIsClickable(id) {
  return (
    id === 'closeX' ||
    id === 'minimizeX' ||
    id === 'maximizeX' ||
    id === 'copy' ||
    id === 'keep' ||
    id === 'close' ||
    id === 'input' ||
    id === 'scroll-thumb' ||
    id === 'scroll-track'
  )
}

/**
 * 文本光标（IDC_IBEAM）：悬停/聚焦在追问输入框上时在文字末尾画一根竖线。
 *
 * 这是「选中反馈」的落点：输入框是自绘的，没有系统的 caret，
 * 所以聚焦与否只能靠这根竖线 + 边框提亮来表达。
 *
 * @param {number} scale
 * @param {number} fontSize 字号（物理像素）
 * @param {string} text 已输入的文字
 * @param {number} textLeft 文字起点 x（物理像素）
 * @param {number} textTop 文字框顶部 y
 * @param {number} textBottom 文字框底部 y
 * @returns {{x:number, top:number, bottom:number}|null} 光标的竖线位置
 */
export function caretRect(api, hdc, fonts, scale, fontSize, text, textLeft, textTop, textBottom) {
  const font = fonts.get(Math.round(fontSize), api.FW_NORMAL, FONT_UI)
  let width = 0
  if (typeof text === 'string' && text !== '') {
    const slot = api.koffi.alloc('QA_SIZE', 1)
    const old = api.SelectObject(hdc, font)
    try {
      api.koffi.encode(slot, 'QA_SIZE', { cx: 0, cy: 0 })
      api.GetTextExtentPoint32W(hdc, wideString(text), text.length, slot)
      width = api.koffi.decode(slot, 'QA_SIZE').cx
    } catch {
      width = 0
    } finally {
      api.SelectObject(hdc, old)
      api.koffi.free(slot)
    }
  }
  const x = Math.round(textLeft + width)
  const top = Math.round(textTop + Math.round(fontSize * 0.18))
  const bottom = Math.round(textBottom - Math.round(fontSize * 0.18))
  return { x, top: Math.min(top, bottom - 1), bottom }
}

/**
 * 计算一个回合（回答或追问）的排版。
 *
 * 每一回合是一个独立的「对话框」：上面一条标题（色条 + 标签），
 * 下面一块正文。正文仍然走 Markdown 渲染 + 按字符宽度折行。
 *
 * 表格是**整块**排版的：先量出每一列需要多宽，再按比例分给正文宽度，
 * 然后每列单独折行、每行画一条横线。DSH 里的表格是真正的网格，
 * 这里至少要做到「列对齐 + 表头有底色 + 行之间有分隔线」。
 *
 * @param {{api:any, hdc:any, fonts:any}} ctx
 * @param {number} scale
 * @param {number} areaWidth 正文可用宽度（物理像素）
 * @param {'answer'|'question'} kind
 * @param {string} text 正文
 * @returns {{ lines: Array<any>, totalHeight: number }}
 */
function layoutTurn(ctx, scale, areaWidth, kind, text) {
  const { api, hdc, fonts } = ctx
  const bodySize = Math.round((kind === 'question' ? 13 : 14) * scale)
  const codeSize = Math.round(13 * scale)
  const blocks = renderMarkdown(text)
  const out = []
  let y = 0

  for (let index = 0; index < blocks.length; index++) {
    const block = blocks[index]

    if (block.kind === 'blank') {
      y += Math.round(8 * scale)
      continue
    }
    if (block.kind === 'rule') {
      out.push({ kind: 'rule', y, height: Math.max(1, Math.round(1 * scale)) })
      y += Math.round(10 * scale)
      continue
    }

    // 表格：连续的 table-row 块是一张表，整体排一次。
    if (block.kind === 'table-row') {
      const tableBlocks = []
      while (index < blocks.length && blocks[index].kind === 'table-row') {
        tableBlocks.push(blocks[index])
        index++
      }
      index -= 1
      const table = layoutTable(ctx, scale, areaWidth, tableBlocks)
      for (const line of table.lines) {
        out.push({ ...line, y: y + line.y })
      }
      y += table.height
      continue
    }

    const isCode = block.kind === 'code'
    const isHeading = block.kind === 'heading' || block.kind === 'subheading'
    let size = isCode ? codeSize : bodySize
    if (isHeading) size = Math.round((block.kind === 'heading' ? 17 : 15) * scale)
    const family = isCode ? FONT_MONO : FONT_UI
    const baseWeight = isHeading ? api.FW_BOLD : api.FW_NORMAL
    const lineHeight = Math.max(Math.round(size * 1.5), Math.round(size + 4 * scale))

    const indent = Math.round(
      (block.indent * 16 + (block.kind === 'bullet' || block.kind === 'ordered' || block.kind === 'task' ? 16 : 0)) *
        scale,
    )
    const maxWidth = Math.max(40, areaWidth - indent)

    // 组装这一行的片段（前缀标记 + 内联 run）
    /** @type {Array<{text:string,bold:boolean,italic:boolean,code:boolean,strike:boolean,link:boolean}>} */
    const pieces = []
    if (block.marker !== '') {
      pieces.push({ text: block.marker, bold: false, italic: false, code: block.mono === true, strike: false, link: false })
    }
    for (const item of block.runs ?? []) {
      pieces.push({
        text: item.text,
        bold: item.bold === true || isHeading,
        italic: item.italic === true,
        code: item.code === true || isCode,
        strike: item.strike === true,
        link: item.link === true,
      })
    }

    const wrapped = wrapPieces(api, hdc, fonts, pieces, {
      size,
      family,
      baseWeight,
      maxWidth,
      blockWeight: baseWeight,
    })

    for (const visual of wrapped) {
      out.push({
        kind: block.kind,
        y,
        height: lineHeight,
        indent,
        runs: visual,
        isCode,
        quote: block.kind === 'quote',
      })
      y += lineHeight
    }
    if (isCode) y += Math.round(2 * scale)
  }

  return { lines: out, totalHeight: y }
}

/**
 * 表格排版：按列宽对齐，表头加底色，行与行之间有横线。
 *
 * 步骤：
 *  1. 量出每一列在等宽字体下的最长内容宽度（自然宽度）；
 *  2. 自然宽度总和超出可用宽度时，按比例压缩（至少给每列留一点）；
 *  3. 每列在自己的宽度里折行，行高取该行所有列的最大值；
 *  4. 输出「格子」而不是「行」，绘制层按格子画。
 *
 * @param {{api:any, hdc:any, fonts:any}} ctx
 * @param {number} scale
 * @param {number} areaWidth 正文可用宽度（物理像素）
 * @param {Array<any>} rows 表格行（第一行可能是表头）
 * @returns {{ lines: Array<any>, height: number }}
 */
function layoutTable(ctx, scale, areaWidth, rows) {
  const { api, hdc, fonts } = ctx
  const size = Math.round(12 * scale)
  const cellPad = Math.round(6 * scale)
  const rowGap = Math.round(4 * scale)
  const font = fonts.get(size, api.FW_NORMAL, FONT_MONO)
  const boldFont = fonts.get(size, api.FW_BOLD, FONT_MONO)

  const columnCount = rows.reduce((max, row) => Math.max(max, row.cells.length), 0)
  if (columnCount === 0) return { lines: [], height: 0 }

  // 自然宽度：每一列最宽的那格。
  const natural = new Array(columnCount).fill(0)
  for (const row of rows) {
    for (let c = 0; c < columnCount; c++) {
      const text = row.cells[c] ?? ''
      if (text === '') continue
      const width = measureTextWidth(api, hdc, row.header === true ? boldFont : font, text)
      natural[c] = Math.max(natural[c], width)
    }
  }
  // 每列至少要能放下三个字符，不然窄表会挤成一团。
  const minWidth = Math.round(24 * scale)
  for (let c = 0; c < columnCount; c++) natural[c] = Math.max(natural[c], minWidth)

  const contentWidth = Math.max(columnCount * minWidth, areaWidth - cellPad * 2)
  let total = natural.reduce((sum, width) => sum + width, 0)
  const widths = natural.slice()
  if (total > contentWidth) {
    // 超宽了：按比例压缩，但每列不低于 minWidth。
    const scaleFactor = contentWidth / total
    let used = 0
    for (let c = 0; c < columnCount; c++) {
      widths[c] = Math.max(minWidth, Math.floor(natural[c] * scaleFactor))
      used += widths[c]
    }
    // 压缩后可能仍然超宽（受 minWidth 限制），从最宽的那列开始削。
    let guard = 0
    while (used > contentWidth && guard < columnCount * 8) {
      let widest = 0
      for (let c = 1; c < columnCount; c++) if (widths[c] > widths[widest]) widest = c
      if (widths[widest] <= minWidth) break
      widths[widest] -= 1
      used -= 1
      guard++
    }
    total = used
  }

  const lines = []
  let y = 0
  for (const row of rows) {
    const rowFont = row.header === true ? boldFont : font
    const lineHeight = Math.max(Math.round(size * 1.5), Math.round(size + 4 * scale))
    // 每一列单独折行。
    const cellLines = []
    let rowHeight = lineHeight
    for (let c = 0; c < columnCount; c++) {
      const text = row.cells[c] ?? ''
      const pieces = text === '' ? [] : [{ text, bold: row.header === true, italic: false, code: true, strike: false, link: false }]
      const wrapped = wrapPieces(api, hdc, fonts, pieces, {
        size,
        family: FONT_MONO,
        baseWeight: row.header === true ? api.FW_BOLD : api.FW_NORMAL,
        maxWidth: widths[c],
        blockWeight: row.header === true ? api.FW_BOLD : api.FW_NORMAL,
      })
      cellLines.push(wrapped)
      rowHeight = Math.max(rowHeight, wrapped.length * lineHeight)
    }
    lines.push({
      kind: 'table-row',
      y,
      height: rowHeight,
      header: row.header === true,
      cells: cellLines,
      widths,
      columnCount,
    })
    y += rowHeight + rowGap
  }
  // 最后一行后面不留空隙。
  const height = Math.max(0, y - rowGap)
  for (const line of lines) line.y += 0
  return { lines, height }
}

/**
 * 画表格的一行。
 *
 * 表头一行铺一层更亮的底色 + 一条下边线；每一行下面一条细横线。
 * 竖直方向不画网格线（太密，反而看不清内容）。
 *
 * @param {any} api
 * @param {any} hdc
 * @param {{line:any, left:number, top:number, right:number, scale:number}} options
 */
function drawTableRow(api, hdc, { line, left, top, right, scale }) {
  const cellPad = Math.round(6 * scale)
  const rowHeight = Math.round(line.height)
  const topRounded = Math.round(top)
  const bottomRounded = topRounded + rowHeight

  if (line.header === true) {
    fill(api, hdc, { left, top: topRounded, right, bottom: bottomRounded }, THEME.tableHeaderBg)
  }
  // 行分隔线。
  const pen = api.CreatePen(0, 1, THEME.tableBorder)
  const oldPen = api.SelectObject(hdc, pen)
  api.MoveToEx(hdc, left, bottomRounded, null)
  api.LineTo(hdc, right, bottomRounded)
  api.SelectObject(hdc, oldPen)
  api.DeleteObject(pen)

  // 每一列的内容。
  let x = left + cellPad
  for (let c = 0; c < line.columnCount; c++) {
    const width = line.widths[c] ?? 0
    const cellLines = line.cells[c] ?? []
    const color = line.header === true ? THEME.tableHeaderText : THEME.text
    for (let li = 0; li < cellLines.length; li++) {
      const visual = cellLines[li]
      const ly = topRounded + li * Math.round((line.height) / Math.max(1, cellLines.length))
      for (const run of visual) {
        api.SetBkMode(hdc, api.TRANSPARENT)
        api.SetTextColor(hdc, color)
        const old = api.SelectObject(hdc, run.font)
        try {
          const buffer = wideString(run.text)
          api.DrawTextW(
            hdc,
            buffer,
            run.text.length,
            {
              left: Math.round(x + run.x),
              top: Math.round(ly),
              right: Math.round(x + run.x + run.width + 2),
              bottom: Math.round(ly + line.height / Math.max(1, cellLines.length)),
            },
            api.DT_LEFT | api.DT_SINGLELINE | api.DT_VCENTER | api.DT_NOPREFIX,
          )
        } finally {
          api.SelectObject(hdc, old)
        }
      }
    }
    x += width + cellPad * 2
  }
}

/** 量一段文字的像素宽度。 */
function measureTextWidth(api, hdc, font, text) {
  let width = 0
  const old = api.SelectObject(hdc, font)
  try {
    const slot = api.koffi.alloc('QA_SIZE', 1)
    try {
      api.koffi.encode(slot, 'QA_SIZE', { cx: 0, cy: 0 })
      api.GetTextExtentPoint32W(hdc, wideString(text), text.length, slot)
      width = api.koffi.decode(slot, 'QA_SIZE').cx
    } finally {
      api.koffi.free(slot)
    }
  } catch {
    width = 0
  } finally {
    api.SelectObject(hdc, old)
  }
  return width
}

/**
 * 排版整个对话（回合列表）。
 *
 * 返回的每一项都是一段「可绘制的内容」：
 *   - `{ type: 'turn', kind, ... }` 一个回合（回答或追问）
 *   - 回合之间还会插 `{ type: 'gap' }` 作为分隔
 *
 * @param {{api:any, hdc:any, fonts:any}} ctx
 * @param {number} scale
 * @param {number} areaWidth 正文可用宽度（物理像素）
 * @param {Array<{kind:string, text:string}>} turns
 * @returns {{ items: Array<any>, totalHeight: number }}
 */
export function layoutTurns(ctx, scale, areaWidth, turns) {
  const items = []
  let y = 0
  const gap = Math.round(12 * scale)
  const list = Array.isArray(turns) ? turns : []
  for (let i = 0; i < list.length; i++) {
    const turn = list[i]
    const kind = turn?.kind === 'question' ? 'question' : 'answer'
    const text = typeof turn?.text === 'string' ? turn.text : ''
    const flow = layoutTurn(ctx, scale, areaWidth, kind, text)
    // 标题条高度：一行小字。
    const labelHeight = Math.round(20 * scale)
    const bodyPad = Math.round(8 * scale)
    const hasBody = flow.totalHeight > 0
    const item = {
      type: 'turn',
      kind,
      labelHeight,
      // 这一回合的顶边（相对正文区顶部）。绘制时用 item.y 定位卡片。
      y,
      bodyTop: y + labelHeight + (hasBody ? bodyPad : 0),
      bodyHeight: flow.totalHeight,
      lines: flow.lines,
    }
    items.push(item)
    y = item.bodyTop + flow.totalHeight
    if (i < list.length - 1) {
      items.push({ type: 'gap', y, height: gap })
      y += gap
    }
  }
  return { items, totalHeight: y }
}

/**
 * 把一行片段按字符宽度折成若干视觉行。
 *
 * 每个视觉行是一组 `{ text, font, x, width, link }`，绘制时逐段推进即可。
 */
function wrapPieces(api, hdc, fonts, pieces, options) {
  const { size, family, baseWeight, maxWidth } = options
  /** @type {Array<Array<{text:string,font:any,x:number,width:number,link:boolean}>>} */
  const visualLines = []
  let current = []
  let x = 0

  const pushLine = () => {
    if (current.length > 0) visualLines.push(current)
    current = []
    x = 0
  }

  for (const piece of pieces) {
    const weight = piece.bold ? api.FW_BOLD : baseWeight
    const font = fonts.get(size, weight, piece.code ? FONT_MONO : family, piece.italic, piece.strike)
    // 用 Array.from 保留代理对，避免把 emoji 拆成半个码元
    for (const ch of Array.from(piece.text)) {
      const width = charWidth(api, hdc, font, ch)
      if (x + width > maxWidth && x > 0) pushLine()
      const last = current[current.length - 1]
      if (last !== undefined && last.font === font && last.link === piece.link) {
        last.text += ch
        last.width += width
      } else {
        current.push({ text: ch, font, x, width, link: piece.link })
      }
      x += width
    }
  }
  pushLine()
  if (visualLines.length === 0) visualLines.push([])
  return visualLines
}

export function drawPanel(api, hdc, { width, height, scale, fonts, state }) {
  const layout = layoutPanel(scale)
  const headerText = state.title ?? 'Quick Ask'
  const inset = Math.max(1, Math.round(scale))
  const radius = Math.round(10 * scale)

  // 先铺边框色，再内缩 1px 铺底色：露出来的一圈就是干净的浅灰描边。
  fill(api, hdc, { left: 0, top: 0, right: width, bottom: height }, THEME.border)
  roundRect(
    api,
    hdc,
    { left: inset, top: inset, right: width - inset, bottom: height - inset },
    Math.max(1, radius - inset),
    THEME.bg,
  )

  // 头部：黑色，与正文只隔一条浅灰细线
  const pen = api.CreatePen(0, 1, THEME.borderDim)
  const oldPen = api.SelectObject(hdc, pen)
  api.MoveToEx(hdc, inset, layout.header, null)
  api.LineTo(hdc, width - inset, layout.header)
  api.SelectObject(hdc, oldPen)
  api.DeleteObject(pen)
  drawText(
    api,
    hdc,
    fonts.get(Math.round(13 * scale), api.FW_BOLD, FONT_UI),
    headerText,
    { left: layout.pad, top: 0, right: width - layout.closeButton.right, bottom: layout.header - 1 },
    THEME.text,
    api.DT_LEFT | api.DT_VCENTER | api.DT_SINGLELINE | api.DT_NOPREFIX,
  )
  // 头部 × 关闭：悬停时给一块浅浅的方底 + 更亮的字
  const geometry = panelGeometry(scale, width, height)
  const closeHover = state.hover === 'closeX'
  if (closeHover) {
    // 这块不能伸到面板的右上角圆角里，否则会盖住圆角。
    // 面板圆角半径是 10*scale，所以右边界留 14*scale。
    const closeHoverRect = {
      left: geometry.closeX.left + Math.round(4 * scale),
      top: Math.round(6 * scale),
      right: width - Math.round(14 * scale),
      bottom: Math.round(geometry.layout.header - 6 * scale),
    }
    fillRound(api, hdc, closeHoverRect, Math.round(5 * scale), THEME.hoverBg)
  }
  drawText(
    api,
    hdc,
    fonts.get(Math.round(16 * scale), api.FW_NORMAL, FONT_UI),
    '×',
    { left: width - layout.closeButton.right, top: 0, right: width - 2, bottom: layout.header - 1 },
    closeHover ? THEME.hoverText : THEME.muted,
    api.DT_CENTER | api.DT_VCENTER | api.DT_SINGLELINE | api.DT_NOPREFIX,
  )
  // 头部「最小化」：画一根短横线（—）。
  // 作用是把面板收进任务栏，内容不丢，之后从任务栏点回来。
  const minimizeHover = state.hover === 'minimizeX'
  if (minimizeHover) {
    const minimizeHoverRect = {
      left: geometry.minimizeX.left + Math.round(4 * scale),
      top: Math.round(6 * scale),
      right: geometry.minimizeX.right - Math.round(4 * scale),
      bottom: Math.round(geometry.layout.header - 6 * scale),
    }
    fillRound(api, hdc, minimizeHoverRect, Math.round(5 * scale), THEME.hoverBg)
  }
  {
    const barWidth = Math.round(11 * scale)
    const barThickness = Math.max(1, Math.round(1.5 * scale))
    const centerY = Math.round(geometry.layout.header / 2)
    const barPen = api.CreatePen(0, barThickness, minimizeHover ? THEME.hoverText : THEME.muted)
    const oldBarPen = api.SelectObject(hdc, barPen)
    api.MoveToEx(hdc, geometry.minimizeX.left + (geometry.minimizeX.right - geometry.minimizeX.left - barWidth) / 2, centerY, null)
    api.LineTo(hdc, geometry.minimizeX.left + (geometry.minimizeX.right - geometry.minimizeX.left + barWidth) / 2, centerY)
    api.SelectObject(hdc, oldBarPen)
    api.DeleteObject(barPen)
  }
  // 头部「最大化/还原」：常见的方框图标（还原时是错开的两个方框）。
  const maximizeHover = state.hover === 'maximizeX'
  if (maximizeHover) {
    const maximizeHoverRect = {
      left: geometry.maximizeX.left + Math.round(4 * scale),
      top: Math.round(6 * scale),
      right: geometry.maximizeX.right - Math.round(4 * scale),
      bottom: Math.round(geometry.layout.header - 6 * scale),
    }
    fillRound(api, hdc, maximizeHoverRect, Math.round(5 * scale), THEME.hoverBg)
  }
  {
    const boxSize = Math.round(10 * scale)
    const stroke = Math.max(1, Math.round(1.5 * scale))
    const color = maximizeHover ? THEME.hoverText : THEME.muted
    const cx = (geometry.maximizeX.left + geometry.maximizeX.right) / 2
    const cy = geometry.layout.header / 2
    const boxPen = api.CreatePen(0, stroke, color)
    const oldBoxPen = api.SelectObject(hdc, boxPen)
    if (state.expanded === true) {
      // 还原：两个错开的方框，前面那个只画三条边。
      const backLeft = Math.round(cx - boxSize / 2 + 3 * scale)
      const backTop = Math.round(cy - boxSize / 2 - 2 * scale)
      api.MoveToEx(hdc, backLeft, backTop, null)
      api.LineTo(hdc, backLeft + boxSize, backTop)
      api.LineTo(hdc, backLeft + boxSize, backTop + boxSize)
      api.MoveToEx(hdc, backLeft, backTop + boxSize, null)
      api.LineTo(hdc, backLeft + boxSize, backTop + boxSize)
      const frontLeft = Math.round(cx - boxSize / 2 - 2 * scale)
      const frontTop = Math.round(cy - boxSize / 2 + 3 * scale)
      api.MoveToEx(hdc, frontLeft, frontTop, null)
      api.LineTo(hdc, frontLeft + boxSize, frontTop)
      api.LineTo(hdc, frontLeft + boxSize, frontTop + boxSize)
      api.LineTo(hdc, frontLeft, frontTop + boxSize)
    } else {
      // 最大化：单个方框。
      const left = Math.round(cx - boxSize / 2)
      const top = Math.round(cy - boxSize / 2)
      api.MoveToEx(hdc, left, top, null)
      api.LineTo(hdc, left + boxSize, top)
      api.LineTo(hdc, left + boxSize, top + boxSize)
      api.LineTo(hdc, left, top + boxSize)
      api.LineTo(hdc, left, top)
    }
    api.SelectObject(hdc, oldBoxPen)
    api.DeleteObject(boxPen)
  }

  // 选区预览
  const selectionTop = layout.header
  const selectionRect = {
    left: layout.pad,
    top: selectionTop + Math.round(8 * scale),
    right: width - layout.pad,
    bottom: selectionTop + Math.round(8 * scale) + layout.selectionHeight,
  }
  const selectionRadius = Math.round(6 * scale)
  // 直接用圆角路径铺底 + 描边：角上本来就是面板底色，形状自然对。
  fillRound(api, hdc, selectionRect, selectionRadius, THEME.selectionBg, THEME.borderDim)
  drawText(
    api,
    hdc,
    fonts.get(Math.round(12 * scale), api.FW_NORMAL, FONT_UI),
    state.selection ?? '',
    {
      left: selectionRect.left + Math.round(8 * scale),
      top: selectionRect.top + Math.round(4 * scale),
      right: selectionRect.right - Math.round(8 * scale),
      bottom: selectionRect.bottom - Math.round(4 * scale),
    },
    THEME.muted,
    api.DT_LEFT | api.DT_WORDBREAK | api.DT_END_ELLIPSIS | api.DT_NOPREFIX,
  )

  // 对话区：把每一个回合（回答 / 追问）画成一个独立的对话框。
  const answerTop = selectionRect.bottom + layout.gap
  // 正文区下边界：状态行上面留一点空隙。
  const footerTop = geometry.footerTop
  const answerRect = {
    left: layout.pad,
    top: answerTop,
    right: width - layout.pad,
    bottom: footerTop,
  }
  // 右侧常留一条滚动条槽位，这样出现滚动条时正文不会重新折行。
  const scrollW = Math.round(SCROLLBAR_WIDTH * scale)
  const track = {
    left: answerRect.right - scrollW,
    top: answerRect.top,
    right: answerRect.right,
    bottom: answerRect.bottom,
  }
  const textRight = answerRect.right - scrollW - Math.round(4 * scale)

  const saved = api.SaveDC(hdc)
  api.IntersectClipRect(hdc, answerRect.left, answerRect.top, textRight, answerRect.bottom)
  const turnFlow = layoutTurns({ api, hdc, fonts }, scale, textRight - answerRect.left, state.turns)
  const viewHeight = Math.max(1, answerRect.bottom - answerRect.top)
  const maxScroll = Math.max(0, turnFlow.totalHeight - viewHeight)
  const offset = Math.max(0, Math.min(state.scroll ?? 0, maxScroll))

  // 回答是第几次：标题上标「回答 1」「回答 2」，就更容易分清。
  let answerIndex = 0

  for (const item of turnFlow.items) {
    if (item.type === 'gap') continue
    const isQuestion = item.kind === 'question'
    if (!isQuestion) answerIndex += 1

    const bg = isQuestion ? THEME.turnQuestionBg : THEME.turnAnswerBg
    const border = isQuestion ? THEME.turnQuestionBorder : THEME.turnAnswerBorder
    const accent = isQuestion ? THEME.turnQuestionAccent : THEME.turnAnswerAccent
    const labelColor = isQuestion ? THEME.turnQuestionLabel : THEME.turnAnswerLabel

    // 卡片底：只画到这一回合内容的高度（不是整列到底），
    // 这样「一条回答」和「下一条追问」在视觉上是两块，而不是一整条。
    const cardTop = answerRect.top + item.y - offset
    const cardBottom = cardTop + item.labelHeight + item.bodyHeight
    if (cardBottom < answerRect.top || cardTop > answerRect.bottom) continue
    const cardRect = {
      left: answerRect.left,
      top: Math.max(answerRect.top, cardTop),
      right: textRight,
      bottom: Math.min(answerRect.bottom, cardBottom),
    }
    fillRound(api, hdc, cardRect, Math.round(8 * scale), bg, border)

    // 标题左侧那根小竖条：灰 = AI 说的，蓝 = 我问的。
    const accentRect = {
      left: cardRect.left + Math.round(6 * scale),
      top: cardRect.top + Math.round(5 * scale),
      right: cardRect.left + Math.round(8 * scale),
      bottom: cardRect.top + item.labelHeight - Math.round(2 * scale),
    }
    fill(api, hdc, accentRect, accent)

    // 标题文字。
    const labelText = isQuestion ? '我的追问' : answerIndex === 1 ? '回答' : `回答 ${answerIndex}`
    drawText(
      api,
      hdc,
      fonts.get(Math.round(11 * scale), api.FW_BOLD, FONT_UI),
      labelText,
      {
        left: accentRect.right + Math.round(6 * scale),
        top: cardRect.top,
        right: cardRect.right - Math.round(6 * scale),
        bottom: cardRect.top + item.labelHeight - Math.round(1 * scale),
      },
      labelColor,
      api.DT_LEFT | api.DT_VCENTER | api.DT_SINGLELINE | api.DT_NOPREFIX,
    )

    // 正文。
    const bodyLeft = cardRect.left + Math.round(10 * scale)
    const bodyTop = answerRect.top + item.bodyTop - offset
    for (const line of item.lines) {
      const ly = bodyTop + line.y
      if (ly + line.height < answerRect.top || ly > answerRect.bottom) continue
      if (line.kind === 'rule') {
        const pen = api.CreatePen(0, 1, THEME.borderDim)
        const oldPen = api.SelectObject(hdc, pen)
        api.MoveToEx(hdc, bodyLeft, Math.round(ly), null)
        api.LineTo(hdc, textRight - Math.round(8 * scale), Math.round(ly))
        api.SelectObject(hdc, oldPen)
        api.DeleteObject(pen)
        continue
      }
      if (line.kind === 'table-row') {
        drawTableRow(api, hdc, {
          line,
          left: bodyLeft,
          top: ly,
          right: textRight - Math.round(8 * scale),
          scale,
        })
        continue
      }
      const color = line.quote === true ? THEME.muted : THEME.text
      if (line.isCode === true) {
        fill(api, hdc, {
          left: bodyLeft + line.indent,
          top: Math.round(ly),
          right: textRight - Math.round(8 * scale),
          bottom: Math.round(ly + line.height),
        }, THEME.codeBg)
      }
      if (line.quote === true) {
        // 引用块：左侧一条竖线（DSH 里引用块就是一条竖线 + 略暗的文字）。
        fill(api, hdc, {
          left: bodyLeft + line.indent,
          top: Math.round(ly),
          right: bodyLeft + line.indent + Math.max(1, Math.round(2 * scale)),
          bottom: Math.round(ly + line.height),
        }, THEME.borderDim)
      }
      // 每个视觉行已经按字符宽度折好，逐段按 x 偏移画，不再依赖 DT_WORDBREAK。
      const baseX = bodyLeft + line.indent + (line.isCode === true ? Math.round(8 * scale) : 0) +
        (line.quote === true ? Math.round(8 * scale) : 0)
      for (const run of line.runs) {
        const runColor = run.link === true ? THEME.link : color
        api.SetBkMode(hdc, api.TRANSPARENT)
        api.SetTextColor(hdc, runColor)
        const old = api.SelectObject(hdc, run.font)
        try {
          const buffer = wideString(run.text)
          api.DrawTextW(
            hdc,
            buffer,
            run.text.length,
            {
              left: Math.round(baseX + run.x),
              top: Math.round(ly),
              right: Math.round(baseX + run.x + run.width + 2),
              bottom: Math.round(ly + line.height),
            },
            api.DT_LEFT | api.DT_SINGLELINE | api.DT_VCENTER | api.DT_NOPREFIX,
          )
        } finally {
          api.SelectObject(hdc, old)
        }
      }
    }
  }
  api.RestoreDC(hdc, saved)

  // 滚动条：只在内容溢出时出现；thumb 的几何写回 state.flow 供命中测试共用。
  let thumb
  if (maxScroll > 0) {
    const trackHeight = track.bottom - track.top
    const thumbHeight = Math.max(Math.round(24 * scale), Math.round((viewHeight / turnFlow.totalHeight) * trackHeight))
    const thumbTop = track.top + Math.round((offset / maxScroll) * (trackHeight - thumbHeight))
    thumb = {
      left: track.left + Math.round(1 * scale),
      top: thumbTop,
      right: track.right - Math.round(1 * scale),
      bottom: thumbTop + thumbHeight,
    }
    fill(api, hdc, { left: track.left, top: track.top, right: track.right, bottom: track.bottom }, THEME.scrollTrack)
    // thumb 是一个小胶囊：圆角路径直接铺满。
    fillRound(api, hdc, thumb, Math.round(thumbWidth(scale) / 2), THEME.scrollThumb)
  }
  if (state.flow === undefined) state.flow = {}
  state.flow.totalHeight = turnFlow.totalHeight
  state.flow.viewHeight = viewHeight
  state.flow.maxScroll = maxScroll
  state.flow.track = maxScroll > 0 ? track : undefined
  state.flow.thumb = thumb

  if (state.status !== undefined && state.status !== '') {
    drawText(
      api,
      hdc,
      fonts.get(Math.round(11 * scale), api.FW_NORMAL, FONT_UI),
      state.status,
      geometry.status,
      state.error === true ? THEME.error : THEME.muted,
      api.DT_LEFT | api.DT_VCENTER | api.DT_SINGLELINE | api.DT_END_ELLIPSIS | api.DT_NOPREFIX,
    )
  }

  // 追问区（composer）容器：
  // 输入框和四个按钮都落在这一块里，所以先画底，再画框里的控件。
  // 容器本身带一层底色 + 描边，让这一块从答案区里「浮」出来。
  const composerFocused = state.inputFocused === true
  const composerRadius = Math.round(10 * scale)
  // 容器：一层底色 + 一圈描边，让这一块从答案区里「浮」出来。
  // 用圆角路径一次画完（GDI+ 的 FillPath 会把圆角外的角留成背景色）。
  fillRound(
    api,
    hdc,
    geometry.composer,
    composerRadius,
    THEME.composerBg,
    composerFocused ? THEME.focusBorder : THEME.composerBorder,
  )
  // 左侧一条竖条 = 「这里是对话输入区」的标识。
  // 聚焦时变蓝，像在提示光标落在这一块。
  const accentRect = {
    left: geometry.composer.left + Math.round(4 * scale),
    top: geometry.composer.top + Math.round(8 * scale),
    right: geometry.composer.left + Math.round(6 * scale),
    bottom: geometry.composer.bottom - Math.round(8 * scale),
  }
  fill(api, hdc, accentRect, composerFocused ? THEME.composerAccent : THEME.composerBorder)
  // 「追问」标签：这块区域要明确读成「输入区」，不是装饰。
  drawText(
    api,
    hdc,
    fonts.get(Math.round(12 * scale), composerFocused ? api.FW_BOLD : api.FW_NORMAL, FONT_UI),
    '追问',
    geometry.composerLabel,
    composerFocused ? THEME.composerAccent : THEME.muted,
    api.DT_LEFT | api.DT_VCENTER | api.DT_SINGLELINE | api.DT_NOPREFIX,
  )

  // 底部输入条（追问框）：
  //  - 悬停：描边提亮（THEME.hoverBorder）
  //  - 聚焦：描边用主题蓝（THEME.focusBorder），底色更亮，并画一根 I 型光标
  // 聚焦态必须明显区别于悬停态：悬停只是「鼠标在这儿」，聚焦是「这里在收字」。
  const inputHover = state.hover === 'input'
  const inputFocused = state.inputFocused === true
  const inputFontSize = Math.round(13 * scale)
  const inputPadding = Math.round(9 * scale)
  const inputRadius = Math.round(6 * scale)
  fillRound(
    api,
    hdc,
    geometry.input,
    inputRadius,
    inputFocused ? THEME.inputFocusBg : inputHover ? THEME.hoverBg : THEME.inputBg,
    inputFocused ? THEME.focusBorder : inputHover ? THEME.hoverBorder : THEME.borderDim,
  )
  const placeholder = state.input ?? ''
  const inputTextLeft = geometry.input.left + inputPadding
  const inputTextRight = geometry.input.right - inputPadding
  drawText(
    api,
    hdc,
    fonts.get(inputFontSize, api.FW_NORMAL, FONT_UI),
    placeholder === '' ? '追问…' : placeholder,
    {
      left: inputTextLeft,
      top: geometry.input.top,
      right: inputTextRight,
      bottom: geometry.input.bottom - 1,
    },
    placeholder === '' ? (inputHover || inputFocused ? THEME.text : THEME.muted) : THEME.text,
    api.DT_LEFT | api.DT_VCENTER | api.DT_SINGLELINE | api.DT_NOPREFIX,
  )
  // I 型光标：只在真的拿到焦点时画（悬停不画，避免误以为已经能打字）。
  if (inputFocused) {
    const caret = caretRect(
      api,
      hdc,
      fonts,
      scale,
      inputFontSize,
      placeholder,
      inputTextLeft,
      geometry.input.top,
      geometry.input.bottom - 1,
    )
    if (caret !== null) {
      const pen = api.CreatePen(0 /* PS_SOLID */, Math.max(1, Math.round(scale)), THEME.text)
      const oldPen = api.SelectObject(hdc, pen)
      api.MoveToEx(hdc, caret.x, caret.top, null)
      api.LineTo(hdc, caret.x, caret.bottom)
      api.SelectObject(hdc, oldPen)
      api.DeleteObject(pen)
    }
  }

  // 底部按钮：黑底、白字、浅灰圆角描边；悬停时底色变浅、描边与文字提亮
  for (const button of geometry.buttons) {
    const hovered = state.hover === button.id
    // 「保留」是个开关：已保留时用高亮态显示，标题也换成「已保留」。
    const active = button.id === 'keep' && state.keep === true
    const label = active && hovered ? '保留中' : active ? '已保留' : button.label
    const buttonRadius = Math.round(6 * scale)
    fillRound(
      api,
      hdc,
      button.rect,
      buttonRadius,
      hovered || active ? THEME.hoverBg : THEME.bg,
      hovered || active ? THEME.keepBorder : THEME.borderDim,
    )
    drawText(
      api,
      hdc,
      fonts.get(Math.round(11 * scale), active ? api.FW_BOLD : api.FW_NORMAL, FONT_UI),
      label,
      {
        left: button.rect.left,
        top: button.rect.top,
        right: button.rect.right - 1,
        bottom: button.rect.bottom - 1,
      },
      hovered || active ? THEME.hoverText : THEME.muted,
      api.DT_CENTER | api.DT_VCENTER | api.DT_SINGLELINE | api.DT_NOPREFIX,
    )
  }
}
