/**
 * 截图流水线的自测脚本。
 *
 * 不需要真人参与：直接往遮罩窗里塞合成的鼠标消息，
 * 走完「按下 → 拖动 → 松手」，然后把结果写成 PNG 文件并校验。
 *
 * 用法（必须用 Electron-as-node，而且要指到 DSH 的 asar 里，
 * 否则 koffi 这个原生模块加载不到）：
 *
 *   cmd /c "set ELECTRON_RUN_AS_NODE=1 && set DSH_QA_HOST_ENTRY=<DSH>\resources\app.asar\dsh\index.js && ""<DSH exe>"" tools\shot-selftest.mjs"
 *
 * 环境变量：
 *   DSH_QA_ALLOW_BLACK=1 —— 允许抓到全黑画面（机器息屏时抓屏本来就是黑的，
 *                            这时候只验流程，不验像素）。
 */

import { writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

import { createApi, declareDpiAwareness } from '../companion/win32.mjs'
import { createWindowKit } from '../companion/window.mjs'
import { createFontCache } from '../companion/paint.mjs'
import { createScreenshotKit } from '../companion/screenshot.mjs'

const log = (...args) => console.log('[shot-selftest]', ...args)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
// 注意：cmd 的 `set X=1 && ...` 会把 `&&` 前面那个空格留在值里（值变成 "1 "），
// 所以这里要 trim 再比。
const allowBlack = String(process.env.DSH_QA_ALLOW_BLACK ?? '').trim() === '1'

const api = createApi()
try {
  declareDpiAwareness(api)
} catch {
  /* ignore */
}
const kit = createWindowKit(api)
const fonts = createFontCache(api)
const screenshot = createScreenshotKit(api, kit, { log, fonts })

/**
 * 自检 1：DIB 回读。
 *
 * 压暗版像素要整块写进一块 32bpp DIB，写的是 `koffi.encode(ptr,'uint8_t',bytes)`。
 * 这条路一旦写错（比如长度参数不对），画面会全黑或者半黑，
 * 而抓屏本身又可能是黑的——所以单独拿一块已知图案验一遍。
 */
function checkDibRoundTrip() {
  const width = 4
  const height = 4
  const header = api.koffi.alloc('QA_BITMAPINFOHEADER', 1)
  let dib = null
  let bits = null
  try {
    api.koffi.encode(header, 'QA_BITMAPINFOHEADER', {
      biSize: api.koffi.sizeof('QA_BITMAPINFOHEADER'),
      biWidth: width,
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
    const dc = api.GetDC(null)
    const slot = api.koffi.alloc('void *', 1)
    try {
      dib = api.CreateDIBSection(dc, header, 0, slot, null, 0)
      bits = api.koffi.decode(slot, 'void *')
    } finally {
      api.koffi.free(slot)
    }
    const pattern = new Uint8Array(width * height * 4)
    for (let i = 0; i < pattern.length; i++) pattern[i] = (i * 7) & 0xff
    api.koffi.encode(bits, 'uint8_t', pattern, pattern.length)
    const back = new Uint8Array(api.koffi.decode(bits, 'uint8_t', pattern.length))
    let same = back.length === pattern.length
    for (let i = 0; same && i < pattern.length; i++) same = back[i] === pattern[i]
    log(`DIB 回读：${same ? 'OK' : 'FAILED'}`)
    if (!same) process.exit(1)
  } finally {
    api.koffi.free(header)
  }
}

/** 自检 2：走完整条流水线（抓屏 → 冻结 → 拖选 → 裁剪 → PNG）。 */
const WM_MOUSEMOVE = 0x0200
const WM_LBUTTONDOWN = 0x0201
const WM_LBUTTONUP = 0x0202
const MK_LBUTTON = 1
const lparam = (x, y) => (((y << 16) | (x & 0xffff)) | 0)

checkDibRoundTrip()

let result = null
let cancelled = false
const started = screenshot.start({
  onDone(r) {
    result = r
  },
  onCancel() {
    cancelled = true
  },
})
log('started:', started, 'active:', screenshot.active)
if (!started) {
  log('FAILED: 截图没能开始')
  process.exit(1)
}
const hwnd = screenshot.overlayHwnd
log('overlay hwnd:', String(hwnd))

const x1 = 120
const y1 = 120
const x2 = 640
const y2 = 460

api.PostMessageW(hwnd, WM_LBUTTONDOWN, MK_LBUTTON, lparam(x1, y1))
kit.pump()
for (let i = 1; i <= 12; i++) {
  const t = i / 12
  api.PostMessageW(
    hwnd,
    WM_MOUSEMOVE,
    MK_LBUTTON,
    lparam(Math.round(x1 + (x2 - x1) * t), Math.round(y1 + (y2 - y1) * t)),
  )
  kit.pump()
  await sleep(16)
}
api.PostMessageW(hwnd, WM_LBUTTONUP, 0, lparam(x2, y2))

for (let i = 0; i < 200 && result === null && !cancelled; i++) {
  kit.pump()
  await sleep(10)
}

if (result === null) {
  log('FAILED: 没有拿到结果，cancelled =', cancelled)
  process.exit(1)
}

log(`captured ${result.width}x${result.height}, ${result.png.length} bytes, at (${result.left},${result.top})`)
const out = path.join(os.tmpdir(), 'qa-shot-selftest.png')
writeFileSync(out, result.png)
log('written to', out)

// 校验：PNG 头 + 解压后每行长度正确 + 像素不是全黑。
const png = result.png
const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
log('signature ok:', png.subarray(0, 8).equals(signature))
log('IHDR:', JSON.stringify(png.subarray(12, 16).toString('ascii')))

const idatStart = png.indexOf(Buffer.from('IDAT', 'ascii'))
const length = png.readUInt32BE(idatStart - 4)
const idat = png.subarray(idatStart + 4, idatStart + 4 + length)
const raw = zlib.inflateSync(idat)
log('inflated bytes:', raw.length, 'expected:', (result.width * 3 + 1) * result.height)
if (raw.length !== (result.width * 3 + 1) * result.height) {
  log('FAILED: PNG 解压后的长度不对')
  process.exit(1)
}
let sum = 0
let max = 0
for (let i = 0; i < raw.length; i += 1) {
  sum += raw[i]
  if (raw[i] > max) max = raw[i]
}
log('pixel average:', (sum / raw.length).toFixed(2), 'max:', max)
if (max === 0) {
  if (allowBlack) {
    log('画面全黑，但 DSH_QA_ALLOW_BLACK=1，放行（多半是机器息屏了）')
  } else {
    log('FAILED: 画面全黑。可能有两个原因：抓屏代码有问题，或者这台机器现在抓屏就是黑的（息屏/未合成）。')
    log('         确认是后者的话，用 DSH_QA_ALLOW_BLACK=1 再跑一次。')
    process.exit(1)
  }
}
log('OK')
process.exit(0)
