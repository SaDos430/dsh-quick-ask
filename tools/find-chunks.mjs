/**
 * 在 app.asar 里做有界检索：找 assistant-stream 的 chunk 词汇表。
 *
 * ASAR 只能由带 ASAR 感知的运行时读取，所以必须用 Electron-as-node 执行。
 * 用法：ELECTRON_RUN_AS_NODE=1 "D:\DSH\DeepSeek Harness.exe" tools\find-chunks.mjs <term>
 */

import fs from 'node:fs'
import path from 'node:path'

const ROOT = 'D:\\DSH\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai'
const MAX_SIZE = 1024 * 1024
const MAX_MATCHES = 25

const term = process.argv[2] ?? 'text-delta'
const wanted = process.argv.slice(3)

function* walk(dir, depth = 0) {
  if (depth > 3) return
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries.slice(0, 300)) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue
      yield* walk(full, depth + 1)
      continue
    }
    if (!/\.(ts|d\.ts|mjs|cjs|js)$/.test(entry.name)) continue
    yield full
  }
}

let shown = 0
for (const file of walk(ROOT)) {
  if (shown >= MAX_MATCHES) break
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
  for (let i = 0; i < lines.length && hits.length < 6; i++) {
    if (!lines[i].includes(term)) continue
    if (wanted.length > 0 && !wanted.some((w) => lines[i].includes(w))) continue
    hits.push(`  ${i + 1}: ${lines[i].trim().slice(0, 190)}`)
  }
  if (hits.length === 0) continue
  console.log(`### ${file.replace(ROOT, '@deepseek-ai')}`)
  for (const hit of hits) console.log(hit)
  shown += 1
}
console.log(`\n[files with matches: ${shown}]`)
