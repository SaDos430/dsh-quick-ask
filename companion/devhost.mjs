/**
 * 独立测试台：不装进 DSH 也能把伴生进程跑起来。
 *
 * 起一个假宿主（TCP + 令牌），把伴生进程拉起来，然后：
 *  - 打印宿主收到的消息；
 *  - 收到 ask 就回一段假的流式答案。
 *
 * 用法：
 *   node companion/devhost.mjs            # 正常跑，手动划词测试
 *   node companion/devhost.mjs --fake     # 不划词，3 秒后自动发一句测试
 */

import net from 'node:net'
import os from 'node:os'
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { encodePng } from './png.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const companionEntry = path.join(here, 'main.mjs')
const fake = process.argv.includes('--fake')

/** 测试台自带的示例图片（写到临时目录，回答里用 Markdown 图片引用它）。 */
const testImagePath = path.join(os.tmpdir(), 'dsh-qa-test-image.png')
try {
  const width = 180
  const height = 90
  const rgb = Buffer.alloc(width * height * 3)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 3
      const checker = ((x >> 4) + (y >> 4)) % 2 === 0
      rgb[offset] = checker ? 0x4f : 0x10
      rgb[offset + 1] = checker ? 0x9c : 0x14
      rgb[offset + 2] = checker ? 0xff : 0x1c
    }
  }
  fs.writeFileSync(testImagePath, encodePng(width, height, rgb))
} catch {
  /* 写不了也不影响其它测试 */
}

const token = randomBytes(32).toString('hex')
const server = net.createServer((socket) => {
  socket.setNoDelay(true)
  let buffer = ''
  socket.on('data', (chunk) => {
    buffer += chunk.toString('utf8')
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      if (line.trim() === '') continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      console.log('host <-', message)
      if (message.type === 'hello') {
        socket.write(`${JSON.stringify({ type: 'ready' })}\n`)
      }
      if (message.type === 'ask') {
        void reply(socket, message)
      }
    }
  })
  socket.on('error', () => {})
})

server.listen(0, '127.0.0.1', () => {
  const port = server.address().port
  console.log(`fake host listening on 127.0.0.1:${port}`)
  const child = spawn(process.execPath, [companionEntry], {
    env: {
      ...process.env,
      DSH_QA_SOCKET: `127.0.0.1:${port}`,
      DSH_QA_TOKEN: token,
      DSH_QA_HOST_ENTRY: process.env.DSH_QA_HOST_ENTRY ?? '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  child.stdout.on('data', (chunk) => process.stdout.write(`companion | ${chunk}`))
  child.stderr.on('data', (chunk) => process.stderr.write(`companion ! ${chunk}`))
  child.on('exit', (code) => {
    console.log('companion exited', code)
    process.exit(code ?? 0)
  })
  // 到点自己退：测试脚本不负责杀进程，避免误伤宿主。
  const lifetime = Number(process.env.DSH_QA_LIFETIME_MS ?? 0)
  if (lifetime > 0) {
    setTimeout(() => {
      console.log('lifetime reached, shutting down')
      try {
        child.kill()
      } catch {
        /* ignore */
      }
      setTimeout(() => process.exit(0), 300)
    }, lifetime)
  }
  if (fake) {
    setTimeout(() => {
      console.log('fake: asking')
    }, 3000)
  }
})

async function reply(socket, message) {
  const requestId = message.requestId
  socket.write(`${JSON.stringify({ type: 'answer-start', requestId, sessionId: 'session-fake' })}\n`)
  const question = typeof message.question === 'string' ? message.question.trim() : ''
  const answer = [
    question === '' ? '## 这是测试回答\n' : `## 这是测试回答（针对追问：${question}）\n`,
    '\n',
    `![示例图片](${testImagePath})\n`,
    '\n',
    '**角动量守恒**是指一个封闭系统总角动量保持不变。\n',
    '\n',
    '- 适用条件：有外力矩为零\n',
    '- 常见公式：`L = I · ω`\n',
    '\n',
    '```sql\n',
    'SELECT name, salary, salary * 12 AS annual\n',
    'FROM employees\n',
    'ORDER BY annual DESC;\n',
    '```\n',
    '\n',
    '| 列 | 含义 | 例子 |\n',
    '|---|---|---|\n',
    '| name | 姓名 | 张三 |\n',
    '| salary | 月薪 | 9500 |\n',
    '| annual | 年薪 | 114000 |\n',
    '\n',
    '> 读法：先按 dept 升序把行分成三堆；每堆内部再按 salary 降序。\n',
    '\n',
    '1. 第一步：求系统总角动量\n',
    '2. 第二步：比较初末状态\n',
  ].join('')
  for (const piece of answer.match(/.{1,12}/gs) ?? []) {
    socket.write(`${JSON.stringify({ type: 'delta', requestId, text: piece })}\n`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  socket.write(`${JSON.stringify({ type: 'done', requestId, sessionId: 'session-fake' })}\n`)
}
