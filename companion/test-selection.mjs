/**
 * 取词测试：直接调 UIA 读当前选区。
 * 需要先在别的窗口里选中一段文字（例如记事本里 Ctrl+A）。
 */
import { createApi } from './win32.mjs'
import { createSelectionReader } from './selection.mjs'

const api = createApi()
const reader = createSelectionReader(api)

const started = Date.now()
const found = await reader.read()
console.log('elapsed ms =', Date.now() - started)
console.log('result =', JSON.stringify(found, null, 2))
reader.dispose()
process.exit(found === undefined ? 1 : 0)
