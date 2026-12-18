/**
 * Win32 绑定层：koffi FFI + 一层薄封装。
 *
 * 只依赖 koffi 一个原生模块，而 koffi **不在插件依赖里** —— 它从 DSH 安装目录借
 * （`DSH_QA_HOST_ENTRY` 指向宿主 CLI 入口，沿目录往上找到 node_modules/koffi）。
 * 这样装插件时不需要任何构建脚本授权。
 */

import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'

const require = createRequire(import.meta.url)

/** 沿目录往上找 `node_modules/koffi`，返回包目录。 */
function findKoffiPackage(startPath) {
  const candidates = []
  if (startPath) {
    let dir = path.dirname(path.resolve(startPath))
    for (let i = 0; i < 12; i++) {
      candidates.push(path.join(dir, 'node_modules', 'koffi'))
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, 'package.json'))) return dir
    } catch {
      /* keep looking */
    }
  }
  return undefined
}

let koffiInstance

/** 载入 koffi。找不到就抛错，由伴生进程上报给宿主。 */
export function loadKoffi() {
  if (koffiInstance !== undefined) return koffiInstance
  const packageDir = findKoffiPackage(process.env.DSH_QA_HOST_ENTRY)
  try {
    if (packageDir !== undefined) {
      const entry = path.join(packageDir, 'index.js')
      koffiInstance = require(entry)
    } else {
      koffiInstance = require('koffi')
    }
  } catch (error) {
    throw new Error(
      `koffi 不可用（${error instanceof Error ? error.message : String(error)}）。` +
        '它应当来自 DSH 安装目录下的 node_modules/koffi。',
    )
  }
  return koffiInstance
}

const DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4

/**
 * 建立 Win32 API 绑定。
 *
 * 所有坐标一律使用**物理像素**：伴生进程自己声明 PER_MONITOR_AWARE_V2，
 * 于是 GetCursorPos 与 UI Automation 的矩形都在同一坐标系里，不需要再做 DIP 换算
 * （dsh-orb 需要换算，是因为它把坐标交给了用 DIP 的 Electron）。
 */
