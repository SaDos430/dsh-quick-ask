/**
 * GDI+ 薄封装：只为「抗锯齿的圆角形状」。
 *
 * GDI 的 `RoundRect` 是硬边逐像素绘制，圆角必然出锯齿；GDI+ 的 `GdipFillPath` /
 * `GdipDrawPath` 走的是抗锯齿光栅化器，这是在不引入 Direct2D 的前提下拿到平滑圆角
 * 最省事的办法（GDI+ 随 Windows 自带，`gdiplus.dll`）。
 *
 * 注意：GDI+ 用的是 0xAARRGGBB，而 Win32 COLORREF 是 0x00BBGGRR，别混用。
 */

/** GDI+ 的 UnitPixel。 */
const UNIT_PIXEL = 2
/** 抗锯齿（SmoothingModeAntiAlias）。 */
const SMOOTHING_ANTIALIAS = 4
/** FillModeAlternate。 */
const FILL_ALTERNATE = 0

/** #RRGGBB + alpha → GDI+ 的 ARGB。 */
export function argb(r, g, b, a = 255) {
  return (((a & 0xff) << 24) | ((r & 0xff) << 16) | ((g & 0xff) << 8) | (b & 0xff)) >>> 0
}

/** 把 COLORREF（0x00BBGGRR）转成 GDI+ 的 ARGB。 */
export function colorrefToArgb(colorref) {
  const r = colorref & 0xff
  const g = (colorref >> 8) & 0xff
  const b = (colorref >> 16) & 0xff
  return argb(r, g, b, 255)
}

