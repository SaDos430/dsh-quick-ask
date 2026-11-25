/**
 * 列出 app.asar 里某个目录下的文件（用于探索包结构）。
 * 用法：tools\node.cmd tools\asar-list.mjs <相对路径片段> [最大条数]
 */

import fs from 'node:fs'
import path from 'node:path'

const ASAR = 'D:\\DSH\\resources\\app.asar'
const filter = process.argv[2] ?? ''
const limit = Number(process.argv[3] ?? 200)

function* walk(dir, depth = 0) {
  if (depth > 5) return
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      yield* walk(full, depth + 1)
      continue
    }
    yield full
  }
}

let shown = 0
for (const file of walk(ASAR)) {
  if (shown >= limit) break
  const rel = file.slice(ASAR.length + 1)
  if (filter !== '' && !rel.includes(filter)) continue
  console.log(rel)
  shown += 1
}
console.log(`\n[files: ${shown}]`)