export function createApi() {
  const koffi = loadKoffi()
  const user32 = koffi.load('user32.dll')
  const gdi32 = koffi.load('gdi32.dll')
  const kernel32 = koffi.load('kernel32.dll')

  koffi.struct('QA_POINT', { x: 'int32', y: 'int32' })
  koffi.struct('QA_RECT', { left: 'int32', top: 'int32', right: 'int32', bottom: 'int32' })
  koffi.struct('QA_MONITORINFO', {
    cbSize: 'uint32',
    rcMonitor: 'QA_RECT',
    rcWork: 'QA_RECT',
    dwFlags: 'uint32',
  })
  koffi.struct('QA_MSG', {
    hwnd: 'void*',
    message: 'uint32',
    wParam: 'uintptr',
    lParam: 'intptr',
    time: 'uint32',
    pt: 'QA_POINT',
  })
  koffi.struct('QA_MINMAXINFO', {
    ptReserved: 'QA_POINT',
    ptMaxSize: 'QA_POINT',
    ptMaxPosition: 'QA_POINT',
    ptMinTrackSize: 'QA_POINT',
    ptMaxTrackSize: 'QA_POINT',
  })
  // ---- 分层窗口（逐像素 alpha）用到的结构体 ----
  koffi.struct('QA_SIZE', { cx: 'int32', cy: 'int32' })
  koffi.struct('QA_TRACKMOUSEEVENT', {
    cbSize: 'uint32',
    dwFlags: 'uint32',
    hwndTrack: 'void*',
    dwHoverTime: 'uint32',
  })
  koffi.struct('QA_BLENDFUNCTION', {
    BlendOp: 'uint8',
    BlendFlags: 'uint8',
    SourceConstantAlpha: 'uint8',
    AlphaFormat: 'uint8',
  })
  koffi.struct('QA_BITMAPINFOHEADER', {
    biSize: 'uint32',
    biWidth: 'int32',
    biHeight: 'int32',
    biPlanes: 'uint16',
    biBitCount: 'uint16',
    biCompression: 'uint32',
    biSizeImage: 'uint32',
    biXPelsPerMeter: 'int32',
    biYPelsPerMeter: 'int32',
    biClrUsed: 'uint32',
    biClrImportant: 'uint32',
  })
  koffi.struct('QA_WNDCLASSEX', {
    cbSize: 'uint32',
    style: 'uint32',
    lpfnWndProc: 'void*',
    cbClsExtra: 'int32',
    cbWndExtra: 'int32',
    hInstance: 'void*',
    hIcon: 'void*',
    hCursor: 'void*',
    hbrBackground: 'void*',
    lpszMenuName: 'uint16*',
    lpszClassName: 'uint16*',
    hIconSm: 'void*',
  })

  const api = {
    koffi,

    // ---- DPI / 窗口样式常量 ----
    WS_POPUP: 0x80000000,
    WS_VISIBLE: 0x10000000,
    WS_CHILD: 0x40000000,
    WS_CLIPCHILDREN: 0x02000000,
    WS_EX_LAYERED: 0x00080000,
    WS_EX_TOOLWINDOW: 0x00000080,
    /**
     * 让窗口在任务栏上有一个按钮。
     *
     * WS_POPUP 默认**不**在任务栏上出现（这是设计如此，不是 bug）。
     * 想要任务栏按钮就必须显式加 WS_EX_APPWINDOW，
     * 这样用户才能把面板收起来、之后从任务栏点回来。
     */
    WS_EX_APPWINDOW: 0x00040000,
    WS_EX_TOPMOST: 0x00000008,
    WS_EX_NOACTIVATE: 0x08000000,
    SW_SHOWNOACTIVATE: 4,
    SW_HIDE: 0,
    /** 收进任务栏（最小化）。 */
    SW_MINIMIZE: 6,
    /** 从最小化恢复。 */
    SW_RESTORE: 9,
    HWND_TOPMOST: -1,
    SWP_NOSIZE: 0x0001,
    SWP_NOMOVE: 0x0002,
    SWP_NOACTIVATE: 0x0010,
    SWP_SHOWWINDOW: 0x0040,

    // ---- 窗口过程与消息 ----
    WM_DESTROY: 0x0002,
    WM_CLOSE: 0x0010,
    WM_MOVE: 0x0003,
    WM_SIZE: 0x0005,
    WM_GETMINMAXINFO: 0x0024,
    WM_CAPTURECHANGED: 0x0215,
    WM_PAINT: 0x000F,
    WM_ERASEBKGND: 0x0014,
    WM_NCHITTEST: 0x0084,
    WM_NCLBUTTONDOWN: 0x00A1,
    WM_LBUTTONUP: 0x0202,
    WM_LBUTTONDOWN: 0x0201,
    /** 右键按下 / 松开：截图时用来取消。 */
    WM_RBUTTONDOWN: 0x0204,
    WM_RBUTTONUP: 0x0205,
    WM_MOUSEMOVE: 0x0200,
    WM_MOUSELEAVE: 0x02A3,
    WM_SETCURSOR: 0x0020,
    /** TrackMouseEvent 的 TME_LEAVE：鼠标离开窗口时发 WM_MOUSELEAVE。 */
    TME_LEAVE: 0x00000002,
    WM_MOUSEWHEEL: 0x020A,
    WM_KEYDOWN: 0x0100,
    WM_CHAR: 0x0102,
    /** 窗口失去键盘焦点：追问框的光标要跟着灭掉。 */
    WM_KILLFOCUS: 0x0008,
    WM_TIMER: 0x0113,
    WM_QUIT: 0x0012,
    /** 系统命令（最小化 / 还原 / 关闭都走这里）。 */
    WM_SYSCOMMAND: 0x0112,
    SC_MINIMIZE: 0xF020,
    SC_RESTORE: 0xF120,
    /** 窗口被激活 / 失去激活。任务栏点回来时先收到 WM_ACTIVATE。 */
    WM_ACTIVATE: 0x0006,
    /** WM_ACTIVATE 的 wParam：WA_INACTIVE = 0。 */
    WA_INACTIVE: 0,
    /** WM_SIZE 的尺寸类型：最小化了 / 还原了。 */
    SIZE_MINIMIZED: 1,
    SIZE_RESTORED: 0,
    HTCLIENT: 1,
    HTCAPTION: 2,
    HTLEFT: 10,
    HTRIGHT: 11,
    HTTOP: 12,
    HTTOPLEFT: 13,
    HTTOPRIGHT: 14,
    HTBOTTOM: 15,
    HTBOTTOMLEFT: 16,
    HTBOTTOMRIGHT: 17,

    // ---- GDI ----
    TRANSPARENT: 1,
    OPAQUE: 2,
    DT_LEFT: 0x00000000,
    DT_WORDBREAK: 0x00000010,
    DT_NOPREFIX: 0x00000800,
    DT_SINGLELINE: 0x00000020,
    DT_CENTER: 0x00000001,
    DT_VCENTER: 0x00000004,
    DT_END_ELLIPSIS: 0x00008000,
    FW_NORMAL: 400,
    FW_BOLD: 700,
    CLEARTYPE_QUALITY: 5,
    ANTIALIASED_QUALITY: 4,
    DEFAULT_CHARSET: 1,
    OUT_DEFAULT_PRECIS: 0,
    CLIP_DEFAULT_PRECIS: 0,
    BI_RGB: 0,
    DIB_RGB_COLORS: 0,
    SRCCOPY: 0x00CC0020,
    WM_ENABLE: 0x000A,
    /** GetStockObject：透明画刷，画矩形时只描边不填充。 */
    NULL_BRUSH: 5,
    /** LoadCursorW：十字光标（截图用）。 */
    IDC_CROSS: 32651,

    // ---- 虚拟屏幕（多显示器合并）----
    SM_XVIRTUALSCREEN: 76,
    SM_YVIRTUALSCREEN: 77,
    SM_CXVIRTUALSCREEN: 78,
    SM_CYVIRTUALSCREEN: 79,

    // ---- 键盘 ----
    VK_LBUTTON: 0x01,
    VK_CONTROL: 0x11,
    VK_C: 0x43,
    KEYEVENTF_KEYUP: 0x0002,
    KEYEVENTF_SCANCODE: 0x0008,

    // ---- 剪贴板 ----
    CF_UNICODETEXT: 13,
    GMEM_MOVEABLE: 0x0002,

    // ---- 函数 ----
    SetProcessDpiAwarenessContext: user32.func(
      'intptr __stdcall SetProcessDpiAwarenessContext(intptr value)',
    ),
    GetCursorPos: user32.func('bool __stdcall GetCursorPos(_Out_ int32_t *point)'),
    GetAsyncKeyState: user32.func('short __stdcall GetAsyncKeyState(int vKey)'),
    GetForegroundWindow: user32.func('void* __stdcall GetForegroundWindow()'),
    GetWindowThreadProcessId: user32.func(
      'uint32 __stdcall GetWindowThreadProcessId(void *hWnd, _Out_ uint32 *processId)',
    ),
    GetClassNameW: user32.func('int __stdcall GetClassNameW(void *hWnd, _Out_ uint16_t *name, int maxCount)'),
    IsWindowVisible: user32.func('bool __stdcall IsWindowVisible(void *hWnd)'),
    IsIconic: user32.func('bool __stdcall IsIconic(void *hWnd)'),
    SetForegroundWindow: user32.func('bool __stdcall SetForegroundWindow(void *hWnd)'),

    // WNDCLASSEX 按值传：Win64 ABI 下大结构体本来就是「隐藏指针」传参，
    // 与 Win32 的 `RegisterClassExW(WNDCLASSEX*)` ABI 完全一致。
    RegisterClassExW: user32.func('uint16 __stdcall RegisterClassExW(QA_WNDCLASSEX windowClass)'),
    CreateWindowExW: user32.func(
      'void* __stdcall CreateWindowExW(uint32 exStyle, const uint16_t *className, const uint16_t *title,' +
        ' uint32 style, int32_t x, int32_t y, int32_t width, int32_t height, void *parent, void *menu,' +
        ' void *instance, void *param)',
    ),
    DestroyWindow: user32.func('bool __stdcall DestroyWindow(void *hWnd)'),
    ShowWindow: user32.func('bool __stdcall ShowWindow(void *hWnd, int command)'),
    SetWindowPos: user32.func(
      'bool __stdcall SetWindowPos(void *hWnd, void *insertAfter, int32_t x, int32_t y, int32_t width,' +
        ' int32_t height, uint32 flags)',
    ),
    SetWindowLongPtrW: user32.func(
      'intptr __stdcall SetWindowLongPtrW(void *hWnd, int index, intptr value)',
    ),
    GetWindowLongPtrW: user32.func('intptr __stdcall GetWindowLongPtrW(void *hWnd, int index)'),
    DefWindowProcW: user32.func('intptr __stdcall DefWindowProcW(void *hWnd, uint32 message, uintptr wParam, intptr lParam)'),
    PostMessageW: user32.func('bool __stdcall PostMessageW(void *hWnd, uint32 message, uintptr wParam, intptr lParam)'),
    PostQuitMessage: user32.func('void __stdcall PostQuitMessage(int exitCode)'),
    GetMessageW: user32.func('bool __stdcall GetMessageW(QA_MSG *msg, void *hWnd, uint32 filterMin, uint32 filterMax)'),
    PeekMessageW: user32.func(
      'bool __stdcall PeekMessageW(QA_MSG *msg, void *hWnd, uint32 filterMin, uint32 filterMax, uint32 remove)',
    ),
    TranslateMessage: user32.func('bool __stdcall TranslateMessage(QA_MSG *msg)'),
    DispatchMessageW: user32.func('intptr __stdcall DispatchMessageW(QA_MSG *msg)'),
    InvalidateRect: user32.func('bool __stdcall InvalidateRect(void *hWnd, void *rect, bool erase)'),
    UpdateWindow: user32.func('bool __stdcall UpdateWindow(void *hWnd)'),
    GetClientRect: user32.func('bool __stdcall GetClientRect(void *hWnd, QA_RECT *rect)'),
    GetWindowRect: user32.func('bool __stdcall GetWindowRect(void *hWnd, QA_RECT *rect)'),
    GetDC: user32.func('void* __stdcall GetDC(void *hWnd)'),
    ReleaseDC: user32.func('int __stdcall ReleaseDC(void *hWnd, void *hdc)'),
    ValidateRect: user32.func('bool __stdcall ValidateRect(void *hWnd, QA_RECT *rect)'),
    MonitorFromPoint: user32.func('void* __stdcall MonitorFromPoint(QA_POINT point, uint32 flags)'),
    GetMonitorInfoW: user32.func('bool __stdcall GetMonitorInfoW(void *monitor, QA_MONITORINFO *info)'),
    GetSystemMetrics: user32.func('int __stdcall GetSystemMetrics(int index)'),
    GetKeyboardState: user32.func('bool __stdcall GetKeyboardState(_Out_ uint8_t *state)'),
    UpdateLayeredWindow: user32.func(
      'bool __stdcall UpdateLayeredWindow(void *hWnd, void *dstDc, QA_POINT *dstPoint, QA_SIZE *size,' +
        ' void *srcDc, QA_POINT *srcPoint, uint32 colorKey, QA_BLENDFUNCTION *blend, uint32 flags)',
    ),
    GetModuleHandleW: kernel32.func('void* __stdcall GetModuleHandleW(const uint16_t *name)'),
    SetTimer: user32.func('uintptr __stdcall SetTimer(void *hWnd, uintptr id, uint32 ms, void *callback)'),
    KillTimer: user32.func('bool __stdcall KillTimer(void *hWnd, uintptr id)'),
    TrackMouseEvent: user32.func('bool __stdcall TrackMouseEvent(QA_TRACKMOUSEEVENT *event)'),
    LoadCursorW: user32.func('void* __stdcall LoadCursorW(void *instance, intptr name)'),
    SetCursor: user32.func('void* __stdcall SetCursor(void *cursor)'),
    SetCapture: user32.func('void* __stdcall SetCapture(void *hWnd)'),
    ReleaseCapture: user32.func('bool __stdcall ReleaseCapture()'),
    GetCapture: user32.func('void* __stdcall GetCapture()'),

    CreateCompatibleDC: gdi32.func('void* __stdcall CreateCompatibleDC(void *hdc)'),
    CreateCompatibleBitmap: gdi32.func('void* __stdcall CreateCompatibleBitmap(void *hdc, int32_t width, int32_t height)'),
    CreateDIBSection: gdi32.func(
      'void* __stdcall CreateDIBSection(void *hdc, QA_BITMAPINFOHEADER *header, uint32 usage,' +
        ' _Out_ void **bits, void *section, uint32 offset)',
    ),
    GdiFlush: gdi32.func('bool __stdcall GdiFlush()'),
    DeleteDC: gdi32.func('bool __stdcall DeleteDC(void *hdc)'),
    SelectObject: gdi32.func('void* __stdcall SelectObject(void *hdc, void *obj)'),
    DeleteObject: gdi32.func('bool __stdcall DeleteObject(void *obj)'),
    CreateSolidBrush: gdi32.func('void* __stdcall CreateSolidBrush(uint32 color)'),
    GetStockObject: gdi32.func('void* __stdcall GetStockObject(int index)'),
    CreatePen: gdi32.func('void* __stdcall CreatePen(int style, int width, uint32 color)'),
    CreateFontW: gdi32.func(
      'void* __stdcall CreateFontW(int32_t height, int32_t width, int32_t escapement, int32_t orientation,' +
        ' int32_t weight, uint32 italic, uint32 underline, uint32 strikeOut, uint32 charSet,' +
        ' uint32 outputPrecision, uint32 clipPrecision, uint32 quality, uint32 pitchAndFamily, const uint16_t *face)',
    ),
    GetTextExtentPoint32W: gdi32.func(
      'bool __stdcall GetTextExtentPoint32W(void *hdc, const uint16_t *text, int count, QA_SIZE *size)',
    ),
    SetBkMode: gdi32.func('int __stdcall SetBkMode(void *hdc, int mode)'),
    SetTextColor: gdi32.func('uint32 __stdcall SetTextColor(void *hdc, uint32 color)'),
    DrawTextW: user32.func(
      'int __stdcall DrawTextW(void *hdc, const uint16_t *text, int count, QA_RECT *rect, uint32 format)',
    ),
    FillRect: user32.func('int __stdcall FillRect(void *hdc, QA_RECT *rect, void *brush)'),
    Rectangle: gdi32.func('bool __stdcall Rectangle(void *hdc, int32_t left, int32_t top, int32_t right, int32_t bottom)'),
    RoundRect: gdi32.func(
      'bool __stdcall RoundRect(void *hdc, int32_t left, int32_t top, int32_t right, int32_t bottom, int32_t width, int32_t height)',
    ),
    SaveDC: gdi32.func('int __stdcall SaveDC(void *hdc)'),
    RestoreDC: gdi32.func('int __stdcall RestoreDC(void *hdc, int savedDc)'),
    IntersectClipRect: gdi32.func(
      'int __stdcall IntersectClipRect(void *hdc, int32_t left, int32_t top, int32_t right, int32_t bottom)',
    ),
    MoveToEx: gdi32.func('bool __stdcall MoveToEx(void *hdc, int32_t x, int32_t y, void *point)'),
    LineTo: gdi32.func('bool __stdcall LineTo(void *hdc, int32_t x, int32_t y)'),
    CreateRectRgn: gdi32.func('void* __stdcall CreateRectRgn(int32_t left, int32_t top, int32_t right, int32_t bottom)'),
    CreateRoundRectRgn: gdi32.func(
      'void* __stdcall CreateRoundRectRgn(int32_t left, int32_t top, int32_t right, int32_t bottom, int32_t width, int32_t height)',
    ),
    SetWindowRgn: user32.func('int __stdcall SetWindowRgn(void *hWnd, void *region, bool redraw)'),
    GetDpiForWindow: user32.func('uint32 __stdcall GetDpiForWindow(void *hWnd)'),

    // ---- 截图 / 图片 ----
    BitBlt: gdi32.func(
      'bool __stdcall BitBlt(void *hdcDest, int32_t xDest, int32_t yDest, int32_t wDest, int32_t hDest,' +
        ' void *hdcSrc, int32_t xSrc, int32_t ySrc, uint32 rop)',
    ),
    // 把一块 32bpp DIB 像素直接铺到 hdc 的指定位置（图片绘制用）。
    SetDIBitsToDevice: gdi32.func(
      'int __stdcall SetDIBitsToDevice(void *hdc, int32_t xDest, int32_t yDest, uint32_t w, uint32_t h,' +
        ' int32_t xSrc, int32_t ySrc, uint32_t StartScan, uint32_t cLines, void *lpvBits, void *lpbmi, uint32_t ColorUse)',
    ),
    // 整屏像素搬进原生内存靠 koffi 的 encode（收 Uint8Array），不用 RtlMoveMemory。

    GlobalAlloc: kernel32.func('void* __stdcall GlobalAlloc(uint32 flags, uintptr bytes)'),
    GlobalLock: kernel32.func('void* __stdcall GlobalLock(void *handle)'),
    GlobalUnlock: kernel32.func('bool __stdcall GlobalUnlock(void *handle)'),
    GlobalFree: kernel32.func('void* __stdcall GlobalFree(void *handle)'),
    GlobalSize: kernel32.func('uintptr __stdcall GlobalSize(void *handle)'),

    OpenClipboard: user32.func('bool __stdcall OpenClipboard(void *owner)'),
    CloseClipboard: user32.func('bool __stdcall CloseClipboard()'),
    EmptyClipboard: user32.func('bool __stdcall EmptyClipboard()'),
    GetClipboardData: user32.func('void* __stdcall GetClipboardData(uint32 format)'),
    SetClipboardData: user32.func('void* __stdcall SetClipboardData(uint32 format, void *data)'),
    GetClipboardSequenceNumber: user32.func('uint32 __stdcall GetClipboardSequenceNumber()'),

    keybd_event: user32.func('void __stdcall keybd_event(uint8 virtualKey, uint8 scanCode, uint32 flags, uintptr extraInfo)'),
    MapVirtualKeyW: user32.func('uint32 __stdcall MapVirtualKeyW(uint32 code, uint32 mapType)'),
  }

  return api
}

