/**
 * 截图模块：抓屏 → 冻结画面 → 左键拖出选区 → 裁成 PNG。
 *
 * 三步：
 *  1. **抓屏**：`GetDC(NULL)` 拿到整块虚拟屏幕（多显示器也是一整块），
 *     `BitBlt` 进一块 32bpp 的 DIB；同时在 JS 侧留一份像素副本，裁剪时用。
 *  2. **冻结**：弹一个铺满虚拟屏幕的不透明窗口（不是分层窗口），
 *     底下铺一层压暗过的抓屏图，选区那一块再把原亮度盖回去，
 *     于是用户看到的是「画面被冻住并压暗了」。
 *  3. **裁剪**：松手时从像素副本里裁出选区，转成 PNG（`png.mjs`）。
 *
 * 为什么压暗要自己算：GDI 没有「半透明蒙版」这回事（`AlphaBlend` 要 DIB，
 * 而 DIB 自己就是那张图），所以压暗干脆在 JS 里乘一遍，再用
 * `koffi.encode` 整块搬进第二块 DIB —— 实测 8MB 搬一次只要 1ms。
 *
 * 为什么不用分层窗口：分层窗口的 alpha 遮罩只能整窗统一 alpha，
 * 做不出「选区不透明、其余半透明」这种按区域不同的效果。
 */

import { wideString } from './win32.mjs'
import { encodePng } from './png.mjs'

/** 选区外保留的亮度（其余压暗到 42%）。 */
const DIM_FACTOR = 0.42

/** 选区描边（COLORREF = 0x00BBGGRR），跟插件的主题蓝一致。 */
const ACCENT = 0x00ff9c4f

/** 尺寸标签的底色：深灰。 */
const LABEL_BG = 0x00202020

/** 尺寸标签的字色：白。 */
const LABEL_FG = 0x00ffffff

/** 顶部提示条。 */
const HINT_BG = 0x00202020
const HINT_FG = 0x00ffffff

/** Esc 的虚拟键码。 */
const VK_ESCAPE = 0x1b

/** 选中之后太小的选区（点了一下而不是拖）当作取消。 */
const MIN_SELECTION = 3

