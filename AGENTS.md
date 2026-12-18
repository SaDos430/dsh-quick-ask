# dsh-quick-ask 插件开发提示

> 这份文件是给**任何**接手本插件的 agent（或新会话里的自己）看的开发规约。
> 动手改代码之前先读一遍，提交与打 tag 之前再读一遍。

## 硬约束（用户定，不可自行更改）

1. **安装任何插件之前先问用户。**
2. **不要按进程名杀进程。** 要用 `CommandLine` 匹配 `devhost\.mjs|companion\\main\.mjs`：
   ```powershell
   Get-CimInstance Win32_Process |
     Where-Object { $_.CommandLine -match 'devhost\.mjs|companion\\main\.mjs' } |
     ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
   ```
3. **`.ps1` 脚本必须纯 ASCII**（PowerShell 5.1 按 ANSI 读文件，中文会乱码/报错）。
4. **伴生进程必须以 Electron-as-node 启动**（`process.execPath` + `ELECTRON_RUN_AS_NODE=1`）。
   原因：koffi 只存在于 DSH 安装目录的 `app.asar` 里，且是 Electron ABI（149）；
   独立 `node.exe` 是 ABI 137，装不上。

## 版本号与提交信息规约

### 1. 版本号必须经用户同意

**不要自行拟定版本号。** 任何一次改动完成后，先问用户要不要发布新版本，以及用哪个号：

| 改动性质 | 建议的版本号形态 | 说明 |
|---|---|---|
| 做了新功能 / 有明显的行为变化 | `v0.X.0` | X 是下一个次版本号 |
| 只是小幅度修改、调整、修 bug | `v0.X.Y` | Y 是下一个修订号，X 沿用当前版本 |

提问时把**建议的完整版本号**写出来（例如「要不要定版本号为 v0.5.0？」），
用户确认后才改 `package.json`、才打 tag。没得到明确同意之前，
**不要**擅自改 `package.json` 的 `version`，也**不要**打 tag。

版本号改动一旦确定，这几处要同步：

- `package.json` 的 `version`
- `README.md` 顶部的「当前版本：**x.y.z**」
- `README.md` 里日志标记示例 `[dsh-quick-ask@x.y.z]`

### 2. git 里每个版本的描述用中文

**commit message 和 tag message 一律用中文。** 推荐沿用 Conventional Commits
的英文类型前缀，但描述部分写中文：

```
feat: 把对话拆成逐回合的独立对话框

fix: 修掉追问容器被涂成蓝块的问题
chore: 加入读取 DSH asar 的开发工具
docs: 补上分层窗口 alpha 的说明
```

tag message 同样用中文，例如：

```
git tag -a v0.4.0 -m "把对话拆成逐回合的独立对话框"
```

## 仓库事实

- 仓库：本仓库根目录（git，`master` 分支）。
- 安装方式：`link:` 装进 desktop profile
  （`~/.dsh/profiles/desktop`）—— **工作树就是正在跑的代码**，
  改动要及时提交。
- **改完代码要重载插件才生效**（HMR root 为空，存文件不会热载）。
  agent **可以自己完成这一步**：用 `plugin_manager` 把 `include:dsh-quick-ask`
  先 `set_plugin enabled: false`、再 `set_plugin enabled: true`，
  两次都是 `application: applied` 才算重载成功（见下面「重载插件」小节）。
  这属于「关掉再打开」同一件事，不算「安装插件」，不必额外问用户。
- 插件**零运行时依赖**，且**不 import 任何 `@deepseek-ai/*`**（官方包只在 DSH
  安装目录里可达，直接 import 会让整个 dsh 起不来）。

## 环境与验证

### 重载插件（改动生效的前提）

插件是 `link:` 装的，**工作树就是正在跑的代码**，但 HMR root 为空，
存文件不会热载。所以每次改完代码，必须重载一次插件。

**agent 可以自己重载**，用 `plugin_manager` 两次调用：

```
plugin_manager(action="set_plugin", target="include:dsh-quick-ask", enabled=false)
plugin_manager(action="set_plugin", target="include:dsh-quick-ask", enabled=true)
```

- 入口 id 是 `include:dsh-quick-ask`（`list_plugins` 里能看到，moduleName 是
  `dsh-quick-ask`）。
- 两次返回都必须是 `"application": "applied"` 才算成功；如果返回 `nextStep`，
  按它说的做。
- 这就是插件页上「关掉再打开」的同一件事，属于**重载**而不是**安装**，
  所以不需要先问用户（硬约束 1 只管安装/卸载）。
- 重载后伴生进程会重新起来：
  `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'companion\\main\.mjs' }`
  应该能看到新的 `DeepSeek Harness.exe` 进程。