/** 宽字符串缓冲区（Win32 的 W 版 API 要的是 UTF-16 指针，不是 JS 字符串）。 */
export function wideString(text) {
  return Buffer.from(`${text}\0`, 'utf16le')
}

/**
 * 分配一块原生内存并写入结构体，返回指针。
 * 调用方负责 `koffi.free(ptr)`。
 */
export function structPtr(koffi, type, value) {
  const ptr = koffi.alloc(type, 1)
  koffi.encode(ptr, type, value)
  return ptr
}

/** 声明 PER_MONITOR_AWARE_V2。必须在创建任何窗口之前调用。返回是否成功。 */
export function declareDpiAwareness(api) {
  try {
    return api.SetProcessDpiAwarenessContext(BigInt(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)) !== 0
  } catch {
    /* 老系统上会失败，坐标会落在系统 DPI 虚拟化里 */
    return false
  }
}

/**
 * 读某个物理点所在显示器的工作区（用来把窗口夹在屏幕内）。
 *
 * 注意：koffi 对「结构体指针」出参**不会**自动把结果写回 JS 对象，
 * 必须自己 alloc 一块原生内存、调用、再 decode 读回来。
 * （踩过：直接传 JS 对象进去，读回来永远是零。）
 */
export function readWorkArea(api, x, y) {
  try {
    const monitor = api.MonitorFromPoint({ x, y }, 2 /* MONITOR_DEFAULTTONEAREST */)
    if (monitor === null || monitor === undefined) return undefined
    const koffi = api.koffi
    const slot = koffi.alloc('QA_MONITORINFO', 1)
    try {
      koffi.encode(slot, 'QA_MONITORINFO', {
        cbSize: koffi.sizeof('QA_MONITORINFO'),
        rcMonitor: { left: 0, top: 0, right: 0, bottom: 0 },
        rcWork: { left: 0, top: 0, right: 0, bottom: 0 },
        dwFlags: 0,
      })
      if (api.GetMonitorInfoW(monitor, slot) === false) return undefined
      const info = koffi.decode(slot, 'QA_MONITORINFO')
      const work = info.rcWork
      if (work === undefined || work.right <= work.left || work.bottom <= work.top) return undefined
      return work
    } finally {
      koffi.free(slot)
    }
  } catch {
    return undefined
  }
}

/**
 * 读窗口矩形（屏幕坐标）。
 *
 * 注意 `WM_NCHITTEST` 的 lParam 是**屏幕坐标**，而命中测试用的是客户区坐标，
 * 必须先用这个换算，否则永远判不到标题栏。
 */
export function readWindowRect(api, hwnd) {
  try {
    const koffi = api.koffi
    const slot = koffi.alloc('QA_RECT', 1)
    try {
      koffi.encode(slot, 'QA_RECT', { left: 0, top: 0, right: 0, bottom: 0 })
      if (api.GetWindowRect(hwnd, slot) === false) return undefined
      const rect = koffi.decode(slot, 'QA_RECT')
      if (rect.right <= rect.left || rect.bottom <= rect.top) return undefined
      return rect
    } finally {
      koffi.free(slot)
    }
  } catch {
    return undefined
  }
}

/** 读窗口类名（判断是不是终端等特殊宿主时用）。 */
export function readWindowClassName(api, hwnd) {
  try {
    const buffer = Buffer.alloc(512)
    const length = api.GetClassNameW(hwnd, buffer, 256)
    if (length <= 0) return ''
    return buffer.toString('utf16le', 0, length * 2)
  } catch {
    return ''
  }
}