export function createScreenshotKit(api, kit, options = {}) {
  const log = typeof options.log === 'function' ? options.log : () => {}
  const fonts = options.fonts
  const koffi = api.koffi

  /** 当前这次截图的状态；null 表示没在截图。 */
  let state = null
  /** 遮罩窗口（第一次用时创建，之后复用）。 */
  let overlay = null
  /** 十字光标。 */
  const crossCursor = (() => {
    try {
      return api.LoadCursorW(null, 32651 /* IDC_CROSS */)
    } catch {
      return null
    }
  })()

  /** 建一块 32bpp 的 DIB，返回 { dib, bits }。bits 是原生像素指针。 */
  function createDib(dc, width, height) {
    const header = koffi.alloc('QA_BITMAPINFOHEADER', 1)
    try {
      koffi.encode(header, 'QA_BITMAPINFOHEADER', {
        biSize: koffi.sizeof('QA_BITMAPINFOHEADER'),
        biWidth: width,
        // 负数 = 自上而下，和屏幕坐标一个方向，省得每次都倒着算。
        biHeight: -height,
        biPlanes: 1,
        biBitCount: 32,
        biCompression: 0,
        biSizeImage: width * height * 4,
        biXPelsPerMeter: 0,
        biYPelsPerMeter: 0,
        biClrUsed: 0,
        biClrImportant: 0,
      })
      const slot = koffi.alloc('void *', 1)
      try {
        const dib = api.CreateDIBSection(dc, header, 0, slot, null, 0)
        if (dib === null || dib === undefined) throw new Error('CreateDIBSection 失败')
        return { dib, bits: koffi.decode(slot, 'void *') }
      } finally {
        koffi.free(slot)
      }
    } finally {
      koffi.free(header)
    }
  }

  /** 抓整块虚拟屏幕，顺带算好压暗版。 */
  function captureScreen() {
    const x = api.GetSystemMetrics(api.SM_XVIRTUALSCREEN)
    const y = api.GetSystemMetrics(api.SM_YVIRTUALSCREEN)
    const width = api.GetSystemMetrics(api.SM_CXVIRTUALSCREEN)
    const height = api.GetSystemMetrics(api.SM_CYVIRTUALSCREEN)
    if (width <= 0 || height <= 0) throw new Error('拿不到虚拟屏幕尺寸')

    const screenDc = api.GetDC(null)
    const captureDc = api.CreateCompatibleDC(screenDc)
    const dimDc = api.CreateCompatibleDC(screenDc)
    const captureDib = createDib(screenDc, width, height)
    const dimDib = createDib(screenDc, width, height)
    const oldCapture = api.SelectObject(captureDc, captureDib.dib)
    const oldDim = api.SelectObject(dimDc, dimDib.dib)
    api.BitBlt(captureDc, 0, 0, width, height, screenDc, x, y, api.SRCCOPY)
    api.GdiFlush()
    // 抓下来的像素是 BGBA、行优先。拷一份到 JS 侧：裁剪要用，
    // 而且 DIB 马上就要释放，不能一直指着原生内存。
    const pixels = new Uint8Array(koffi.decode(captureDib.bits, 'uint8_t', width * height * 4))
    // 压暗版：整块乘 DIM_FACTOR，再搬进第二块 DIB。
    const dimmed = new Uint8Array(pixels.length)
    for (let i = 0; i < pixels.length; i += 4) {
      dimmed[i] = (pixels[i] * DIM_FACTOR) | 0
      dimmed[i + 1] = (pixels[i + 1] * DIM_FACTOR) | 0
      dimmed[i + 2] = (pixels[i + 2] * DIM_FACTOR) | 0
      dimmed[i + 3] = 255
    }
    // 整块搬进第二块 DIB。koffi 的 encode 直接收 Uint8Array，
    // 不用绕 RtlMoveMemory（那个指针参数类型对 TypedArray 不可靠）。
    koffi.encode(dimDib.bits, 'uint8_t', dimmed, dimmed.length)
    return {
      x,
      y,
      width,
      height,
      pixels,
      captureDc,
      dimDc,
      captureDib,
      dimDib,
      oldCapture,
      oldDim,
      screenDc,
    }
  }

  /** 释放抓屏用到的 GDI 资源。 */
  function releaseCapture(capture) {
    // 顺序有讲究：先把旧对象选回 DC，才能删 DIB。
    try {
      api.SelectObject(capture.captureDc, capture.oldCapture)
      api.SelectObject(capture.dimDc, capture.oldDim)
    } catch {
      /* ignore */
    }
    try {
      api.DeleteObject(capture.captureDib.dib)
      api.DeleteObject(capture.dimDib.dib)
    } catch {
      /* ignore */
    }
    try {
      api.DeleteDC(capture.captureDc)
      api.DeleteDC(capture.dimDc)
    } catch {
      /* ignore */
    }
    try {
      api.ReleaseDC(null, capture.screenDc)
    } catch {
      /* ignore */
    }
  }

  /** 量一段文字有多宽。 */
  function measureText(hdc, font, text) {
    const slot = koffi.alloc('QA_SIZE', 1)
    try {
      const old = api.SelectObject(hdc, font)
      try {
        api.GetTextExtentPoint32W(hdc, wideString(text), text.length, slot)
      } finally {
        api.SelectObject(hdc, old)
      }
      const size = koffi.decode(slot, 'QA_SIZE')
      return { cx: size.cx, cy: size.cy }
    } finally {
      koffi.free(slot)
    }
  }

  /** 画一个「深底白字」的小标签。 */
  function drawLabel(hdc, font, text, x, y, background) {
    const size = measureText(hdc, font, text)
    const padX = 8
    const padY = 4
    const boxW = size.cx + padX * 2
    const boxH = size.cy + padY * 2
    const brush = api.CreateSolidBrush(background)
    api.FillRect(hdc, { left: x, top: y, right: x + boxW, bottom: y + boxH }, brush)
    api.DeleteObject(brush)
    api.SetBkMode(hdc, api.TRANSPARENT)
    api.SetTextColor(hdc, LABEL_FG)
    const old = api.SelectObject(hdc, font)
    try {
      api.DrawTextW(
        hdc,
        wideString(text),
        text.length,
        { left: x + padX, top: y + padY, right: x + boxW, bottom: y + boxH },
        api.DT_LEFT | api.DT_SINGLELINE | api.DT_NOPREFIX,
      )
    } finally {
      api.SelectObject(hdc, old)
    }
    return { width: boxW, height: boxH }
  }

  /** 画选区：恢复原亮度 → 描边 → 写尺寸。 */
  function paintSelection(hdc, s, rect) {
    // 选区里恢复原亮度。
    api.BitBlt(hdc, rect.x, rect.y, rect.width, rect.height, s.captureDc, rect.x, rect.y, api.SRCCOPY)
    // 描一圈主题蓝。
    const pen = api.CreatePen(0 /* PS_SOLID */, 1, ACCENT)
    const oldPen = api.SelectObject(hdc, pen)
    const oldBrush = api.SelectObject(hdc, api.GetStockObject(api.NULL_BRUSH))
    try {
      api.Rectangle(hdc, rect.x, rect.y, rect.x + rect.width - 1, rect.y + rect.height - 1)
    } finally {
      api.SelectObject(hdc, oldBrush)
      api.SelectObject(hdc, oldPen)
      api.DeleteObject(pen)
    }
    // 尺寸标签：优先放选区左下角外面，放不下就放里面。
    const font = fonts.get(13, api.FW_NORMAL, 'Microsoft YaHei UI')
    const text = `${rect.width} × ${rect.height}`
    const size = measureText(hdc, font, text)
    const padX = 8
    const padY = 4
    const boxW = size.cx + padX * 2
    const boxH = size.cy + padY * 2
    let boxX = rect.x
    let boxY = rect.y + rect.height + 4
    if (boxY + boxH > s.height) boxY = rect.y - boxH - 4
    if (boxY < 0) boxY = Math.min(rect.y + rect.height - boxH, s.height - boxH)
    if (boxX + boxW > s.width) boxX = s.width - boxW
    if (boxX < 0) boxX = 0
    drawLabel(hdc, font, text, boxX, boxY, LABEL_BG)
  }

  /** 遮罩窗的绘制入口。 */
  function paintOverlay(hdc, width, height) {
    const s = state
    if (s === null) return
    // 铺一层压暗过的抓屏图。
    api.BitBlt(hdc, 0, 0, width, height, s.dimDc, 0, 0, api.SRCCOPY)
    // 顶部提示：告诉用户怎么操作。
    const hintFont = fonts.get(13, api.FW_NORMAL, 'Microsoft YaHei UI')
    const hint = '左键拖拽选择截图区域 · Esc 或右键取消'
    const hintSize = measureText(hdc, hintFont, hint)
    const hintW = hintSize.cx + 16
    const hintH = hintSize.cy + 8
    drawLabel(hdc, hintFont, hint, Math.max(0, Math.round((width - hintW) / 2)), 12, HINT_BG)
    // 选区。
    if (s.rect !== null) paintSelection(hdc, s, s.rect)
  }

  /** 把两点之间的拖拽换算成一个矩形。 */
  function rectBetween(anchor, point, s) {
    const x1 = clamp(Math.round(point.x), 0, s.width - 1)
    const y1 = clamp(Math.round(point.y), 0, s.height - 1)
    const left = Math.min(anchor.x, x1)
    const top = Math.min(anchor.y, y1)
    const right = Math.max(anchor.x, x1) + 1
    const bottom = Math.max(anchor.y, y1) + 1
    return { x: left, y: top, width: right - left, height: bottom - top }
  }

  function clamp(value, low, high) {
    if (value < low) return low
    if (value > high) return high
    return value
  }

  function onDown(point) {
    if (state === null) return
    state.anchor = {
      x: clamp(Math.round(point.x), 0, state.width - 1),
      y: clamp(Math.round(point.y), 0, state.height - 1),
    }
    state.dragging = true
    state.rect = null
    // 抓住鼠标：不然指针一出窗口就收不到 mousemove / mouseup。
    overlay?.capture()
    overlay?.repaint()
  }

  function onMove(point) {
    if (state === null || !state.dragging) return
    state.rect = rectBetween(state.anchor, point, state)
    overlay?.repaint()
  }

  function onUp(point) {
    if (state === null || !state.dragging) return
    state.dragging = false
    overlay?.releaseCapture()
    const rect = rectBetween(state.anchor, point, state)
    if (rect.width < MIN_SELECTION || rect.height < MIN_SELECTION) {
      // 点了一下就松手：当作取消，不给一张一像素的图。
      finish(null)
      return
    }
    finish(rect)
  }

  /** 裁出选区，编码成 PNG。 */
  function cropToPng(pixels, screenWidth, rect) {
    const rgb = Buffer.alloc(rect.width * rect.height * 3)
    let at = 0
    for (let y = 0; y < rect.height; y++) {
      const row = (rect.y + y) * screenWidth
      for (let x = 0; x < rect.width; x++) {
        const i = (row + rect.x + x) * 4
        // DIB 是 BGRA，PNG 要 RGB。
        rgb[at++] = pixels[i + 2]
        rgb[at++] = pixels[i + 1]
        rgb[at++] = pixels[i]
      }
    }
    return encodePng(rect.width, rect.height, rgb)
  }

  /** 收尾：把结果交出去（或报告取消）。 */
  function finish(rect) {
    const s = state
    if (s === null) return
    const { onDone, onCancel } = s
    teardown()
    if (rect === null) {
      log('screenshot cancelled')
      onCancel?.()
      return
    }
    let png
    try {
      png = cropToPng(s.pixels, s.width, rect)
    } catch (error) {
      log(`screenshot encode failed: ${error instanceof Error ? error.message : String(error)}`)
      onCancel?.()
      return
    }
    log(`screenshot captured ${rect.width}x${rect.height} (${png.length} bytes)`)
    onDone?.({
      png,
      width: rect.width,
      height: rect.height,
      /** 选区在**屏幕**上的位置（虚拟屏幕坐标）。 */
      left: s.x + rect.x,
      top: s.y + rect.y,
    })
  }

  function teardown() {
    if (state !== null) {
      releaseCapture(state.capture)
      state = null
    }
    overlay?.hide()
  }

  function ensureOverlay() {
    if (overlay !== null) return overlay
    overlay = kit.create({
      className: 'DshQuickAskCapture',
      width: 100,
      height: 100,
      // 不分层：整块画面要原样铺上去，分层的 alpha 遮罩反而碍事。
      layered: false,
      onPaint({ hdc, width, height }) {
        paintOverlay(hdc, width, height)
      },
      onHitTest() {
        return api.HTCLIENT
      },
      onDown(point) {
        onDown(point)
      },
      onMouseMove(point) {
        onMove(point)
      },
      onClick(point) {
        onUp(point)
      },
      onRightClick() {
        // 右键取消（跟微信/QQ 的截图一致）。
        if (state === null) return
        state.dragging = false
        overlay?.releaseCapture()
        finish(null)
      },
      cursorFor() {
        return crossCursor
      },
    })
    return overlay
  }

  function isKeyDown(key) {
    try {
      return (Number(api.GetAsyncKeyState(key)) & 0x8000) !== 0
    } catch {
      return false
    }
  }

  return {
    /** 现在是不是正在截图。 */
    get active() {
      return state !== null
    },

    /**
     * 遮罩窗的句柄（没在截图时是 null）。
     *
     * 自测脚本靠它往窗口里塞合成的鼠标消息，从而不用真人参与就能
     * 走完「按下 → 拖动 → 松手」这一整套。
     */
    get overlayHwnd() {
      return overlay?.hwnd ?? null
    },

    /**
     * 开始一次截图。
     *
     * @param {(result: {png: Buffer, width: number, height: number, left: number, top: number}) => void} [onDone]
     * @param {() => void} [onCancel]
     */
    start({ onDone, onCancel } = {}) {
      if (state !== null) return false
      let capture
      try {
        capture = captureScreen()
      } catch (error) {
        log(`screenshot capture failed: ${error instanceof Error ? error.message : String(error)}`)
        onCancel?.()
        return false
      }
      state = {
        capture,
        x: capture.x,
        y: capture.y,
        width: capture.width,
        height: capture.height,
        pixels: capture.pixels,
        captureDc: capture.captureDc,
        dimDc: capture.dimDc,
        anchor: null,
        dragging: false,
        rect: null,
        onDone,
        onCancel,
        /**
         * 截图开始那一刻 Esc 按下没有。
         *
         * 用户可能刚按过 Esc（工具条就是被 Esc 关掉的），那就把「Esc 已按下」
         * 当成基线，只有**松开之后再按**才算取消。
         */
        escDown: isKeyDown(VK_ESCAPE),
      }
      const ov = ensureOverlay()
      ov.show(capture.x, capture.y, capture.width, capture.height)
      log(`screenshot started on ${capture.width}x${capture.height} at (${capture.x},${capture.y})`)
      return true
    },

    /**
     * 主循环里轮询：Esc 取消。
     *
     * 遮罩窗是 WS_EX_NOACTIVATE（不抢焦点），收不到键盘消息，
     * 所以只能用 `GetAsyncKeyState` 轮询。
     */
    tick() {
      if (state === null) return
      const down = isKeyDown(VK_ESCAPE)
      if (down && !state.escDown) {
        state.escDown = true
        finish(null)
        return
      }
      state.escDown = down
    },

    /** 外部要求取消（比如宿主那边出错了）。 */
    cancel() {
      if (state === null) return
      finish(null)
    },
  }
}
