# dsh-quick-ask 设计说明

## 目标

在任意 Windows 应用里选中文字 → 浮出一条只有「发给 Agent」的工具条 → 点击后
弹出一个独立小窗，把选区交给 DSH 的 agent 回答，答案流式显示在窗内。

## 分工

```
┌───────────────────────── DSH 宿主进程（Electron-as-node）─────────────────────────┐
│  index.js                                                                        │
│    · 起 127.0.0.1 的 TCP 服务（随机 32 字节令牌）                                  │
│    · 拉起伴生进程，把地址与令牌用环境变量交给它                                      │
│    · 收到「ask」→ ctx.agents.create() 建会话 → agent.followup() 提交              │
│    · 监听 agent/assistant-stream，把 text-delta 推回伴生进程                        │
└───────────────────────────────────────────────────────────────────────────────────┘
                    │  NDJSON over TCP（localhost）
                    ▼
┌──────────────────── 伴生进程（独立 Node 进程，同一个 Electron 运行时）─────────────┐
│  companion/main.mjs                                                               │
│    · 40ms 轮询光标 + 鼠标键 → 识别拖选 / 双击                                        │
│    · 常驻 PowerShell 读 UI Automation 的 TextPattern.GetSelection()                  │
│    · koffi 自绘两个原生窗口：工具条、回答面板                                          │
└───────────────────────────────────────────────────────────────────────────────────┘
```

## 关键决策与理由

### 1. 伴生进程必须是 Electron-as-node

`koffi` 的原生模块按 **Electron 的 ABI（149）** 编译，而普通 Node 是 **ABI 137**。
DSH 桌面端的宿主本身就跑在 `DeepSeek Harness.exe --expose-internals`（ELECTRON_RUN_AS_NODE=1）
上，所以伴生进程用 `process.execPath` + `ELECTRON_RUN_AS_NODE=1` 拉起，运行时一致，
并且能直接读到 `app.asar` 里的 `node_modules/koffi`。

代价：**koffi 不能作为插件依赖**（npm 上的 koffi 是给普通 Node 编译的，装了也加载不了）。
所以插件**零运行时依赖**，`loadKoffi()` 沿 `DSH_QA_HOST_ENTRY` 向上找安装目录里的 koffi。

### 2. 划词检测用轮询，不用低级钩子

`WH_MOUSE_LL` 必须装在有消息循环的线程上。伴生进程的主线程要同时跑 socket、窗口
消息循环和划词轮询，塞钩子就得再开一个 worker。40ms 轮询的延迟手感上察觉不到，
代码量却小一个数量级。

### 3. 取词先 UI Automation，再剪贴板

- **UIA**：常驻 PowerShell 进程读 `AutomationElement.FocusedElement` 的
  `TextPattern.GetSelection()`，能同时拿到文本和选区矩形。之所以常驻：每次起一个
  powershell 冷启动约 1.5 秒。实测读一次 988ms（首次，含进程启动）。
- **剪贴板兜底**：部分应用（Office/WPS 的画布、某些 Qt 程序）不暴露 TextPattern，
  这时注入 Ctrl+C 读剪贴板。代价是动全局剪贴板，所以读完要还原，并且**绝不碰终端
  窗口**（终端里 Ctrl+C 是中断信号）。

### 4. 窗口用分层窗口 + 逐像素 alpha

早期版本用 `SetWindowRgn(CreateRoundRectRgn)` 裁圆角——那是**按像素硬裁**，没有抗锯齿，
圆角边缘是一圈台阶。改成常规做法：

- 窗口加 `WS_EX_LAYERED`；
- 建一张 **top-down 的 32bpp ARGB DIB**（`CreateDIBSection`，`biHeight` 取负值），
  选进内存 DC，所有绘制都画在这张图上；
- 每帧先在 JS 里生成「圆角矩形覆盖率遮罩」（角上 4×4 超采样），
  把覆盖率写进 alpha 通道，再 `UpdateLayeredWindow(ULW_ALPHA)` 推上屏幕。

三个必须记住的点：

1. **必须预乘 alpha**。`AC_SRC_ALPHA` 要求 RGB 已经是「乘过 alpha」的值。
   只写 alpha、RGB 保持满值的话，抗锯齿边缘那圈半透明像素会被合成器当成已经乘过的
   亮度，于是圆角外面多出一圈发白的硬边。所以写 alpha 时要同时
   `rgb = rgb * a / 255`（`a=255` 可跳过，`a=0` 直接清零）。
