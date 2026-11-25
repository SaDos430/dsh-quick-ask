/** 小工具集合。 */

export function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/** 生成一个短随机 id（仅用于日志关联）。 */
export function shortId() {
  return Math.random().toString(36).slice(2, 8)
}

/** 把字符串安全地截断。 */
export function clampText(text, max) {
  if (typeof text !== 'string') return ''
  return text.length <= max ? text : `${text.slice(0, max)}…`
}
