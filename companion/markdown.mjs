/**
 * 轻量 Markdown 渲染：把模型输出拆成「行 + 样式」。
 *
 * 不追求完整 CommonMark，只保留阅读技术回答时真正用得上的结构：
 * 标题、列表、代码块、行内代码、粗体、引用、分隔线。
 *
 * 样式是**行级**的：一行里只用一个字体。这样自动换行可以直接交给
 * DrawTextW 的 DT_WORDBREAK，不需要自己做分段换行。
 */

/**
 * @typedef {'heading'|'subheading'|'bullet'|'ordered'|'code'|'quote'|'rule'|'text'|'blank'} LineKind
 * @typedef {{ kind: LineKind, text: string, indent: number, marker: string, level: number }} Line
 */

/** 去掉行内标记，但保留可读性。 */
function stripInline(text) {
  return text
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/(^|[^*])\*([^*]+)\*/g, '$1$2')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
    .replace(/\\([\\`*_{}[\]()#+\-.!])/g, '$1')
    .trimEnd()
}

/**
 * 把 Markdown 文本拆成行列表。
 * @param {string} text
 * @returns {Line[]}
 */
export function renderMarkdown(text) {
  if (typeof text !== 'string' || text === '') return []
  const raw = text.replace(/\r\n/g, '\n').split('\n')
  /** @type {Line[]} */
  const lines = []
  let inCode = false
  let orderedIndex = 0

  for (const line of raw) {
    const trimmed = line.trimEnd()

    if (trimmed.trim().startsWith('```')) {
      inCode = !inCode
      continue
    }
    if (inCode) {
      lines.push({ kind: 'code', text: trimmed, indent: 0, marker: '', level: 0 })
      continue
    }

    if (trimmed.trim() === '') {
      // 连续空行只留一个，避免回答里大量空行把窗口撑得很松。
      const last = lines[lines.length - 1]
      if (last !== undefined && last.kind !== 'blank') {
        lines.push({ kind: 'blank', text: '', indent: 0, marker: '', level: 0 })
      }
      orderedIndex = 0
      continue
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(trimmed)
    if (heading !== null) {
      const level = heading[1].length
      lines.push({
        kind: level <= 2 ? 'heading' : 'subheading',
        text: stripInline(heading[2]),
        indent: 0,
        marker: '',
        level,
      })
      continue
    }

    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(trimmed)
    if (bullet !== null) {
      lines.push({
        kind: 'bullet',
        text: stripInline(bullet[2]),
        indent: Math.min(3, Math.floor(bullet[1].length / 2)),
        marker: '• ',
        level: 0,
      })
      continue
    }

    const ordered = /^(\s*)(\d+)[.)]\s+(.*)$/.exec(trimmed)
    if (ordered !== null) {
      orderedIndex = Number(ordered[2]) || orderedIndex + 1
      lines.push({
        kind: 'ordered',
        text: stripInline(ordered[3]),
        indent: Math.min(3, Math.floor(ordered[1].length / 2)),
        marker: `${orderedIndex}. `,
        level: 0,
      })
      continue
    }

    const quote = /^(\s*)>\s?(.*)$/.exec(trimmed)
    if (quote !== null) {
      lines.push({
        kind: 'quote',
        text: stripInline(quote[2]),
        indent: 0,
        marker: '│ ',
        level: 0,
      })
      continue
    }

    if (/^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/.test(trimmed)) {
      lines.push({ kind: 'rule', text: '', indent: 0, marker: '', level: 0 })
      continue
    }

    lines.push({ kind: 'text', text: stripInline(trimmed), indent: 0, marker: '', level: 0 })
  }

  while (lines.length > 0 && lines[lines.length - 1].kind === 'blank') lines.pop()
  return lines
}
