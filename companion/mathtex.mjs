/**
 * 公式排版：用本机 Edge + 内置 KaTeX 把 LaTeX 渲染成透明 PNG。
 *
 * 为什么不自己画：公式要的是脚标、分数线、矩阵、根式，靠 GDI 手动画
 * 永远追不上 KaTeX。DSH 前端里本来就带 KaTeX，这里把同一份渲染器拉出来，
 * 用一个离屏的 headless Edge 页面生成图片，再交回给分层窗口按普通图片绘制。
 *
 * 渲染完全在本机离线完成：页面只加载仓库里的 vendor/katex，不访问网络。
 */

import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const VENDOR = path.join(HERE, 'vendor', 'katex')

/** 渲染时的字号（CSS 像素）与设备像素比；paint.mjs 用它们做尺寸换算。 */
export const MATH_FONT_SIZE = 16
export const MATH_DPR = 2

/** 公式键：去掉首尾空白后按内容哈希，同一公式反复出现只渲染一次。 */
export function mathImageKey(tex, display = false) {
  const body = String(tex ?? '').trim()
  const hash = crypto.createHash('sha1').update(`${display ? 'D' : 'I'}:${body}`).digest('hex').slice(0, 20)
  return `math:${display ? 'd' : 'i'}:${hash}`
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function findEdge() {
  const candidates = []
  const override = String(process.env.DSH_QA_EDGE ?? '').trim()
  if (override !== '') candidates.push(override)
  const pf86 = process.env['ProgramFiles(x86)']
  const pf = process.env.ProgramFiles
  const local = process.env.LOCALAPPDATA
  if (pf86 !== undefined) candidates.push(path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
  if (pf !== undefined) candidates.push(path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
  if (local !== undefined) candidates.push(path.join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
  if (pf !== undefined) candidates.push(path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'))
  if (local !== undefined) candidates.push(path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'))
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate
    } catch {}
  }
  return null
}

function buildPage(items) {
  const css = pathToFileURL(path.join(VENDOR, 'katex.min.css')).href
  const js = pathToFileURL(path.join(VENDOR, 'katex.min.js')).href
  const data = JSON.stringify(items).replace(/</g, '\\u003c')
  return `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="${css}">
<script src="${js}"></script>
<style>
html,body{margin:0;padding:0;background:transparent;}
body{width:2000px;color:#fff;font-size:${MATH_FONT_SIZE}px;line-height:1.2;
  font-family:"Cambria Math","STIX Two Math","Times New Roman",serif;}
.m{display:block;width:max-content;padding:4px 6px;box-sizing:border-box;}
.m .katex-display{margin:0;}
</style></head><body><div id="root"></div><script>
const items = ${data};
const root = document.getElementById('root');
for (const it of items) {
  const el = document.createElement('div');
  el.className = 'm'; el.id = it.key;
  try {
    el.innerHTML = katex.renderToString(it.tex, {
      displayMode: !!it.display, throwOnError: false, strict: 'ignore', output: 'html',
    });
  } catch (e) { el.textContent = it.tex; }
  root.appendChild(el);
}
document.fonts.ready.then(() => requestAnimationFrame(() => requestAnimationFrame(() => {
  window.__mathMetrics = items.map((it) => {
    const r = document.getElementById(it.key).getBoundingClientRect();
    return { key: it.key, x: r.x, y: r.y, width: r.width, height: r.height };
  });
  window.__mathReady = true;
})));
</script></body></html>`
}

async function connectWs(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url)
    socket.addEventListener('open', () => resolve(socket))
    socket.addEventListener('error', () => reject(new Error('无法连接 Edge 调试端口')))
  })
}

/**
 * 渲染一批公式。返回 `{ key, png: Buffer }[]`；失败时抛错（调用方回退成文本）。
 */
async function renderChunk(items) {
  const edge = findEdge()
  if (edge === null) throw new Error('找不到 Edge/Chrome')
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-quick-ask-math-'))
  const profile = path.join(work, 'profile')
  const page = path.join(work, 'page.html')
  fs.mkdirSync(profile, { recursive: true })
  fs.writeFileSync(page, buildPage(items))
  const port = 43000 + Math.floor(Math.random() * 2000)
  const child = spawn(
    edge,
    [
      '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
      '--no-default-browser-check', '--disable-extensions', '--mute-audio',
      '--user-data-dir=' + profile, '--remote-debugging-port=' + port, 'about:blank',
    ],
    { stdio: 'ignore', windowsHide: true },
  )
  let ws
  try {
    let target
    for (let i = 0; i < 120; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/list`)
        const list = await res.json()
        if (Array.isArray(list)) {
          target = list.find((entry) => entry.type === 'page')
          if (target !== undefined) break
        }
      } catch {}
      await sleep(100)
    }
    if (target === undefined) throw new Error('Edge 调试端口没有就绪')
    ws = await connectWs(target.webSocketDebuggerUrl)
    let nextId = 1
    const pending = new Map()
    ws.addEventListener('message', (event) => {
      let message
      try {
        message = JSON.parse(String(event.data))
      } catch {
        return
      }
      if (message.id !== undefined && pending.has(message.id)) {
        const waiter = pending.get(message.id)
        pending.delete(message.id)
        if (message.error !== undefined) waiter.reject(new Error(message.error.message))
        else waiter.resolve(message.result)
      }
    })
    const send = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = nextId++
        pending.set(id, { resolve, reject })
        ws.send(JSON.stringify({ id, method, params }))
      })
    await send('Page.enable')
    await send('Runtime.enable')
    await send('Emulation.setDeviceMetricsOverride', {
      width: 2000, height: 6000, deviceScaleFactor: MATH_DPR, mobile: false,
    })
    // 先把默认背景设成透明，截图才会保留 alpha（否则先画出白底再裁，透明通道全丢）。
    await send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } })
    await send('Page.navigate', { url: pathToFileURL(page).href })
    let ready = false
    for (let i = 0; i < 150; i++) {
      await sleep(100)
      try {
        const result = await send('Runtime.evaluate', {
          expression: 'window.__mathReady === true', returnByValue: true,
        })
        if (result.result !== undefined && result.result.value === true) {
          ready = true
          break
        }
      } catch {}
    }
    if (!ready) throw new Error('公式页面加载超时')
    const evaluated = await send('Runtime.evaluate', {
      expression: 'JSON.stringify(window.__mathMetrics)', returnByValue: true,
    })
    const metrics = JSON.parse(evaluated.result.value)
    const out = []
    for (const item of metrics) {
      if (!(item.width > 0.5) || !(item.height > 0.5)) continue
      const shot = await send('Page.captureScreenshot', {
        format: 'png',
        omitBackground: true,
        captureBeyondViewport: true,
        clip: { x: item.x, y: item.y, width: item.width, height: item.height, scale: 1 },
      })
      out.push({ key: item.key, png: Buffer.from(shot.data, 'base64') })
    }
    return out
  } finally {
    try { ws?.close() } catch {}
    try {
      if (ws !== undefined) {
        // 尽量让 Edge 自己优雅退出；这里只能等它收尾。
      }
    } catch {}
    try { child.kill() } catch {}
    try { fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch {}
  }
}

/**
 * 串行渲染入口：一批公式最多分成 8 个一组，逐组调用一次 headless。
 * 返回的 Promise 永远 resolve 成数组（单组失败只有该组得到空数组）。
 */
let chain = Promise.resolve()
export function renderMathBatch(items) {
  const list = Array.isArray(items) ? items.filter((item) => typeof item?.tex === 'string' && item.tex.trim() !== '') : []
  if (list.length === 0) return Promise.resolve([])
  const run = async () => {
    const chunks = []
    for (let i = 0; i < list.length; i += 8) chunks.push(list.slice(i, i + 8))
    const results = []
    for (const chunk of chunks) {
      try {
        const part = await renderChunk(chunk)
        results.push(...part)
      } catch {
        // 单组失败留给调用方用 latexToText 回退；不让整批都失败。
      }
    }
    return results
  }
  const out = chain.then(run, run)
  chain = out.catch(() => {})
  return out
}

/** 扫描一个回合文本里出现的全部公式（块级 + 行内，去重）。 */
export function collectMathItems(text) {
  if (typeof text !== 'string' || text === '') return []
  const items = new Map()
  const visit = (tex, display) => {
    const body = String(tex ?? '').trim()
    if (body === '') return
    const key = mathImageKey(body, display)
    if (!items.has(key)) items.set(key, { key, tex: body, display: display === true })
  }
  // 直接按渲染器使用的同一套规则扫描，保证和 layout 中的键完全一致。
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  let mathBlock = null
  let mathClose = '$$'
  let inCode = false
  // 表格单元格里的公式也会出现在渲染结果里，这里按块级 + 行内统一扫。
  const scanInline = (source) => {
    if (source.includes('`')) {
      const parts = source.split(/(`[^`]*`)/g)
      for (const part of parts) {
        if (part.startsWith('`') && part.endsWith('`')) continue
        scanInline(part)
      }
      return
    }
    // 顺序：$$、\[...\]、\(...\)、$...$
    const re = /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|(?<!\\)\$([^$\n]+?)(?<!\\)\$/g
    let match
    while ((match = re.exec(source)) !== null) {
      const tex = match[1] ?? match[2] ?? match[3] ?? match[4] ?? ''
      const display = match[1] !== undefined || match[2] !== undefined
      visit(tex, display)
    }
  }
  for (const line of lines) {
    if (mathBlock !== null) {
      if (line.trim() === mathClose) {
        visit(mathBlock.join('\n'), true)
        mathBlock = null
      } else mathBlock.push(line)
      continue
    }
    const fence = /^\s*```/.test(line)
    if (fence) {
      inCode = !inCode
      continue
    }
    if (inCode) continue
    const trimmed = line.trim()
    if (trimmed === '$$' || trimmed === '\\[') {
      mathBlock = []
      mathClose = trimmed === '$$' ? '$$' : '\\]'
      continue
    }
    const oneLine = /^\s*\$\$(.+?)\$\$\s*$/.exec(line) ?? /^\s*\\\[(.+?)\\\]\s*$/.exec(line)
    if (oneLine !== null) {
      visit(oneLine[1], true)
      continue
    }
    scanInline(line)
  }
  return [...items.values()]
}
