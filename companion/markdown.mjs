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
 * 一个公式片段：`tex` 是原始 LaTeX。绘制层有对应图片时用图片，
 * 图片还没渲染好时用 latexToText 的回退文本。
 */
export function mathRun(tex, display = false, style = {}) {
  return {
    text: '',
    bold: style.bold === true,
    italic: style.italic === true,
    code: false,
    strike: style.strike === true,
    link: style.link === true,
    math: { tex: String(tex ?? '').trim(), display: display === true },
  }
}

/**
 * @typedef {{ kind: string, runs: Array<ReturnType<typeof run>>, indent: number,
 *   level: number, marker: string, mono: boolean, cells?: string[],
 *   math?: {tex:string, display:boolean}, cellRuns?: any[][] }} Line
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
  cases: ['{', '}'],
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

const LATEX_SYMBOLS = {
  times: '×', cdot: '·', div: '÷', pm: '±', mp: '∓',
  le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠',
  approx: '≈', equiv: '≡', propto: '∝', infty: '∞',
  rightarrow: '→', to: '→', leftarrow: '←', Rightarrow: '⇒',
  leftrightarrow: '↔', Leftrightarrow: '⇔',
  partial: '∂', nabla: '∇', sum: 'Σ', prod: 'Π', int: '∫', oint: '∮',
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', Delta: 'Δ',
  epsilon: 'ε', varepsilon: 'ε', zeta: 'ζ', eta: 'η',
  theta: 'θ', Theta: 'Θ', kappa: 'κ', lambda: 'λ', Lambda: 'Λ',
  mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', Pi: 'Π',
  rho: 'ρ', sigma: 'σ', Sigma: 'Σ', tau: 'τ', phi: 'φ',
  varphi: 'φ', Phi: 'Φ', chi: 'χ', psi: 'ψ', Psi: 'Ψ',
  omega: 'ω', Omega: 'Ω', hbar: 'ℏ', ell: 'ℓ',
  quad: '  ', qquad: '    ',
  lvert: '|', rvert: '|', vert: '|', lVert: '‖', rVert: '‖', Vert: '‖',
  langle: '⟨', rangle: '⟩', lfloor: '⌊', rfloor: '⌋', lceil: '⌈', rceil: '⌉',
  in: '∈', notin: '∉', subset: '⊂', subseteq: '⊆', supset: '⊃', supseteq: '⊇',
  cup: '∪', cap: '∩', emptyset: '∅', varnothing: '∅',
  forall: '∀', exists: '∃', neg: '¬', land: '∧', lor: '∨',
  angle: '∠', perp: '⊥', parallel: '∥', triangle: '△', circ: '∘',
  degree: '°', prime: '′', ldots: '…', cdots: '⋯', dots: '…', vdots: '⋮', ddots: '⋱',
  colon: ':',
  sin: 'sin', cos: 'cos', tan: 'tan', cot: 'cot', sec: 'sec', csc: 'csc',
  log: 'log', ln: 'ln', lg: 'lg', exp: 'exp', lim: 'lim', det: 'det', gcd: 'gcd',
  max: 'max', min: 'min', arg: 'arg', deg: 'deg', mod: 'mod', bmod: 'mod',
  left: '', right: '', big: '', Big: '', bigg: '', Bigg: '',
  bigl: '', bigr: '', Bigl: '', Bigr: '', biggl: '', biggr: '',
  displaystyle: '', textstyle: '', scriptstyle: '', scriptscriptstyle: '',
  limits: '', nolimits: '',
}

const LATEX_STYLE_WRAPPERS = new Set([
  'text', 'textrm', 'textbf', 'textit', 'textsf', 'texttt', 'textnormal',
  'mathrm', 'mathbf', 'mathit', 'mathcal', 'mathbb', 'mathsf', 'mathtt',
  'boldsymbol', 'bm', 'operatorname', 'mbox', 'hbox', 'emph', 'rm', 'bf', 'it',
])

const LATEX_DECORATORS = new Set([
  'vec', 'overrightarrow', 'overleftarrow', 'hat', 'widehat', 'bar', 'overline',
  'underline', 'tilde', 'widetilde', 'dot', 'ddot', 'check', 'breve',
])

const SUBSCRIPT_MAP = {
  0: '₀', 1: '₁', 2: '₂', 3: '₃', 4: '₄', 5: '₅', 6: '₆', 7: '₇', 8: '₈', 9: '₉',
  '+': '₊', '-': '₋', '=': '₌', '(': '₍', ')': '₎',
  a: 'ₐ', e: 'ₑ', h: 'ₕ', i: 'ᵢ', j: 'ⱼ', k: 'ₖ', l: 'ₗ', m: 'ₘ', n: 'ₙ',
  o: 'ₒ', p: 'ₚ', r: 'ᵣ', s: 'ₛ', t: 'ₜ', u: 'ᵤ', v: 'ᵥ', x: 'ₓ',
  '′': '′', '″': '″',
}

const SUPERSCRIPT_MAP = {
  0: '⁰', 1: '¹', 2: '²', 3: '³', 4: '⁴', 5: '⁵', 6: '⁶', 7: '⁷', 8: '⁸', 9: '⁹',
  '+': '⁺', '-': '⁻', '=': '⁼', '(': '⁽', ')': '⁾',
  a: 'ᵃ', b: 'ᵇ', c: 'ᶜ', d: 'ᵈ', e: 'ᵉ', f: 'ᶠ', g: 'ᵍ', h: 'ʰ', i: 'ⁱ',
  j: 'ʲ', k: 'ᵏ', l: 'ˡ', m: 'ᵐ', n: 'ⁿ', o: 'ᵒ', p: 'ᵖ', r: 'ʳ', s: 'ˢ',
  t: 'ᵗ', u: 'ᵘ', v: 'ᵛ', w: 'ʷ', x: 'ˣ', y: 'ʸ', z: 'ᶻ',
  '′': '′', '″': '″',
}

const LATEX_DIACRITICS = {
  hat: '\u0302', widehat: '\u0302', bar: '\u0304', overline: '\u0304',
  tilde: '\u0303', widetilde: '\u0303', dot: '\u0307', ddot: '\u0308',
  check: '\u030C', breve: '\u0306',
}

function skipLatexSpaces(source, index) {
  let i = index
  while (i < source.length && /\s/.test(source[i])) i += 1
  return i
}

/** 从 `{` 开始读一个配对花括号组，返回组内原文与结束位置。 */
function readLatexGroup(source, start) {
  if (source[start] !== '{') return null
  let depth = 0
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i]
    if (ch === '\\') {
      i += 1
      continue
    }
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return { content: source.slice(start + 1, i), end: i + 1 }
    }
  }
  return null
}

