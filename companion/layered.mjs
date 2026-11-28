/**
 * 分层窗口绘制表面：32 位 ARGB DIB + 逐像素 alpha。
 *
 * 为什么不用 `SetWindowRgn`：窗口区域只能按像素裁剪，**没有抗锯齿**，
 * 圆角边缘全是台阶。要做真正的平滑圆角，唯一的正规做法是
 * `WS_EX_LAYERED` + `UpdateLayeredWindow(ULW_ALPHA)` 配一张带 alpha 通道的 DIB
 * （参见 Microsoft 对 layered window 的说明与 StackOverflow 上的经典做法）。
 *
 * 本模块负责：
 *  1. 建一张 top-down 的 32bpp DIB 与配套内存 DC；
 *  2. 把 alpha 通道按「圆角矩形覆盖率」逐像素写回去（4×4 超采样，边角平滑）；
 *  3. 调 `UpdateLayeredWindow` 把整块推上屏幕。
 *
 * 注意：GDI 绘制**不写** alpha 字节，所以顺序必须是「先画 RGB → 再写 alpha → 再推屏」。
 */

import { structPtr } from './win32.mjs'

/** AC_SRC_OVER */
const AC_SRC_OVER = 0
/** AC_SRC_ALPHA：源位图自带 alpha */
const AC_SRC_ALPHA = 1
/** ULW_ALPHA */
const ULW_ALPHA = 0x02

/**
 * 计算圆角矩形的 alpha 遮罩（0..255），只算一次，按尺寸缓存。
 *
 * @param {number} width
 * @param {number} height
 * @param {number} radius 圆角半径（像素），传 height/2 就是胶囊
 * @returns {Uint8Array}
 */
export function buildRoundMask(width, height, radius) {
  const mask = new Uint8Array(width * height)
  const r = Math.max(0, Math.min(radius, Math.min(width, height) / 2))
  // 到四角圆心的距离场只影响角上的 r×r 方块，其余像素恒为完全不透明。
  const samples = 4
  const step = 1 / samples
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      // 找出这个像素最靠近哪个角（以圆心为参照）。
      const cx = x < r ? r : x >= width - r ? width - r : x
      const cy = y < r ? r : y >= height - r ? height - r : y
      const inCorner = (x < r || x >= width - r) && (y < r || y >= height - r)
      if (!inCorner) {
        mask[y * width + x] = 255
        continue
      }
      const dx0 = x - cx
      const dy0 = y - cy
      let covered = 0
      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const px = dx0 + (sx + 0.5) * step
          const py = dy0 + (sy + 0.5) * step
          // 距离圆心在半径内 → 属于形状内部
          const inside = px * px + py * py <= r * r
          // 还要落在外框之内（角内侧的那部分由中心矩形覆盖）
          const withinX = x + (sx + 0.5) * step >= 0 && x + (sx + 0.5) * step <= width
          const withinY = y + (sy + 0.5) * step >= 0 && y + (sy + 0.5) * step <= height
          if (inside && withinX && withinY) covered++
        }
      }
      mask[y * width + x] = Math.round((covered / (samples * samples)) * 255)
    }
  }
  return mask
}

/**
 * 一块可复用的分层绘制表面。
 */
