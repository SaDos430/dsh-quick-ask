/**
 * Markdown 解析：把模型输出拆成「行」，每行再由若干**内联片段（run）**组成。
 *
 * 为什么不是整行一个字体：`**粗体**`、`*斜体*`、`` `代码` `` 在一行里混排是常态，
 * 整行用一个字体就会把这些标记当成正文显示。
 *
 * 支持：标题、有序/无序列表（含复选框）、引用、代码块、分隔线、表格、
 * 链接（显示文字）、行内粗体/斜体/删除线/代码。
 *
 * 公式不做真正的排版，但会把常见 LaTeX 命令换成 Unicode 近似，
 * 让 `$\vec{L} = \vec{r} \times \vec{p}$` 至少读成 `L = r × p`。
 */

/** 一行里的一个内联片段。 */
export function run(text, style = {}) {
  return {
    text,
    bold: style.bold === true,
    italic: style.italic === true,
    code: style.code === true,
    strike: style.strike === true,
    link: style.link === true,
  }
}

/**
 * @typedef {{ kind: string, runs: Array<ReturnType<typeof run>>, indent: number,
 *   level: number, marker: string, mono: boolean, cells?: string[] }} Line
 */

/* ------------------------------------------------------------------ */
/* LaTeX → 可读文本                                                     */
/* ------------------------------------------------------------------ */

/** `\begin{pmatrix}...\end{pmatrix}` 这类环境的括号。 */
const LATEX_ENVIRONMENTS = {
  pmatrix: ['(', ')'],
  bmatrix: ['[', ']'],
  Bmatrix: ['{', '}'],
  vmatrix: ['|', '|'],
  Vmatrix: ['‖', '‖'],
  matrix: ['', ''],
  cases: ['{', ''],
  aligned: ['', ''],
  align: ['', ''],
  alignat: ['', ''],
  gathered: ['', ''],
  split: ['', ''],
}

/**
 * 把矩阵环境压成一行可读文本：(1 0 0 ; 2 5 7 ; 3 4 8)。
 * 行之间用 `;`，列之间用两个空格；不是排版，只是让它读得懂。
 */
function latexEnvironmentToText(name, body) {
  const pair = LATEX_ENVIRONMENTS[name]
  if (pair === undefined) return null
  const rows = body.split(/\\\\/).map((row) =>
    row.split('&').map((cell) => latexToText(cell.trim())),
  )
  const rendered = rows
    .map((row) => row.join('  ').trim())
    .filter((row) => row !== '')
    .join(' ; ')
  const [open, close] = pair
  const text = rendered === '' ? '' : `${open} ${rendered} ${close}`.trim()
  return text
}

const LATEX_SYMBOLS = [
  ['\\times', '×'], ['\\cdot', '·'], ['\\div', '÷'], ['\\pm', '±'], ['\\mp', '∓'],
  ['\\le', '≤'], ['\\leq', '≤'], ['\\ge', '≥'], ['\\geq', '≥'], ['\\ne', '≠'], ['\\neq', '≠'],
  ['\\approx', '≈'], ['\\equiv', '≡'], ['\\propto', '∝'], ['\\infty', '∞'],
  ['\\rightarrow', '→'], ['\\to', '→'], ['\\leftarrow', '←'], ['\\Rightarrow', '⇒'],
  ['\\partial', '∂'], ['\\nabla', '∇'], ['\\sum', 'Σ'], ['\\prod', 'Π'], ['\\int', '∫'],
  ['\\alpha', 'α'], ['\\beta', 'β'], ['\\gamma', 'γ'], ['\\delta', 'δ'], ['\\Delta', 'Δ'],
  ['\\epsilon', 'ε'], ['\\varepsilon', 'ε'], ['\\zeta', 'ζ'], ['\\eta', 'η'],
  ['\\theta', 'θ'], ['\\Theta', 'Θ'], ['\\kappa', 'κ'], ['\\lambda', 'λ'], ['\\Lambda', 'Λ'],
  ['\\mu', 'μ'], ['\\nu', 'ν'], ['\\xi', 'ξ'], ['\\pi', 'π'], ['\\Pi', 'Π'],
  ['\\rho', 'ρ'], ['\\sigma', 'σ'], ['\\Sigma', 'Σ'], ['\\tau', 'τ'], ['\\phi', 'φ'],
  ['\\varphi', 'φ'], ['\\Phi', 'Φ'], ['\\chi', 'χ'], ['\\psi', 'ψ'], ['\\Psi', 'Ψ'],
  ['\\omega', 'ω'], ['\\Omega', 'Ω'], ['\\hbar', 'ℏ'], ['\\ell', 'ℓ'],
  ['\\quad', '  '], ['\\qquad', '    '], ['\\,', ' '], ['\\;', ' '], ['\\!', ''],
]

