/**
 * 统计会话日志里的 token 用量。
 *
 * 用法：ELECTRON_RUN_AS_NODE=1 node tools\token-report.mjs [会话目录]
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'

const HOME = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
const SESSIONS = path.join(HOME, 'sessions')
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

function decodeMultiFrame(buffer) {
  const offsets = []
  for (let i = 0; i + 3 < buffer.length; i++) {
    if (buffer[i] === MAGIC[0] && buffer[i + 1] === MAGIC[1] && buffer[i + 2] === MAGIC[2] && buffer[i + 3] === MAGIC[3]) {
      offsets.push(i)
    }
  }
  const chunks = []
  for (const offset of offsets) {
    try {
      chunks.push(zlib.zstdDecompressSync(buffer.subarray(offset)).toString('utf8'))
    } catch {
      /* 压缩数据里恰好出现 magic */
    }
  }
  return chunks.join('')
}

function* sessionFiles() {
  for (const workspace of fs.readdirSync(SESSIONS)) {
    const workspacePath = path.join(SESSIONS, workspace)
    if (!fs.statSync(workspacePath).isDirectory()) continue
    for (const sessionDir of fs.readdirSync(workspacePath)) {
      const dir = path.join(workspacePath, sessionDir)
      if (!fs.statSync(dir).isDirectory()) continue
      for (const name of ['session.v4.jsonl.zstd', 'session.v4.jsonl.zst']) {
        const file = path.join(dir, name)
        if (fs.existsSync(file)) {
          yield { id: sessionDir, file, size: fs.statSync(file).size, mtime: fs.statSync(file).mtime }
          break
        }
      }
    }
  }
}

/** 从事件里找 token 数字。 */
function tokensOf(data) {
  const found = {}
  const walk = (value, depth = 0) => {
    if (depth > 4 || value === null || typeof value !== 'object') return
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === 'number' && /token|usage|cache|prompt|completion|input|output/i.test(key)) {
        found[key] = (found[key] ?? 0) + item
      } else if (typeof item === 'object') {
        walk(item, depth + 1)
      }
    }
  }
  walk(data)
  return found
}

const only = process.argv[2]
const rows = []
for (const item of sessionFiles()) {
  if (only !== undefined && !item.id.includes(only)) continue
  let raw = ''
  try {
    raw = decodeMultiFrame(fs.readFileSync(item.file))
  } catch {
    continue
  }
  const totals = {}
  let usageEvents = 0
  let firstUser = ''
  let eventCount = 0
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    eventCount += 1
    if (event.type === 'user/message' && firstUser === '') {
      firstUser = (event.data?.content ?? [])
        .filter((b) => b?.type === 'text')
        .map((b) => b.text)
        .join('')
    }
    if (!/usage|attempt|message/i.test(event.type)) continue
    const found = tokensOf(event.data)
    if (Object.keys(found).length === 0) continue
    usageEvents += 1
    for (const [key, value] of Object.entries(found)) {
      totals[key] = (totals[key] ?? 0) + value
    }
  }
  if (usageEvents === 0) continue
  rows.push({ ...item, totals, usageEvents, eventCount, firstUser })
}

rows.sort((a, b) => (b.totals.totalTokens ?? b.totals.input ?? 0) - (a.totals.totalTokens ?? a.totals.input ?? 0))
for (const row of rows.slice(0, 12)) {
  console.log(`\n${row.id}  ${(row.size / 1024).toFixed(1)}KB  ${row.mtime.toISOString().slice(0, 19)}  events=${row.eventCount}`)
  console.log(`  usage events: ${row.usageEvents}`)
  console.log(`  ${JSON.stringify(row.totals)}`)
  console.log(`  ${row.firstUser.replace(/\s+/g, ' ').slice(0, 90)}`)
}
