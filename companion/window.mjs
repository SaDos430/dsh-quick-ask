/**
 * 原生窗口层：一个极简的 Win32 弹窗工具箱。
 *
 * 只做三件事：创建窗口、把内容画上去、把鼠标事件回调出去。
 * 窗口是**不透明**的 WS_POPUP（带 WS_EX_TOOLWINDOW | WS_EX_TOPMOST | WS_EX_NOACTIVATE），
 * 因此不需要 UpdateLayeredWindow 的逐像素 alpha，也不需要自己做 WM_NCHITTEST 的
 * 透明区判定——省掉一整类「点不到按钮」的坑。
 *
 * 消息循环用 PeekMessage 轮询而不是 GetMessage 阻塞：伴生进程的主线程还要处理
 * socket 与划词轮询，阻塞在 GetMessage 里事件循环就停了。
 */

import { sleep } from './util.mjs'
import { readWindowRect, wideString } from './win32.mjs'
import { createSurface } from './layered.mjs'

const GWLP_USERDATA = -21

export { wideString }
/** 从 lParam 里取出有符号坐标（多显示器下可能是负数）。 */
export function decodeLParamPoint(lParam) {
  const value = Number(lParam)
  const x = (value << 16) >> 16
  const y = (value >> 16) & 0xffff
  return { x, y }
}

/** 从 wParam 里取出**有符号**的滚轮增量（WM_MOUSEWHEEL 用；向上为正）。 */
export function decodeWheelDelta(wParam) {
  // wParam 是 uintptr：可能是 BigInt；先截到低 32 位，避免 Number() 丢精度。
  let low
  if (typeof wParam === 'bigint') low = Number(wParam & 0xffffffffn)
  else low = Number(wParam) >>> 0
  const raw = (low >> 16) & 0xffff
  // 高 16 位是有符号的：向下滚是 -120，按无符号读会变成 65416，
  // 于是两个方向都被当成「向上」，再被最小滚动量夹住，看起来就是滚不动。
  return raw > 0x7fff ? raw - 0x10000 : raw
}