2. **GDI/GDI+ 会把 alpha 写成 0**。实测：`FillRect` + `DrawText` 之后，整张图 alpha 全变 0。
   所以顺序只能是「先画 RGB → 再整块补 alpha（并预乘）→ 再推屏」，不能反过来。
3. **`koffi.decode` 出来的是副本，不是视图**。写回必须 `koffi.encode`，
   想靠改返回值影响原生内存是行不通的。

补充两点观感相关的：文字要用灰度抗锯齿（`ANTIALIASED_QUALITY`），
ClearType 的次像素渲染会在逐像素 alpha 的表面上留下彩色描边；
外框颜色别用 200 以上的灰——在黑底上会读成「白框」。

### 4.1 圆角形状用 GDI+

GDI 的 `RoundRect` 也是硬边。轮廓以内的形状（工具条那圈描边、选区预览框、输入框、按钮）
交给 **GDI+**（`GdipFillPath` / `GdipDrawPath`，`SmoothingModeAntiAlias`），才有抗锯齿。
GDI+ 用的是 `0xAARRGGBB`，Win32 `COLORREF` 是 `0x00BBGGRR`，两者别混用。

描边不用「画一个矩形边框」，而是**先用边框色铺满、再内缩 1px 铺底色**：
露出来的那一圈正好是干净的 1px 描边，也不会被 alpha 遮罩切掉一半。

### 4.2 工具条落点

UIA 的选区矩形在部分应用里缺失（记事本就只给 `text` + `pid`）。所以落点是
「有矩形就贴矩形右下角，没有就用鼠标松开的位置」，并且夹在**该显示器的工作区**内
（`GetMonitorInfoW.rcWork`，注意排除任务栏）。

> koffi 相关坑：结构体出参（如 `GetMonitorInfoW` 的 `rcWork`）**不会**自动回写进
> 传入的 JS 对象，必须 `koffi.alloc` + `koffi.encode` 写入 → 调用 → `koffi.decode` 读回；
> 宽字符串形参（`const uint16_t*`）要传 `Buffer.from(s + '\0','utf16le')`，不能传 JS 字符串。

### 4.3 工具条如何收起

四个信号，任何一个都立刻收起：

| 信号 | 实现 |
|---|---|
| 点别处（含取消选中、点空白） | 轮询到左键按下，且落点不在工具条的屏幕矩形内 |
| 按任意键 | 逐键 `GetAsyncKeyState`（不用 `GetKeyboardState`：它只反映本线程输入队列，后台进程读出来永远是空的） |
| 前台窗口切走 | `GetForegroundWindow()` 与出现时的快照比较 |
| 超时 | 12 秒 |

### 4.4 配色与圆角

用户指定：纯黑底、白字、浅灰边框、圆角。

- 文字/描边/填充全部走 `rgb(r,g,b)` → COLORREF，避免红蓝颠倒。
- 工具条窗口**本身就是那颗胶囊**（窗口尺寸 = 胶囊尺寸），用 `RoundRect` 画出圆角填充+描边。
- 窗口四角用 `SetWindowRgn(CreateRoundRectRgn(...))` 裁圆。代价是没有抗锯齿（边缘略硬），
  换来的是不必引入 `UpdateLayeredWindow` 的逐像素 alpha 与随之而来的命中测试麻烦。
- 面板内的输入框、按钮同样用 `RoundRect` 做圆角描边。

### 5. 会话策略：每次划词一条新会话

`ctx.agents.create({ sessionId: 'session-<uuid>', meta: { cwd } })`。
- 上下文干净：回答不会被历史轮次带跑。
- 不写 `workspaceId`，所以不会挂进任何项目分组，落在侧栏「未分组」。
- 追问时复用同一条会话（宿主按 sessionId 找回 agent）。

### 6. 不 import 任何 `@deepseek-ai/*`

插件以本地目录装进 profile 时，Node 按**真实路径**解析 import，官方包只在 DSH
安装目录里可达，直接 import 会 `ERR_MODULE_NOT_FOUND`（实测会让整个 dsh 起不来）。
所以 user message 是手写的：

```js
{ id: uuid, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user', rpcId: uuid } }
```

`source.rpcId` 必须给：官方 session 装配用它做去重，缺了会话在 DSH 对话视图里会报
"received more than one start Match"。

### 7. 截图：整屏抓取 + 遮罩窗框选

参考微信 / QQ 的截图：点一下按钮，整块屏幕变暗，拖一个框出来。