/** 读一个参数：`{...}`、单个命令或单个字符。 */
function readLatexArgument(source, index) {
  const k = skipLatexSpaces(source, index)
  if (k >= source.length) return null
  if (source[k] === '{') {
    const group = readLatexGroup(source, k)
    if (group !== null) return { content: group.content, end: group.end }
  }
  if (source[k] === '\\') {
    let j = k + 1
    if (j < source.length && /[A-Za-z]/.test(source[j])) {
      while (j < source.length && /[A-Za-z]/.test(source[j])) j += 1
      return { content: source.slice(k, j), end: j }
    }
    return { content: source.slice(k, k + 2), end: k + 2 }
  }
  return { content: source[k], end: k + 1 }
}

function formatLatexScript(content, isSuperscript) {
  const map = isSuperscript ? SUPERSCRIPT_MAP : SUBSCRIPT_MAP
  let converted = ''
  let allMapped = content.length > 0
  for (const ch of content) {
    const mapped = map[ch]
    if (mapped === undefined) {
      allMapped = false
      break
    }
    converted += mapped
  }
  if (allMapped) return converted
  return isSuperscript ? `⁽${content}⁾` : `₍${content}₎`
}

/** 把一段 LaTeX 命令换成 Unicode 近似；不是排版，只是让它可读。 */
export function latexToText(input) {
  if (typeof input !== 'string' || input === '') return ''
  return convertLatex(input)
}

