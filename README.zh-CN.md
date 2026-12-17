# Hagency Kit

语言：简体中文 | [English](README.md)

面向 AI 辅助软件工程与内容创作的可复用 Agent 技能、场景化 Profile、提示词片段、跨 Harness 子智能体插件与 `hgc` 命令行工具集。

## 仓库目录结构

| 路径 | 说明 |
| --- | --- |
| [`skills/`](skills/) | 与具体宿主无关的 `SKILL.md` 技能包（`analyze-diff`、`diagnose-ai-workflow`、`log-analyzer`；归档技能位于 `skills/deprecated/`）。 |
| [`.agents/config/hagency/profiles/`](.agents/config/hagency/profiles/) | 按工作流场景组织的技能与工具组合配置（`dev`、`content`）。 |
| [`snippets/`](snippets/) 与 [`agents/`](agents/) | 可复用的提示词片段（`dev`、`content`、`skill`）与专用 Agent 定义。 |
| [`.agents/config/hagency/config.toml`](.agents/config/hagency/config.toml) | 工作区默认检出参数、共享工具声明（`playwright`、`ffmpeg`、`gh`、`rg`、`markitdown`）及外部 Git 技能源注册表。 |
| [`.agents/config/hagency/cleanup.toml`](.agents/config/hagency/cleanup.toml) | 仓库级清理规则策略（`clean.project_default`），供 `hgc file clean` 调用。 |
| [`tools/hagency-cli/`](tools/hagency-cli/README.zh-CN.md) | `hgc` 命令行工具，覆盖工作区管理、在线/离线文件同步、产物与 Agent 清理及本地模型代理。 |
| [`tools/harness-plugins/`](tools/harness-plugins/README.zh-CN.md) | 跨 Harness 有状态双向子智能体 TypeScript 运行时与宿主插件（提供 Antigravity 插件 `agy-subagent-acp` 与 `agy-subagent-codex`，支持 Linux、macOS、Windows 与 WSL 跨环境调用）。 |

## 快速开始（`hgc`）

要求 Python 3.11+。在仓库根目录安装（`[all]` 包含 SFTP 同步与本地模型代理可选依赖；仅需基础功能可省略 `[all]`）：

```sh
uv tool install -e 'tools/hagency-cli[all]'
hgc --help

# 查看并安装内置技能（默认安装到当前目录 ./.agents/skills，也可用 --dir 或 --global）
hgc config include .
hgc skill ls --source hagency-kit
hgc skill add hagency-kit:skills/analyze-diff --dry-run
hgc skill add hagency-kit:skills/analyze-diff

# 检查工具状态，并将指定 profile 的技能与工具一并应用到目标项目
hgc tool ls
hgc source sync --profile dev
hgc config apply -P dev --dir /path/to/project --with-tools
```