| 步骤 | 实现 | 为什么这么选 |
|---|---|---|
| 收起胶囊 | `hideToolbar()` 后 `sleep(180)` | 胶囊是置顶窗口，不收掉就会被拍进画面 |
| 抓屏 | `BitBlt` 从 `GetDC(NULL)` 拿整块**虚拟屏幕**（`SM_XVIRTUALSCREEN` 等） | 多显示器拼成一张，左侧显示器在负坐标上 |
| 压暗 | 每个像素乘 0.42，另存一份 | 不用分层窗口的 alpha：遮罩窗是**普通窗口**，alpha 只会让背后的应用透上来 |
| 遮罩 | 一个盖满虚拟屏幕的 `WS_POPUP` 顶层窗，`WM_EX_NOACTIVATE` | 不能抢焦点，否则用户原来的窗口就失焦了 |
| 框选 | `WM_LBUTTONDOWN` 开始拖，`WM_MOUSEMOVE` 更新矩形，`WM_LBUTTONUP` 结束 | 选区内把**原亮度**画回去 + 蓝色描边 + 尺寸标签 |
| 取消 | `Esc`（轮询 `GetAsyncKeyState`）或**右键** | 遮罩窗不激活，收不到键盘消息，只能轮询 |
| 裁剪 | 从抓到的原始像素里按矩形取，重新编码 PNG | 编码器自己写（`companion/png.mjs`）：`filter 0` + `zlib.deflateSync` + CRC32 |
| 入模 | 宿主侧塞进 user message 的 `content: [{type:'image', ...}]` | 和官方 `dsh-llm` 的 `createUserMessage` 一个形状 |

几个坑：

- **压暗像素的搬运**用 `koffi.encode(ptr,'uint8_t',bytes,len)`（收 `Uint8Array`），
  不要用 `RtlMoveMemory`（`ntdll.dll` 路径在 koffi 里不可靠）。
- **别在遮罩窗上挖 alpha 洞**：分层窗口只有一层 alpha，挖洞透出来的是背后的应用，
  不是遮罩层自己的底色。
- **抓屏可能全黑**：息屏、远程会话没有合成器时 `BitBlt` 拿不到真实像素。
  这是环境问题不是代码问题（同一台机器上曾抓到真实颜色）。

### 8. 窗口显示图片：自写 PNG 解码 + SetDIBitsToDevice

面板要能画图，有两个来源：截图提问的缩略图，以及回答里 Markdown 的 `![alt](src)`。

| 决定 | 实现 | 为什么这么选 |
|---|---|---|
| 不引依赖 | `companion/image.mjs` 自己写 `decodePng()`：IHDR/PLTE/tRNS/IDAT、位深 1/2/4/8/16、colorType 0/2/3/4/6、filter 0..4 | 插件要求零运行时依赖；伴生进程是 Electron-as-node，`nativeImage` 用不了 |
| 解码后缩放 | 面积平均 `resizeRgba()`，只做缩小或原尺寸 | 缩小不闪；显示宽度随面板宽变化，重排时重算 |
| 圆角 | `compositeToBgra()` 先把 RGBA 合成到卡片底色上，圆角按覆盖率混进底色，输出 BGRA | 分层窗口只有一层 alpha，不能给图片挖洞；直接画成不透明像素最稳 |
| 绘制 | `koffi.alloc` 原生内存 + `koffi.encode` 写 BGRA，再用 `SetDIBitsToDevice` 画到面板 DC | `BitBlt` 源是 32bpp 分层 DIB（alpha=0）会画黑；`koffi.view` 在本机 Electron 下会崩 |
| 图片来源 | 本地绝对路径 / `file://` / `data:` URI / `http(s)://`（10s 超时、16MB 上限） | 回答里的图片地址常见这几种 |
| 布局 | `layoutImage()` 先按可用宽度等比缩放，高度超 360 时再缩；未加载时占位（圆角底 + alt / 「图片加载中…」） | 流式回答先到文本、后到图片，不能等图才排版 |
| 缓存 | `decoded` 上限 64 张、`prepared` 上限 96 份（按 `key|尺寸|底色|圆角` 缓存）；淘汰时先用 `pickVictim()` 丢非 `math:` 图片，公式图留到最后 | 每帧重绘不必重新解码与合成；一条回答的行内公式常超过几十个，不能刚渲染就被截图挤掉 |
| 截图预览 | 截图 `onDone` 时把 PNG 存进 `images`，提问回合带 `images:[{key,alt}]`；新会话 `answer-start` 会清空 `turns`，所以 `pendingTurn` 先记下、`answer-start` 时补回 | 截图提问在 `answer-start` 之前就塞了「我的截图」回合 |
| 加载 | `loadImageBytes()` 异步拉取，成功后 `images.set()` 并 `repaint()` | 网络/磁盘都是异步的 |

