/**
 * 公式管线自测（纯逻辑 + headless Edge 渲染，不起面板窗口）。
 *
 * 运行：
 *   cmd /c "set ELECTRON_RUN_AS_NODE=1 && "<DSH>\DeepSeek Harness.exe" tools\math-selftest.mjs"
 *
 * 验证三件事：
 *   1. Markdown 解析后行内公式 / 块级公式各留下 math 信息；
 *   2. collectMathItems 扫描出的公式与渲染键一致；
 *   3. headless Edge + vendor/katex 能渲染出非空透明 PNG。
 */

import { renderMarkdown } from '../companion/markdown.mjs'
import { collectMathItems, renderMathBatch, mathImageKey } from '../companion/mathtex.mjs'
import { decodePng } from '../companion/image.mjs'

const sample = '行内公式 $L = I \\cdot \\omega$ 测试。\n\n$$\\frac{a+b}{c}$$\n'

const blocks = renderMarkdown(sample)
const textBlock = blocks.find((block) => block.kind === 'text')
const mathBlock = blocks.find((block) => block.kind === 'math')
if (textBlock === undefined || mathBlock === undefined) {
  throw new Error('Markdown 解析没有把公式识别成 text + math 块')
}
const inline = textBlock.runs.find((run) => run.math !== undefined)
if (inline === undefined) throw new Error('行内公式没有留下 math 信息')

const items = collectMathItems(sample)
if (items.length !== 2) throw new Error(`collectMathItems 期望 2 条，实际 ${items.length}`)
const keys = new Set(items.map((item) => item.key))
if (!keys.has(mathImageKey('L = I \\cdot \\omega', false))) throw new Error('行内公式键不一致')
if (!keys.has(mathImageKey('\\frac{a+b}{c}', true))) throw new Error('块级公式键不一致')

const rendered = await renderMathBatch(items)
if (rendered.length !== 2) throw new Error(`期望渲染 2 条，实际 ${rendered.length}`)
for (const result of rendered) {
  const image = decodePng(result.png)
  if (!(image.width > 0) || !(image.height > 0)) throw new Error(`${result.key} 尺寸为 0`)
  let opaque = 0
  for (let i = 3; i < image.rgba.length; i += 4) {
    if (image.rgba[i] > 0) opaque++
  }
  if (opaque === 0) throw new Error(`${result.key} 没有不透明像素`)
  console.log(`ok: ${result.key} ${image.width}x${image.height} pixels=${opaque}`)
}

console.log('PASS')
