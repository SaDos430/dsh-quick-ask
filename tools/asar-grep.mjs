/**
 * 在 app.asar 里做通用检索：跨 packages / node_modules 找关键字。
 *
 * ASAR 只能由带 ASAR 感知的运行时读取，所以必须用 Electron-as-node 执行。
 * 用法：tools\node.cmd tools\asar-grep.mjs <term> [substr2 ...]
 *   term    —— 必含的子串
 *   substr… —— 可选，命中行还必须包含其中之一（不传则只按 term 过滤）
 */

import fs from 'node:fs'
import path from 'node:path'

const ROOTS = [
  'D:\\DSH\\resources\\app.asar\\dsh\\packages',
  'D:\\DSH\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai',
]
const MAX_SIZE = 1024 * 1024
const MAX_FILES = 40
const MAX_HITS_PER_FILE = 8

const term = process.argv[2] ?? 'compaction'
const wanted = process.argv.slice(3)

function* walk(dir, depth = 0) {
  if (depth > 4) return
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries.slice(0, 400)) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' && depth > 0) continue
      yield* walk(full, depth + 1)
      continue
    }
    if (!/\.(ts|d\.ts|mjs|cjs|js|yml|yaml|json)$/.test(entry.name)) continue
    yield full
  }
}

let shown = 0
for (const root of ROOTS) {
  for (const file of walk(root)) {
    if (shown >= MAX_FILES) break
    let stat
    try {
      stat = fs.statSync(file)
    } catch {
      continue
    }
    if (stat.size > MAX_SIZE) continue
    let text
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      continue
    }
    if (!text.includes(term)) continue
    const lines = text.split('\n')
    const hits = []
    for (let i = 0; i < lines.length && hits.length < MAX_HITS_PER_FILE; i++) {
      if (!lines[i].includes(term)) continue
      if (wanted.length > 0 && !wanted.some((w) => lines[i].includes(w))) continue
      hits.push(`  ${i + 1}: ${lines[i].trim().slice(0, 200)}`)
    }
    if (hits.length === 0) continue
    console.log(`### ${file.replace('D:\\DSH\\resources\\app.asar\\dsh\\', '')}`)
    for (const hit of hits) console.log(hit)
    shown += 1
  }
}
console.log(`\n[files with matches: ${shown}]`)