- **但重载不会重新执行 `index.js`（宿主侧）。** DSH 把插件模块按 URL 缓存了，
  `set_plugin` 只是 dispose + 重新 `apply()`，模块顶层的常量（比如
  `PLUGIN_VERSION`）仍然是旧值。实测：`package.json` 改成 0.6.0 并提交后重载，
  新起的伴生进程日志前缀依旧是 `[quick-ask@0.5.0]`（版本号是宿主通过
  `DSH_QA_VERSION` 传给伴生进程的）。
  所以判断「`index.js` 的改动有没有生效」不能只看 `application: applied`，
  要看日志前缀里的版本号有没有跟着变；**`index.js` 的改动要重启 DSH 才生效**，
  这一步得问用户（会关掉当前所有会话窗口）。
  改 `companion/*.mjs` 则只要它重启过就是新的（可以用进程创建时间核对）。

### 其它

- DSH 安装目录：用 `DSH_APP_DIR` 指定（`tools\dsh-path.mjs` 统一解析）。
  优先级 `DSH_APP_DIR` → `DSH_NODE_EXECUTABLE` 的上级目录 → 退回 `D:\DSH`。
  `app.asar` 在 `<安装目录>\resources\app.asar`。
  **别用 `DSH_HOME`** —— DSH 自己已经占了那个名字，它指向 `~\.dsh` 配置目录。
- 语法检查（需 `ELECTRON_RUN_AS_NODE=1`）：
  ```powershell
  $env:ELECTRON_RUN_AS_NODE='1'
  & "$env:DSH_NODE_EXECUTABLE" --check companion\paint.mjs
  ```
- 独立测试台（假宿主，不起 DSH 也能看到界面）：`tools\run-dev.cmd`。
- 自测钩子（环境变量）：
  - `DSH_QA_SELFTEST=1` —— 走一遍划词→提问→回答。
  - `DSH_QA_SELFTEST_TOOLBAR=1` —— 只弹工具条，不自动点下去（截工具条用）。
  - `DSH_QA_SELFTEST_FOCUS=1` —— 面板弹出后自动聚焦追问框。
  - `DSH_QA_SELFTEST_INPUT=1` —— 往输入框填一段会折行的长文本（光标在中间 + 有选区），不提交。
  - `DSH_QA_SELFTEST_EDIT=1` —— 纯逻辑自测：插入/中间插入/删选区/删右侧/点击反查/上下移行，结果打到日志。
  - `DSH_QA_SELFTEST_FOLLOWUP=1` —— 面板弹出后自动提交一次追问。
  - `DSH_QA_SELFTEST_MINIMIZE=1` —— 12 秒后最小化到任务栏，15 秒后恢复。
  - `DSH_QA_SELFTEST_DELAY_MS=<ms>` —— 把 3 秒那一档整体压小，后面几档按比例提前。
  - `DSH_QA_LIFETIME_MS=<ms>` —— 到点自动退出。
- 语法检查输出 `$LASTEXITCODE` 要用 `cmd /c "set ELECTRON_RUN_AS_NODE=1 && ..."` 跑，
  直接在 pwsh 里跑拿到的 `$LASTEXITCODE` 是空的。
- 截图核对界面：`tools\screenshot.ps1 -X <x> -Y <y> -W <w> -H <h>`，
  输出到 `%TEMP%\qa-shot.png`。
- 读 DSH 的 app.asar：`tools\node.cmd tools\asar-list.mjs` / `asar-grep.mjs` / `asar-cat.mjs`。
- 截图流水线自测（抓屏→框选→裁剪→PNG 编码，全自动，不需要人参与）：
  ```powershell
  cmd /c "set ELECTRON_RUN_AS_NODE=1 && set DSH_QA_HOST_ENTRY=D:\DSH\resources\app.asar\dsh\index.js && set DSH_QA_ALLOW_BLACK=1 && ""D:\DSH\DeepSeek Harness.exe"" tools\shot-selftest.mjs"
  ```
  `DSH_QA_HOST_ENTRY` 必须给（不然 koffi 找不到宿主入口）。抓屏在息屏/无合成器的
  机器上是全黑，这时要 `DSH_QA_ALLOW_BLACK=1` 才放行（值同样要 trim）。
- PNG 解码器 + 图片 Markdown 解析自测（纯逻辑，不起界面）：
  ```powershell
  cmd /c "set ELECTRON_RUN_AS_NODE=1 && ""D:\DSH\DeepSeek Harness.exe"" tools\image-selftest.mjs"
  ```
- 公式管线自测（Markdown 解析 + headless Edge/KaTeX 渲染，需要本机 Edge/Chrome）：
  ```powershell
  cmd /c "set ELECTRON_RUN_AS_NODE=1 && set DSH_APP_DIR=D:\DSH && ""D:\DSH\DeepSeek Harness.exe"" tools\math-selftest.mjs"
  ```

## 改文件时的坑