export function createSurface(api, width, height) {
  const koffi = api.koffi
  const screenDc = api.GetDC(null)
  const memDc = api.CreateCompatibleDC(screenDc)

  const header = {
    biSize: koffi.sizeof('QA_BITMAPINFOHEADER'),
    biWidth: width,
    // 负高度 = top-down DIB，扫描行从上到下，正好和 JS 缓冲区的顺序一致。
    biHeight: -height,
    biPlanes: 1,
    biBitCount: 32,
    biCompression: 0, // BI_RGB
    biSizeImage: 0,
    biXPelsPerMeter: 0,
    biYPelsPerMeter: 0,
    biClrUsed: 0,
    biClrImportant: 0,
  }
  const headerPtr = structPtr(koffi, 'QA_BITMAPINFOHEADER', header)
  const bitsSlot = koffi.alloc('void *', 1)
  const bitmap = api.CreateDIBSection(screenDc, headerPtr, 0, bitsSlot, null, 0)
  koffi.free(headerPtr)
  if (bitmap === null || bitmap === undefined) {
    throw new Error('CreateDIBSection failed')
  }
  const bitsPtr = koffi.decode(bitsSlot, 'void *')
  koffi.free(bitsSlot)
  const oldBitmap = api.SelectObject(memDc, bitmap)

  const byteLength = width * height * 4
  /** 复用缓冲区，避免每帧重新分配。 */
  const pixels = Buffer.alloc(byteLength)
  /** 当前尺寸对应的遮罩（只算一次）。 */
  let mask = null
  let maskRadius = -1

  const blend = {
    BlendOp: AC_SRC_OVER,
    BlendFlags: 0,
    SourceConstantAlpha: 255,
    AlphaFormat: AC_SRC_ALPHA,
  }

  return {
    width,
    height,
    hdc: memDc,

    /** 每帧绘制前清成全透明。 */
    clear() {
      pixels.fill(0)
      koffi.encode(bitsPtr, 'uint8_t', pixels, byteLength)
    },

    /**
     * 写 alpha 通道并推上屏幕。
     * @param {any} hwnd
     * @param {number} x 屏幕坐标
     * @param {number} y
     * @param {number} radius 圆角半径
     */
    present(hwnd, x, y, radius) {
      api.GdiFlush()
      // GDI/GDI+ 会把 alpha 字节写成 0（实测：FillRect + DrawText 之后全部为 0），
      // 所以只能先让它画 RGB，再把 alpha 通道整块补回去。
      const decoded = koffi.decode(bitsPtr, 'uint8_t', byteLength)
      pixels.set(decoded)

      const r = Math.max(0, Math.round(radius))
      if (mask === null || maskRadius !== r) {
        mask = buildRoundMask(width, height, r)
        maskRadius = r
      }
      // AC_SRC_ALPHA 要求**预乘 alpha**：RGB 必须先乘上 alpha。
      // 不预乘的话，抗锯齿边缘那圈「半透明但颜色仍是满值」的像素会被合成器
      // 当成已乘过的亮度，于是圆角外面多出一圈发白的硬边（白框）。
      for (let i = 0, p = 0, n = width * height; i < n; i++, p += 4) {
        const a = mask[i]
        pixels[p + 3] = a
        if (a === 255) continue
        if (a === 0) {
          pixels[p] = 0
          pixels[p + 1] = 0
          pixels[p + 2] = 0
          continue
        }
        // +127 是四舍五入
        pixels[p] = (pixels[p] * a + 127) / 255 | 0
        pixels[p + 1] = (pixels[p + 1] * a + 127) / 255 | 0
        pixels[p + 2] = (pixels[p + 2] * a + 127) / 255 | 0
      }
      // alpha 就是外框圆角遮罩本身：面板内部一律不透明。
      // （曾经试过给内部自绘块「挖洞」，结果洞里的 alpha=0，
      //   背后的应用直接透进来——分层窗口只有一层 alpha，
      //   挖洞并不会让「面板底色」透上来，只会让桌面透上来。）
      koffi.encode(bitsPtr, 'uint8_t', pixels, byteLength)
      const dstPointPtr = structPtr(koffi, 'QA_POINT', { x: Math.round(x), y: Math.round(y) })
      const sizePtr = structPtr(koffi, 'QA_SIZE', { cx: width, cy: height })
      const srcPointPtr = structPtr(koffi, 'QA_POINT', { x: 0, y: 0 })
      const blendPtr = structPtr(koffi, 'QA_BLENDFUNCTION', blend)
      try {
        api.UpdateLayeredWindow(
          hwnd,
          screenDc,
          dstPointPtr,
          sizePtr,
          memDc,
          srcPointPtr,
          0,
          blendPtr,
          ULW_ALPHA,
        )
      } finally {
        koffi.free(dstPointPtr)
        koffi.free(sizePtr)
        koffi.free(srcPointPtr)
        koffi.free(blendPtr)
      }    },

    dispose() {
      try {
        api.SelectObject(memDc, oldBitmap)
      } catch {
        /* ignore */
      }
      try {
        api.DeleteObject(bitmap)
        api.DeleteDC(memDc)
        api.ReleaseDC(null, screenDc)
      } catch {
        /* ignore */
      }
    },
  }
}
