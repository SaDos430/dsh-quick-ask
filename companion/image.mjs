/**
 * 图片解码 + 缓存 + 绘制准备。
 *
 * 为什么自己写 PNG 解码：插件零运行时依赖（装插件不需要授权构建脚本），
 * 而且伴生进程是 Electron-as-node（`nativeImage` 拿不到）。PNG 的格式
 * 并不玄乎：IHDR/PLTE/tRNS/IDAT/IEND 五个块 + zlib 解压 + 逐行反过滤
 * （0..4 五种过滤器）+ 展开成 RGBA，一百多行就够。
 *
 * 绘制走 GDI 的 `SetDIBitsToDevice`：把像素预先合成到卡片底色上
 * （圆角也在这里按覆盖率混合），再整块塞给 Win32 的 `SetDIBitsToDevice`。
 * 为什么不用 GDI+ 画图：GDI+ 需要额外的 image 对象与流绑定，
 * 而 `koffi.view` 在本机 Electron 下会直接崩（实测），干脆自己管像素。
 */

import fs from 'node:fs'
import zlib from 'node:zlib'

/** PNG 文件签名。 */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** 单张图片大小上限（也是 URL 下载的上限）。 */
const MAX_IMAGE_BYTES = 16 * 1024 * 1024

/** 远程图片的下载超时。 */
const FETCH_TIMEOUT_MS = 10_000

/**
 * PNG 的 Paeth 预测器。
 * @param {number} a 左
 * @param {number} b 上
 * @param {number} c 左上
 */
