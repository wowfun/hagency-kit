# Harness Plugins

语言：简体中文 | [English](README.md)

面向多端 Coding Harness 互调的共享 TypeScript 运行时、MCP Apps 交互视图与宿主插件集，支持在 Linux、macOS、Windows 与 WSL 下由宿主 Agent 直接通过 MCP 将 Coding Harness **A** 作为有状态、双向交互的子智能体（Subagent）调度执行，零薄包装 LLM 中转开销。

原生支持 [Agent Client Protocol (ACP)](https://agentclientprotocol.com) 的目标通过 `@hagency/subagent-driver-acp` 封装（内置 `dsh`、`agy`、`opencode`、`codex-acp`、`gemini` 预设及自定义配置）；OpenAI Codex 通过 `@hagency/subagent-driver-codex` 直连 `codex app-server --stdio`。所有会话共享按需拉起的本地会话守护进程（POSIX/WSL 下为版本化 `UDS`，Windows 下为版本化 `Named Pipe`），具备四级权限上限夹紧、防符号链接逃逸路径校验、独立于进程生命周期的 `RetainedTranscriptStore` 以及 Antigravity App 内联卡片与右侧栏实时 Transcript 面板。

## 安装与 Antigravity 插件

要求 Node.js `>= 22.12`（或 `^20.19.0`）与 `pnpm`。在 `tools/harness-plugins` 目录下执行构建、校验与安装：

```sh
pnpm install
pnpm run build
pnpm run validate:agy

# 安装到 Antigravity（~/.gemini/config/plugins/）
agy plugin install ./plugins/agy-subagent-acp
agy plugin install ./plugins/agy-subagent-codex
```

| 插件 / 子包 | 目标 Harness | 包含能力 |
| --- | --- | --- |
| [`plugins/agy-subagent-acp`](plugins/agy-subagent-acp/README.md) | `agy`、`dsh`、`opencode`、`codex-acp`、`gemini` 及自定义 `acp.targets` | MCP 服务 `acp`（`agy-subagent-acp_acp`，`7+1` 工具）、内联卡片 + 右侧栏实时 Transcript（`.acp-subagent`）+ 配置面板、`subagent-acp` 技能与 `Stop` 取消钩子 |
| [`plugins/agy-subagent-codex`](plugins/agy-subagent-codex/README.md) | OpenAI `codex app-server --stdio`（WSL、Linux、macOS、Windows） | MCP 服务 `codex`（`agy-subagent-codex_codex`，`7+1` 工具）、内联卡片 + 右侧栏实时 Transcript（`.codex-subagent`）+ 配置面板、`subagent-codex` 技能与 `Stop` 取消钩子 |
| `packages/core`（`@hagency/subagent-core`） | 共享核心运行时 | 独立后台会话守护进程、统一 `finalizeClose` 与 3 分钟短驻留 `SessionPool`、`RetainedTranscriptStore`、六层配置解析器、CAS 锁安全写入器、四级权限策略、WSL/Windows 互操作与进程组监管器 |
| `packages/driver-acp`（`@hagency/subagent-driver-acp`） | ACP 协议目标 | 容错 NDJSON 流、预设探测、实时 `configOptions` 同步、Chooser Guard 多选保护、`rawInput` 路径校验与 `_session/steering` |
| `packages/driver-codex`（`@hagency/subagent-driver-codex`） | OpenAI Codex | 原生与 WSL->Windows 双端探测、Windows 11 `mxc` AppContainer 沙箱适配、`model/list` 模型探测、`turn/steer` 与反向审批/提问桥接 |
| `packages/panel-ui`（`@hagency/subagent-panel-ui`） | MCP App 宿主 | 编译期单文件 Preact + `@modelcontextprotocol/ext-apps` 打包器（生成 `card.html` 与 `panel.html`，零运行时浏览器依赖冗余） |
| `packages/host-mcp`（`@hagency/subagent-host-mcp`） | MCP 宿主端 | 零外部 SDK 的 stdio MCP 服务（`io.modelcontextprotocol/ui` 协商门控、`_meta` 会话隔离、`notifications/progress` 心跳、`notifications/cancelled`）与快路径 `Stop` 钩子 |

> **Linux / WSL 桌面端提示：** 若桌面启动器未加载 `~/.nvm`，请将 Node 软链接至 `~/.local/bin`（`ln -sf "$(command -v node)" ~/.local/bin/node`）。

## 直调 MCP 委派工作流与配置快速开始

宿主主 Agent 直接调用 7 个核心 MCP 工具（`run`、`send`、`steer`、`wait`、`respond`、`inspect`、`cancel`，UI 宿主额外提供 `panel`）：

- `run` 每轮渲染一张实时内联状态卡片（可一键打开右侧栏实时 Transcript），支持 `promptFile` 直接传入磁盘计划/规范文件路径（免内联复制），默认在轮次结束后保留 3 分钟短驻留期并自动回收（多轮持久化传 `keepOpen: true` 配合 `send`）。
- 完整参数、状态矩阵、`waitMs: 0` 并行扇出、脱离唤醒与 `onApprovalRequest`（`"ask"` \| `"deny"`）规则见 [MCP 工具与会话生命周期](docs/mcp-tools.md)。

用户级配置位于 `~/.config/hagency/harness-plugins.json`（项目级 `<workspace>/.agents/config/hagency/harness-plugins.json` 仅支持收紧型覆盖，详见[配置与目录规范](docs/configuration.md)）：

```json
{
  "defaultPermissionTier": "workspace-write",
  "maxPermissionTier": "workspace-write",
  "acp": {
    "defaultTarget": "dsh"
  },
  "codex": {
    "runtime": "auto",
    "windowsSandbox": "auto",
    "defaultEffort": "high",
    "commands": {
      "posix": "/home/alice/.local/bin/codex",
      "windows": "C:\\Users\\alice\\scoop\\shims\\codex.exe"
    }
  }
}
```

## 文档导航

各专题权威规范见 [`docs/`](docs/)（英文）：[配置与目录规范](docs/configuration.md)、[MCP 工具与会话生命周期](docs/mcp-tools.md)、[协议驱动与目标 Harness](docs/drivers.md)、[架构设计](docs/architecture.md)、[开发维护指南](docs/development.md) 与 [故障排查](docs/troubleshooting.md)。