function convertLatex(source) {
  let out = ''
  let i = 0
  while (i < source.length) {
    const ch = source[i]

    if (ch === '_' || ch === '^') {
      const arg = readLatexArgument(source, i + 1)
      if (arg === null) {
        out += ch
        i += 1
        continue
      }
      let body = convertLatex(arg.content).trim()
      if (ch === '^' && (body === '∘' || body === 'circ')) body = '°'
      out += formatLatexScript(body, ch === '^')
      i = arg.end
      continue
    }

    if (ch !== '\\') {
      out += ch
      i += 1
      continue
    }

    const next = source[i + 1]
    if (next === undefined) {
      out += '\\'
      i += 1
      continue
    }
    // `\\` 是 LaTeX 换行，这里只留一个空格
    if (next === '\\') {
      out += ' '
      i += 2
      continue
    }
    // 单个非字母命令：`\,` `\;` `\!` 之类的间距，或者 `\{` `\%` 这类转义
    if (!/[A-Za-z]/.test(next)) {
      if (next === ',' || next === ';' || next === ':' || next === ' ') {
        out += ' '
      } else if (next === '!' || next === undefined) {
        // 负间距不加字符
      } else if (next === '|') {
        out += '‖'
      } else {
        out += next
      }
      i += 2
      continue
    }

    let j = i + 1
    while (j < source.length && /[A-Za-z]/.test(source[j])) j += 1
    const name = source.slice(i + 1, j)
    i = j

    if (name === 'begin') {
      const envArg = readLatexArgument(source, i)
      if (envArg === null) {
        out += name
        continue
      }
      const env = envArg.content.trim()
      let k = skipLatexSpaces(source, envArg.end)
      if (source[k] === '[') {
        const close = source.indexOf(']', k + 1)
        if (close >= 0) k = close + 1
      }
      k = skipLatexSpaces(source, k)
      if (source[k] === '{') {
        const spec = readLatexGroup(source, k)
        if (spec !== null) k = spec.end
      }
      const endToken = `\\end{${env}}`
      const endIndex = source.indexOf(endToken, k)
      if (endIndex < 0) {
        out += name
        i = envArg.end
        continue
      }
      const body = source.slice(k, endIndex)
      const converted = latexEnvironmentToText(env, body)
      out += converted === null ? convertLatex(body) : converted
      i = endIndex + endToken.length
      continue
    }

    if (name === 'end') {
      const arg = readLatexArgument(source, i)
      if (arg !== null) i = arg.end
      continue
    }

    if (name === 'frac' || name === 'dfrac' || name === 'tfrac' || name === 'cfrac') {
      const numerator = readLatexArgument(source, i)
      const denominator = numerator === null ? null : readLatexArgument(source, numerator.end)
      if (numerator === null || denominator === null) {
        out += name
        continue
      }
      out += `(${convertLatex(numerator.content)})/(${convertLatex(denominator.content)})`
      i = denominator.end
      continue
    }

    if (name === 'sqrt') {
      let k = skipLatexSpaces(source, i)
      let indexText = ''
      if (source[k] === '[') {
        const close = source.indexOf(']', k + 1)
        if (close >= 0) {
          indexText = convertLatex(source.slice(k + 1, close))
          k = close + 1
        }
      }
      const arg = readLatexArgument(source, k)
      if (arg === null) {
        out += name
        continue
      }
      const body = convertLatex(arg.content)
      out += indexText === '' ? `√(${body})` : `${indexText}√(${body})`
      i = arg.end
      continue
    }

    if (name === 'left' || name === 'right') {
      // 去掉 \left / \right，但保留后面的定界符（|、括号等）；
      // 遇到不可见定界符 `.` 时一并吞掉。
      i = skipLatexSpaces(source, i)
      if (source[i] === '.') i += 1
      continue
    }

    if (LATEX_STYLE_WRAPPERS.has(name)) {
      const k = skipLatexSpaces(source, i)
      if (source[k] === '{') {
        const group = readLatexGroup(source, k)
        if (group !== null) {
          out += convertLatex(group.content)
          i = group.end
          continue
        }
      }
      // 没有花括号：`\boldsymbol v` 这种，命令和它后面的空白都丢掉
      i = k
      continue
    }

    if (LATEX_DECORATORS.has(name)) {
      const arg = readLatexArgument(source, i)
      if (arg === null) {
        out += name
        continue
      }
      const body = convertLatex(arg.content)
      if (name === 'vec' || name === 'overrightarrow') out += `${body}→`
      else if (name === 'overleftarrow') out += `←${body}`
      else out += `${body}${LATEX_DIACRITICS[name] ?? ''}`
      i = arg.end
      continue
    }

    if (Object.prototype.hasOwnProperty.call(LATEX_SYMBOLS, name)) {
      out += LATEX_SYMBOLS[name]
      continue
    }

    // 未知命令：有参数就吞掉参数，没有就只去掉反斜杠
    const arg = readLatexArgument(source, i)
    if (arg !== null && source[skipLatexSpaces(source, i)] === '{') {
      out += convertLatex(arg.content)
      i = arg.end
    } else {
      out += name
    }
  }
  return out
}

