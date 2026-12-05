/**
 * 把 app.asar 里的一个文件复制到本地（方便用普通工具读）。
 * 用法：tools\node.cmd tools\asar-cat.mjs <asar 内相对路径> [输出路径]
 */

import fs from 'node:fs'
import path from 'node:path'

import { ASAR_DSH } from './dsh-path.mjs'

const ROOT = ASAR_DSH
const rel = process.argv[2]
if (!rel) {
  console.error('usage: asar-cat.mjs <relative path under asar\\dsh> [out path]')
  process.exit(1)
}
const src = path.join(ROOT, rel)
const out = process.argv[3] ?? path.join(process.env.TEMP ?? '.', path.basename(rel))
fs.copyFileSync(src, out)
console.log(out)