function paeth(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

/**
 * 解码一个 PNG，展开成 RGBA（非预乘）。
 *
 * 支持：颜色类型 0/2/3/4/6，位深 1/2/4/8/16，行过滤器 0..4，
 * PLTE / tRNS。**不支持**隔行扫描（Adam7）—— 截图和绝大多数工具
 * 产出的图片都不是隔行的，遇到会抛错，由调用方兜底成占位块。
 *
 * @param {Buffer} buffer PNG 文件内容
 * @returns {{width:number, height:number, rgba:Uint8Array}}
 */
export function decodePng(buffer) {
  if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer)
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('不是 PNG 图片')
  }

  let offset = 8
  /** @type {{width:number,height:number,bitDepth:number,colorType:number,interlace:number}|null} */
  let header = null
  /** @type {Buffer|null} */
  let palette = null
  /** @type {Buffer|null} */
  let transparency = null
  /** @type {Buffer[]} */
  const idat = []

  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset)
    const type = buffer.toString('ascii', offset + 4, offset + 8)
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    if (dataEnd + 4 > buffer.length) break
    if (type === 'IHDR') {
      header = {
        width: buffer.readUInt32BE(dataStart),
        height: buffer.readUInt32BE(dataStart + 4),
        bitDepth: buffer[dataStart + 8],
        colorType: buffer[dataStart + 9],
        interlace: buffer[dataStart + 12],
      }
    } else if (type === 'PLTE') {
      palette = buffer.subarray(dataStart, dataEnd)
    } else if (type === 'tRNS') {
      transparency = buffer.subarray(dataStart, dataEnd)
    } else if (type === 'IDAT') {
      idat.push(buffer.subarray(dataStart, dataEnd))
    } else if (type === 'IEND') {
      break
    }
    offset = dataEnd + 4
  }

  if (header === null) throw new Error('PNG 缺少 IHDR')
  const { width, height, bitDepth, colorType } = header
  if (width <= 0 || height <= 0) throw new Error('PNG 尺寸不合法')
  if (width * height > 40_000_000) throw new Error('PNG 太大')
  if (header.interlace !== 0) throw new Error('不支持隔行扫描的 PNG')

  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType]
  if (channels === undefined) throw new Error(`不支持的颜色类型 ${colorType}`)
  if (![1, 2, 4, 8, 16].includes(bitDepth)) throw new Error(`不支持的位深 ${bitDepth}`)
  if (colorType === 3 && palette === null) throw new Error('调色板 PNG 缺少 PLTE')

  const bitsPerPixel = channels * bitDepth
  const stride = Math.ceil((width * bitsPerPixel) / 8)
  const bpp = Math.max(1, Math.floor(bitsPerPixel / 8))

  const raw = zlib.inflateSync(Buffer.concat(idat))
  const expected = (stride + 1) * height
  if (raw.length < expected) throw new Error('PNG 数据不完整')

  // 逐行反过滤（原地写进 lines）。
  const lines = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    const base = y * (stride + 1)
    const filter = raw[base]
    const rowStart = y * stride
    const prevStart = rowStart - stride
    for (let x = 0; x < stride; x++) {
      const value = raw[base + 1 + x]
      const a = x >= bpp ? lines[rowStart + x - bpp] : 0
      const b = y > 0 ? lines[prevStart + x] : 0
      const c = x >= bpp && y > 0 ? lines[prevStart + x - bpp] : 0
      let out
      switch (filter) {
        case 0:
          out = value
          break
        case 1:
          out = value + a
          break
        case 2:
          out = value + b
          break
        case 3:
          out = value + ((a + b) >> 1)
          break
        case 4:
          out = value + paeth(a, b, c)
          break
        default:
          throw new Error(`不支持的行过滤器 ${filter}`)
      }
      lines[rowStart + x] = out & 0xff
    }
  }

  /**
   * 读一行里的第 index 个样本（已归一化到 0..255）。
   * 16 位样本取高字节（显示用足够）。
   */
  const sample = (rowStart, index) => {
    if (bitDepth === 8) return lines[rowStart + index]
    if (bitDepth === 16) return lines[rowStart + index * 2]
    const perByte = 8 / bitDepth
    const byte = lines[rowStart + Math.floor(index / perByte)]
    const shift = 8 - bitDepth * ((index % perByte) + 1)
    const rawValue = (byte >> shift) & ((1 << bitDepth) - 1)
    return Math.round((rawValue * 255) / ((1 << bitDepth) - 1))
  }

  /** tRNS 里的第 offset/2 个键值（归一化到 0..255）。 */
  const trns = (offset) => {
    if (transparency === null || offset + 2 > transparency.length) return -1
    const word = transparency.readUInt16BE(offset)
    return bitDepth === 16 ? word >> 8 : word & 0xff
  }

  const rgba = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4
      let r = 0
      let g = 0
      let b = 0
      let a = 255
      if (colorType === 3) {
        const index = sample(rowStart, x)
        r = palette[index * 3] ?? 0
        g = palette[index * 3 + 1] ?? 0
        b = palette[index * 3 + 2] ?? 0
        if (transparency !== null && index < transparency.length) a = transparency[index]
      } else if (colorType === 0) {
        const gray = sample(rowStart, x)
        r = g = b = gray
        if (transparency !== null && gray === trns(0)) a = 0
      } else if (colorType === 2) {
        r = sample(rowStart, x * 3)
        g = sample(rowStart, x * 3 + 1)
        b = sample(rowStart, x * 3 + 2)
        if (transparency !== null && r === trns(0) && g === trns(2) && b === trns(4)) a = 0
      } else if (colorType === 4) {
        const gray = sample(rowStart, x * 2)
        r = g = b = gray
        a = sample(rowStart, x * 2 + 1)
      } else {
        r = sample(rowStart, x * 4)
        g = sample(rowStart, x * 4 + 1)
        b = sample(rowStart, x * 4 + 2)
        a = sample(rowStart, x * 4 + 3)
      }
      rgba[o] = r
      rgba[o + 1] = g
      rgba[o + 2] = b
      rgba[o + 3] = a
    }
  }
  return { width, height, rgba }
}

/**
 * 把 RGBA 缩放到目标尺寸（面积平均，缩小时不闪）。
 * 只做缩小 / 原尺寸；目标比源大时退化成最近邻（实际不会用到）。
 */
function resizeRgba(src, sw, sh, dw, dh) {
  if (dw === sw && dh === sh) return src
  const out = new Uint8Array(dw * dh * 4)
  const xRatio = sw / dw
  const yRatio = sh / dh
  for (let y = 0; y < dh; y++) {
    const sy0 = Math.floor(y * yRatio)
    const sy1 = Math.min(sh, Math.max(sy0 + 1, Math.floor((y + 1) * yRatio)))
    for (let x = 0; x < dw; x++) {
      const sx0 = Math.floor(x * xRatio)
      const sx1 = Math.min(sw, Math.max(sx0 + 1, Math.floor((x + 1) * xRatio)))
      let r = 0
      let g = 0
      let b = 0
      let alphaSum = 0
      let count = 0
      for (let sy = sy0; sy < sy1; sy++) {
        const row = sy * sw
        for (let sx = sx0; sx < sx1; sx++) {
          const p = (row + sx) * 4
          const a = src[p + 3] / 255
          r += src[p] * a
          g += src[p + 1] * a
          b += src[p + 2] * a
          alphaSum += a
          count++
        }
      }
      const o = (y * dw + x) * 4
      if (alphaSum > 0) {
        out[o] = Math.round(r / alphaSum)
        out[o + 1] = Math.round(g / alphaSum)
        out[o + 2] = Math.round(b / alphaSum)
        out[o + 3] = Math.round((alphaSum / count) * 255)
      }
    }
  }
  return out
}

