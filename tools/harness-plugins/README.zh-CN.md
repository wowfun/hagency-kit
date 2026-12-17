# Harness Plugins (`agy-extra-harness`)

语言：简体中文 | [English](README.md)

统一的跨 Coding Harness 协作运行时、基于上游 `pretty-aui` 的响应式 MCP Apps 工作台与 **`agy-extra-harness`** Antigravity 插件（`agy-extra-harness_ext`），同时支持**主 Agent 子任务委派（Subagent Delegation）**与**独立于主会话轨迹的用户直连额外 Agent 对话（Extra Harness 全屏工作台、默认预填可移除上下文胶囊的 Extra Side Chat 伴随侧栏与零共享上下文 `agx` / `side-extra` 终端）**，覆盖 OpenAI Codex（`codex app-server --stdio`）及各类 ACP 协议 Harness（`dsh`、`agy`、`opencode`、`codex-acp`、`gemini` 与自定义目标），支持 Linux、macOS、Windows 与 WSL。

## 安装与校验

要求 Node.js `>= 22.12`（或 `^20.19.0`）与 `pnpm`。在 `tools/harness-plugins` 目录下执行：

```sh
pnpm install
pnpm run build
pnpm run validate:agy

# 安装到 Antigravity（~/.gemini/config/plugins/），并按需将 `agx` / `side-extra` 安装到 ~/.local/bin
agy plugin install ./plugins/agy-extra-harness
node ~/.gemini/config/plugins/agy-extra-harness/scripts/side-entry.mjs --install-bin
```

| 插件 / 子包 | 职责与核心能力 |
| --- | --- |
| [`plugins/agy-extra-harness`](plugins/agy-extra-harness/README.md) | 统一 MCP 服务 `ext`（`agy-extra-harness_ext`）、内联会话卡片（`ui://extra/card.html`）+ Extra Harness / Extra Side Chat 响应式工作台（`ui://extra/workbench.html`）+ Extra Subagent Transcript 查看器（`ui://extra/viewer.html`、`.extra-agent`）、零主上下文终端 REPL（`agx` / `side-extra` / `scripts/side-entry.mjs`）、`extra-agents` 委派技能及 `Stop` 钩子 |
| `packages/core`（`@hagency/subagent-core`） | 共享后台守护进程（`hagency-extra-harness`）、`OpaqueCallerPrincipal` 权限矩阵、`SessionPool`（`LogicalSession` + 单会话串行转换链 + 代际隔离句柄 + CSPRNG Nonce 跨 Agent 上下文交接）、JSONL 聚合持久化 `RetainedTranscriptStore` + `NativePrivacyTombstones`、`Chat`/`Subagent` 双 Scope 配置解析器、`WorkspaceRegistryStore` 及进程组监管器 |
| `packages/driver-acp`（`@hagency/subagent-driver-acp`） | ACP 协议目标适配（`agy`、`dsh`、`opencode`、`codex-acp`、`gemini` 及自定义 `acp.targets`）、实时 `configOptions` 同步、Chooser Guard、`session/list` + `session/load` 与 `_session/steering` |
| `packages/driver-codex`（`@hagency/subagent-driver-codex`） | OpenAI Codex 直连驱动、原生与 WSL->Windows 双端探测、Windows 11 `mxc` 沙箱、`model/list` 探测、`turn/steer` 与反向审批/提问桥接 |
| `packages/panel-ui`（`@hagency/subagent-panel-ui`） | 复用上游 `pretty-aui` `web-dom` 配方（`session-panel`、`session-organizer`、`session-card`、`workbench-shell`、`workspace-picker`、`directory-picker`、`settings-dialog`）与 `@pretty-aui/session`，编译为单文件 `card.html`、`viewer.html` 与 `workbench.html` |
| `packages/host-mcp`（`@hagency/subagent-host-mcp`） | 零外部 SDK 的 stdio MCP 服务（双因子视图租约门控）、`wait-entry.mjs`、`side-entry.mjs` 终端 REPL 与快路径 `Stop` 钩子 |

> **Linux / WSL 桌面端提示：** 若桌面启动器未加载 `~/.nvm`，请将 Node 软链接至 `~/.local/bin`（`ln -sf "$(command -v node)" ~/.local/bin/node`）。

## 两种协作模式，统一响应式体验

1. **主 Agent 委派模式（`run`、`send`、`steer`、`wait`、`respond`、`inspect`、`cancel`）**：
   - 主 Agent 按 `scopes.subagent` 默认项向 `"codex"` 或任一 ACP Agent 委派编码、调研或只读审查（`intent="review"` 永久锁定 `"read-only"`），挂载内联会话卡片，并在 `.extra-agent` 查看器中锁定工作区、Agent、权限与模型选择，同时保留人工 `Steer`、`Stop` 与审批响应。
2. **用户直连对话模式（`Extra Harness`、`+` -> `Extra Side Chat` 与 `agx` / `side-extra`）**：
   - **全屏工作台（左侧栏 `Extra Harness`）**：主栏新草稿默认不携带共享上下文；从活跃左栏会话点击右上角展开 **Extra Side Chat** 伴随分栏时，会在发送首条消息前默认预填可移除的 **Left chat context** 胶囊（发送前点击胶囊上的 `×` 移除即零共享上下文发送）。支持工作区分组会话树、Composer `WorkspacePicker` / `DirectoryBrowser`、跨 Extra Harness 与 Extra Side Chat 自动持久化的 Agent / 模型 / 权限控件（即当前 `global` 配置）及 `General` / `Agent` 设置（`Subagent` 覆盖项与运行时/会话留存开关）。
   - **侧栏紧凑态（`+` -> `Extra Side Chat`）**：单栏对话在发送首条消息前默认将近期主会话消息预填为可移除的 **Main chat context** 胶囊；若不希望向目标 Harness 传递任何主会话内容，在发送前点击胶囊上的 `×` 关闭即可零共享上下文发送。侧栏对话默认不写入主会话历史，仅在显式点击 **Attach to main chat** 时回传（字节上限、投递与持久化契约统一以 [架构设计](docs/architecture.md) 为准）。
   - **终端 / TUI**：运行 `agx` 或 `side-extra`（执行一次 `node ~/.gemini/config/plugins/agy-extra-harness/scripts/side-entry.mjs --install-bin` 即可安装到 `~/.local/bin`）；终端会话默认不预填任何主会话上下文（传入 `--new` 可强制新建空会话而非恢复最近本地会话）。

## 文档导航

权威规范见 [`docs/`](docs/)：[架构设计](docs/architecture.md)、[MCP 工具与会话生命周期](docs/mcp-tools.md)、[配置与目录规范](docs/configuration.md)、[协议驱动与目标 Harness](docs/drivers.md)、[开发维护指南](docs/development.md) 与 [故障排查](docs/troubleshooting.md)。
