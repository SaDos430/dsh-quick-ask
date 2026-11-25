/**
 * 多帧 zstd 会话日志的可读导出 + 清理工具。
 *
 * DSH 把每个会话写成「多帧」zstd：Node 的 zstdDecompressSync 只解第一帧，
 * 这里按 magic 逐个尝试解压，把能解出来的帧拼起来。
 *
 * 用法：
 *   node tools/session-tool.mjs list           列出今天的会话与首条用户消息
 *   node tools/session-tool.mjs delete-quickask 删除首条消息是划词提示词的会话
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'

const HOME = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
const SESSIONS = path.join(HOME, 'sessions')
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const QUICK_ASK_SIGNATURE = '用户刚刚选中了'

/** 把多帧 zstd 解成文本（逐帧尝试）。 */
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
      /* 压缩数据里恰好出现 magic，跳过 */
    }
  }
  return chunks.join('')
}

/** 读出会话文件里的第一条用户消息与助手回复摘要。 */
function summarize(file) {
  let raw = ''
  try {
    raw = decodeMultiFrame(fs.readFileSync(file))
  } catch {
    return undefined
  }
  const lines = raw.split('\n').filter((line) => line.trim() !== '')
  let firstUser = ''
  let firstAssistant = ''
  let header
  for (const line of lines) {
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (event.type === 'session' && header === undefined) header = event
    // 用户/助手消息的正文直接在 data.content；部分写入是 data.message.content。
    const content = event.data?.content ?? event.data?.message?.content
    if (!Array.isArray(content)) continue
    const text = content.filter((block) => block?.type === 'text').map((block) => block.text).join('')
    if (text === '') continue
    if (event.type === 'user/message' && firstUser === '') firstUser = text
    if (event.type === 'assistant/message' && firstAssistant === '') firstAssistant = text
    if (firstUser !== '' && firstAssistant !== '') break
  }
  return { header, firstUser, firstAssistant, events: lines.length }
}

/** 列出所有会话（目录 → 文件）。 */
function listSessions() {
  const out = []
  if (!fs.existsSync(SESSIONS)) return out
  for (const workspaceDir of fs.readdirSync(SESSIONS)) {
    const workspacePath = path.join(SESSIONS, workspaceDir)
    if (!fs.statSync(workspacePath).isDirectory()) continue
    for (const sessionDir of fs.readdirSync(workspacePath)) {
      const dir = path.join(workspacePath, sessionDir)
      if (!fs.statSync(dir).isDirectory()) continue
      const candidates = ['session.v4.jsonl.zstd', 'session.v4.jsonl.zst']
      for (const name of candidates) {
        const file = path.join(dir, name)
        if (fs.existsSync(file)) {
          out.push({ id: sessionDir, dir, file, size: fs.statSync(file).size, mtime: fs.statSync(file).mtime })
          break
        }
      }
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime)
}

const command = process.argv[2] ?? 'list'

if (command === 'list') {
  const all = listSessions()
  console.log(`sessions on disk: ${all.length}`)
  const since = Date.now() - 6 * 60 * 60 * 1000
  for (const item of all) {
    if (item.mtime.getTime() < since) continue
    const info = summarize(item.file)
    const first = (info?.firstUser ?? '').replace(/\s+/g, ' ').slice(0, 90)
    const isOurs = first.startsWith(QUICK_ASK_SIGNATURE) ? '  <<< QUICK-ASK' : ''
    console.log(
      `${item.mtime.toISOString().slice(11, 19)}  ${(item.size / 1024).toFixed(1).padStart(6)}KB  ${item.id}${isOurs}`,
    )
    console.log(`           ${first}`)
  }
}

if (command === 'delete-quickask') {
  const all = listSessions()
  let removed = 0
  for (const item of all) {
    const info = summarize(item.file)
    const first = info?.firstUser ?? ''
    if (!first.startsWith(QUICK_ASK_SIGNATURE)) continue
    console.log(`DELETE ${item.id}  ${(item.size / 1024).toFixed(1)}KB  ${first.replace(/\s+/g, ' ').slice(0, 60)}`)
    try {
      fs.rmSync(item.dir, { recursive: true, force: true })
      removed += 1
    } catch (error) {
      console.log(`  failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  console.log(`removed ${removed} quick-ask session(s)`)
}
