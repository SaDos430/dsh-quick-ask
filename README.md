# dsh-quick-ask

在任意 Windows 应用里选中文字 → 浮出一条极简工具条 → 点「发给 Agent」→
小窗口里流式显示 DSH 的回答。

> 状态：设计阶段（尚未安装到 profile）。

## 目标

1. **系统级划词**：在任意前台应用（浏览器、PDF 阅读器、记事本、IDE、Office）
   里拖选文字，工具条出现在选区附近。
2. **一个动作**：工具条上只有「发给 Agent」（可再加「复制」），不做搜索/翻译。
3. **独立小窗**：点击后弹出置顶小窗，选中文字作为问题发给 Agent，
   回答**流式**渲染在窗内；小窗可放大、可复制、可关闭。
4. **简洁**：不做悬浮球、不做语音、不做截图、不做多轨 Agent。

## 参考来源

- [`mini-yifan/dsh-orb-cordis`](https://github.com/mini-yifan/dsh-orb-cordis)
  —— 划词交互规格（`docs/11-selection.md`）与「发给 AI」的语义参考。
  本插件**不**采用它的悬浮球界面与 Computer Use 权限模型。
- [`yjh248619/dsh-select-assist-plus`](https://github.com/yjh248619/dsh-select-assist-plus)
  —— MIT，Windows 划词伴生进程（koffi + 原生 Win32 分层窗口）参考实现。
- [`EdwinZhanCN/obsidian-icap-agent`](https://github.com/EdwinZhanCN/obsidian-icap-agent)
  —— 「选中→就地解释→留在笔记」的交互参考；本插件只取其交互思路。

## DSH 侧实现要点（已核实，DSH 0.2.2-rc.5）

- `ctx.agents.create({ sessionId, meta, agentOptions })` → `AgentHandle`
  （`@deepseek-ai/dsh-agent`）。
- `agent.followup(userMessage)` 提交一轮；`agent.send(msg, target, wakeup)` 更底层。
- 用户消息结构：`{ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }`。
- 流式输出：监听 `agent/assistant-stream` 事件，`payload.frame` 为
  `start` / `chunk`（`frame.chunk`） / `end` 三种。
- 轮次结束：`agent/status` 回到 `idle`，或 `agent.whenIdle()`。

## 目录

```
lib/index.js        Host 插件：伴生进程管理、agent 会话、流式回传
lib/companion/      伴生进程（Node）：划词检测、工具条、回答窗口
locale/             meta.title / meta.description
docs/DESIGN.md      详细设计
```

## 许可

MIT
