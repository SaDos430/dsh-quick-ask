/**
 * DSH 安装目录的定位。
 *
 * 这些工具要用 Electron-as-node 跑，才能读 app.asar、才能加载 Electron ABI 的
 * koffi。而 app.asar 在 DSH 安装目录里，所以路径得跟得上每个人的安装位置。
 *
 * 优先级：
 *   1. `DSH_APP_DIR` —— 显式指定安装目录。
 *   2. `DSH_NODE_EXECUTABLE` —— DSH 自己会设这个（指向 Electron 可执行文件），
 *      取它的上级目录就是安装目录。在 DSH 的终端里跑时自动可用。
 *   3. 退回 `D:\DSH`。
 *
 * 注意别用 `DSH_HOME` —— 那个变量 DSH 自己已经占了，指向的是 `~\.dsh` 配置目录，
 * 不是安装目录。
 *
 * 换安装位置时：set DSH_APP_DIR=E:\Apps\DSH
 */

import path from 'node:path'

function resolveAppDir() {
  const explicit = process.env.DSH_APP_DIR
  if (explicit) return explicit
  const exe = process.env.DSH_NODE_EXECUTABLE
  if (exe) return path.dirname(exe)
  return 'D:\\DSH'
}

/** DSH 安装目录（里面有 DeepSeek Harness.exe 和 resources\app.asar）。 */
export const DSH_APP_DIR = resolveAppDir()

/** Electron 可执行文件（伴生进程用它启动）。 */
export const ELECTRON = process.env.DSH_NODE_EXECUTABLE ?? path.join(DSH_APP_DIR, 'DeepSeek Harness.exe')

/** app.asar 本身。 */
export const ASAR = path.join(DSH_APP_DIR, 'resources', 'app.asar')

/** app.asar 里 dsh 包所在的那一层。 */
export const ASAR_DSH = path.join(ASAR, 'dsh')

/** app.asar 里 @deepseek-ai 作用域。 */
export const ASAR_OFFICIAL = path.join(ASAR_DSH, 'node_modules', '@deepseek-ai')

/** 宿主入口（假宿主用它模拟 DSH 宿主）。 */
export const HOST_ENTRY = path.join(ASAR_OFFICIAL, 'dsh', 'lib', 'bin.js')

/** 去掉前缀，方便打印时只显示 asar 内的相对路径。 */
export function relativeToAsarDsh(file) {
  return file.startsWith(ASAR_DSH) ? file.slice(ASAR_DSH.length + 1) : file
}