export function createWindowKit(api) {
  const koffi = api.koffi

  koffi.proto(
    'intptr __stdcall DshQuickAskWndProc(void *hWnd, uint32 message, uintptr wParam, intptr lParam)',
  )

  /** @type {Map<string, any>} */
  const instances = new Map()

  /** MSG 结构体的常驻槽位（PeekMessage 反复往里写）。 */
  const messageSlot = koffi.alloc('QA_MSG', 1)

  const wndProc = koffi.register(
    (hwnd, message, wParam, lParam) => {
      const key = String(hwnd)
      const instance = instances.get(key)
      if (instance === undefined) {
        return api.DefWindowProcW(hwnd, message, wParam, lParam)
      }
      try {
        return instance.handle(message, wParam, lParam)
      } catch (error) {
        console.error('dsh-quick-ask: window handler failed', error)
        return api.DefWindowProcW(hwnd, message, wParam, lParam)
      }
    },
    koffi.pointer('DshQuickAskWndProc'),
  )

  const classRegistered = new Set()

  /**
   * 标准箭头光标。必须挂在窗口类上：
   * 类里 `hCursor` 为空时，DefWindowProc 不会把光标复位，
   * 于是我们自己 SetCursor 成手型之后就再也退不回去了。
   */
  const arrowCursor = (() => {
    try {
      return api.LoadCursorW(null, 32512 /* IDC_ARROW */)
    } catch {
      return null
    }
  })()

  function registerClass(className) {
    if (classRegistered.has(className)) return
    const instance = api.GetModuleHandleW(null)
    const wc = {
      cbSize: api.koffi.sizeof('QA_WNDCLASSEX'),
      style: 0x0008 /* CS_HREDRAW | CS_VREDRAW */,
      lpfnWndProc: wndProc,
      cbClsExtra: 0,
      cbWndExtra: 0,
      hInstance: instance,
      hIcon: null,
      hCursor: arrowCursor,
      hbrBackground: null,
      lpszMenuName: null,
      lpszClassName: wideString(className),
      hIconSm: null,
    }
    const atom = api.RegisterClassExW(wc)
    if (atom === 0) throw new Error(`RegisterClassExW failed for ${className}`)
    classRegistered.add(className)
  }

  /**
   * 创建一个窗口。
   *
   * @param {object} options
   * @param {string} options.className 窗口类名
   * @param {number} options.width 宽（物理像素）
   * @param {number} options.height 高（物理像素）
   * @param {(ctx: any) => void} options.onPaint 在 WM_PAINT 里画
   * @param {(point: {x:number,y:number}) => number} [options.onHitTest] 返回命中码
   * @param {(point: {x:number,y:number}) => void} [options.onClick]
   * @param {(point: {x:number,y:number}) => void} [options.onRightClick]
   * @param {(delta: number) => void} [options.onWheel]
   * @param {(key: number) => void} [options.onKey]
   */
  function create(options) {
    const className = options.className
    const layered = options.layered === true
    registerClass(className)

    const hwnd = api.CreateWindowExW(
      (options.activatable === true
        ? api.WS_EX_TOOLWINDOW | api.WS_EX_TOPMOST
        : api.WS_EX_TOOLWINDOW | api.WS_EX_TOPMOST | api.WS_EX_NOACTIVATE) |
        (layered ? api.WS_EX_LAYERED : 0) |
        // 任务栏按钮：WS_POPUP 默认不在任务栏上，加了 WS_EX_APPWINDOW 才有。
        // 这样面板收起之后，用户还能从任务栏把它点回来。
        (options.taskbar === true ? api.WS_EX_APPWINDOW : 0),
      wideString(className),
      null,
      api.WS_POPUP,
      0,
      0,
      options.width,
      options.height,
      null,
      null,
      api.GetModuleHandleW(null),
      null,
    )
    if (hwnd === null || hwnd === undefined) {
      throw new Error(`CreateWindowExW failed for ${className}`)
    }

    /** 分层窗口的 ARGB 绘制表面（按尺寸复用）。 */
    let surface = null
    let surfaceKey = ''
    const ensureSurface = (width, height) => {
      const key = `${width}x${height}`
      if (surface !== null && surfaceKey === key) return surface
      surface?.dispose()
      surface = createSurface(api, width, height)
      surfaceKey = key
      return surface
    }

    /** 渲染一帧并推到屏幕上（分层窗口的唯一绘制入口）。 */
    const render = (x, y) => {
      // 最小化时不要往屏幕上推帧：UpdateLayeredWindow 会把窗口「拉回」屏幕，
      // 那样它就永远缩不回去了。
      if (state.minimized === true) return
      const s = ensureSurface(state.width, state.height)
      s.clear()
      state.onPaint({ hdc: s.hdc, width: state.width, height: state.height })
      // 标记：这次尺寸变化是我们自己造成的，不是用户拖边。
      state.applying = true
      try {
        s.present(hwnd, x, y, state.radius ?? Math.round(state.height / 2))
      } finally {
        state.applying = false
      }
    }

    const state = {
      hwnd,
      width: options.width,
      height: options.height,
      x: 0,
      y: 0,
      radius: options.radius,
      minWidth: options.minWidth,
      minHeight: options.minHeight,
      visible: false,
      /** 窗口是否被最小化（收在任务栏里）。最小化时不再往屏幕上推帧。 */
      minimized: false,
      onPaint: options.onPaint ?? (() => {}),
      onHitTest: options.onHitTest,
      onClick: options.onClick,
      onRightClick: options.onRightClick,
      onDown: options.onDown,
      onMouseMove: options.onMouseMove,
      onMouseLeave: options.onMouseLeave,
      onResize: options.onResize,
      onCaptureLost: options.onCaptureLost,
      /** 窗口被最小化（收进任务栏）。 */
      onMinimized: options.onMinimized,
      /** 窗口从最小化恢复。 */
      onRestored: options.onRestored,
      /** 按当前客户区坐标决定光标（每次 WM_SETCURSOR 实时调用）。 */
      cursorFor: options.cursorFor,
      cursor: undefined,
      trackingLeave: false,
      onWheel: options.onWheel,
      onKey: options.onKey,
      onChar: options.onChar,
      /** 窗口失去键盘焦点（WM_KILLFOCUS）。 */
      onBlur: options.onBlur,
      handle(message, wParam, lParam) {
        switch (message) {
          case api.WM_PAINT: {
            // 分层窗口不用系统的 WM_PAINT 绘制：内容全部由 render() 推到屏幕。
            if (layered) {
              api.ValidateRect(hwnd, null)
              return 0
            }
            const hdc = api.GetDC(hwnd)
            try {
              state.onPaint({ hdc, width: state.width, height: state.height })
            } finally {
              api.ReleaseDC(hwnd, hdc)
            }
            api.ValidateRect(hwnd, null)
            return 0
          }
          case api.WM_ERASEBKGND:
            // 背景由 onPaint 自己画，交给默认处理会闪。
            return 1
          case api.WM_NCHITTEST: {
            if (state.onHitTest === undefined) break
            // lParam 是屏幕坐标；命中测试要的是客户区坐标。
            const screenPoint = decodeLParamPoint(lParam)
            const rect = readWindowRect(api, hwnd)
            const point = rect === undefined
              ? screenPoint
              : { x: screenPoint.x - rect.left, y: screenPoint.y - rect.top }
            const code = state.onHitTest(point)
            if (typeof code === 'number') return code
            break
          }
          case api.WM_MOVE: {
            // 系统拖动（标题栏 HTCAPTION）或 SetWindowPos 会移动窗口，
            // 这里必须同步记录位置：分层窗口每次 render 都用 state.x/y 调
            // UpdateLayeredWindow，位置过期会让窗口在下次重绘时"弹回"原处。
            const value = Number(lParam)
            state.x = (value << 16) >> 16
            state.y = (value >> 16) & 0xffff
            if (state.y > 0x7fff) state.y -= 0x10000
            return 0
          }
          case api.WM_SIZE: {
            // 最小化 / 还原：尺寸没有意义（最小化时 lParam 的宽高是 0），
            // 但要把状态记下来，绘制层才知道该不该继续往屏幕上推。
            const sizeType = Number(lParam) & 0xffff
            if (sizeType === api.SIZE_MINIMIZED) {
              state.minimized = true
              state.onMinimized?.()
              return 0
            }
            if (sizeType === api.SIZE_RESTORED && state.minimized === true) {
              state.minimized = false
              state.onRestored?.()
            }
            // 系统拖边缩放：记下新尺寸并立刻按新尺寸重绘，
            // 否则下一次 UpdateLayeredWindow 会把窗口改回旧尺寸。
            const value = Number(lParam)
            const width = value & 0xffff
            const height = (value >> 16) & 0xffff
            if (width <= 0 || height <= 0) return 0
            if (width === state.width && height === state.height) return 0
            state.width = width
            state.height = height
            // 我们自己调 UpdateLayeredWindow 改尺寸时也会走到这里，用 applying 区分，
            // 只有用户拖边才算「自定义大小」。
            if (state.applying !== true) state.onResize?.(width, height)
            if (layered && state.visible) render(state.x, state.y)
            return 0
          }
          case api.WM_SYSCOMMAND: {
            // 最小化：交给系统处理（窗口收进任务栏）。
            // 其余系统命令放行给 DefWindowProc。
            const command = Number(lParam) & 0xffff
            if (command === api.SC_MINIMIZE) {
              state.minimized = true
              state.onMinimized?.()
            }
            break
          }
          case api.WM_ACTIVATE: {
            // 任务栏点回来时，系统会先发 WM_ACTIVATE。
            // 窗口这时还处于最小化状态，要把它恢复出来，
            // 否则窗口被激活了却还缩在任务栏里（看不见）。
            if (state.minimized === true && (Number(wParam) & 0xffff) !== api.WA_INACTIVE) {
              state.minimized = false
              state.onRestored?.()
              // 分层窗口的像素靠 UpdateLayeredWindow 推上去，
              // 恢复后必须重新推一帧。
              if (layered && state.visible) render(state.x, state.y)
            }
            break
          }
          case api.WM_GETMINMAXINFO: {
            if (state.minWidth === undefined || state.minHeight === undefined) break
            try {
              const info = api.koffi.decode(lParam, 'QA_MINMAXINFO')
              info.ptMinTrackSize = { x: state.minWidth, y: state.minHeight }
              api.koffi.encode(lParam, 'QA_MINMAXINFO', info)
              return 0
            } catch {
              break
            }
          }
          case api.WM_CAPTURECHANGED: {
            // 抓取被别处抢走：拖动状态必须作废，否则会一直跟着鼠标动。
            state.onCaptureLost?.()
            return 0
          }
          case api.WM_LBUTTONDOWN: {
            // 按下也记一笔：有些情况下只有 down 没有 up，日志能区分这两种。
            state.onDown?.(decodeLParamPoint(lParam))
            return 0
          }
          case api.WM_MOUSEMOVE: {
            // TrackMouseEvent 是一次性的：每次进入窗口后要重新挂一次，
            // 否则收不到 WM_MOUSELEAVE，"悬停"就永远退不掉。
            if (!state.trackingLeave) {
              state.trackingLeave = true
              try {
                const slot = api.koffi.alloc('QA_TRACKMOUSEEVENT', 1)
                api.koffi.encode(slot, 'QA_TRACKMOUSEEVENT', {
                  cbSize: api.koffi.sizeof('QA_TRACKMOUSEEVENT'),
                  dwFlags: api.TME_LEAVE,
                  hwndTrack: hwnd,
                  dwHoverTime: 0,
                })
                api.TrackMouseEvent(slot)
                api.koffi.free(slot)
              } catch {
                /* 挂不上就退回「移动时自己判断」 */
              }
            }
            state.onMouseMove?.(decodeLParamPoint(lParam))
            return 0
          }
          case api.WM_MOUSELEAVE: {
            state.trackingLeave = false
            state.onMouseLeave?.()
            return 0
          }
          case api.WM_SETCURSOR: {
            // 只在客户区接管；非客户区（标题栏拖动、边框）交回系统。
            if ((Number(lParam) & 0xffff) !== api.HTCLIENT) break
            let cursor = state.cursor
            // WM_SETCURSOR 早于 WM_MOUSEMOVE 到达，用缓存的悬停状态会慢一拍
            // （光标停在上一个控件上）。这里按当前光标位置实时判定。
            if (typeof state.cursorFor === 'function') {
              try {
                const raw = [0, 0]
                api.GetCursorPos(raw)
                const rect = readWindowRect(api, hwnd)
                const point = rect === undefined
                  ? { x: raw[0], y: raw[1] }
                  : { x: raw[0] - rect.left, y: raw[1] - rect.top }
                const live = state.cursorFor(point)
                if (live !== undefined) cursor = live
              } catch {
                /* 用缓存值兜底 */
              }
            }
            api.SetCursor(cursor ?? arrowCursor)
            return 1
          }
          case api.WM_LBUTTONUP: {
            const point = decodeLParamPoint(lParam)
            state.onClick?.(point)
            return 0
          }
          case api.WM_RBUTTONUP: {
            // 右键：截图时用来取消（微信/QQ 的截图也是右键取消）。
            state.onRightClick?.(decodeLParamPoint(lParam))
            return 0
          }
          case api.WM_MOUSEWHEEL: {
            state.onWheel?.(decodeWheelDelta(wParam))
            return 0
          }
          case api.WM_KEYDOWN: {
            state.onKey?.(Number(wParam))
            return 0
          }
          case api.WM_CHAR: {
            // WM_CHAR 才是「字符」：WM_KEYDOWN 只给虚拟键码，
            // 中文、标点、大小写都得靠它（输入法合成出来的也是走这里）。
            state.onChar?.(Number(wParam))
            return 0
          }
          case api.WM_KILLFOCUS: {
            // 焦点没了就不要再收字：输入框的光标也要灭掉。
            state.onBlur?.()
            return 0
          }
          case api.WM_CLOSE:
          case api.WM_DESTROY:
            return api.DefWindowProcW(hwnd, message, wParam, lParam)
          default:
            break
        }
        return api.DefWindowProcW(hwnd, message, wParam, lParam)
      },
    }

    instances.set(String(hwnd), state)

    return {
      hwnd,
      get width() {
        return state.width
      },
      get height() {
        return state.height
      },
      get x() {
        return state.x
      },
      get y() {
        return state.y
      },
      show(x, y, width = state.width, height = state.height, radius = state.radius) {
        state.width = width
        state.height = height
        state.radius = radius
        state.x = Math.round(x)
        state.y = Math.round(y)
        state.visible = true
        // 从最小化恢复时要把 minimized 清掉，否则之后不再推帧。
        state.minimized = false
        if (layered) {
          // 分层窗口由 UpdateLayeredWindow 同时负责尺寸与位置。
          render(state.x, state.y)
          api.ShowWindow(hwnd, api.SW_SHOWNOACTIVATE)
        } else {
          api.SetWindowPos(
            hwnd,
            BigInt(api.HWND_TOPMOST),
            state.x,
            state.y,
            Math.round(width),
            Math.round(height),
            api.SWP_SHOWWINDOW | api.SWP_NOACTIVATE,
          )
          api.InvalidateRect(hwnd, null, true)
        }
      },
      hide() {
        state.visible = false
        api.ShowWindow(hwnd, api.SW_HIDE)
      },
      /**
       * 收进任务栏（最小化）。
       *
       * 窗口还在，只是缩到任务栏上去了：内容不丢，
       * 用户从任务栏点一下就能回来。任务栏按钮靠 WS_EX_APPWINDOW。
       */
      minimize() {
        if (state.minimized === true) return
        state.minimized = true
        try {
          api.ShowWindow(hwnd, api.SW_MINIMIZE)
        } catch {
          /* ignore */
        }
      },
      /** 从任务栏恢复。 */
      restore() {
        state.minimized = false
        try {
          api.ShowWindow(hwnd, api.SW_RESTORE)
        } catch {
          /* ignore */
        }
        // 分层窗口的像素是 UpdateLayeredWindow 推上去的，
        // 恢复之后必须重新推一帧，否则屏幕上还是空的。
        if (layered && state.visible) render(state.x, state.y)
      },
      /** 当前是否收在任务栏里。 */
      get isMinimized() {
        return state.minimized === true
      },
      move(x, y) {
        state.x = Math.round(x)
        state.y = Math.round(y)
        if (layered) {
          render(state.x, state.y)
          return
        }
        api.SetWindowPos(
          hwnd,
          BigInt(api.HWND_TOPMOST),
          state.x,
          state.y,
          0,
          0,
          api.SWP_NOSIZE | api.SWP_NOACTIVATE | api.SWP_SHOWWINDOW,
        )
      },
      resize(width, height) {
        state.width = width
        state.height = height
        if (layered) {
          render(state.x, state.y)
          return
        }
        api.SetWindowPos(
          hwnd,
          BigInt(api.HWND_TOPMOST),
          0,
          0,
          Math.round(width),
          Math.round(height),
          api.SWP_NOMOVE | api.SWP_NOACTIVATE | api.SWP_SHOWWINDOW,
        )
        api.InvalidateRect(hwnd, null, true)
      },
      repaint() {
        if (layered) {
          if (state.visible) render(state.x, state.y)
          return
        }
        api.InvalidateRect(hwnd, null, true)
        api.UpdateWindow(hwnd)
      },
      /** 设置悬停光标（传 undefined 恢复默认箭头）。 */
      setCursor(cursor) {
        state.cursor = cursor
      },
      /**
       * 抓住鼠标。拖动缩放/滚动条时必须调用：
       * 不抓取的话，光标一离开窗口就收不到 WM_MOUSEMOVE 和 WM_LBUTTONUP，
       * 拖动会"冻"在原地。
       */
      capture() {
        try {
          api.SetCapture(hwnd)
        } catch {
          /* ignore */
        }
      },
      releaseCapture() {
        try {
          if (String(api.GetCapture()) === String(hwnd)) api.ReleaseCapture()
        } catch {
          /* ignore */
        }
      },
      setRegion(region) {
        api.SetWindowRgn(hwnd, region, true)
      },
      /** 兼容旧调用：分层窗口不需要窗口区域，圆角由 alpha 遮罩实现。 */
      setRoundedRegion(radius) {
        if (layered) {
          state.radius = radius
          return
        }
        try {
          const r = Math.max(1, Math.round(radius))
          const region = api.CreateRoundRectRgn(0, 0, state.width + 1, state.height + 1, r * 2, r * 2)
          if (region === null || region === undefined) return
          // SetWindowRgn 成功后区域归系统所有，不能自己 DeleteObject。
          if (api.SetWindowRgn(hwnd, region, true) === 0) api.DeleteObject(region)
        } catch {
          /* 圆角失败不影响可用性 */
        }
      },
      close() {
        instances.delete(String(hwnd))
        surface?.dispose()
        surface = null
        try {
          api.DestroyWindow(hwnd)
        } catch {
          /* 已经没了 */
        }
      },
    }
  }

  /** 抽干待处理的窗口消息。返回是否有消息被处理。 */
  function pump() {
    let handled = false
    while (true) {
      const got = api.PeekMessageW(messageSlot, null, 0, 0, 1 /* PM_REMOVE */)
      if (!got) break
      handled = true
      api.TranslateMessage(messageSlot)
      api.DispatchMessageW(messageSlot)
    }
    return handled
  }

  return { create, pump }
}

/** 轮询式主循环：每 tick 抽一次消息，然后让出事件循环。 */
export async function runLoop(kit, tick, intervalMs = 8) {
  while (true) {
    kit.pump()
    if (tick !== undefined) await tick()
    await sleep(intervalMs)
  }
}