- **配置发现**：全局配置先加载，最近的工作区配置随后覆盖。用 `hgc config ls` 查看顺序。
- **命令行补全**：运行 `hgc --install-completion` 或 `hgc --show-completion bash`。
- **完整参考手册**：见 [Hagency CLI 中文指南](tools/hagency-cli/README.zh-CN.md#文档导航) 与 [架构设计（英文）](tools/hagency-cli/docs/architecture.md)。

## 内置技能（`skills/`）

`skills/` 下的活跃技能不绑定特定客户端，可直接通过 `hgc skill add hagency-kit:skills/<name>` 链接安装：

| 技能 | 适用场景 | 输出内容 |
| --- | --- | --- |
| [`analyze-diff`](skills/analyze-diff/SKILL.md) | 审阅 git diff、提交区间、分支对比或粘贴的变更集 | 面向发布的变更摘要、分类功能清单、风险点、测试缺口与发布说明草稿。 |
| [`diagnose-ai-workflow`](skills/diagnose-ai-workflow/SKILL.md) | 审计 prompt、Agent 工作流、工具链、多 Agent 协作或生产就绪度 | 基于证据评估 prompt、上下文、工具、架构、安全性与可靠性健康度并给出改进方案。 |
| [`log-analyzer`](skills/log-analyzer/SKILL.md) | 排查应用、服务端、JSON、CI 或 `.gz` 轮转日志 | 在受限窗口与敏感信息脱敏前提下采样分析错误峰值、故障链路、慢请求与事件时间线。 |

位于 `skills/deprecated/` 下的归档技能在常规发现、补全与通配选择中会自动跳过，仅在显式指定完整路径时才可安装。

## 场景 Profile 与工具目录（`.agents/config/hagency/profiles/` & `.agents/config/hagency/config.toml`）

`.agents/config/hagency/profiles/<name>/config.toml` 从 `hagency-kit` 及 [`.agents/config/hagency/config.toml`](.agents/config/hagency/config.toml) 注册的外部 Git 源中挑选技能选择器，并自动继承工作区工具目录（`playwright`、`ffmpeg`、`gh`、`rg`、`markitdown`）：

| Profile | 配置文件 | 场景定位 |
| --- | --- | --- |
| `dev` | [`.agents/config/hagency/profiles/dev/config.toml`](.agents/config/hagency/profiles/dev/config.toml) | 代码重构、系统化调试、TDD、原型验证、架构设计、前端界面设计与技术写作。 |
| `content` | [`.agents/config/hagency/profiles/content/config.toml`](.agents/config/hagency/profiles/content/config.toml) | 演示文稿、架构图生成、通俗讲解（`eli5`）、内容写作与产品视频制作流程。 |

使用前先同步外部源（`hgc source sync --profile <name>`），再将技能物化到目标项目的 `.agents/skills` 容器（`hgc config apply -P <name> -d /path/to/project`，加 `-T` 一并安装所需工具；详见 [Profiles 指南](tools/hagency-cli/docs/workspace/config.md) 与 [Tools 指南](tools/hagency-cli/docs/workspace/tools.md)）。

## Harness 子智能体插件（`tools/harness-plugins/`）

要求 Node.js 22.12+（或 20.19+）与 `pnpm`。在 `tools/harness-plugins` 目录下构建、校验并安装 Antigravity 子智能体插件：

```sh
cd tools/harness-plugins
pnpm install
pnpm run build
pnpm run validate:agy

agy plugin install ./plugins/agy-subagent-acp
agy plugin install ./plugins/agy-subagent-codex
```

| 插件 | 目标 Harness | 核心能力 |
| --- | --- | --- |
| [`agy-subagent-acp`](tools/harness-plugins/plugins/agy-subagent-acp/README.md) | 原生支持 ACP 的 Harness（`dsh`、`agy`、`opencode`、`codex-acp`、`gemini` 及自定义配置） | 直调 MCP 子智能体工具（`7+1`）、共享多轮 `SessionPool`、运行中 `_session/steering` 引导、双向权限与表单（`requestPermission` / `elicitation`）桥接、内联卡片与实时 Transcript 面板及 `subagent-acp` 技能。 |
| [`agy-subagent-codex`](tools/harness-plugins/plugins/agy-subagent-codex/README.md) | OpenAI Codex（`codex app-server --stdio`） | 直调 MCP 子智能体工具（`7+1`）、原生与 WSL<->Windows 自动探测及 `WSLENV` 桥接、逐轮沙箱策略同步、实时 `turn/steer`、反向审批/提问 RPC 桥接、内联卡片与实时 Transcript 面板及 `subagent-codex` 技能。 |

- **WSL 与 Windows 跨环境优先级**：默认 `runtime="auto"` 下优先调用同环境二进制（WSL 内优先使用 WSL 版），缺失时自动回退至当前 Windows 用户的安装版本（`codex.exe`、`.cmd` 包装脚本与 `%USERPROFILE%\.codex`），并可通过 `~/.config/hagency/harness-plugins.json` 显式指定。
- **完整参考手册**：见 [Harness Plugins 中文指南](tools/harness-plugins/README.zh-CN.md#文档导航) 与 [架构设计（英文）](tools/harness-plugins/docs/architecture.md)。