/**
 * 把 RGBA 合成到不透明的卡片底色上，输出 BGRA（DIB 的字节序），
 * 顺便把四个角按圆角覆盖率混进底色 —— 这样图片本身也有抗锯齿圆角，
 * 不用给 GDI 做裁剪。
 *
 * @param {Uint8Array} rgba
 * @param {number} width
 * @param {number} height
 * @param {{r:number,g:number,b:number}} background
 * @param {number} radius
 * @returns {Buffer}
 */
function compositeToBgra(rgba, width, height, background, radius) {
  const r0 = Math.max(0, Math.min(255, Math.round(background.r)))
  const g0 = Math.max(0, Math.min(255, Math.round(background.g)))
  const b0 = Math.max(0, Math.min(255, Math.round(background.b)))
  const limit = Math.floor(Math.min(width, height) / 2)
  const r = Math.max(0, Math.min(limit, Math.round(radius)))
  const out = Buffer.alloc(width * height * 4, 0)
  for (let y = 0; y < height; y++) {
    const py = y + 0.5
    const cy = Math.max(r, Math.min(height - r, py))
    for (let x = 0; x < width; x++) {
      const px = x + 0.5
      const cx = Math.max(r, Math.min(width - r, px))
      const distance = Math.hypot(px - cx, py - cy)
      const coverage = r > 0 ? Math.max(0, Math.min(1, r - distance + 0.5)) : 1
      const p = (y * width + x) * 4
      const a = (rgba[p + 3] / 255) * coverage
      const o = (y * width + x) * 4
      out[o] = Math.round(b0 * (1 - a) + rgba[p + 2] * a)
      out[o + 1] = Math.round(g0 * (1 - a) + rgba[p + 1] * a)
      out[o + 2] = Math.round(r0 * (1 - a) + rgba[p] * a)
      out[o + 3] = 255
    }
  }
  return out
}

/**
 * 图片仓库：解码结果 + 按显示尺寸准备好的原生 BGRA 缓冲（带缓存）。
 *
 * 每张图在面板里的显示宽度是固定的（随滚动条/面板宽变化），
 * 所以按 `key|尺寸|底色|圆角` 缓存一份原生内存，重绘时只 memcpy 一次。
 *
 * @param {any} api win32.mjs 的 createApi() 返回对象
 */
