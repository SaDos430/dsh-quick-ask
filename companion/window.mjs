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
import { wideString } from './win32.mjs'

const GWLP_USERDATA = -21

export { wideString }
/** 从 lParam 里取出有符号坐标（多显示器下可能是负数）。 */
export function decodeLParamPoint(lParam) {
  const value = Number(lParam)
  const x = (value << 16) >> 16
  const y = (value >> 16) & 0xffff
  return { x, y }
}

/** 从 wParam 里取出有符号坐标（WM_MOUSEWHEEL 用）。 */
export function decodeWheelDelta(wParam) {
  return ((Number(wParam) >> 16) & 0xffff)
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
      hCursor: null,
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
   * @param {(delta: number) => void} [options.onWheel]
   * @param {(key: number) => void} [options.onKey]
   */
  function create(options) {
    const className = options.className
    registerClass(className)

    const hwnd = api.CreateWindowExW(
      options.activatable === true
        ? api.WS_EX_TOOLWINDOW | api.WS_EX_TOPMOST
        : api.WS_EX_TOOLWINDOW | api.WS_EX_TOPMOST | api.WS_EX_NOACTIVATE,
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

    const state = {
      hwnd,
      width: options.width,
      height: options.height,
      visible: false,
      onPaint: options.onPaint ?? (() => {}),
      onHitTest: options.onHitTest,
      onClick: options.onClick,
      onDown: options.onDown,
      onWheel: options.onWheel,
      onKey: options.onKey,
      handle(message, wParam, lParam) {
        switch (message) {
          case api.WM_PAINT: {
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
            const point = decodeLParamPoint(lParam)
            const code = state.onHitTest(point)
            if (typeof code === 'number') return code
            break
          }
          case api.WM_LBUTTONDOWN: {
            // 按下也记一笔：有些情况下只有 down 没有 up，日志能区分这两种。
            state.onDown?.(decodeLParamPoint(lParam))
            return 0
          }
          case api.WM_LBUTTONUP: {
            const point = decodeLParamPoint(lParam)
            state.onClick?.(point)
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
      show(x, y, width = state.width, height = state.height) {
        state.width = width
        state.height = height
        state.visible = true
        api.SetWindowPos(
          hwnd,
          BigInt(api.HWND_TOPMOST),
          Math.round(x),
          Math.round(y),
          Math.round(width),
          Math.round(height),
          api.SWP_SHOWWINDOW | api.SWP_NOACTIVATE,
        )
        api.InvalidateRect(hwnd, null, true)
      },
      hide() {
        state.visible = false
        api.ShowWindow(hwnd, api.SW_HIDE)
      },
      move(x, y) {
        api.SetWindowPos(
          hwnd,
          BigInt(api.HWND_TOPMOST),
          Math.round(x),
          Math.round(y),
          0,
          0,
          api.SWP_NOSIZE | api.SWP_NOACTIVATE | api.SWP_SHOWWINDOW,
        )
      },
      resize(width, height) {
        state.width = width
        state.height = height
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
        api.InvalidateRect(hwnd, null, true)
        api.UpdateWindow(hwnd)
      },
      setRegion(region) {
        api.SetWindowRgn(hwnd, region, true)
      },
      /**
       * 把窗口裁成圆角。不透明窗口靠窗口区域圆角，边缘会略硬（没有抗锯齿），
       * 换来的是不需要 UpdateLayeredWindow 那一整套逐像素 alpha。
       */
      setRoundedRegion(radius) {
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
