/**
 * 划词手势检测。
 *
 * 用「轮询光标 + 鼠标键状态」而不是低级钩子：钩子要装在有消息循环的线程上，
 * 而伴生进程的主线程还要跑 socket 与窗口消息循环。40ms 的轮询延迟对手感
 * 完全可以接受，代码量却小得多。
 */

/** 拖动超过这个距离才算一次划词（像素）。 */
const DRAG_MIN_DISTANCE = 5
/** 双击两次点击的最大间隔（毫秒）。 */
const DOUBLE_CLICK_MS = 550
/** 双击两次点击的最大位移（像素）。 */
const DOUBLE_CLICK_SLOP = 6

/**
 * @param {object} api win32 绑定
 * @param {(event: {type: 'select', x: number, y: number}) => void} onSelect
 * @param {(point: {x: number, y: number}) => void} [onDown] 鼠标左键按下的位置
 */
export function createGestureDetector(api, onSelect, onDown) {
  let down = false
  let downX = 0
  let downY = 0
  let lastX = 0
  let lastY = 0
  let lastClickAt = 0
  let lastClickX = 0
  let lastClickY = 0
  let armed = false

  /** 外部可以临时压制检测（例如正在显示回答窗口时）。 */
  let suppressed = false

  const isLeftDown = () => (Number(api.GetAsyncKeyState(api.VK_LBUTTON)) & 0x8000) !== 0

  function tick() {
    if (suppressed) {
      down = false
      armed = false
      return
    }
    const point = [0, 0]
    api.GetCursorPos(point)
    const [x, y] = point
    const pressed = isLeftDown()

    if (pressed && !down) {
      down = true
      downX = x
      downY = y
      armed = true
      onDown?.({ x, y })
      return
    }

    if (!pressed && down) {
      down = false
      const dx = x - downX
      const dy = y - downY
      const dragged = Math.sqrt(dx * dx + dy * dy) >= DRAG_MIN_DISTANCE
      const now = Date.now()
      const isDouble =
        now - lastClickAt <= DOUBLE_CLICK_MS &&
        Math.abs(x - lastClickX) <= DOUBLE_CLICK_SLOP &&
        Math.abs(y - lastClickY) <= DOUBLE_CLICK_SLOP
      lastClickAt = now
      lastClickX = x
      lastClickY = y

      if (armed && (dragged || isDouble)) {
        armed = false
        onSelect({ type: 'select', x, y })
      }
      return
    }

    if (pressed) {
      lastX = x
      lastY = y
    }
  }

  return {
    tick,
    get cursor() {
      return { x: lastX, y: lastY }
    },
    suppress(value) {
      suppressed = value
      if (value) {
        down = false
        armed = false
      }
    },
  }
}
