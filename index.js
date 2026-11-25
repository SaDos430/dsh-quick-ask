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
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const PLUGIN_ID = 'dsh-quick-ask'
const COMPANION_ENTRY = fileURLToPath(new URL('./companion/main.mjs', import.meta.url))

/** 伴生进程连上来后，第一条消息必须是 hello。 */
const HELLO_TIMEOUT_MS = 10_000

/** 宿主侧的诊断日志（ctx.logger 的输出在桌面端不好翻）。 */
const HOST_LOG = path.join(os.tmpdir(), 'dsh-quick-ask-host.log')

function appendHostLog(line) {
  try {
    try {
      if (fs.statSync(HOST_LOG).size > 256 * 1024) fs.renameSync(HOST_LOG, `${HOST_LOG}.1`)
    } catch {
      /* 文件还不存在 */
    }
    fs.appendFileSync(HOST_LOG, `${new Date().toISOString()} ${line}\n`)
  } catch {
    /* 日志失败不影响功能 */
  }
}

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
      const line = `[${PLUGIN_ID}] ${message}${rest.length > 0 ? ' ' + rest.map(String).join(' ') : ''}`
      appendHostLog(line)
      const logger = ctx.logger
      if (logger && typeof logger.info === 'function') logger.info(line)
      else console.log(line)
    }
    const warn = (message, ...rest) => {
      const line = `[${PLUGIN_ID}] ${message}${rest.length > 0 ? ' ' + rest.map(String).join(' ') : ''}`
      appendHostLog(`WARN ${line}`)
      const logger = ctx.logger
      if (logger && typeof logger.warn === 'function') logger.warn(line, ...rest)
      else console.warn(line)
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
            clearTimeout(helloTimer)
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
      // 面板还开着就卸载（关插件 / 重启 DSH）时一并清掉会话文件，
      // 否则"查询完立刻删掉"就漏了这一种情况。标记了「保留」的不删。
      for (const [sessionId, entry] of sessions) {
        try {
          void entry.handle.dispose()
        } catch {
          /* ignore */
        }
        if (entry.keep === true) continue
        const dir = findSessionDir(sessionId)
        if (dir !== undefined) {
          try {
            fs.rmSync(dir, { recursive: true, force: true })
          } catch {
            /* ignore */
          }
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
      if (message?.type === 'release') {
        const sessionId = typeof message.sessionId === 'string' ? message.sessionId : ''
        if (typeof message.keep === 'boolean') {
          const entry = sessions.get(sessionId)
          if (entry !== undefined) entry.keep = message.keep
        }
        await releaseSession(sessionId)
        return
      }
      if (message?.type === 'keep') {
        const entry = sessions.get(typeof message.sessionId === 'string' ? message.sessionId : '')
        if (entry !== undefined) entry.keep = message.keep === true
        log(`keep flag for ${message.sessionId} = ${message.keep === true}`)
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
     * 释放并删除一条划词会话。
     *
     * DSH 的会话持久化服务**没有**删除接口（只有 create/open/flush/stat/list），
     * 所以分两步：
     *  1. `handle.dispose()` 把 agent 从内存注册表摘掉；
     *  2. 直接在磁盘上删掉 `$DSH_HOME/sessions/<工作区>/<sessionId>/` 目录。
     * 未分组列表是按磁盘上的会话文件列出来的，删掉目录它就不再出现。
     */
    async function releaseSession(sessionId) {
      if (sessionId === '') return
      const entry = sessions.get(sessionId)
      sessions.delete(sessionId)
      const keep = entry?.keep === true
      if (keep) {
        // 保留的会话**不能** dispose：一旦从活动注册表摘掉，
        // 未分组列表就再也列不出它（列表走的是活动会话）。留在内存里，
        // 它就和你自己新建的会话一样挂在侧栏，随时可以点开继续。
        log(`session ${sessionId} kept: left alive and on disk`)
        return
      }
      if (entry !== undefined) {
        try {
          await entry.handle.dispose()
          log(`session ${sessionId} disposed`)
        } catch (error) {
          warn(`dispose failed for ${sessionId}`, error)
        }
      }
      const dir = findSessionDir(sessionId)
      if (dir === undefined) {
        log(`session ${sessionId} has no directory on disk (nothing persisted)`)
        return
      }
      try {
        fs.rmSync(dir, { recursive: true, force: true })
        log(`session ${sessionId} deleted from disk: ${dir}`)
      } catch (error) {
        warn(`could not delete ${dir}`, error)
      }
    }

    /** 在会话根目录下找到某条会话所在的目录。 */
    function findSessionDir(sessionId) {
      const root = path.join(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'), 'sessions')
      try {
        for (const workspace of fs.readdirSync(root)) {
          const candidate = path.join(root, workspace, sessionId)
          if (fs.existsSync(candidate)) return candidate
        }
      } catch (error) {
        warn('could not scan the sessions directory', error)
      }
      return undefined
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
      /** 本轮出现过的帧类型，用来打一次性的诊断日志。 */
      const seenChunkKinds = new Set()
      /** 本轮出现过的 attempt 结束方式（committed / abandoned）。 */
      const seenOutcomes = new Set()
      /** 是否收到过 start 帧（收到就说明这一轮真的开跑了）。 */
      let sawStart = false
      /** 本轮已经推给伴生进程的字符数；用来判断要不要走兜底。 */
      let streamedLength = 0
      /** 本轮开始时的会话序号，兜底读持久消息时用。 */
      let startSeq = 0
      /** 本轮开始时的消息条数，用来只认本轮新增的 assistant 消息。 */
      let startMessageIndex = 0
      try {
        startSeq = Number(agent.session?.seq ?? 0)
      } catch {
        startSeq = 0
      }
      try {
        startMessageIndex = agent.session?.deriveMessages?.().length ?? 0
      } catch {
        startMessageIndex = 0
      }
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
        if (frame.type === 'start') {
          sawStart = true
          log(`stream start: turn=${frame.turn} step=${frame.step}`)
          return
        }
        if (frame.type === 'chunk') {
          const chunk = frame.chunk
          const kind = `${chunk?.type ?? 'unknown'}`
          // 每轮每种帧类型只记一次：形状不对时能一眼看出是哪一种。
          if (!seenChunkKinds.has(kind)) {
            seenChunkKinds.add(kind)
            log(`stream chunk: ${kind}`)
          }
          // text-delta 是正文；别的类型只要带字符串 text 也一并转发，
          // 免得换了模型/换了承载方就一个字都收不到。
          const isReasoning = kind === 'reasoning-delta'
          if (!isReasoning && typeof chunk?.text === 'string' && chunk.text !== '') {
            streamedLength += chunk.text.length
            send(socket, { type: 'delta', requestId, text: chunk.text })
          }
          return
        }
        if (frame.type === 'end') {
          // 这里的 end 是**一次模型请求尝试**结束，不是一轮结束：
          // 一轮里模型可以先调工具（assistant/attempt）再给正文（assistant/message），
          // 之前在这里收工，后面的正文全丢了。整轮的结束信号见下面的 whenIdle。
          const outcome = frame.outcome
          if (!seenOutcomes.has(outcome?.kind)) {
            seenOutcomes.add(outcome?.kind)
            log(`stream attempt end: outcome=${outcome?.kind} event=${outcome?.eventType ?? '-'}`)
          }
          return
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

      // 等整轮真正结束：agent 回到 idle。
      void finishWhenIdle()

      /**
       * 等待 agent 回到空闲，然后收尾。
       *
       * 为什么要等「空闲」而不是某个 end 帧：一轮里可能有多个 attempt
       * （工具调用 → 再回答），只有整个 agent 静下来，这一轮才真的结束。
       */
      async function finishWhenIdle() {
        try {
          // 先确认这一轮真的开跑了：followup 之后驱动是异步启动的，
          // 直接调 whenIdle() 可能在轮子还没起来时就返回。
          const started = Date.now() + 8000
          while (Date.now() < started) {
            if (sawStart || agent.status === 'running') break
            await delay(25)
          }
          await agent.whenIdle()
        } catch (error) {
          warn('whenIdle failed', error)
        }
        if (settled) return
        // 兜底：整轮没有流式正文时，从会话日志里把本轮的 assistant 消息取出来。
        if (streamedLength === 0) {
          const text = lastAssistantText(agent, startSeq, startMessageIndex)
          if (text !== '') {
            log(`no streamed text; recovered ${text.length} chars from the session log`)
            send(socket, { type: 'delta', requestId, text })
            streamedLength = text.length
          } else {
            log('no streamed text and nothing committed to the session log')
          }
        }
        send(socket, { type: 'done', requestId, sessionId })
        dispose()
      }
    }
  })
}

/** 等一小会儿（毫秒）。 */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 从会话里取本轮最后一条 assistant 消息的正文。
 *
 * 兜底用：有的模型（尤其是带推理的）只把正文提交进会话日志，
 * 不产生 text-delta 增量，流式通道就拿不到文字。
 *
 * 注意消息正文的形状：事件里是 `data.content`（不是 `data.message.content`），
 * 之前读错字段，兜底一直失效，面板显示空白。
 */
function lastAssistantText(agent, fromSeq, fromMessageIndex) {
  const session = agent?.session
  if (!session) return ''

  // 首选：deriveMessages() 直接给出消息列表。
  try {
    const messages = session.deriveMessages()
    for (let i = messages.length - 1; i >= 0; i--) {
      // 只认本轮新增的消息，避免把上一轮的回答当成这一轮的。
      if (fromMessageIndex !== undefined && i < fromMessageIndex) break
      const message = messages[i]
      if (message?.role !== 'assistant') continue
      const text = (message.content ?? [])
        .filter((block) => block?.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('')
      if (text !== '') return text
    }
  } catch (error) {
    /* deriveMessages 不可用就退回按事件扫 */
  }

  // 回退：按事件序号扫 assistant/message。
  try {
    const end = Number(session.seq ?? 0)
    for (let seq = end - 1; seq >= fromSeq; seq -= 1) {
      let event
      try {
        event = session.eventAt(seq)
      } catch {
        continue
      }
      if (event?.type !== 'assistant/message') continue
      const content = event.data?.content ?? event.data?.message?.content
      if (!Array.isArray(content)) continue
      const text = content
        .filter((block) => block?.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('')
      if (text !== '') return text
    }
    return ''
  } catch {
    return ''
  }
}

/** 拼这一轮的提示词：选区是主体，问题是可选的补充要求。 */function buildPrompt(selection, question) {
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