/** 把一段 LaTeX 命令换成 Unicode 近似；不是排版，只是让它可读。 */
export function latexToText(input) {
  let text = input
  // \begin{pmatrix}...\end{pmatrix} 等环境 → 可读的一行（行间用 `;`）
  text = text.replace(
    /\\begin\{([A-Za-z*]+)\}(?:\[[^\]]*\])?(?:\{[^{}]*\})?([\s\S]*?)\\end\{\1\}/g,
    (all, name, body) => {
      const converted = latexEnvironmentToText(name, body)
      return converted === null ? all : converted
    },
  )
  // \frac{a}{b} → (a)/(b)，最多处理两层嵌套
  for (let pass = 0; pass < 2; pass++) {
    text = text.replace(/\\frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, '($1)/($2)')
  }
  text = text.replace(/\\sqrt\s*\{([^{}]*)\}/g, '√($1)')
  text = text.replace(/\\text\s*\{([^{}]*)\}/g, '$1')
  text = text.replace(/\\(vec|mathbf|mathrm|mathit|mathcal|mathbb|operatorname)\s*\{([^{}]*)\}/g,
    (_all, _cmd, body) => body)
  text = text.replace(/\\(hat|bar|tilde|dot|ddot)\s*\{([^{}]*)\}/g, (_all, cmd, body) => {
    const diacritic = { hat: '\u0302', bar: '\u0304', tilde: '\u0303', dot: '\u0307', ddot: '\u0308' }[cmd]
    return diacritic === undefined ? body : `${body}${diacritic}`
  })
  for (const [command, symbol] of LATEX_SYMBOLS) {
    text = text.split(command).join(symbol)
  }
  // 剩下的 \left \right 之类
  text = text.replace(/\\(left|right|big|Big|bigg|Bigg)\b/g, '')
  text = text.replace(/\\\\/g, ' ')
  // 去掉残留的单个反斜杠命令名
  text = text.replace(/\\([A-Za-z]+)/g, '$1')
  return text
}

/** 处理 `$...$` / `$$...$$`：去掉定界符并把命令换成 Unicode。 */
function stripMath(text) {
  if (typeof text !== 'string' || text.indexOf('$') < 0) return text
  return text
    .replace(/\$\$([\s\S]*?)\$\$/g, (_all, body) => latexToText(body))
    .replace(/\$([^$\n]+)\$/g, (_all, body) => latexToText(body))
}

/* ------------------------------------------------------------------ */
/* 行内解析                                                            */
/* ------------------------------------------------------------------ */

/**
 * 把一行文本拆成内联片段：粗体、斜体、删除线、行内代码、链接。
 * @returns {Array<ReturnType<typeof run>>}
 */
