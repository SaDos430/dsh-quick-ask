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

/**
 * 插件版本号。
 *
 * 从 package.json 读，而不是写死一份常量——写死的话迟早会忘了同步，
 * 插件页和日志里显示的版本就会跟实际代码对不上（曾经就在 0.1.0 停了很久）。
 */
const PLUGIN_VERSION = readVersion()

function readVersion() {
  try {
    const pkgPath = fileURLToPath(new URL('./package.json', import.meta.url))
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
    return typeof pkg.version === 'string' && pkg.version !== '' ? pkg.version : 'unknown'
  } catch {
    return 'unknown'
  }
}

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
      const line = `[${PLUGIN_ID}@${PLUGIN_VERSION}] ${message}${rest.length > 0 ? ' ' + rest.map(String).join(' ') : ''}`
      appendHostLog(line)
      const logger = ctx.logger
      if (logger && typeof logger.info === 'function') logger.info(line)
      else console.log(line)
    }
    const warn = (message, ...rest) => {
      const line = `[${PLUGIN_ID}@${PLUGIN_VERSION}] ${message}${rest.length > 0 ? ' ' + rest.map(String).join(' ') : ''}`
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
        // 版本号也传给伴生进程：它的日志行也能标出跑的是哪一版。
        DSH_QA_VERSION: PLUGIN_VERSION,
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

    /**
     * 维护通道：压缩会话、在工作区里开新会话。
     *
     * 这类操作必须由宿主来做（插件代码跑在宿主进程里才有这些服务），
     * 所以伴生进程通过文件触发器把指令送过来。
     *
     * 这是一个**开发钩子**，不是正式功能：伴生进程那边只有显式设了
     * `DSH_QA_ADMIN=1` 才会发这类指令过来。宿主这一层再挡一道，
     * 免得哪天伴生进程的开关被绕过。
     */
    async function handleAdmin(message) {
      // 用 trim 再比：cmd 的 `set X=1 && ...` 会把空格留在值里（变成 "1 "）。
      if (String(process.env.DSH_QA_ADMIN ?? '').trim() !== '1') {
        warn('admin channel is disabled (set DSH_QA_ADMIN=1 to enable)')
        return
      }
      const action = typeof message.action === 'string' ? message.action : ''
      try {
        if (action === 'compact') {
          const sessionId = typeof message.sessionId === 'string' ? message.sessionId : ''
          await compactSession(sessionId, message.now === true)
          return
        }
        if (action === 'handoff') {
          const cwd = typeof message.cwd === 'string' ? message.cwd : ''
          const prompt = typeof message.prompt === 'string' ? message.prompt : ''
          const sessionId = await createHandoffSession(cwd, prompt)
          log(`handoff session created: ${sessionId}`)
          return
        }
        log(`unknown admin action: ${action}`)
      } catch (error) {
        warn(`admin ${action} failed`, error)
      }
    }

    /**
     * 压缩一条会话的历史。
     *
     * 压缩要求目标 agent **空闲**：正在跑的那一轮会被拒绝（'busy'）。
     * 所以如果目标正在忙，就等它回到空闲再压缩——监听 agent/status 的
     * 空闲转换，而不是直接调用。
     */
    async function compactSession(sessionId, now = false) {
      const agent = ctx.agents?.get?.(sessionId)
      if (agent === undefined) {
        log(`no live agent for ${sessionId}`)
        return
      }
      const run = async () => {
        try {
          const outcome = await runCompact(agent)
          log(`compaction of ${sessionId}: ${outcome}`)
        } catch (error) {
          warn(`compaction of ${sessionId} failed`, error)
        }
      }
      if (agent.status !== 'running' || now === true) {
        await run()
        return
      }
      // 目标还在忙：等它空闲下来再压。
      log(`agent ${sessionId} is busy; compacting once it goes idle`)
      const off = agent.ctx.on('agent/status', (payload) => {
        if (payload?.status !== 'idle') return
        off()
        void run()
      })
    }

    /**
     * 真正去压一条会话。
     *
     * compaction 服务住在 **agent preset 的隔离作用域**里：
     * dsh-web-app 把宿主层的 compaction-basic 关掉了（cordis.patch.yml 里
     * `- id: compaction-basic / disabled: true`），真正在跑的是 preset 里
     * 那个 cordis:group（isolate: { compaction: true }）。
     * 隔离作用域里的服务对**兄弟作用域**不可见——插件挂在宿主层，
     * `ctx.get('compaction')` 和 `agent.ctx.get('compaction')` 都是 undefined。
     *
     * 能摸到它的唯一入口是**命令注册表**：preset 里的 command-compact 注册了
     * `/compact`，它的 handler 闭包捕获的是那个隔离作用域的 ctx，
     * 于是 `ctx.compaction.compactNow(...)` 在那里能解析成功。
     * 所以这里走 `commands.execute(agent, '/compact', ...)`。
     */
    async function runCompact(agent) {
      const commands = ctx.get?.('commands')
      if (commands === undefined || typeof commands.execute !== 'function') {
        return 'no commands service'
      }
      let names = ''
      try {
        const list = commands.list?.(agent)
        if (Array.isArray(list)) names = list.map((item) => item?.name).filter(Boolean).join(',')
      } catch {
        /* list 只是诊断用 */
      }
      const signal = new AbortController().signal
      try {
        const execution = await commands.execute(agent, '/compact', [], signal)
        if (execution !== undefined) {
          const result = execution.result
          return `${result?.kind ?? 'unknown'}: ${result?.text ?? ''} [commands: ${names}]`
        }
      } catch (error) {
        warn('executing /compact threw', error)
        return `execute failed: ${error instanceof Error ? error.message : String(error)}`
      }
      // 命令没注册到（可能注册在 agent 看不见的作用域里），退回到直接找定义。
      const definition = commands.find?.(agent, 'compact')
      if (definition === undefined || typeof definition.handler !== 'function') {
        return `/compact is not registered [commands: ${names}]`
      }
      const result = await definition.handler({
        commandId: randomUUID(),
        agent,
        rawInput: '',
        attachments: [],
        signal,
      })
      return `${result?.kind ?? 'unknown'}: ${result?.text ?? ''}`
    }

    /**
     * 在指定目录（= 工作区路径）里开一条新会话，并让它先回答一段交接说明。
     *
     * 和划词会话不同：这条**要**留在工作区里，所以不调用 ensureUngrouped。
     */
    async function createHandoffSession(cwd, prompt) {
      if (cwd === '') throw new Error('handoff needs a cwd')
      const sessionId = `session-${randomUUID()}`
      const agentOptions = defaultAgentOptions(ctx)
      const handle = await ctx.agents.create({
        sessionId,
        meta: { cwd },
        ...agentOptions === undefined ? {} : { agentOptions },
      })
      sessions.set(sessionId, { handle, agent: handle.agent, keep: true, followups: 0 })
      // 挂到 cwd 对应的工作区：不然它和划词会话一样落在「未分组」。
      const where = await attachToWorkspace(cwd, sessionId)
      log(`handoff session ${sessionId}: ${where}`)
      if (prompt !== '') {
        handle.agent.followup(createUserMessage(prompt))
      }
      return sessionId
    }

    /**
     * 把一条会话挂到它 cwd 对应的工作区下面。
     *
     * 直接 ctx.agents.create 出来的会话没人记账，就落在「未分组」。
     * 工作区是按路径记的（registry.resolveByPath），所以按 cwd 反查再
     * attachSession 就行——和 dsh-api-session-controller 建会话的流程一致。
     */
    async function attachToWorkspace(cwd, sessionId) {
      try {
        const registry = ctx.get?.('workspaceRegistry')
        if (registry === undefined) return 'no workspace registry'
        const workspace =
          typeof registry.resolveByPath === 'function'
            ? await registry.resolveByPath(cwd)
            : undefined
        if (workspace === undefined) return `no workspace for ${cwd}`
        if (typeof workspace.attachSession !== 'function') return 'workspace cannot attach sessions'
        await workspace.attachSession(sessionId)
        return `attached to workspace ${workspace.title ?? workspace.id}`
      } catch (error) {
        warn(`could not attach ${sessionId} to a workspace`, error)
        return 'attach failed'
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
      if (message?.type === 'admin') {
        await handleAdmin(message)
        return
      }
      if (message?.type !== 'ask') return
      const text = typeof message.text === 'string' ? message.text : ''
      // 截图走同一条 'ask' 通道，只是多带一张图（base64 PNG）。
      const image = normalizeImage(message.image)
      if (message.image !== undefined && message.image !== null && image === null) {
        warn('截图数据不合法（media type 或 base64），已丢弃')
      }
      if (text.trim() === '' && image === null) return
      const requestId = typeof message.requestId === 'string' ? message.requestId : randomUUID()
      const question = typeof message.question === 'string' ? message.question : ''
      const reuseSessionId = typeof message.sessionId === 'string' ? message.sessionId : ''
      const fromSelection = message.fromSelection === true
      try {
        await runTurn(requestId, text, question, reuseSessionId, socket, fromSelection, image)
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
     *
     * `image` 非空时这一轮带一张截图（走 DSH 的附件服务入档，见 buildUserMessage）。
     */
    async function runTurn(requestId, text, question, reuseSessionId, socket, fromSelection = false, image = null) {
      let entry = reuseSessionId === '' ? undefined : sessions.get(reuseSessionId)
      let sessionId
      /** 这是本次会话的第几次提问（1 = 首问，2+ = 追问）。 */
      let followupIndex = 0

      if (entry === undefined) {
        sessionId = `session-${randomUUID()}`
        const agentOptions = defaultAgentOptions(ctx)
        const cwd = process.cwd()
        const handle = await ctx.agents.create({
          sessionId,
          meta: { cwd },
          ...agentOptions === undefined ? {} : { agentOptions },
        })
        entry = { handle, agent: handle.agent, followups: 0 }
        sessions.set(sessionId, entry)
        await ensureUngrouped(ctx, sessionId)
      } else {
        sessionId = reuseSessionId
        // 追问：把计数加一，用来在对话历史里标「追问 2」「追问 3」。
        entry.followups = (entry.followups ?? 0) + 1
        followupIndex = entry.followups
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

      const prompt = buildPrompt(text, question, followupIndex > 0, followupIndex, fromSelection, image)
      agent.followup(await buildUserMessage(ctx, agent, prompt, image))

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

/**
 * 拼这一轮的提示词：选区是主体，问题是可选的补充要求。
 *
 * `followup` 为 true 表示这是**追问**（同一会话里的第二问、第三问）。
 * 追问的提示词带一个显眼的 `<followup>` 标记和「追问 N」标题，
 * 这样在 DSH 的对话历史里能一眼分清：
 *   - 第一次划词的提问
 *   - 之后的每一条追问
 *   - 以及它们各自的回答
 */
function buildPrompt(selection, question, followup = false, followupIndex = 0, fromSelection = false, image = null) {
  const ask = question.trim()
  // 截图轮：选区文字只是补充说明，主要内容是那张图。
  if (image !== null) {
    const size = image.width > 0 && image.height > 0 ? `（${image.width}×${image.height} 像素）` : ''
    const head =
      ask === ''
        ? `用户截取了一张屏幕图片${size}。请说明这张图里是什么、有哪些值得注意的内容。`
        : `用户截取了一张屏幕图片${size}，并提出了这个问题。请结合图片回答。\n\n问题：${ask}`
    const body = selection.trim() === '' ? '' : `\n\n<selection>\n${selection}\n</selection>`
    return `## 提问\n\n${head}${body}`
  }
  if (followup) {
    const label = followupIndex > 1 ? `追问 ${followupIndex}` : '追问'
    if (fromSelection) {
      // 工具条上的「追问」：用户又划了一段文字接在上一轮对话后面，
      // 没有额外打字，所以措辞要说清「这是新划的一段」，不能写成「同一段选区」。
      const head = `用户又划出了下面这段文字，请在之前对话的基础上继续解答${
        followupIndex > 1 ? `（这是第 ${followupIndex} 次追问）` : ''
      }。如果这段文字与之前的选区有关，请说明它们的关系。`
      return `## ${label}\n\n${head}\n\n<selection>\n${selection}\n</selection>`
    }
    const head =
      ask === ''
        ? `用户在同一段选区上继续${followupIndex > 1 ? `发出了第 ${followupIndex} 次` : ''}追问，没有附加问题。请在上一轮回答的基础上继续补充说明。`
        : `用户在同一段选区上继续${followupIndex > 1 ? `发出了第 ${followupIndex} 次` : ''}追问。请结合选区内容与之前的对话回答。\n\n追问：${ask}`
    return `## ${label}\n\n${head}\n\n<selection>\n${selection}\n</selection>`
  }
  const head =
    ask === ''
      ? '用户刚刚选中了下面这段文字。请解释它的含义：如果是一个术语、缩写、公式或代码，请说明它是什么、在什么场景下用、以及容易混淆的地方。'
      : `用户刚刚选中了下面这段文字，并提出了这个问题。请结合选区内容回答。\n\n问题：${ask}`
  return `## 提问\n\n${head}\n\n<selection>\n${selection}\n</selection>`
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

/**
 * 校验伴生进程送来的截图数据，顺手把明显不合法的东西挡掉。
 *
 * media type 只认 DSH 附件服务支持的那几种（png / jpeg / webp / gif），
 * base64 必须是**规范**形式——附件服务会拿
 * `Buffer.from(data,'base64').toString('base64')` 回比，多一个换行都不行。
 */
function normalizeImage(raw) {
  if (raw === null || typeof raw !== 'object') return null
  const mediaType = typeof raw.mediaType === 'string' ? raw.mediaType : ''
  if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mediaType)) return null
  const data = typeof raw.data === 'string' ? raw.data : ''
  if (data === '') return null
  if (Buffer.from(data, 'base64').toString('base64') !== data) return null
  const width = Number.isFinite(Number(raw.width)) ? Number(raw.width) : 0
  const height = Number.isFinite(Number(raw.height)) ? Number(raw.height) : 0
  return { mediaType, data, width, height }
}

/**
 * 造这一轮要发给 agent 的 user 消息。
 *
 * 没有图片时就是一条纯文本消息。带图片时**不能**把 base64 直接塞进消息里：
 * DSH 的图片走「附件服务」——先把图片入档，换成它认可的 attachment 引用，
 * 模型那头才拿得到。官方会话控制器也是这么做的
 * （`ctx.attachments.admitPromptContent()` + `createUserMessage({content})`）。
 */
async function buildUserMessage(ctx, agent, prompt, image) {
  if (image === null) return createUserMessage(prompt)
  const attachments = ctx.get?.('attachments')
  if (attachments === undefined || typeof attachments.admitPromptContent !== 'function') {
    throw new Error('这个 DSH 没有挂上附件服务，图片送不进去')
  }
  // 部署层面允许的 media type：附件服务自己也会拦，但这里先拦能给出人话。
  const allowed = attachments.imageLimits?.mediaTypes
  if (Array.isArray(allowed) && !allowed.includes(image.mediaType)) {
    throw new Error(`这个 DSH 不接受 ${image.mediaType} 的图片`)
  }
  await assertModelAcceptsImages(ctx, agent)
  const content = await attachments.admitPromptContent([
    { type: 'text', text: prompt },
    { type: 'image', mediaType: image.mediaType, data: image.data, name: 'screenshot.png' },
  ])
  return createUserMessageParts(content)
}

/** 造一条内容是「文字 + 图片引用」的消息（形状与官方 createUserMessage 一致）。 */
function createUserMessageParts(content) {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze(content.map((part) => Object.freeze(part))),
    source: Object.freeze({ kind: 'user', rpcId: randomUUID() }),
  })
}

/**
 * 模型不支持图片输入时提前拦下来，给用户一句人话，
 * 而不是让模型那头报一个看不懂的错。
 *
 * 官方会话控制器也是这么判的（`llm.resolveModelInfo()` + `inputModalities`）。
 */
async function assertModelAcceptsImages(ctx, agent) {
  const current = agent?.model?.current?.()
  if (current === undefined || current === null) return
  const llm = ctx.get?.('llm')
  if (llm === undefined || typeof llm.resolveModelInfo !== 'function') return
  let model
  try {
    model = await llm.resolveModelInfo(current.provider, current.model)
  } catch {
    // 判定本身出错不算「模型不支持」，放行，让真正的入档步骤去报错。
    return
  }
  const modalities = model?.inputModalities
  if (Array.isArray(modalities) && !modalities.includes('image')) {
    throw new Error(`模型 ${current.model} 不支持图片输入，换一个能看图的模型再试`)
  }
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
