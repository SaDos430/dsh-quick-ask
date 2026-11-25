/**
 * 打印 asar 里某个类型声明的完整文本。
 * 用法：ELECTRON_RUN_AS_NODE=1 "DeepSeek Harness.exe" tools\dump-type.mjs <文件相对路径> <类型名>
 */

import fs from 'node:fs'
import path from 'node:path'

const ROOT = 'D:\\DSH\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai'
const file = path.join(ROOT, process.argv[2])
const name = process.argv[3] ?? 'Session'

const text = fs.readFileSync(file, 'utf8')
const marker = `export class ${name}`
const start = text.indexOf(marker)
if (start < 0) {
  console.log(`not found: ${marker}`)
  process.exit(1)
}
// 打印到下一个 "\n}" 之类的结束标记：粗略按 class 体结束（"export class" 的下一个顶层 "}"）
let depth = 0
let end = start
for (let i = start; i < text.length; i++) {
  const ch = text[i]
  if (ch === '{') depth += 1
  else if (ch === '}') {
    depth -= 1
    if (depth === 0) {
      end = i + 1
      break
    }
  }
}
console.log(text.slice(start, end))