export function parseInline(input) {
  const text = stripMath(input)
  /** @type {Array<ReturnType<typeof run>>} */
  const runs = []
  if (text === '') return runs

  // 行内代码优先切分，避免代码里的 ** 被当成粗体
  const parts = text.split(/(`[^`]*`)/g)
  for (const part of parts) {
    if (part === '') continue
    if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
      runs.push(run(part.slice(1, -1), { code: true }))
      continue
    }
    // 链接 [text](url) → 只显示 text，按链接样式；
    // 图片 ![alt](src) 在行内只显示 alt（整行独立的图片由 renderMarkdown 单独成块）。
    const pieces = part.split(/(!?\[[^\]]*\]\([^)]*\))/g)
    for (const piece of pieces) {
      if (piece === '') continue
      const link = /^(!?)\[([^\]]*)\]\(([^)]*)\)$/.exec(piece)
      if (link !== null) {
        const label = link[2]
        runs.push(run(link[1] === '!' ? (label === '' ? '图片' : label) : label, { link: true }))
        continue
      }
      // 粗体 / 斜体 / 删除线
      const pattern = /(\*\*[^*]+\*\*|__[^_]+__|\*[^*\n]+\*|_[^_\n]+_|~~[^~]+~~)/g
      let last = 0
      let match
      while ((match = pattern.exec(piece)) !== null) {
        if (match.index > last) runs.push(run(piece.slice(last, match.index)))
        const token = match[0]
        if (token.startsWith('**') || token.startsWith('__')) {
          runs.push(run(token.slice(2, -2), { bold: true }))
        } else if (token.startsWith('~~')) {
          runs.push(run(token.slice(2, -2), { strike: true }))
        } else {
          runs.push(run(token.slice(1, -1), { italic: true }))
        }
        last = match.index + token.length
      }
      if (last < piece.length) runs.push(run(piece.slice(last)))
    }
  }
  return runs.filter((item) => item.text !== '')
}

/* ------------------------------------------------------------------ */
/* 块级解析                                                            */
/* ------------------------------------------------------------------ */

const BLANK = () => ({ kind: 'blank', runs: [], indent: 0, level: 0, marker: '', mono: false })

/**
 * 把 Markdown 拆成行。
 * @param {string} text
 * @returns {Line[]}
 */
export function renderMarkdown(text) {
  if (typeof text !== 'string' || text === '') return []
  const raw = text.replace(/\r\n/g, '\n').split('\n')
  /** @type {Line[]} */
  const lines = []
  let inCode = false
  /** 代码块的语言标注（```sql 里的 sql），用于在代码块上角画一个标签。 */
  let codeLang = ''
  let orderedIndex = 0
  let pendingTable = []
  /**
   * 表格的第一行。
   *
   * Markdown 的表头是「第一行 + 紧跟其后的分隔行」这一对，
   * 所以看到第一行时还不能确定它是表头——只有后面真的跟了分隔行，
   * 它才是表头。这里先把它扣在这里，等分隔行来了再定性。
   */
  let pendingFirst = null
  /** 这张表是不是已经见过分隔行（见过就说明第一行是表头）。 */
  let tableHasSeparator = false

  /**
   * 正在收集的 `$$ ... $$` 块级公式（各行原文）。
   * 行内 `stripMath` 只看单行，跨行的公式块会原样漏成源码，所以单独收。
   * @type {string[] | null}
   */
  let mathBlock = null

  /** 收尾一个 `$$ ... $$` 块：转成可读文本，每行一个普通文本块。 */
  const flushMath = () => {
    if (mathBlock === null) return
    const body = mathBlock.join('\n')
    mathBlock = null
    const converted = latexToText(body)
    for (const part of converted.split('\n')) {
      const text = part.trim()
      if (text === '') continue
      lines.push({ kind: 'text', runs: [run(text)], indent: 0, level: 0, marker: '', mono: false })
    }
  }

  /**
   * 收尾一张表。
   */
  const flushTable = () => {
    if (pendingTable.length === 0 && pendingFirst === null) return
    const rows = pendingTable
    pendingTable = []
    const first = pendingFirst
    pendingFirst = null
    const hasSeparator = tableHasSeparator
    tableHasSeparator = false
    const push = (cells, isHeader) => {
      lines.push({
        kind: 'table-row',
        runs: cells.map((cell) => run(cell)),
        indent: 0,
        level: 0,
        marker: '',
        mono: true,
        cells,
        header: isHeader === true,
      })
    }
    if (first !== null) push(first, hasSeparator)
    for (const cells of rows) push(cells, false)
  }
  for (const line of raw) {
    const trimmed = line.trimEnd()
    const trimmedText = trimmed.trim()

    // 块级公式：单独一行的 `$$` 开始，到下一个单独一行的 `$$` 结束。
    // 中间的内容（可能是多行，比如矩阵）整体交给 latexToText。
    // 注意：公式块内的内容原样收集，不再当围栏代码/表格解析。
    if (mathBlock !== null) {
      if (trimmedText === '$$') flushMath()
      else mathBlock.push(line)
      continue
    }

    const fence = /^\s*```\s*([A-Za-z0-9_+#.-]*)\s*$/.exec(trimmed)
    if (fence !== null) {
      flushTable()
      if (inCode) {
        inCode = false
        codeLang = ''
      } else {
        inCode = true
        codeLang = fence[1] ?? ''
      }
      continue
    }
    if (inCode) {
      lines.push({
        kind: 'code',
        runs: [run(trimmed)],
        indent: 0,
        level: 0,
        marker: '',
        mono: true,
        lang: codeLang,
      })
      continue
    }

    if (trimmedText === '$$') {
      flushTable()
      mathBlock = []
      continue
    }

    // 表格：连续的 | ... | 行
    if (/^\s*\|.*\|\s*$/.test(trimmed)) {
      const cells = trimmed.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim())
      // 分隔行 |---|---|：它证明这张表的第一行是表头。
      if (cells.every((cell) => /^:?-{2,}:?$/.test(cell) || cell === '')) {
        tableHasSeparator = true
        continue
      }
      const cleaned = cells.map((cell) =>
        stripMath(cell).replace(/\*\*([^*]+)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1'),
      )
      if (pendingFirst === null && pendingTable.length === 0) {
        pendingFirst = cleaned
        continue
      }
      pendingTable.push(cleaned)
      continue
    }
    flushTable()

    if (trimmed.trim() === '') {
      const last = lines[lines.length - 1]
      if (last !== undefined && last.kind !== 'blank') lines.push(BLANK())
      orderedIndex = 0
      continue
    }

    // 单独占一行的图片：![alt](src) —— 交给绘制层当图片画。
    // src 后可能带 markdown 的 title（"..." / '...'），去掉。
    const image = /^\s*!\[([^\]]*)\]\(([^)\n]+?)\)\s*$/.exec(trimmed)
    if (image !== null) {
      lines.push({
        kind: 'image',
        runs: [],
        indent: 0,
        level: 0,
        marker: '',
        mono: false,
        image: {
          src: image[2].replace(/\s+["'][^"']*["']\s*$/, '').trim(),
          alt: image[1].trim(),
        },
      })
      continue
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(trimmed)
    if (heading !== null) {
      const level = heading[1].length
      lines.push({
        kind: level <= 2 ? 'heading' : 'subheading',
        runs: parseInline(heading[2]).map((item) => ({ ...item, bold: true })),
        indent: 0,
        level,
        marker: '',
        mono: false,
      })
      continue
    }

    const task = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(trimmed)
    if (task !== null) {
      lines.push({
        kind: 'task',
        runs: parseInline(task[3]),
        indent: Math.min(3, Math.floor(task[1].length / 2)),
        level: 0,
        marker: task[2].toLowerCase() === 'x' ? '☑ ' : '☐ ',
        mono: false,
      })
      continue
    }

    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(trimmed)
    if (bullet !== null) {
      lines.push({
        kind: 'bullet',
        runs: parseInline(bullet[2]),
        indent: Math.min(3, Math.floor(bullet[1].length / 2)),
        level: 0,
        marker: '• ',
        mono: false,
      })
      continue
    }

    const ordered = /^(\s*)(\d+)[.)]\s+(.*)$/.exec(trimmed)
    if (ordered !== null) {
      orderedIndex = Number(ordered[2]) || orderedIndex + 1
      lines.push({
        kind: 'ordered',
        runs: parseInline(ordered[3]),
        indent: Math.min(3, Math.floor(ordered[1].length / 2)),
        level: 0,
        marker: `${orderedIndex}. `,
        mono: false,
      })
      continue
    }

    const quote = /^(\s*)>\s?(.*)$/.exec(trimmed)
    if (quote !== null) {
      lines.push({
        kind: 'quote',
        runs: parseInline(quote[2]),
        indent: 0,
        level: 0,
        // 引用不再用「│ 」前缀文字，而是留一个标记，
        // 由绘制层画一条竖线（和 DSH 里的引用块一个观感）。
        marker: '',
        quote: true,
        mono: false,
      })
      continue
    }

    if (/^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/.test(trimmed)) {
      lines.push({ kind: 'rule', runs: [], indent: 0, level: 0, marker: '', mono: false })
      continue
    }

    lines.push({ kind: 'text', runs: parseInline(trimmed), indent: 0, level: 0, marker: '', mono: false })
  }

  flushTable()
  flushMath()
  while (lines.length > 0 && lines[lines.length - 1].kind === 'blank') lines.pop()
  return lines
}