export function createImageStore(api) {
  const koffi = api.koffi
  /** 解码后的原图。 */
  const decoded = new Map()
  /** 准备好可以直接给 GDI 看的原生缓冲。 */
  const prepared = new Map()
  const MAX_DECODED = 64
  const MAX_PREPARED = 96

  const freePrepared = (entry) => {
    try {
      koffi.free(entry.bits)
      koffi.free(entry.bmi)
    } catch {
      /* ignore */
    }
  }

  /**
   * 选一个要被淘汰的键：先淘汰最老的公式图片，再淘汰其它图片。
   * 截图和 Markdown 图片不能回炉重造；公式图片则可以按需重渲染。
   * 正在插入的新键永远不淘汰（否则仓库满时新截图会当场被挤掉）。
   */
  const pickVictim = (map, keepKey) => {
    for (const key of map.keys()) {
      if (key === keepKey) continue
      if (String(key).startsWith('math:')) return key
    }
    for (const key of map.keys()) {
      if (key !== keepKey) return key
    }
    return undefined
  }

  /**
   * 把一张图按目标尺寸准备好（缩放 → 合成底色 → 写入原生内存）。
   * @returns {{width:number,height:number,bits:any,bmi:any}|null}
   */
  const prepare = (key, width, height, background, radius) => {
    const image = decoded.get(key)
    if (image === undefined) return null
    if (width <= 0 || height <= 0) return null
    const cacheKey = `${key}|${width}x${height}|${background.r},${background.g},${background.b}|${radius}`
    const hit = prepared.get(cacheKey)
    if (hit !== undefined) return hit

    const scaled = resizeRgba(image.rgba, image.width, image.height, width, height)
    const bgra = compositeToBgra(scaled, width, height, background, radius)
    const bits = koffi.alloc('uint8_t', bgra.length)
    koffi.encode(bits, 'uint8_t', bgra, bgra.length)
    const bmi = koffi.alloc('QA_BITMAPINFOHEADER', 1)
    koffi.encode(bmi, 'QA_BITMAPINFOHEADER', {
      biSize: koffi.sizeof('QA_BITMAPINFOHEADER'),
      biWidth: width,
      // 负数 = 自上而下，和我们的像素顺序一致。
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
    const entry = { width, height, bits, bmi }
    prepared.set(cacheKey, entry)
    while (prepared.size > MAX_PREPARED) {
      const oldestKey = pickVictim(prepared, cacheKey)
      if (oldestKey === undefined) break
      const oldest = prepared.get(oldestKey)
      prepared.delete(oldestKey)
      if (oldest !== undefined) freePrepared(oldest)
    }
    return entry
  }

  return {
    /**
     * 存入一张 PNG（覆盖同名键）。解码失败会抛错。
     * @param {string} key
     * @param {Buffer} buffer
     */
    set(key, buffer) {
      const image = decodePng(buffer)
      decoded.delete(key)
      decoded.set(key, image)
      while (decoded.size > MAX_DECODED) {
        const victim = pickVictim(decoded, key)
        if (victim === undefined) break
        decoded.delete(victim)
      }
      return image
    },

    has(key) {
      return decoded.has(key)
    },

    /** 原图尺寸；没加载过返回 undefined。 */
    size(key) {
      const image = decoded.get(key)
      return image === undefined ? undefined : { width: image.width, height: image.height }
    },

    /**
     * 把图片画进 hdc 的指定矩形。
     *
     * @param {any} hdc
     * @param {string} key
     * @param {{left:number, top:number, width:number, height:number,
     *   background:{r:number,g:number,b:number}, radius?:number}} options
     * @returns {boolean} 没准备好（没加载过）时返回 false
     */
    draw(hdc, key, { left, top, width, height, background, radius = 0 }) {
      let entry
      try {
        entry = prepare(key, width, height, background, radius)
      } catch {
        return false
      }
      if (entry === null) return false
      try {
        api.GdiFlush()
        api.SetDIBitsToDevice(
          hdc,
          Math.round(left),
          Math.round(top),
          entry.width,
          entry.height,
          0,
          0,
          0,
          entry.height,
          entry.bits,
          entry.bmi,
          api.DIB_RGB_COLORS,
        )
        return true
      } catch {
        return false
      }
    },

    /** 清空全部图片缓存（释放原生内存），仓库本身仍可继续使用。 */
    clear() {
      for (const entry of prepared.values()) freePrepared(entry)
      prepared.clear()
      decoded.clear()
    },

    /** 丢弃全部缓存（释放原生内存）。 */
    dispose() {
      this.clear()
    },
  }
}

/**
 * 读一张图片的字节。支持：
 *  - `data:image/...;base64,...`
 *  - `http(s)://...`（10 秒超时、16MB 上限）
 *  - 本地绝对路径（`C:\...` / `\\server\share\...`）与 `file:///...`
 *
 * @param {string} input
 * @returns {Promise<Buffer>}
 */
export async function loadImageBytes(input) {
  const text = String(input ?? '').trim()
  if (text === '') throw new Error('图片地址为空')

  if (/^data:/i.test(text)) {
    const comma = text.indexOf(',')
    if (comma < 0) throw new Error('data URI 不合法')
    const meta = text.slice(5, comma)
    const payload = text.slice(comma + 1)
    const bytes = /;base64/i.test(meta) ? Buffer.from(payload, 'base64') : Buffer.from(decodeURIComponent(payload), 'utf8')
    if (bytes.length > MAX_IMAGE_BYTES) throw new Error('图片太大')
    return bytes
  }

  if (/^https?:\/\//i.test(text)) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
    try {
      const response = await fetch(text, { signal: controller.signal, redirect: 'follow' })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const declared = Number(response.headers.get('content-length') ?? '0')
      if (declared > MAX_IMAGE_BYTES) throw new Error('图片太大')
      const bytes = Buffer.from(await response.arrayBuffer())
      if (bytes.length > MAX_IMAGE_BYTES) throw new Error('图片太大')
      return bytes
    } finally {
      clearTimeout(timer)
    }
  }

  let file = text
  if (/^file:\/\//i.test(text)) {
    try {
      file = decodeURIComponent(new URL(text).pathname)
    } catch {
      throw new Error('file URL 不合法')
    }
    // Windows 上 pathname 是 /C:/... 这种形式。
    if (/^\/[A-Za-z]:/.test(file)) file = file.slice(1)
  }
  const stat = await fs.promises.stat(file)
  if (!stat.isFile()) throw new Error('不是文件')
  if (stat.size > MAX_IMAGE_BYTES) throw new Error('图片太大')
  return fs.promises.readFile(file)
}