- **不要用 PowerShell 的 `Get-Content` / `Set-Content` 处理本仓库的源文件。**
  `Get-Content` 按 ANSI 读中文，会把 UTF-8 源文件读成乱码再写回去，直接毁掉文件
  （本项目已经踩过一次，用 `git checkout -- <file>` 还原才救回来）。
  一律用 read / write / edit 工具。
- **不要用 `roundRect()` 的第 5 个参数传描边色。**
  `roundRect(api, hdc, rect, radius, fillColor, borderColor)` 第 5 个是**填充色**，
  传错会把整块涂成描边色。画「底色 + 描边」用私有 helper `fillRound()`。
- **分层窗口只有一层 alpha。** 不要给内部自绘块挖洞（alpha=0），
  那只会让**背后的应用**透上来。alpha 只由外框圆角遮罩 `buildRoundMask()` 决定，
  内部块用 GDI+ 圆角路径直接铺，并且不碰到面板四角的圆角。
- **最小化之后不能再推帧。** `UpdateLayeredWindow` 会把窗口拉回屏幕，
  就再也缩不回去了。`render()` 开头要判断 `state.minimized` 直接返回。
- **分层窗口恢复后必须重推一帧。** 最小化 → 恢复时，屏幕上的像素要重新
  `UpdateLayeredWindow` 推一次，否则窗口是空的。
- **光标不要用 `MoveToEx` / `LineTo` 画。** 在这块分层 DIB 上画出来的线肉眼几乎
  看不见（笔宽和端点还会偏移），实测像素采样都找不到。用 `fill()` 铺一条 2px 宽的
  矩形最稳。
- **深色底上对比度要单独挑。** `THEME.selectionBg` 那种深灰压在聚焦态的深蓝输入
  框底上根本分辨不出来，输入框选区单独用了 `THEME.inputSelectionBg`（偏蓝）。
- **输入框是多行的，位置要从 `state.inputLayout` 反查。** `wrapInputText()` 每帧
  把 `{lines, lineHeight, textTop, textLeft, maxWidth, visibleLines, scroll}` 写回
  `state.inputLayout`；鼠标点击换算成字符下标要用它，别自己再量一遍。
- **cmd 的 `set X=1 && cmd` 会把 `&&` 前那个空格留在值里**（实测值是 `"1 "`）。
  所以判断环境变量一律写成 `String(process.env.X ?? '').trim() === '1'`，
  不能用 `=== '1'`。
- **原生内存整块搬运用 `koffi.encode(ptr, 'uint8_t', bytes, len)`**，
  它收 `Uint8Array`（`companion/layered.mjs` 就是这么写的）。
  不要用 `RtlMoveMemory` / `koffi.load('ntdll.dll')`——路径不可靠。
- **画图片用 `SetDIBitsToDevice`，别用 `BitBlt`。** 源是 32bpp 分层 DIB、
  alpha=0，`BitBlt` 会画成一片黑；位图头 `biHeight` 写负值（top-down）。
  像素合成（缩放、圆角、底色混合）在 JS 侧做完再整块搬过去。
- **公式是图片，不是文本。** `companion/mathtex.mjs` 用 headless Edge 跑
  `companion/vendor/katex/` 渲染透明 PNG；`markdown.mjs` 把公式当成不可分割的
  `math` run，paint 负责量尺寸/换行/绘制。找不到 Edge/Chrome 时回退
  `latexToText()` 的 Unicode 近似，不要让它报错炸掉整个面板。
- **截透明 PNG 要两件事同时做**：页面 `Emulation.setDefaultBackgroundColorOverride`
  设 `a:0`，截图 `Page.captureScreenshot` 传 `omitBackground: true`。少一个会得到
  全白或全透明空白图。
- `.ps1` 文件纯 ASCII（见硬约束 3）。

## 当前分支

- `master` —— 已发布的功能（最新 tag `v0.7.1`）。
- 功能开发走临时分支，做完 `--no-ff` 合并回 master，再按规约定版本号、打 tag。

## 本 profile 的两个坑

- **原生 `/compact` 是 no-op**：billion-context 的 gate 把 `dsh-command-compact` /
  `dsh-compaction-basic` 置为 `disabled:true`，实际压缩由 billion-context 的
  compress 工具完成；compaction 服务在 agent preset 的隔离作用域里，
  `ctx.get('compaction')` 与 `agent.ctx.get('compaction')` 都是 `undefined`。
- **维护通道是开发钩子，不是正式功能**：伴生进程读 `%TEMP%\dsh-quick-ask-ask.txt`
  的 JSON 指令。任何本机进程都能写这个文件，所以它**必须**有 env 开关
  （`String(process.env.DSH_QA_ADMIN ?? '').trim() === '1'`），并且路径要用
  `os.tmpdir()` 而不是字面量 `%TEMP%`。

## 详细文档

- `README.md` —— 功能、用法、目录结构、已知限制。
- `docs/DESIGN.md` —— 关键决策与踩过的坑（分层窗口、GDI+、UIA 取词、会话策略）。
