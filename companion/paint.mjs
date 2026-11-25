/**
 * 绘制层：工具条与回答窗口。
 *
 * 视觉目标只有一个字：**简**。深色底、一个小圆角、一个按钮、一块正文。
 * 所有尺寸按显示器 DPI 缩放，坐标一律物理像素。
 */

import { wideString } from './win32.mjs'
import { renderMarkdown } from './markdown.mjs'

/**
 * 深色主题配色。
 *
 * 这里写的是**直觉上的 RGB**，由 `rgb()` 转成 Win32 的 COLORREF
 * （COLORREF 是 0x00BBGGRR，直接写十六进制会红蓝颠倒——踩过一次）。
 */
export const THEME = {
  toolbarBg: rgb(0x21, 0x1f, 0x1d),
  toolbarBorder: rgb(0x4a, 0x42, 0x3a),
  toolbarText: rgb(0xf0, 0xec, 0xe8),
  toolbarAccent: rgb(0xd7, 0x8f, 0x3a),
  toolbarAccentHover: rgb(0xed, 0xa0, 0x55),
  toolbarTextOnAccent: rgb(0x1a, 0x14, 0x10),
  panelBg: rgb(0x21, 0x1f, 0x1d),
  panelHeader: rgb(0x2b, 0x28, 0x25),
  panelBorder: rgb(0x40, 0x3b, 0x37),
  text: rgb(0xec, 0xea, 0xe7),
  muted: rgb(0x9a, 0x94, 0x8e),
  accent: rgb(0xd7, 0x8f, 0x3a),
  selectionBg: rgb(0x33, 0x2e, 0x2a),
  inputBg: rgb(0x30, 0x2b, 0x27),
  codeBg: rgb(0x29, 0x26, 0x23),
  error: rgb(0xe0, 0x60, 0x60),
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
    get(size, weight, family) {
      const key = `${size}|${weight}|${family}`
      const hit = cache.get(key)
      if (hit !== undefined) return hit
      const font = api.CreateFontW(
        -Math.round(size),
        0,
        0,
        0,
        weight,
        0,
        0,
        0,
        api.DEFAULT_CHARSET,
        api.OUT_DEFAULT_PRECIS,
        api.CLIP_DEFAULT_PRECIS,
        api.CLEARTYPE_QUALITY,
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

export const TOOLBAR_HEIGHT = 40
export const TOOLBAR_PADDING = 6

export function layoutToolbar(scale) {
  const height = Math.round(TOOLBAR_HEIGHT * scale)
  const padding = Math.round(TOOLBAR_PADDING * scale)
  const fontSize = Math.round(14 * scale)
  return {
    height,
    fontSize,
    padding,
    button: {
      left: padding,
      top: padding,
      right: padding + Math.round(96 * scale),
      bottom: height - padding,
    },
  }
}

export function drawToolbar(api, hdc, { width, height, scale, fonts, hovering }) {
  fill(api, hdc, { left: 0, top: 0, right: width, bottom: height }, THEME.toolbarBg)
  stroke(api, hdc, { left: 0, top: 0, right: width - 1, bottom: height - 1 }, THEME.toolbarBorder)

  const layout = layoutToolbar(scale)
  const button = layout.button
  fill(api, hdc, button, hovering ? THEME.toolbarAccentHover : THEME.toolbarAccent)
  drawText(
    api,
    hdc,
    fonts.get(layout.fontSize, api.FW_BOLD, FONT_UI),
    '发给 Agent',
    { left: button.left, top: button.top, right: button.right - 1, bottom: button.bottom - 1 },
    THEME.toolbarTextOnAccent,
    api.DT_CENTER | api.DT_VCENTER | api.DT_SINGLELINE | api.DT_NOPREFIX,
  )
}

/* ------------------------------------------------------------------ */
/* 回答窗口                                                            */
/* ------------------------------------------------------------------ */

export function layoutPanel(scale) {
  const header = Math.round(38 * scale)
  const footer = Math.round(44 * scale)
  const gap = Math.round(10 * scale)
  const pad = Math.round(14 * scale)
  const selectionHeight = Math.round(46 * scale)
  return {
    header,
    footer,
    gap,
    pad,
    selectionHeight,
    closeButton: {
      left: 0,
      top: 0,
      right: Math.round(34 * scale),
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

/**
 * 计算回答正文区的排版。
 * @returns {{ lines: Array<{ kind: string, text: string, y: number, height: number }>, totalHeight: number }}
 */
export function layoutAnswer(api, hdc, fonts, scale, text, areaWidth) {
  const bodySize = Math.round(14 * scale)
  const codeSize = Math.round(13 * scale)
  const lines = renderMarkdown(text)
  const out = []
  let y = 0
  for (const line of lines) {
    if (line.kind === 'blank') {
      y += Math.round(8 * scale)
      continue
    }
    if (line.kind === 'rule') {
      y += Math.round(10 * scale)
      out.push({ kind: 'rule', text: '', y, height: Math.round(1 * scale) })
      continue
    }
    const isCode = line.kind === 'code'
    const isHeading = line.kind === 'heading' || line.kind === 'subheading'
    let size = isCode ? codeSize : bodySize
    if (isHeading) size = Math.round((line.kind === 'heading' ? 17 : 15) * scale)
    const family = isCode ? FONT_MONO : FONT_UI
    const weight = isHeading ? api.FW_BOLD : api.FW_NORMAL
    const indent =
      Math.round((line.indent * 16 + (line.kind === 'bullet' || line.kind === 'ordered' ? 16 : 0)) * scale)
    const content = line.marker + line.text
    const font = fonts.get(size, weight, family)
    const height = Math.max(
      Math.round(size * 1.5),
      measureHeight(api, hdc, font, content, Math.max(40, areaWidth - indent), api.DT_LEFT | api.DT_WORDBREAK),
    )
    out.push({
      kind: line.kind,
      text: content,
      y,
      height,
      indent,
      font,
      size,
      isCode,
    })
    y += height
  }
  return { lines: out, totalHeight: y }
}

export function drawPanel(api, hdc, { width, height, scale, fonts, state }) {
  const layout = layoutPanel(scale)
  const headerText = state.title ?? 'Quick Ask'

  fill(api, hdc, { left: 0, top: 0, right: width, bottom: height }, THEME.panelBg)
  stroke(api, hdc, { left: 0, top: 0, right: width - 1, bottom: height - 1 }, THEME.panelBorder)

  // 头部
  fill(api, hdc, { left: 0, top: 0, right: width, bottom: layout.header }, THEME.panelHeader)
  drawText(
    api,
    hdc,
    fonts.get(Math.round(13 * scale), api.FW_BOLD, FONT_UI),
    headerText,
    { left: layout.pad, top: 0, right: width - layout.closeButton.right, bottom: layout.header - 1 },
    THEME.text,
    api.DT_LEFT | api.DT_VCENTER | api.DT_SINGLELINE | api.DT_NOPREFIX,
  )
  drawText(
    api,
    hdc,
    fonts.get(Math.round(16 * scale), api.FW_NORMAL, FONT_UI),
    '×',
    { left: width - layout.closeButton.right, top: 0, right: width - 2, bottom: layout.header - 1 },
    THEME.muted,
    api.DT_CENTER | api.DT_VCENTER | api.DT_SINGLELINE | api.DT_NOPREFIX,
  )

  // 选区预览
  const selectionTop = layout.header
  const selectionRect = {
    left: layout.pad,
    top: selectionTop + Math.round(8 * scale),
    right: width - layout.pad,
    bottom: selectionTop + Math.round(8 * scale) + layout.selectionHeight,
  }
  fill(api, hdc, selectionRect, THEME.selectionBg)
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

  // 回答正文
  const answerTop = selectionRect.bottom + layout.gap
  const footerTop = height - layout.footer
  const answerRect = {
    left: layout.pad,
    top: answerTop,
    right: width - layout.pad,
    bottom: footerTop - layout.gap,
  }

  const saved = api.SaveDC(hdc)
  api.IntersectClipRect(hdc, answerRect.left, answerRect.top, answerRect.right, answerRect.bottom)
  const flow = layoutAnswer(api, hdc, fonts, scale, state.answer ?? '', answerRect.right - answerRect.left)
  const offset = Math.max(0, Math.min(state.scroll ?? 0, Math.max(0, flow.totalHeight - (answerRect.bottom - answerRect.top))))
  for (const line of flow.lines) {
    const y = answerRect.top + line.y - offset
    if (y + line.height < answerRect.top || y > answerRect.bottom) continue
    if (line.kind === 'rule') {
      const pen = api.CreatePen(0, 1, THEME.panelBorder)
      const oldPen = api.SelectObject(hdc, pen)
      api.MoveToEx(hdc, answerRect.left, Math.round(y), null)
      api.LineTo(hdc, answerRect.right, Math.round(y))
      api.SelectObject(hdc, oldPen)
      api.DeleteObject(pen)
      continue
    }
    const color = line.kind === 'quote' ? THEME.muted : THEME.text
    if (line.isCode === true) {
      fill(api, hdc, {
        left: answerRect.left + line.indent,
        top: Math.round(y),
        right: answerRect.right,
        bottom: Math.round(y + line.height),
      }, THEME.codeBg)
    }
    drawText(
      api,
      hdc,
      line.font,
      line.text,
      {
        left: answerRect.left + line.indent + (line.isCode === true ? Math.round(8 * scale) : 0),
        top: Math.round(y),
        right: answerRect.right,
        bottom: Math.round(y + line.height),
      },
      color,
      api.DT_LEFT | api.DT_WORDBREAK | api.DT_NOPREFIX,
    )
  }
  api.RestoreDC(hdc, saved)

  if (state.status !== undefined && state.status !== '') {
    drawText(
      api,
      hdc,
      fonts.get(Math.round(11 * scale), api.FW_NORMAL, FONT_UI),
      state.status,
      { left: answerRect.left, top: footerTop - layout.footer, right: answerRect.right, bottom: footerTop },
      state.error === true ? THEME.error : THEME.muted,
      api.DT_LEFT | api.DT_SINGLELINE | api.DT_END_ELLIPSIS | api.DT_NOPREFIX,
    )
  }

  // 底部输入条
  const inputRect = {
    left: layout.pad,
    top: footerTop + Math.round(8 * scale),
    right: width - layout.pad - Math.round(150 * scale),
    bottom: height - Math.round(8 * scale),
  }
  fill(api, hdc, inputRect, THEME.inputBg)
  const placeholder = state.input ?? ''
  drawText(
    api,
    hdc,
    fonts.get(Math.round(13 * scale), api.FW_NORMAL, FONT_UI),
    placeholder === '' ? '追问…' : placeholder,
    {
      left: inputRect.left + Math.round(8 * scale),
      top: inputRect.top,
      right: inputRect.right - Math.round(8 * scale),
      bottom: inputRect.bottom - 1,
    },
    placeholder === '' ? THEME.muted : THEME.text,
    api.DT_LEFT | api.DT_VCENTER | api.DT_SINGLELINE | api.DT_NOPREFIX,
  )

  // 底部按钮
  const buttons = ['复制', '放大', '关闭']
  const buttonWidth = Math.round(46 * scale)
  let x = width - layout.pad
  for (let i = buttons.length - 1; i >= 0; i--) {
    x -= buttonWidth
    const rect = { left: x, top: footerTop + Math.round(8 * scale), right: x + buttonWidth, bottom: height - Math.round(8 * scale) }
    fill(api, hdc, rect, THEME.panelHeader)
    drawText(
      api,
      hdc,
      fonts.get(Math.round(12 * scale), api.FW_NORMAL, FONT_UI),
      buttons[i],
      { left: rect.left, top: rect.top, right: rect.right - 1, bottom: rect.bottom - 1 },
      THEME.muted,
      api.DT_CENTER | api.DT_VCENTER | api.DT_SINGLELINE | api.DT_NOPREFIX,
    )
  }
}