### 9. 公式：headless Edge + 内置 KaTeX 渲染成图片

公式要有脚标、分数线、矩阵、根式，用 GDI 手绘追不上真正的排版器。DSH 前端本身
就带 KaTeX，所以直接把同一份 KaTeX 抽到 `companion/vendor/katex/`，用本机
Edge/Chrome 的 headless 模式渲染，再把截图当成普通图片交给 `image.mjs` 绘制。

| 决定 | 实现 | 为什么这么选 |
|---|---|---|
| 渲染器 | `mathtex.mjs` 生成临时 HTML，加载 `vendor/katex/katex.min.js + .css`，CDP 驱动 headless Edge，按公式逐个 `Page.captureScreenshot` | 离线、零依赖、和 DSH 的公式外观一致 |
| 透明底 | 页面先 `Emulation.setDefaultBackgroundColorOverride` 设 `a:0`，截图再传 `omitBackground:true` | 只做其中一个会得到全白/全透明空白图 |
| 并发与缓存 | 一批最多 8 个公式、串行渲染；键为 `math:显示模式:sha1(公式)`，同一公式只渲染一次 | 避免同时开多个 headless 进程；流式回答里重复公式很多 |
| 排版 | `markdown.mjs` 把公式解析成 `math` run / `math` 块；`paint.mjs` 把它当不可分割的图片原子量尺寸、换行、居中，按 UI 缩放比例缩放 | 行内公式跟文字同一行，块级公式独占一行居中 |
| 失败回退 | 找不到 Edge/Chrome、页面超时、渲染失败时不报错，继续用 `latexToText()` 的 Unicode 近似文本 | 公式不能把整个面板弄崩 |
| 缓存优先级 | `image.mjs` 淘汰时优先丢非 `math:` 图片 | 一条长回答的行内公式可能有几十个 |

## 已知限制

- **目标应用必须是前台窗口**：UIA 读的是 focused element，后台窗口里的选区读不到。
- **UIA 读不全**：Chromium 一类应用有时只返回部分选区。
- **管理员权限的应用读不到**：非提权进程对提权窗口没有 UIA 访问权。
- **剪贴板兜底会短暂占用剪贴板**：只在 UIA 失败时触发。
- **公式需要本机有 Edge/Chrome**：找不到浏览器时回退 Unicode 近似文本；公式是图片，不能选中，复制按钮拷的是原始 Markdown。
- **只支持 Windows**：整套实现是 Win32。

## 文件

| 文件 | 作用 |
|---|---|
| `index.js` | Host 插件：socket 服务、会话创建、流式回传 |
| `companion/main.mjs` | 伴生进程主逻辑 |
| `companion/win32.mjs` | koffi 绑定层 |
| `companion/window.mjs` | 原生窗口与消息循环 |
| `companion/paint.mjs` | 绘制层（主题、工具条、面板） |
| `companion/markdown.mjs` | 轻量 Markdown → 行 + 样式 |
| `companion/gesture.mjs` | 划词手势识别 |
| `companion/selection.mjs` | UIA / 剪贴板取词 |
| `companion/screenshot.mjs` | 屏幕抓取 + 框选遮罩窗 |
| `companion/image.mjs` | PNG 解码、缩放与绘制准备（图片显示） |
| `companion/mathtex.mjs` | 公式排版（headless Edge + KaTeX → 透明 PNG） |
| `companion/vendor/katex/` | 内置 KaTeX 资产（从 DSH 前端抽出） |
| `companion/png.mjs` | 最小 PNG 编码器（zlib deflate） |
| `companion/devhost.mjs` | 独立测试台（假宿主） |
| `tools/screenshot.ps1` | 截屏工具（人工核对界面） |
| `tools/shot-selftest.mjs` | 截图流水线自测（抓屏→框选→裁剪→PNG，全自动） |
| `tools/image-selftest.mjs` | PNG 解码器 + 图片 Markdown 解析自测 |
| `tools/math-selftest.mjs` | 公式解析 + headless Edge 渲染自测 |
