/**
 * dsh-quick-ask — 在任意应用里划词，一键发给 DSH agent，在小窗口里读回答。
 *
 * Host 侧只做三件事：
 *  1. 起一个只监听 127.0.0.1 的 TCP 服务，伴生进程（companion）连上来；
 *  2. 收到划词文本后建一条全新会话，把文本作为用户消息交给 agent；
 *  3. 把 agent 的流式输出原样推回伴生进程，由它渲染到原生小窗。
 *
 * 设计约束：插件**不 import 任何 `@deepseek-ai/*` 包**。插件以本地目录装进
 * profile 时，Node 按真实路径解析 import，官方包只在 DSH 安装目录里可达，
 * 直接 import 会 ERR_MODULE_NOT_FOUND（实测会让整个 dsh 起不来）。
 * 所以 user message、agent 创建、模型选择全部手写。
 */

import { createServer } from 'node:net'
import { randomBytes, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const PLUGIN_ID = 'dsh-quick-ask'
const COMPANION_ENTRY = fileURLToPath(new URL('./companion/main.mjs', import.meta.url))

/** 伴生进程连上来后，第一条消息必须是 hello。 */
const HELLO_TIMEOUT_MS = 10_000

export const inject = ['agents']

export function apply(ctx, config = {}) {
  ctx.effect(async function* quickAskHost() {
    const token = randomBytes(32).toString('hex')
    /** @type {Set<import('node:net').Socket>} */
    const clients = new Set()
    /** @type {Map<string, { socket: any, dispose: () => void }>} */
    const turns = new Map()
    /** @type {Map<string, { handle: any, agent: any }>} */
    const sessions = new Map()

    const log = (message, ...rest) => {
      const logger = ctx.logger
      if (logger && typeof logger.info === 'function') logger.info(`[${PLUGIN_ID}] ${message}`, ...rest)
      else console.log(`[${PLUGIN_ID}] ${message}`, ...rest)
    }
    const warn = (message, ...rest) => {
      const logger = ctx.logger
      if (logger && typeof logger.warn === 'function') logger.warn(`[${PLUGIN_ID}] ${message}`, ...rest)
      else console.warn(`[${PLUGIN_ID}] ${message}`, ...rest)
    }

    const send = (socket, payload) => {
      if (!socket || socket.destroyed) return
      try {
        socket.write(`${JSON.stringify(payload)}\n`)
      } catch (error) {
        warn('write failed', error)
      }
    }

    const server = createServer((socket) => {
      socket.setNoDelay(true)
      let buffer = ''
      let greeted = false

      const onData = (chunk) => {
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
            warn('companion sent malformed JSON')
            continue
          }
          if (!greeted) {
            greeted = true
            if (message?.type !== 'hello' || message.token !== token) {
              warn('companion handshake rejected')
              socket.destroy()
              return
            }
            clients.add(socket)
            send(socket, { type: 'ready' })
            log('companion connected')
            continue
          }
          void handleMessage(message, socket)
        }
      }

      socket.on('data', onData)
      socket.on('error', () => {})
      socket.on('close', () => {
        clients.delete(socket)
        for (const [requestId, turn] of turns) {
          if (turn.socket === socket) {
            turn.dispose()
            turns.delete(requestId)
          }
        }
      })
    })

    server.on('error', (error) => {
      warn('socket server error', error)
    })

    const port = await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve(server.address().port))
    })

    const child = spawn(process.execPath, [COMPANION_ENTRY], {
      env: {
        ...process.env,
        // 伴生进程要能读 DSH 安装目录（asar）里的 koffi，而 koffi 的原生模块是按
        // Electron 的 ABI 编译的：所以伴生进程必须跑在同一个 Electron 运行时上。
        ELECTRON_RUN_AS_NODE: '1',
        DSH_QA_SOCKET: `127.0.0.1:${port}`,
        DSH_QA_TOKEN: token,
        // 伴生进程需要 koffi（native FFI）。它不在插件依赖里，而是从 DSH 安装目录借。
        DSH_QA_HOST_ENTRY: process.argv[1] ?? '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })

    child.stdout?.on('data', (chunk) => {
      const text = chunk.toString('utf8').trimEnd()
      if (text !== '') log(`companion: ${text}`)
    })
    child.stderr?.on('data', (chunk) => {
      const text = chunk.toString('utf8').trimEnd()
      if (text !== '') warn(`companion stderr: ${text}`)
    })
    child.on('exit', (code, signal) => {
      warn(`companion exited (code=${code} signal=${signal})`)
    })

    const helloTimer = setTimeout(() => {
      warn('companion did not handshake in time')
    }, HELLO_TIMEOUT_MS)
    helloTimer.unref?.()

    yield () => {
      clearTimeout(helloTimer)
      for (const turn of turns.values()) turn.dispose()
      turns.clear()
      for (const entry of sessions.values()) {
        try {
          void entry.handle.dispose()
        } catch {
          /* ignore */
        }
      }
      sessions.clear()
      for (const socket of clients) socket.destroy()
      clients.clear()
      try {
        child.kill()
      } catch {
        /* already gone */
      }
      try {
        server.close()
      } catch {
        /* already closed */
      }
    }

    /** 处理伴生进程发来的消息。 */
    async function handleMessage(message, socket) {
      if (message?.type === 'log') {
        log(`companion: ${message.message ?? ''}`)
        return
      }
      if (message?.type !== 'ask') return
      const text = typeof message.text === 'string' ? message.text : ''
      if (text.trim() === '') return
      const requestId = typeof message.requestId === 'string' ? message.requestId : randomUUID()
      const question = typeof message.question === 'string' ? message.question : ''
      const reuseSessionId = typeof message.sessionId === 'string' ? message.sessionId : ''
      try {
        await runTurn(requestId, text, question, reuseSessionId, socket)
      } catch (error) {
        warn('turn failed', error)
        send(socket, {
          type: 'error',
          requestId,
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }

    /**
     * 跑一轮：追问复用原会话，新的划词开一条新会话。
     */
    async function runTurn(requestId, text, question, reuseSessionId, socket) {
      let entry = reuseSessionId === '' ? undefined : sessions.get(reuseSessionId)
      let sessionId

      if (entry === undefined) {
        sessionId = `session-${randomUUID()}`
        const agentOptions = defaultAgentOptions(ctx)
        const cwd = process.cwd()
        const handle = await ctx.agents.create({
          sessionId,
          meta: { cwd },
          ...agentOptions === undefined ? {} : { agentOptions },
        })
        entry = { handle, agent: handle.agent }
        sessions.set(sessionId, entry)
        await ensureUngrouped(ctx, sessionId)
      } else {
        sessionId = reuseSessionId
      }

      const agent = entry.agent
      send(socket, { type: 'answer-start', requestId, sessionId })

      let settled = false
      let offStream = () => {}
      let offError = () => {}
      const dispose = () => {
        if (settled) return
        settled = true
        try {
          offStream()
          offError()
        } catch {
          /* already disposed */
        }
        turns.delete(requestId)
      }

      offStream = agent.ctx.on('agent/assistant-stream', (payload) => {
        const frame = payload?.frame
        if (!frame) return
        if (frame.type === 'chunk') {
          const chunk = frame.chunk
          if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
            send(socket, { type: 'delta', requestId, text: chunk.text })
          }
          return
        }
        if (frame.type === 'end') {
          if (frame.outcome?.kind === 'committed') {
            send(socket, { type: 'done', requestId, sessionId })
          } else {
            send(socket, { type: 'error', requestId, message: '回答未完成' })
          }
          dispose()
        }
      })

      offError = agent.ctx.on('agent/error', (payload) => {
        const message = payload?.error?.message ?? payload?.message
        send(socket, {
          type: 'error',
          requestId,
          message: typeof message === 'string' && message !== '' ? message : 'agent 执行失败',
        })
        dispose()
      })

      turns.set(requestId, { socket, dispose })

      agent.followup(createUserMessage(buildPrompt(text, question)))
    }
  })
}

/** 拼这一轮的提示词：选区是主体，问题是可选的补充要求。 */
function buildPrompt(selection, question) {
  const ask = question.trim()
  const head = ask === ''
    ? '用户刚刚选中了下面这段文字。请解释它的含义：如果是一个术语、缩写、公式或代码，请说明它是什么、在什么场景下用、以及容易混淆的地方。'
    : `用户刚刚选中了下面这段文字，并提出了这个问题。请结合选区内容回答。\n\n问题：${ask}`
  return `${head}\n\n<selection>\n${selection}\n</selection>`
}

/**
 * 造一条与官方 `createUserMessage` 等价的 user 消息。
 *
 * 刻意不 import 官方包（见文件头注释）。`source.rpcId` 必须给：官方 session
 * 装配用它做去重，缺了会话在 DSH 对话视图里会报 "received more than one start Match"。
 */
function createUserMessage(prompt) {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text: prompt })]),
    source: Object.freeze({ kind: 'user', rpcId: randomUUID() }),
  })
}