export function createGdiplus(api) {
  const koffi = api.koffi
  const gdiplus = koffi.load('gdiplus.dll')

  koffi.struct('QA_GDIPLUS_STARTUP', {
    GdiplusVersion: 'uint32',
    DebugEventCallback: 'void*',
    SuppressBackgroundThread: 'int32',
    SuppressExternalCodecs: 'int32',
  })

  const startup = {
    GdiplusVersion: 1,
    DebugEventCallback: null,
    SuppressBackgroundThread: 0,
    SuppressExternalCodecs: 0,
  }

  const GdiplusStartup = gdiplus.func(
    'int __stdcall GdiplusStartup(_Out_ uintptr *token, QA_GDIPLUS_STARTUP *input, void *output)',
  )
  const GdiplusShutdown = gdiplus.func('void __stdcall GdiplusShutdown(uintptr token)')
  const GdipCreateFromHDC = gdiplus.func('int __stdcall GdipCreateFromHDC(void *hdc, _Out_ void **graphics)')
  const GdipDeleteGraphics = gdiplus.func('int __stdcall GdipDeleteGraphics(void *graphics)')
  const GdipSetSmoothingMode = gdiplus.func('int __stdcall GdipSetSmoothingMode(void *graphics, int mode)')
  const GdipCreatePath = gdiplus.func('int __stdcall GdipCreatePath(int fillMode, _Out_ void **path)')
  const GdipAddPathArc = gdiplus.func(
    'int __stdcall GdipAddPathArc(void *path, float x, float y, float width, float height, float start, float sweep)',
  )
  const GdipClosePathFigure = gdiplus.func('int __stdcall GdipClosePathFigure(void *path)')
  const GdipDeletePath = gdiplus.func('int __stdcall GdipDeletePath(void *path)')
  const GdipCreateSolidFill = gdiplus.func('int __stdcall GdipCreateSolidFill(uint32 color, _Out_ void **brush)')
  const GdipDeleteBrush = gdiplus.func('int __stdcall GdipDeleteBrush(void *brush)')
  const GdipFillPath = gdiplus.func('int __stdcall GdipFillPath(void *graphics, void *brush, void *path)')
  const GdipCreatePen1 = gdiplus.func(
    'int __stdcall GdipCreatePen1(uint32 color, float width, int unit, _Out_ void **pen)',
  )
  const GdipDeletePen = gdiplus.func('int __stdcall GdipDeletePen(void *pen)')
  const GdipDrawPath = gdiplus.func('int __stdcall GdipDrawPath(void *graphics, void *pen, void *path)')

  const tokenSlot = koffi.alloc('uintptr', 1)
  const startupPtr = koffi.alloc('QA_GDIPLUS_STARTUP', 1)
  koffi.encode(startupPtr, 'QA_GDIPLUS_STARTUP', startup)
  const status = GdiplusStartup(tokenSlot, startupPtr, null)
  koffi.free(startupPtr)
  if (status !== 0) throw new Error(`GdiplusStartup failed with ${status}`)
  const token = koffi.decode(tokenSlot, 'uintptr')
  koffi.free(tokenSlot)

  /** 用四个圆弧拼一个圆角矩形路径。 */
  function roundedPath(graphics, rect, radius) {
    const left = rect.left
    const top = rect.top
    const width = rect.right - rect.left
    const height = rect.bottom - rect.top
    const r = Math.max(0, Math.min(radius, Math.min(width, height) / 2))
    const pathSlot = [null]
    if (GdipCreatePath(FILL_ALTERNATE, pathSlot) !== 0 || pathSlot[0] === null) return null
    const path = pathSlot[0]
    const d = r * 2
    // 左上 → 右上 → 右下 → 左下
    GdipAddPathArc(path, left, top, d, d, 180, 90)
    GdipAddPathArc(path, left + width - d, top, d, d, 270, 90)
    GdipAddPathArc(path, left + width - d, top + height - d, d, d, 0, 90)
    GdipAddPathArc(path, left, top + height - d, d, d, 90, 90)
    GdipClosePathFigure(path)
    return path
  }

  return {
    /** 用抗锯齿填充一个圆角矩形。 */
    fillRoundRect(hdc, rect, radius, colorref) {
      const graphicsSlot = [null]
      if (GdipCreateFromHDC(hdc, graphicsSlot) !== 0 || graphicsSlot[0] === null) return
      const graphics = graphicsSlot[0]
      try {
        GdipSetSmoothingMode(graphics, SMOOTHING_ANTIALIAS)
        const path = roundedPath(graphics, rect, radius)
        if (path === null) return
        const brushSlot = [null]
        try {
          if (GdipCreateSolidFill(colorrefToArgb(colorref), brushSlot) !== 0 || brushSlot[0] === null) return
          GdipFillPath(graphics, brushSlot[0], path)
        } finally {
          if (brushSlot[0] !== null) GdipDeleteBrush(brushSlot[0])
        }
        GdipDeletePath(path)
      } finally {
        GdipDeleteGraphics(graphics)
      }
    },

    /** 用抗锯齿描一个圆角矩形边框。 */
    strokeRoundRect(hdc, rect, radius, colorref, width = 1) {
      const graphicsSlot = [null]
      if (GdipCreateFromHDC(hdc, graphicsSlot) !== 0 || graphicsSlot[0] === null) return
      const graphics = graphicsSlot[0]
      try {
        GdipSetSmoothingMode(graphics, SMOOTHING_ANTIALIAS)
        // 描边压在轮廓内侧，避免被窗口 alpha 遮罩切掉一半。
        const inset = width / 2
        const path = roundedPath(
          graphics,
          {
            left: rect.left + inset,
            top: rect.top + inset,
            right: rect.right - inset,
            bottom: rect.bottom - inset,
          },
          Math.max(0, radius - inset),
        )
        if (path === null) return
        const penSlot = [null]
        try {
          if (GdipCreatePen1(colorrefToArgb(colorref), width, UNIT_PIXEL, penSlot) !== 0 || penSlot[0] === null) return
          GdipDrawPath(graphics, penSlot[0], path)
        } finally {
          if (penSlot[0] !== null) GdipDeletePen(penSlot[0])
        }
        GdipDeletePath(path)
      } finally {
        GdipDeleteGraphics(graphics)
      }
    },

    dispose() {
      try {
        GdiplusShutdown(token)
      } catch {
        /* ignore */
      }
    },
  }
}
