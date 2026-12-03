# Harness Plugins

语言：简体中文 | [English](README.md)

面向多端 Coding Harness 互调的共享 TypeScript 运行时与宿主插件集，支持在 Linux、macOS、Windows 与 WSL 下将 Coding Harness **A** 作为持久化、有状态、双向交互的子智能体（Subagent）集成到 Coding Harness **B** 中。

原生支持 [Agent Client Protocol (ACP)](https://agentclientprotocol.com) 的目标通过 `@hagency/subagent-driver-acp` 统一封装（内置 `dsh`、`agy`、`opencode`、`codex-acp`、`gemini` 预设及自定义配置）；OpenAI Codex 则通过 `@hagency/subagent-driver-codex` 直连 `codex app-server --stdio`。所有活跃会话共享按需拉起的本地会话守护进程（POSIX/WSL 下采用 `UDS`，Windows 下采用 `Named Pipe`），具备四级权限镜像、防符号链接逃逸的工作区路径隔离与逐会话归属隔离。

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
| [`plugins/agy-subagent-acp`](plugins/agy-subagent-acp/README.md) | `agy`、`dsh`、`opencode`、`codex-acp`、`gemini` 及自定义 `acp.targets` | MCP 服务 `acp`（`agy-subagent-acp_acp`）、`subagent-acp` 技能、`acp-worker` 后台代理与 `Stop` 取消钩子 |
| [`plugins/agy-subagent-codex`](plugins/agy-subagent-codex/README.md) | OpenAI `codex app-server --stdio`（WSL、Linux、macOS、Windows） | MCP 服务 `codex`（`agy-subagent-codex_codex`）、`subagent-codex` 技能、`codex-worker` 后台代理与 `Stop` 取消钩子 |
| `packages/core`（`@hagency/subagent-core`） | 共享核心运行时 | 独立后台会话守护进程、纯内存 `SessionPool`、四级权限与符号链接路径策略、WSL/Windows 互操作与进程组监管器 |
| `packages/driver-acp`（`@hagency/subagent-driver-acp`） | ACP 协议目标 | 容错 NDJSON 帧解析、预设探测、运行时模式切换、`rawInput` 路径范围校验与 `_session/steering` 实时引导 |
| `packages/driver-codex`（`@hagency/subagent-driver-codex`） | OpenAI Codex | 原生与 WSL->Windows 双端探测、无锁抖动 SQLite 启动重试、`turn/steer`、临时线程与反向审批/提问 RPC 桥接 |
| `packages/host-mcp`（`@hagency/subagent-host-mcp`） | MCP 宿主端 | 零外部 SDK 依赖的 stdio MCP 服务（逐调用 `_meta` 会话归属隔离 + `notifications/cancelled`）与零导入快路径 `Stop` 钩子 |

> **Linux / WSL 桌面端提示：** 为保证同一套插件清单在 Windows、macOS、Linux 与 WSL 下原生通用，`mcp_config.json` 与 `hooks.json` 直接调用 `node`。若桌面启动器未加载 `~/.nvm`，请将 Node 软链接至 `~/.local/bin`（`ln -sf "$(command -v node)" ~/.local/bin/node`）。

## MCP 工具与调用方式

两个插件均暴露一致的 10 个有状态生命周期工具：

```text
list_targets                      探测已安装二进制、运行环境、版本号与默认目标
list_sessions                     查看当前宿主对话名下的活跃（或近期已关闭）会话
run        -> sessionId           在会话池中新建会话并启动首轮任务（默认有界等待 45s）
resume     (sessionId, prompt)    复用空闲会话继续多轮对话，支持按轮调整 permissionTier
steer      (sessionId, message)   向运行中的会话注入实时引导（_session/steering 或 turn/steer）
wait       (sessionId, afterSeq)  等待运行中轮次完成或进入 requires_action（单次最长 150s）
peek       (sessionId, afterSeq)  非阻塞增量读取思考/工具/输出流，或分页读取 >256K 大输出
respond    (sessionId, requestId) 响应挂起的权限审批、user_input 提问或 elicitation 表单
interrupt  (sessionId)            中断当前轮次（对协作式进程保持连接热态以便后续 resume）
close      (sessionId)            立即关闭会话并回收底层子进程组
```

- **直接调用 MCP 工具**：适用于代码审查二方意见、目标探测与多轮交互编排，零额外包装子代理 Token 开销。
- **后台桥接子代理（`acp-worker` / `codex-worker`）**：长耗时并行自主任务可通过 `invoke_subagent` 委派；后台代理通过 `send_message` 转发 `requires_action` 交互请求，并在单次任务结束后自动调用 `close` 释放进程。

## 宿主与目标运行环境矩阵

| 宿主环境 | `runtime="auto"`（默认） | 显式 `runtime` 覆盖项 |
| --- | --- | --- |
| **WSL2**（开启 WSL 互操作的 `linux`） | 优先选用同环境 **WSL** 二进制；缺失时自动回退至**当前 Windows 账户**下的安装版本（`%USERPROFILE%`、Windows `PATH`、VS Code / Cursor 扩展内置 `codex.exe`、`.cmd` 脚本），并自动完成 `/mnt/<drive>` 双向路径转换与 `WSLENV` 环境变量桥接。 | `"native"` / `"wsl"`（仅限 WSL 二进制）或 `"windows"`（通过互操作调用 Windows 二进制）。 |
| **Linux / macOS / 原生 Windows（`win32`）** | 探测并拉起同操作系统二进制（`linux`、`darwin` 或 `windows`）。 | `"native"`（`win32` 下亦可用 `"windows"`）。不支持从原生 `win32` 自动反向桥接 WSL 目标。 |

## 常用工作流

```sh
# 执行 TypeScript Project References 编译与隔离环境下的 Vitest 测试套件
pnpm test

# 将锁定依赖的运行时打包进 plugins/* 并运行 agy 严格校验
pnpm run stage:agy
pnpm run validate:agy
```

用户级默认项与自定义 ACP 目标可配置在 `~/.config/hagency/subagents.json` 中（项目级 `<workspace>/.agents/subagents.json` 仅允许非信任权限收紧与预设选择，详见[配置与目录规范](docs/configuration.md)）：

```json
{
  "defaultPermissionTier": "workspace-write",
  "maxPermissionTier": "workspace-write",
  "acp": {
    "defaultTarget": "dsh"
  },
  "codex": {
    "runtime": "auto",
    "commands": {
      "posix": "/home/alice/.local/bin/codex",
      "windows": "C:\\Users\\alice\\scoop\\shims\\codex.exe"
    }
  }
}
```

## 文档导航

各专题权威规范见 [`docs/`](docs/)（英文）：[配置与目录规范](docs/configuration.md)、[MCP 工具与会话生命周期](docs/mcp-tools.md)、[协议驱动与目标 Harness](docs/drivers.md)、[架构设计](docs/architecture.md)、[开发维护指南](docs/development.md) 与 [故障排查](docs/troubleshooting.md)。