/** 部署默认模型 route（agentDefaultModel 服务缺席时返回 undefined）。 */
function defaultAgentOptions(ctx) {
  try {
    const selection = ctx.get?.('agentDefaultModel')?.currentSelection?.()
    if (typeof selection?.provider === 'string' && typeof selection.model === 'string') {
      return {
        provider: selection.provider,
        model: selection.model,
        ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort },
      }
    }
  } catch {
    /* fall through */
  }
  return undefined
}

/**
 * 把会话从任何项目分组里摘出来，落到侧栏的「未分组」。
 *
 * 侧栏的分组规则是：归档集合里的会话不显示；剩下的按「是否被某个 workspace 记账」
 * 分组。划词问答是一次性对话，不该混进用户的工程分组。
 */
async function ensureUngrouped(ctx, sessionId) {
  try {
    const registry = ctx.get?.('workspaceRegistry')
    if (!registry) return 'unknown'
    const workspaces = typeof registry.list === 'function' ? registry.list() ?? [] : []
    for (const workspace of workspaces) {
      const ids = workspace?.sessionIds
      if (!Array.isArray(ids) || !ids.includes(sessionId)) continue
      if (typeof workspace?.detachSession !== 'function') return 'unknown'
      await workspace.detachSession(sessionId)
      return 'detached'
    }
    return 'ungrouped'
  } catch (error) {
    ctx.logger?.warn?.(`[${PLUGIN_ID}] keeping ${sessionId} ungrouped failed`, error)
    return 'unknown'
  }
}
