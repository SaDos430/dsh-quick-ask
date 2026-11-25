/**
 * 逐次调用的用量明细：看上下文是怎么长大的。
 * 用法：ELECTRON_RUN_AS_NODE=1 node tools\token-trace.mjs <会话 id 片段>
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
      /* ignore */
    }
  }
  return chunks.join('')
}

function findSession(fragment) {
  for (const workspace of fs.readdirSync(SESSIONS)) {
    const workspacePath = path.join(SESSIONS, workspace)
    if (!fs.statSync(workspacePath).isDirectory()) continue
    for (const sessionDir of fs.readdirSync(workspacePath)) {
      if (!sessionDir.includes(fragment)) continue
      for (const name of ['session.v4.jsonl.zstd', 'session.v4.jsonl.zst']) {
        const file = path.join(workspacePath, sessionDir, name)
        if (fs.existsSync(file)) return file
      }
    }
  }
  return undefined
}

const file = findSession(process.argv[2] ?? '')
if (file === undefined) {
  console.log('session not found')
  process.exit(1)
}

const raw = decodeMultiFrame(fs.readFileSync(file))
const calls = []
for (const line of raw.split('\n')) {
  if (line.trim() === '') continue
  let event
  try {
    event = JSON.parse(line)
  } catch {
    continue
  }
  const data = event.data
  if (data === undefined) continue
  const usage = data.usage ?? data.message?.usage ?? (data.turn?.usage)
  if (usage === undefined || usage === null) continue
  const pick = (names) => {
    for (const name of names) {
      if (typeof usage[name] === 'number') return usage[name]
    }
    return 0
  }
  calls.push({
    seq: event.seq,
    type: event.type,
    turn: data.turn ?? data.turnNumber,
    step: data.step,
    input: pick(['inputTokens', 'input_tokens', 'promptTokens']),
    output: pick(['outputTokens', 'output_tokens', 'completionTokens']),
    cacheRead: pick(['cacheReadTokens', 'cache_read_input_tokens', 'cachedTokens']),
    cacheWrite: pick(['cacheWriteTokens', 'cache_creation_input_tokens']),
  })
}

console.log(`model calls: ${calls.length}`)
const sum = (key) => calls.reduce((total, call) => total + (call[key] ?? 0), 0)
console.log(`input   ${sum('input').toLocaleString()}`)
console.log(`output  ${sum('output').toLocaleString()}`)
console.log(`cacheR  ${sum('cacheRead').toLocaleString()}`)
console.log(`cacheW  ${sum('cacheWrite').toLocaleString()}`)
console.log(`context size over time (input+cacheRead per call):`)
const show = calls.length <= 30 ? calls : calls.filter((_, index) => index % Math.ceil(calls.length / 30) === 0)
for (const call of show) {
  const context = (call.input ?? 0) + (call.cacheRead ?? 0)
  console.log(
    `  seq=${String(call.seq).padStart(5)} turn=${String(call.turn ?? '-').padStart(3)} step=${String(call.step ?? '-').padStart(3)}` +
      `  ctx=${context.toLocaleString().padStart(10)}  in=${String(call.input).padStart(8)}  out=${String(call.output).padStart(6)}`,
  )
}
