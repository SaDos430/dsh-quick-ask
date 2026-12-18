# dsh-quick-ask

在任意 Windows 应用里选中文字 → 浮出一条极简工具条 → 点「发给 Agent」→
小窗口里流式显示 DSH 的回答，可以继续追问。

当前版本：**0.7.0**

## 状态

- 面向使用者的版本，Windows 专用（整套实现是 Win32）。
- 需要一个已经能正常跑起来的 DeepSeek Harness（DSH）安装。
- 插件本身零运行时依赖，以 `link:` 方式装进 profile 即可（见 [安装](#安装)）。

## 目标

1. **系统级划词**：在任意前台应用（浏览器、PDF 阅读器、记事本、IDE、Office）
   里拖选文字，工具条出现在选区附近。
2. **一个动作**：工具条上只有「发给 Agent」，不做搜索/翻译。
3. **独立小窗**：点击后弹出置顶小窗，选中文字作为问题发给 Agent，
   回答**流式**渲染在窗内；小窗可放大、可复制、可关闭、可继续追问。
4. **简洁**：不做悬浮球、不做语音、不做多轨 Agent。

## 已实现

| 能力 | 说明 |
|---|---|
| 划词手势 | 拖动 ≥5px，或双击 |
| 工具条 | 胶囊按钮分三段：「发给 Agent」｜「追问」｜「截图」（竖线分隔）；点外面/按键/切窗口/超时自动收起 |
| 取词 | UI Automation 读选区；失败时用剪贴板 Ctrl+C 兜底 |
| 窗口 | 分层窗口（`WS_EX_LAYERED` + 32bpp ARGB DIB + `UpdateLayeredWindow`）+ 4×4 超采样圆角遮罩 + GDI+ 抗锯齿 + 预乘 alpha |
| 面板交互 | 拖动、八向缩放、滚动条、滚轮、悬停反馈、手型光标 |
| 追问 | 底部「追问」对话框（独立容器 + 标签 + 聚焦高亮）+ 多行输入框（`WM_CHAR` 取字符）+ 流式作答 |
| 输入框 | 三行高、自动折行（中英混排按字符断点）；点选、拖动选区、方向键/Home/End/Delete、Shift 扩选、Ctrl+A、Ctrl+V；光标可停在任意位置，行内编辑不会跳回末尾 |
| 输入反馈 | 悬停变 I 型光标；点击后蓝框高亮 + 2px I 型光标停在插入点，失去焦点自动熄灭 |
| 对话区分 | 首问回答 / 我的追问 / 追问的回答各是一个独立对话框；DSH 对话历史里也按「提问 / 追问 N」分段 |
| Markdown | 标题 / 列表 / 任务列表 / 引用 / 代码块 / 表格 / 行内样式；`$...$`、`$$...$$`、`\(...\)`、`\[...\]` 公式用本机 Edge 跑内置 KaTeX 渲染成透明图片（找不到 Edge/Chrome 时回退 Unicode 近似） |
| 截图 | 工具条上点「截图」→ 胶囊收起、屏幕压暗 → **按住左键框选区域** → 松手截取 → 整块图片直接作为问题的一部分发给 Agent（不用自己上传） |
| 图片显示 | 面板里能画图：截图提问的「我的截图」卡片顶部显示截图缩略图；回答里的 Markdown 图片 `![alt](本地路径 / http(s) / data: URI)` 也会下载/读取后画进卡片（PNG 解码器自己写，`companion/image.mjs`） |
| 表格 | 识别表头行（第一行 + `---` 分隔行），表头加粗并铺底色，列按内容对齐并逐列折行，行下画分隔线 |
| 底部按钮 | 复制 / 保留 / 放大 / 关闭 |
| 最小化 | 头部「—」把面板收进任务栏；点任务栏按钮即可恢复，上一次的提问和回答都还在 |
| 会话清理 | 关闭面板**不**删会话；等到下一次划词询问时才把旧的、未保存的会话删掉 |
| 「保留」 | 不 dispose、不删会话文件，所以会话留在侧栏里可见 |
| 维护通道 | 伴生进程通过临时目录的触发文件把维护指令转给宿主（开发用，默认关闭，需 `DSH_QA_ADMIN=1`） |

### 对话是怎么分段的

面板里的正文不是一整块字符串，而是一个**回合列表**
（`panel.turns`，每项 `{ kind: 'answer' | 'question', text }`）。每一次提问/追问
各占一个回合，绘制时每回合画成一个独立的圆角卡片：

| 回合 | 底色 | 左边竖条 | 标题 |
|---|---|---|---|
| 回答 | 深灰 `0x131313` | 灰 | `回答` / `回答 2` / `回答 3` |
| 我的追问 | 带蓝的深色 `0x10141c` | 蓝 `0x4f9cff` | `我的追问` |

提交追问时会**立刻**把「我的追问」卡片插进去（不等回答回来），
所以点完回车就能看到自己问了什么；随后流式回答追加成新的「回答 N」卡片。

DSH 侧的对话历史也做了分段：宿主给追问的 user 消息加 `## 追问` /
`## 追问 N` 标题，首问加 `## 提问`，这样在会话视图里一眼能分清哪次是首问、
哪次是追问。

### 工具条上的三个选择

划词后弹出的胶囊分三段，中间两条竖线隔开：

| 按钮 | 行为 |
|---|---|
| 发给 Agent | **另起一个会话**：清空面板、把本次选区当一个新问题发出去 |
| 追问 | **在当前会话上继续**：把本次划选的文字当作追问内容追加进去，面板保留之前的回合 |
| 截图 | **不取文字，只截屏**：胶囊收起，屏幕压暗，左键框选一块区域，松手把图片发给 Agent |

面板里还没有会话时（刚打开、还没问过），「追问」是灰的——没有可以接续的会话。
「追问」的提示词与输入框提交的追问走同一条路径（`## 追问 N`），
只是内容来自新的选区而不是你手打的字。

### 截图是怎么做的

点「截图」之后：

1. **胶囊先收起**，屏幕静默 180ms——否则胶囊会被拍进画面里。
2. **抓一整块虚拟屏幕**（多显示器也算进去），同时生成一份**压暗版**
   （每个像素乘 0.42）。
3. 弹出一个**盖住整块屏幕的遮罩窗**，把压暗版铺上去，顶部一条提示：
   「左键拖拽选择截图区域 · Esc 或右键取消」。
4. **按住左键拖动**：选区内恢复原来的亮度，四周留蓝色描边，右上角显示尺寸。
   松手就按这个矩形裁剪；`Esc` 或**右键**取消。
5. 裁剪结果编码成 **PNG**（自己写的编码器，`companion/png.mjs`：
   逐行 `filter 0` + `zlib.deflateSync`），以 base64 通过 socket 发给宿主。
6. 宿主把图片按 DSH 的用户消息格式（`content: [{type:'image', ...}]`）
   塞进这一轮问题，模型能直接看图。

遮罩窗是**普通窗口**（不是分层窗口）：它要盖满整块屏幕，
用 `UpdateLayeredWindow` 反而麻烦。选区高亮直接画在压暗图上，
不靠 alpha 挖洞——分层窗口只有一层 alpha，挖洞只会让背后的应用透上来。

> **踩过的坑**：压暗版像素要整块搬进原生内存时用 `koffi.encode(ptr,'uint8_t',bytes,len)`，
> 不要用 `MoveMemory`（koffi 的 `MoveMemory` 签名对不上 Uint8Array，
> 而且 `RtlMoveMemory` 在 `ntdll.dll` 里，`koffi.load` 的路径写不对会直接抛）。
>
> **另一个坑**：cmd 的 `set X=1 && cmd` 会把 `&&` 前那个空格留在值里
> （值变成 `"1 "`），所以判断环境变量要 `String(v ?? '').trim() === '1'`，
> 不能用 `=== '1'`。

### 窗口里的图片是怎么显示的

图片有两个来源，都走同一套渲染管线（`companion/image.mjs` + `paint.mjs` 的 `image` 行）：

1. **截图提问**：框选完成后，那一轮提问的回合（`我的截图`）会挂一张缩略图；
   原图仍然照常发给 Agent。
2. **回答里的 Markdown 图片**：`![alt](src)` 单独成块。`src` 可以是本地绝对路径、
   `file://`、`data:image/...;base64,...`，或 `http(s)://`（伴生进程直接拉取，
   超时 10 秒、上限 16MB）。

排版时先把图片按可用宽度等比缩放（超高时再缩到最大高度 360px），画的时候：

- 先用 `decodePng()` 解码 PNG（自己写的解码器：IHDR/PLTE/tRNS/IDAT、位深 1/2/4/8/16、
  colorType 0/2/3/4/6、filter 0..4；不做 interlace），缩放到目标尺寸；
- 缩略图带圆角，圆角外沿用卡片底色混合，不会露出透明；
- 图还没加载完时画一个占位块（圆角底 + 「图片加载中…」或 alt 文本），
  加载完 `repaint()` 重画。

> **踩过的坑**：把 BGRA 像素整块写进 koffi 分配的原生内存，再用
> `SetDIBitsToDevice` 画到面板的 DC（不要用 GDI 的 `BitBlt` 从别的 DC 拷，
> 源 DC 是 32bpp 分层 DIB，alpha 是 0，会画成一片黑）。位图头里 `biHeight`
> 要写负值（top-down）。另外 `koffi.view` 在本机 Electron 下会直接崩，
> 像素一律用 `koffi.encode` 搬。

### 追问区怎么画的

面板底部是一条**独立容器**（圆角 + 描边 + 左侧竖条 + 「追问」标签），
里面左边是三行高的多行输入框，右边是四个按钮。聚焦时容器描边、竖条、标签一起变蓝，
输入框底色提亮并画一根 2px 的 I 型光标。

输入框的排版由 `wrapInputText()` 负责：逐字符累加 `GetTextExtentPoint32W` 量出的宽度，
超出行宽时退回最近的可断点（空格、制表符、或 CJK 字符之后）折行，
并同时算出行内每个字符的累计宽度 `offsets`。`offsets` 被回写进 `state.inputLayout`，
鼠标点击时用它在「像素 x」和「字符下标」之间反查，所以点哪停哪。

> **踩过的坑**：分层窗口只有**一层** alpha。给内部自绘块「挖洞」并不会让
> 面板底色透上来，只会让**背后的应用**透上来（实测 Notion 的文字直接穿帮）。
> 正确做法是：alpha 只由外框圆角遮罩决定，内部的块用 GDI+ 圆角路径直接铺，
> 并且**保证它们不碰到面板四角的圆角**（所以容器离面板边缘有 12px）。
> 另外 `roundRect(api, hdc, rect, radius, fillColor, borderColor)` 的第 5 个
> 参数是**填充色**——把描边色传到那个位置会直接把整块涂成描边色。
>
> **另一个坑**：光标不要用 `MoveToEx`/`LineTo` 画。在这块分层 DIB 上画出来的线
> 肉眼几乎看不见（笔宽和端点还会偏移），用 `fill()` 铺一条 2px 宽的矩形最稳。
> 选区底色也一样：`THEME.selectionBg` 那种深灰压在聚焦态的深蓝底上根本分辨不出来，
> 输入框里单独用了偏蓝的 `THEME.inputSelectionBg`。

### Markdown 是怎么排的

回答按 Markdown 解析后逐块排版，表格是其中最费事的一块：

- **表头识别**：第一行 + 下一行是 `|---|---|` 分隔行时，第一行才是表头
  （`tableHasSeparator` 标志）。没有分隔行时整张表按普通行处理。
  分隔行本身**不会**被当成一行数据画出来。
- **列宽**：先按每列内容的自然宽度量算（`GetTextExtentPoint32W`），
  超出正文宽度时按比例压缩，但每列至少留 `24px`，太窄的列自己折行。
- **画法**：表头行铺一层更亮的底色并加粗，行下画一条细分隔线；
  不画竖网格线（窄面板里竖线太挤）。

代码块用等宽字体渲染，并保留围栏上的语言标记（```sql）；引用块左侧画一条竖线。

### 公式是怎么排的

公式不靠 GDI 手绘，而是**用本机 Edge 跑内置 KaTeX 截图**：

- `companion/mathtex.mjs` 把一组公式拼成临时 HTML 页面，加载仓库里
  `companion/vendor/katex/`（从 DSH 前端抽出的那份 KaTeX，离线可用），
  再用 headless Edge/Chrome 的 CDP 接口把每个公式单独截成透明 PNG。
  一批最多 8 个公式，串行渲染；同一公式按「显示模式 + 公式内容」哈希缓存。
- 排版时公式就是一个图片原子：行内公式和文字混排在同一行，块级公式居中独占一行。
  缩放比例按 `MATH_FONT_SIZE * MATH_DPR` 换算回界面坐标，放大面板时公式跟着放大。
- 渲染失败（没装 Edge/Chrome、页面超时）不会报错崩掉，会自动回退成
  `latexToText()` 的 Unicode 近似文本。
- 图片缓存里公式图片优先保留，截图等大图先被淘汰。

> **踩过的坑**：headless 截透明 PNG 必须**同时**在页面上
> `Emulation.setDefaultBackgroundColorOverride` 设 alpha=0，**并且**
> `Page.captureScreenshot` 传 `omitBackground: true`；只设其中一个会得到全白
> 或全透明空白图。

### 最小化与任务栏

面板头部右上角有「—」（最小化）和「×」（关闭）两个按钮：

- **最小化**：窗口 `ShowWindow(SW_MINIMIZE)` 收进任务栏（`WS_EX_APPWINDOW` 让
  `WS_POPUP` 窗口在任务栏有按钮）。**会话不释放、内容不清空**，所以从任务栏
  点回来还能看到上一次的提问和回答。
- **从任务栏恢复**：系统先发 `WM_ACTIVATE`，这时窗口还处于最小化状态，
  窗口层要把它恢复出来并**重推一帧**（分层窗口的像素是
  `UpdateLayeredWindow` 推上去的，不重推屏幕上就是空的）。
- **关闭**：只是隐藏窗口，**不删会话**。

> **踩过的坑**：最小化之后如果还继续 `UpdateLayeredWindow`，窗口会被拉回屏幕，
> 就永远缩不回去了。所以 `render()` 开头要判断 `state.minimized` 直接返回。

### 会话什么时候才删

用户的要求是「保留前一次对话的内容直到进行新的划词询问，
再将旧的、未保存的会话删除」。所以：

1. 关闭面板或最小化面板时，未保存的会话只是被**记进待删列表**
   （`pendingDelete`），不发 `release`。
2. 点了「保留」的会话立刻交回宿主（`keep`），宿主不 dispose、不删文件，
   它就留在侧栏里。
3. **下一次划词询问**开始时（`onSendToAgent`）才把待删列表里的会话逐个
   发 `release` 交给宿主删除。

### 明确推迟

Notion 一键入库、macOS。

## 安装

DSH 的插件是以包的形式装进 profile 的。把仓库克隆下来，然后：

```powershell
git clone https://github.com/SaDos430/dsh-quick-ask.git
cd dsh-quick-ask
pnpm add --link "C:\path\to\dsh-quick-ask"
```

`link:` 装进 `C:\Users\<user>\.dsh\profiles\desktop`（或你正在用的那个 profile）。

装完之后在 DSH 的插件页里把 `dsh-quick-ask` 打开。

> **插件是 `link:` 装的，工作树就是正在跑的代码。** 工作树一坏插件就坏，
> 所以改动要及时提交。

> **改完代码要在插件页把 `dsh-quick-ask` 关掉再打开才生效**（HMR root 为空，
> 存文件不会热载）。

## 目录

```
index.js            Host 插件：socket 服务、agent 会话、流式回传、维护通道
AGENTS.md           开发规约（硬约束、版本号与提交信息约定、踩过的坑）
companion/main.mjs  伴生进程主逻辑（划词、工具条、回答面板）
companion/win32.mjs      koffi 绑定层
companion/window.mjs     原生窗口与消息循环
companion/paint.mjs      绘制层（主题、工具条、面板）
companion/markdown.mjs   轻量 Markdown → 行 + 样式
companion/gesture.mjs    划词手势识别
companion/selection.mjs  UIA / 剪贴板取词
companion/gdiplus.mjs    GDI+ 抗锯齿圆角
companion/screenshot.mjs 屏幕抓取 + 框选遮罩窗
companion/png.mjs       最小 PNG 编码器（zlib deflate）
companion/image.mjs      PNG 解码、缩放与绘制准备（图片显示）
companion/mathtex.mjs    公式排版（headless Edge + KaTeX → 透明 PNG）
companion/vendor/katex/  内置 KaTeX（从 DSH 前端抽出，离线渲染公式）
companion/devhost.mjs    独立测试台（假宿主）
locale/             meta.title / meta.description
docs/DESIGN.md      详细设计（关键决策与踩过的坑）
tools/              开发工具（asar 读取、截图、token 统计），不进发布包
```

## 开发

> **动手前先读 [`AGENTS.md`](AGENTS.md)。** 里面是本插件的开发规约：硬约束、
> 版本号与提交信息的约定、环境与验证命令、几个踩过的坑。

```powershell
# 独立测试台：不起 DSH也能看到界面
tools\run-dev.cmd

# 读 DSH 的 app.asar（宿主插件的实现在 asar 里）
tools\node.cmd tools\asar-list.mjs
tools\node.cmd tools\asar-grep.mjs dsh-command-compact
tools\node.cmd tools\asar-cat.mjs <path-in-asar>

# 截图流水线自测（抓屏→框选→裁剪→PNG 编码，全自动）
cmd /c "set ELECTRON_RUN_AS_NODE=1 && set DSH_QA_HOST_ENTRY=D:\DSH\resources\app.asar\dsh\index.js && set DSH_QA_ALLOW_BLACK=1 && ""D:\DSH\DeepSeek Harness.exe"" tools\shot-selftest.mjs"

# PNG 解码器 + 图片 Markdown 解析自测（纯逻辑，不起界面）
cmd /c "set ELECTRON_RUN_AS_NODE=1 && ""D:\DSH\DeepSeek Harness.exe"" tools\image-selftest.mjs"

# 公式管线自测（Markdown 解析 + headless Edge/KaTeX 渲染，需要本机 Edge）
cmd /c "set ELECTRON_RUN_AS_NODE=1 && set DSH_APP_DIR=D:\DSH && ""D:\DSH\DeepSeek Harness.exe"" tools\math-selftest.mjs"
```

> 工具需要知道 DSH 装在哪。默认从 `DSH_NODE_EXECUTABLE` 的上级目录推断
> （在 DSH 自己的终端里跑就会自动可用），也可以显式指定：
>
> ```powershell
> $env:DSH_APP_DIR = 'C:\Program Files\DSH'
> ```
>
> 注意别用 `DSH_HOME` —— DSH 自己已经占了那个名字，它指向 `~\.dsh` 配置目录。

日志：

- 宿主侧：`%TEMP%\dsh-quick-ask-host.log`
- 伴生进程：`%TEMP%\dsh-quick-ask-companion.log`

两边的每行都带 `[dsh-quick-ask@0.7.0]` 这样的版本标记，便于确认跑的是哪一版。

## DSH 侧实现要点（已核实，DSH 0.2.2-rc.5）

- `ctx.agents.create({ sessionId, meta, agentOptions })` → `AgentHandle`
  （`@deepseek-ai/dsh-agent`）。
- `agent.followup(userMessage)` 提交一轮；`agent.send(msg, target, wakeup)` 更底层。
- 用户消息结构：`{ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }`。
- 流式输出：监听 `agent/assistant-stream` 事件，`payload.frame` 为
  `start` / `chunk`（`frame.chunk`） / `end` 三种。
- 轮次结束：`agent/status` 回到 `idle`，或 `agent.whenIdle()`。

## 已知限制

- **目标应用必须是前台窗口**：UIA 读的是 focused element，后台窗口里的选区读不到。
- **UIA 读不全**：Chromium 一类应用有时只返回部分选区。
- **管理员权限的应用读不到**：非提权进程对提权窗口没有 UIA 访问权。
- **剪贴板兜底会短暂占用剪贴板**：只在 UIA 失败时触发。
- **公式由本机 Edge/Chrome 渲染**：找不到浏览器或渲染超时，会回退成可读的
  Unicode 近似文本；公式本身是图片，不能选中，复制按钮拷的是原始 Markdown 文本。
- **截图要模型支持看图**：宿主侧会检查当前模型的 `inputModalities`，
  不支持就明确报错，不会把图片悄悄丢掉。
- **屏幕息屏 / 桌面未合成时抓屏是全黑**：抓屏走 `BitBlt`，
  息屏或远程会话没有合成器时拿不到真实像素（PowerShell 的 GDI+ 同款接口也一样黑）。
- **截图不支持标注/马赛克**：只做矩形框选，没有画笔和撤销。
- **图片显示目前只解码 PNG**：Markdown 图片如果是 JPEG/GIF/WebP 或隔行扫描 PNG，
  会停在占位块（`图片：alt` / `图片加载中…`），不会显示；http(s) 图片直接由伴生进程拉取。
- **原生 `/compact` 在某些 profile 被禁用**：billion-context 的 gate 会把
  `dsh-command-compact` / `dsh-compaction-basic` 置为 `disabled:true`，
  实际的上下文压缩由 billion-context 的 compress 工具完成。
  compaction 服务住在 agent preset 的隔离作用域（`isolate: { compaction: true }`）里，
  宿主层 `ctx.get('compaction')` 与 `agent.ctx.get('compaction')` 都是 `undefined`。
- **维护通道默认关闭**：它读临时目录里的 `dsh-quick-ask-ask.txt`，
  任何本机进程都能写这个文件。所以伴生进程和宿主**两层**都要求
  `DSH_QA_ADMIN=1` 才会接受 JSON 指令（路径用 `os.tmpdir()`，不是字面量
  `%TEMP%`）。没设这个变量时触发文件会被直接忽略。

## 参考来源

- [`mini-yifan/dsh-orb-cordis`](https://github.com/mini-yifan/dsh-orb-cordis)
  —— 划词交互规格（`docs/11-selection.md`）与「发给 AI」的语义参考。
  本插件**不**采用它的悬浮球界面与 Computer Use 权限模型。
- [`yjh248619/dsh-select-assist-plus`](https://github.com/yjh248619/dsh-select-assist-plus)
  —— MIT，Windows 划词伴生进程（koffi + 原生 Win32 分层窗口）参考实现。
- [`EdwinZhanCN/obsidian-icap-agent`](https://github.com/EdwinZhanCN/obsidian-icap-agent)
  —— 「选中→就地解释→留在笔记」的交互参考；本插件只取其交互思路。

## 许可

MIT
