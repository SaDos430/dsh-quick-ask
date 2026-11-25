/**
 * 冒烟测试：不依赖 DSH 宿主，直接起一个窗口并画点东西。
 * 用法：node companion/smoke.mjs
 */
import { createApi, declareDpiAwareness, wideString } from './win32.mjs'
import { createWindowKit, runLoop } from './window.mjs'
import { sleep } from './util.mjs'

const api = createApi()
declareDpiAwareness(api)

const kit = createWindowKit(api)

const win = kit.create({
  className: 'DshQuickAskSmoke',
  width: 360,
  height: 160,
  onPaint({ hdc }) {
    const brush = api.CreateSolidBrush(0x00201a24)
    api.FillRect(hdc, { left: 0, top: 0, right: 360, bottom: 160 }, brush)
    api.DeleteObject(brush)
    api.SetBkMode(hdc, api.TRANSPARENT)
    api.SetTextColor(hdc, 0x00e8e8e8)
    const font = api.CreateFontW(
      -18, 0, 0, 0, api.FW_NORMAL, 0, 0, 0, api.DEFAULT_CHARSET,
      api.OUT_DEFAULT_PRECIS, api.CLIP_DEFAULT_PRECIS, api.CLEARTYPE_QUALITY, 0,
      wideString('Microsoft YaHei UI'),
    )
    const old = api.SelectObject(hdc, font)
    const text = Buffer.from('dsh-quick-ask 冒烟测试 OK', 'utf16le')
    api.DrawTextW(
      hdc,
      text,
      text.length / 2,
      { left: 12, top: 12, right: 348, bottom: 148 },
      api.DT_LEFT | api.DT_WORDBREAK | api.DT_NOPREFIX,
    )
    api.SelectObject(hdc, old)
    api.DeleteObject(font)
  },
})

const cursor = [0, 0]
api.GetCursorPos(cursor)
win.show(120, 120)
console.log('window created, hwnd =', String(win.hwnd))
console.log('cursor =', cursor)

let ticks = 0
await runLoop(kit, async () => {
  ticks++
  if (ticks === 30) {
    console.log('pumping ok, closing')
    win.close()
    process.exit(0)
  }
}, 16)
