# Harness Plugins

语言：简体中文 | [English](README.md)

Antigravity、Codex 和 DeepSeek Harness 插件共用 TypeScript 后台、用户设置、会话历史和基于上游 `pretty-aui` 的工作台。各宿主均可向 Codex 和 ACP 目标委派任务，也可在独立终端中对话。主模型只能访问当前宿主和线程获准使用的委派会话。

## 安装与校验

使用 Node.js 22.12+（或 20.19.x）和 `pnpm`，统一在仓库根目录运行命令：

```sh
pnpm install
pnpm run stage:agy
pnpm run validate:agy

# 安装到 Antigravity（~/.gemini/config/plugins/），并按需将 `agx` / `side-extra` 安装到 ~/.local/bin
agy plugin install ./tools/harness-plugins/plugins/agy-extra-harness
node ~/.gemini/config/plugins/agy-extra-harness/scripts/side-entry.mjs --install-bin
```

DeepSeek Harness 0.3.0-rc.4（或匹配 `^0.3.0-rc.4` 的版本）需要先在仓库根目录构建原生 bundle，然后在 DSH 的 **Plugins** 页面添加 `tools/harness-plugins/plugins/dsh-extra-harness`：

```sh
pnpm run stage:dsh
pnpm run validate:dsh
```

| 插件 / 子包 | 职责与核心能力 |
| --- | --- |
| [`plugins/codex-extra-harness`](plugins/codex-extra-harness/README.md) | 通过 `hagency_extra` 委派任务。支持 MCP Apps 的客户端还可打开内联卡片、工作台（含文件）和会话查看器。新草稿在当前线程可验证时预填可移除的主对话上下文。 |
| [`plugins/agy-extra-harness`](plugins/agy-extra-harness/README.md) | 统一 MCP 服务 `ext`（`agy-extra-harness_ext`）、内联会话卡片（`ui://extra/card.html`）+ Extra Harness / Extra Side Chat 响应式工作台（`ui://extra/workbench.html`）+ Extra Subagent Transcript 查看器（`ui://extra/viewer.html`、`.extra-agent`）、零主上下文终端 REPL（`agx` / `side-extra` / `scripts/side-entry.mjs`）、`extra-agents` 委派技能及 `Stop` 钩子 |
| [`plugins/dsh-extra-harness`](plugins/dsh-extra-harness/README.md) | DSH 原生 bundle：`extra_run`、`extra_send`、`extra_steer`、`extra_wait`、`extra_inspect`、`extra_cancel` 与 `extra-agents` 技能；左侧栏 **Extra Harness** 工作台页面；DSH 右侧栏“开始”页的 **Extra Side Chat** 与 **Extra Files** 卡片（Extra Side Chat 默认带可移除的当前 DSH 会话快照）；审批仅由用户处理；工作区和权限受 DSH 会话约束 |
| `../../packages/harness-core`（`@hagency/harness-core`） | 协议与策略中立的进程组监管器、显式入口与 Windows/WSL Shim 无 shell 解包、环境变量清洗与密钥脱敏、符号链接/UNC 路径包含校验、NDJSON 帧解析及 `HarnessRuntimeCache` |
| `../../packages/driver-acp`（`@hagency/driver-acp`） | 单一内部 ACP 会话引擎（`openSession` 交互入口 + `probeAcpTarget` / `runAcpFixedTask` 固定任务入口）、实时 `configOptions` 同步、Chooser Guard、`session/list` + `session/load` 与 `_session/steering` |
| `../../packages/driver-codex`（`@hagency/driver-codex`） | OpenAI Codex 直连驱动、原生与 WSL->Windows 双端探测、Windows 11 `mxc` 沙箱、`model/list` 探测、`turn/steer`、高水位 token 增量记账与反向审批/提问桥接 |
| `../../packages/extra-core`（`@hagency/extra-core`） | 共享后台守护进程（`hagency-extra-harness`，含 `runtimeBuildId` 主动排空热切换与 `<persistDir>/store-writer.lock`）、`resolveCallerScope` 配置收窄、`OpaqueCallerPrincipal` 权限矩阵、`SessionPool`、JSONL 聚合持久化 `RetainedTranscriptStore` + `NativePrivacyTombstones` 及 `WorkspaceRegistryStore` |
| `../../packages/panel-ui`（`@hagency/extra-panel-ui`） | 复用上游 `pretty-aui` `web-dom` 配方（`session-panel`、`session-organizer`、`session-card`、`workbench-shell`、`companion-dock`、`file-tree-controller`、`file-tree`、`file-viewer`、`workspace-picker`、`directory-picker`、`settings-dialog`）与 `@pretty-aui/session`，编译为单文件 `card.html`、`viewer.html` 与 `workbench.html`；同一套应用也会打包进 DSH 客户端并嵌入 ShadowRoot |
| `../../packages/host-mcp`（`@hagency/extra-host-mcp`） | 零外部 SDK 的 stdio MCP 服务（双因子视图租约门控）、供宿主 bundle 使用的进程内引擎模式、`wait-entry.mjs`、`side-entry.mjs` 终端 REPL 与快路径 `Stop` 钩子 |
| `../../packages/host-dsh`（`@hagency/extra-host-dsh`） | DSH 宿主适配：原生模型工具、DSH 身份/权限/工作区投影、DSH 主会话上下文种子、仅本地 owner 的 Web RPC，以及客户端 slot、ShadowRoot 工作台与 Extra Side Chat 标签的接入代码 |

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
