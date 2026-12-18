/**
 * 图片解码 / 排版逻辑自测（不需要真实窗口，Electron-as-node 跑）：
 *  - encodePng → decodePng 往返；
 *  - markdown 独立图片块与行内图片；
 *  - layoutTurns 图片排版（用假 fonts/hdc 走不全，改用 decode 尺寸校验即可）。
 */

import { encodePng } from '../companion/png.mjs'
import { decodePng } from '../companion/image.mjs'
import { renderMarkdown } from '../companion/markdown.mjs'

function assert(condition, message) {
  if (!condition) {
    console.error(`FAIL: ${message}`)
    process.exitCode = 1
  } else {
    console.log(`ok: ${message}`)
  }
}

// 1. encode/decode 往返
const width = 7
const height = 5
const rgb = Buffer.alloc(width * height * 3)
for (let i = 0; i < width * height; i++) {
  rgb[i * 3] = (i * 37) & 0xff
  rgb[i * 3 + 1] = (i * 91) & 0xff
  rgb[i * 3 + 2] = (i * 13) & 0xff
}
const png = encodePng(width, height, rgb)
const decoded = decodePng(png)
assert(decoded.width === width && decoded.height === height, '尺寸一致')
let same = true
for (let i = 0; i < width * height; i++) {
  if (
    decoded.rgba[i * 4] !== rgb[i * 3] ||
    decoded.rgba[i * 4 + 1] !== rgb[i * 3 + 1] ||
    decoded.rgba[i * 4 + 2] !== rgb[i * 3 + 2] ||
    decoded.rgba[i * 4 + 3] !== 255
  ) {
    same = false
    break
  }
}
assert(same, '像素往返一致')

// 2. markdown 图片块
const lines = renderMarkdown('前面\n\n![示意图](https://example.com/a.png)\n\n后面')
const image = lines.find((line) => line.kind === 'image')
assert(image !== undefined, '识别独立图片块')
assert(image?.image?.src === 'https://example.com/a.png', '图片地址正确')
assert(image?.image?.alt === '示意图', 'alt 正确')

// 3. markdown 行内图片（不单独成行时按 alt 显示）
const inline = renderMarkdown('看这个 ![截图](C:/tmp/a.png) 说明')
const inlineLine = inline[0]
assert(inlineLine?.kind === 'text', '行内图片仍是文本行')
assert(
  inlineLine?.runs?.some((run) => run.text === '截图' && run.link === true),
  '行内图片显示 alt',
)

// 4. 带 title 的图片地址
const titled = renderMarkdown('![x](C:/tmp/a.png "标题")')
assert(titled[0]?.image?.src === 'C:/tmp/a.png', '去掉 markdown title')

console.log(process.exitCode === 1 ? 'FAILED' : 'PASS')
