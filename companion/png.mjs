/**
 * 极简 PNG 编码器。
 *
 * 为什么自己写：伴生进程跑在 Electron-as-node 上，`electron` 包在这个模式下
 * 只有 `ELECTRON_RUN_AS_NODE` 能用到的那部分 API，`nativeImage` 拿不到；
 * 而插件是**零运行时依赖**的（装插件不需要授权任何构建脚本），
 * 不能再塞一个 `pngjs` / `sharp` 进来。
 *
 * PNG 本身很简单：签名 + IHDR + IDAT（zlib 压缩的扫描线）+ IEND，
 * 每块前面是长度，后面是 CRC32。Node 自带 `node:zlib`（deflateSync），
 * 所以整个编码器只需要一百来行。
 *
 * 只支持 8 位真彩色（color type 2，RGB）——截图本来就没有透明通道。
 */

import zlib from 'node:zlib'

/** CRC-32（PNG 用的那个多项式 0xEDB88320，和 zlib 的一致）。 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buffer) {
  let c = 0xffffffff
  for (let i = 0; i < buffer.length; i++) {
    c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

/** 组装一个 PNG 块：长度(4) + 类型(4) + 数据 + CRC32(4)。 */
function chunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const typed = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(typed), 0)
  return Buffer.concat([length, typed, crc])
}

/**
 * 把 RGB 像素编码成 PNG。
 *
 * @param {number} width 宽（像素）
 * @param {number} height 高（像素）
 * @param {Buffer} rgb 长度必须是 width*height*3，**行优先**、每像素 R,G,B
 * @returns {Buffer} PNG 文件内容
 */
export function encodePng(width, height, rgb) {
  if (width <= 0 || height <= 0) throw new Error('encodePng: 尺寸不合法')
  if (rgb.length < width * height * 3) throw new Error('encodePng: 像素数据不够')

  // 每行前面加一个「过滤器类型」字节。这里固定用 0（None）：
  // 截图内容是屏幕上的文字/界面，行内相邻像素常常同色，
  // 用 Paeth/Sub 收益有限，None + deflate 已经足够小。
  const stride = width * 3
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) {
    const at = y * (stride + 1)
    raw[at] = 0
    rgb.copy(raw, at + 1, y * stride, (y + 1) * stride)
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // 位深
  ihdr[9] = 2 // 颜色类型：2 = 真彩色 RGB
  ihdr[10] = 0 // 压缩方法
  ihdr[11] = 0 // 滤波方法
  ihdr[12] = 0 // 隔行扫描：0 = 不隔行

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}