/** 处理 `$...$` / `$$...$$` / `\(...\)` / `\[...\]`：去掉定界符并把命令换成 Unicode。 */
function stripMath(text) {
  if (typeof text !== 'string' || !/\$|\\\(|\\\[/.test(text)) return text
  return text
    .replace(/\$\$([\s\S]*?)\$\$/g, (_all, body) => latexToText(body).trim())
    .replace(/\\\[([\s\S]*?)\\\]/g, (_all, body) => latexToText(body).trim())
    .replace(/\\\(([\s\S]*?)\\\)/g, (_all, body) => latexToText(body).trim())
    .replace(/\$([^$\n]+)\$/g, (_all, body) => latexToText(body).trim())
}

/**
 * 还原 Markdown 反斜杠转义（`\(`、`\_`、`\|` 等）。
 * 在数学定界符和行内代码之外使用。
 */
function unescapeMarkdown(text) {
  return text.replace(/\\([\\`*_{}\[\]()#+\-.!|])/g, '$1')
}

/**
 * 按「不在数学定界符内、且未转义」的 `|` 拆表格单元。
 * `\(...\)`、`\[...\]`、`$...$`、`$$...$$` 里的竖线属于公式，不能当列分隔符。
 */
function splitTableCells(trimmed) {
  let line = trimmed.trim()
  if (line.startsWith('|')) line = line.slice(1)
  if (line.endsWith('|')) line = line.slice(0, -1)
  const cells = []
  let current = ''
  let parenMath = false
  let bracketMath = false
  let dollarMath = false
  let dollarDouble = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    const next = line[i + 1]
    if (ch === '\\' && next !== undefined) {
      if (next === '\\') {
        current += '\\\\'
        i += 1
        continue
      }
      if (next === '(' || next === ')' || next === '[' || next === ']') {
        if (next === '(') parenMath = true
        else if (next === ')') parenMath = false
        else if (next === '[') bracketMath = true
        else bracketMath = false
        current += `\\${next}`
        i += 1
        continue
      }
      if (next === '|') {
        current += parenMath || bracketMath || dollarMath ? '\\|' : '|'
        i += 1
        continue
      }
      current += ch
      continue
    }
    if (ch === '$' && !parenMath && !bracketMath) {
      if (next === '$' && !dollarMath) {
        dollarMath = true
        dollarDouble = true
        current += '$$'
        i += 1
        continue
      }
      if (next === '$' && dollarMath && dollarDouble) {
        dollarMath = false
        dollarDouble = false
        current += '$$'
        i += 1
        continue
      }
      if (!dollarDouble) dollarMath = !dollarMath
      current += ch
      continue
    }
    if (ch === '|' && !parenMath && !bracketMath && !dollarMath) {
      cells.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  cells.push(current.trim())
  return cells
}

/* ------------------------------------------------------------------ */
/* 行内解析                                                            */
/* ------------------------------------------------------------------ */

/**
 * 扫描一行里的数学定界符，返回 text / math 混合段。
 * 不在代码块里调用（代码片段由 parseInline 先切走）。
 * @returns {Array<{type:'text', text:string} | {type:'math', tex:string, display:boolean}>}
 */
function splitInlineMath(source) {
  const parts = []
  let plain = ''
  let i = 0
  const flushPlain = () => {
    if (plain !== '') {
      parts.push({ type: 'text', text: plain })
      plain = ''
    }
  }
  while (i < source.length) {
    const ch = source[i]
    const next = source[i + 1]
    if (ch === '\\' && (next === '(' || next === '[')) {
      const close = next === '(' ? '\\)' : '\\]'
      const end = source.indexOf(close, i + 2)
      if (end >= 0) {
        flushPlain()
        parts.push({ type: 'math', tex: source.slice(i + 2, end), display: next === '[' })
        i = end + 2
        continue
      }
    }
    if (ch === '\\' && next !== undefined) {
      // 保留转义序列原样（`\$` 是字面美元符，不能当公式开头）。
      plain += ch + next
      i += 2
      continue
    }
    if (ch === '$') {
      if (next === '$') {
        const end = source.indexOf('$$', i + 2)
        if (end >= 0) {
          flushPlain()
          parts.push({ type: 'math', tex: source.slice(i + 2, end), display: true })
          i = end + 2
          continue
        }
      } else {
        const end = source.indexOf('$', i + 1)
        if (end >= 0) {
          flushPlain()
          parts.push({ type: 'math', tex: source.slice(i + 1, end), display: false })
          i = end + 1
          continue
        }
      }
    }
    plain += ch
    i += 1
  }
  flushPlain()
  return parts
}

/** 解析一段非公式文本里的链接、粗体、斜体、删除线。 */
function parsePlainInline(text, runs) {
  // 链接 [text](url) → 只显示 text，按链接样式；
  // 图片 ![alt](src) 在行内只显示 alt（整行独立的图片由 renderMarkdown 单独成块）。
  const pieces = text.split(/(!?\[[^\]]*\]\([^)]*\))/g)
  for (const piece of pieces) {
    if (piece === '') continue
    const link = /^(!?)\[([^\]]*)\]\(([^)]*)\)$/.exec(piece)
    if (link !== null) {
      const label = unescapeMarkdown(link[2])
      runs.push(run(link[1] === '!' ? (label === '' ? '图片' : label) : label, { link: true }))
      continue
    }
    const plain = unescapeMarkdown(piece)
    // 粗体 / 斜体 / 删除线
    const pattern = /(\*\*[^*]+\*\*|__[^_]+__|\*[^*\n]+\*|_[^_\n]+_|~~[^~]+~~)/g
    let last = 0
    let match
    while ((match = pattern.exec(plain)) !== null) {
      if (match.index > last) runs.push(run(plain.slice(last, match.index)))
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
    if (last < plain.length) runs.push(run(plain.slice(last)))
  }
}

/**
 * 把一行文本拆成内联片段：粗体、斜体、删除线、行内代码、链接、公式。
 * @returns {Array<ReturnType<typeof run> | ReturnType<typeof mathRun>>}
 */
export function parseInline(input) {
  /** @type {Array<any>} */
  const runs = []
  if (typeof input !== 'string' || input === '') return runs

  // 行内代码优先切分，避免代码里的 ** 或 $ 被当成粗体/公式
  const parts = input.split(/(`[^`]*`)/g)
  for (const part of parts) {
    if (part === '') continue
    if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
      runs.push(run(part.slice(1, -1), { code: true }))
      continue
    }
    for (const segment of splitInlineMath(part)) {
      if (segment.type === 'math') {
        const tex = segment.tex.trim()
        if (tex !== '') runs.push(mathRun(tex, segment.display))
      } else {
        parsePlainInline(segment.text, runs)
      }
    }
  }
  return runs.filter((item) => item.text !== '' || item.math !== undefined)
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
   * 正在收集的块级公式（`$$ ... $$` 或 `\[ ... \]`，各行原文）。
   * 行内 `stripMath` 只看单行，跨行的公式块会原样漏成源码，所以单独收。
   * @type {string[] | null}
   */
  let mathBlock = null
  /** 当前块级公式的结束行（`$$` 或 `\]`）。 */
  let mathClose = '$$'

  /** 收尾一个 `$$ ... $$` 块：保留 LaTeX 原文，交给绘制层用 KaTeX 渲染。 */
  const flushMath = () => {
    if (mathBlock === null) return
    const body = mathBlock.join('\n').trim()
    mathBlock = null
    if (body === '') return
    lines.push({
      kind: 'math',
      runs: [],
      indent: 0,
      level: 0,
      marker: '',
      mono: false,
      math: { tex: body, display: true },
    })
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
      const cellRuns = cells.map((cell) => parseInline(cell))
      lines.push({
        kind: 'table-row',
        runs: cellRuns.flat(),
        indent: 0,
        level: 0,
        marker: '',
        mono: true,
        cells,
        cellRuns,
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
      if (trimmedText === mathClose) flushMath()
      else mathBlock.push(line)
      continue
    }

    // 单独占一行的 `$$...$$` / `\[...\]`：整行就是一个块级公式。
    const singleMath = /^\s*\$\$(.+?)\$\$\s*$/.exec(line) ?? /^\s*\\\[(.+?)\\\]\s*$/.exec(line)
    if (singleMath !== null) {
      flushTable()
      const body = singleMath[1].trim()
      if (body !== '') {
        lines.push({
          kind: 'math',
          runs: [],
          indent: 0,
          level: 0,
          marker: '',
          mono: false,
          math: { tex: body, display: true },
        })
      }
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

    if (trimmedText === '$$' || trimmedText === '\\[') {
      flushTable()
      mathBlock = []
      mathClose = trimmedText === '$$' ? '$$' : '\\]'
      continue
    }

    // 表格：连续的 | ... | 行
    if (/^\s*\|.*\|\s*$/.test(trimmed)) {
      const cells = splitTableCells(trimmed)
      // 分隔行 |---|---|：它证明这张表的第一行是表头。
      if (cells.every((cell) => /^:?-{2,}:?$/.test(cell) || cell === '')) {
        tableHasSeparator = true
        continue
      }
      // 单元格保留原文（含 `$...$` 公式），交给 parseInline 拆 run；
      // 公式图片会在绘制层渲染，未就绪时也用 latexToText 回退，不再在解析阶段丢掉结构。
      const cleaned = cells.map((cell) => cell.trim())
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
