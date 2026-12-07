# Hagency CLI (`hgc`)

语言：简体中文 | [English](README.md)

`hgc` 用于统一管理 Hagency 工作区、技能源、技能、场景 Profile、命令行工具、在线/离线项目文件同步、构建产物与 Agent 清理，以及本地 OpenAI 兼容模型代理。所有命令均支持在无网络、无副作用的前提下离线运行 `--help, -h`，且 `hgc --help` 直接附带对应指南链接。

诊断输出统一写入 `stderr`（TTY 下警告为黄色、错误为红色；设置 `NO_COLOR` 或重定向 `stderr` 时输出纯文本）。

## 安装与 Python 可选依赖（Extras）

要求 Python 3.11+。在 Hagency Kit 仓库根目录安装：

```sh
# 编辑态完整安装（在 hagency-kit 仓库内开发/使用时推荐）
uv tool install -e 'tools/hagency-cli[all]'

# 非编辑态安装
uv tool install 'tools/hagency-cli[all]'
```

| 安装目标 | 包含能力 |
| --- | --- |
| `tools/hagency-cli`（基础版） | `config`、`ln`、`source`、`skill`、`tool`、`file init/pack/apply/rule/purge/clean`、`service model-proxy stop`，以及全部 `--help` 与补全路径 |
| `tools/hagency-cli[sftp]` | 安装 `paramiko`，启用 `hgc file push`、`pull` 与 `sync` |
| `tools/hagency-cli[model-proxy]` | 安装 `aiohttp` 与 `multidict`，启用 `hgc service model-proxy start` 与 `restart` |
| `tools/hagency-cli[all]` | 安装全部可选依赖 |

> 由于 `uv tool install` 重新安装时会覆盖该工具环境的 extras 选择，若同时使用 SFTP 同步与本地模型代理，建议始终安装 `[all]`（`uv tool install -e 'tools/hagency-cli[all]'`）。

## 命令树与别名

```text
hgc ln -s TARGET [DEST]
hgc source (s)   list|show|add|remove|sync
hgc skill        add|list|check
hgc tool         list|check|add|remove|install|upgrade|uninstall
hgc config (c)   init|list|show|include|exclude|add|remove|apply
hgc file         push|pull|sync|init|pack|apply|rule|purge|clean
hgc service      model-proxy start|stop|restart
```

| 作用域 | 标准命令 -> 别名 |
| --- | --- |
| 顶层命令组 | `source -> s`、`config -> c` |
| 通用子命令 | `list -> ls`、`add -> a`、`remove -> rm`、`install -> i` |
| `skill` | `add -> a, install, i` |
| `tool` | `upgrade -> update, u` |
| `config` | `include -> add, a`; `exclude -> remove, rm`; `apply -> install, i` |

`--help` 与命令行补全均覆盖所有别名。注意：`source sync` 用于更新外部 Git 技能源检出目录（不提供 `--install/-i` 或 `--update/-u` 参数），而 `file push`、`pull` 与 `sync` 用于通过 SFTP 同步项目文件。

## 常用工作流

选项别名区分大小写：`hgc skill list -S cursor/plugins -P dev` 同时指定来源（`--source, -S`）和 Profile（`--profile, -P`）。SFTP 用 `--profile, -p` 指定端点配置，用 `--port, -P` 指定端口；模型代理用 `--port, -p` 指定端口。

```sh
# 发现并安装技能
hgc config include .
hgc skill ls --source hagency-kit
hgc skill add hagency-kit:skills/analyze-diff --dry-run
hgc skill add hagency-kit:skills/analyze-diff

# 同步 Profile 关联的技能源，并将技能与工具一并物化到目标项目
hgc source sync --profile dev
hgc config apply -P dev --dir ./my-project --with-tools
hgc skill check -d ./my-project
hgc tool check -P dev --strict

# 创建跨平台链接（Windows 目录使用 PowerShell junction，其余场景使用符号链接）
hgc ln -s ../assets ./public

# 打印命令行补全脚本
hgc --install-completion
hgc --show-completion bash
```

- **`hgc ln -s TARGET [DEST]`**：`DEST` 默认为 `.`（在已存在目录内创建与 `TARGET` 同名的链接，并基于最终链接父目录解析相对 `TARGET` 路径）。在原生 Windows（含 PowerShell 与 Git Bash）下，目录目标采用 PowerShell junction（目标须已存在），文件目标采用符号链接（需开启开发者模式或提权终端）；POSIX 与 WSL 统一使用符号链接并支持悬空目标。
- **命令行补全**：覆盖命令、别名、选项、目录，以及本地可用的技能源、Profile、技能与选择器名称。补全遵循工作区发现规则与 `--checkout-dir`；缺失、无效、不可读或尚未同步的工作区数据会自动静默跳过。

## 文档导航

以下详细专题指南位于 [`docs/`](docs/)（英文）：

### 核心与配置

| 指南 | 内容概览 |
| --- | --- |
| [配置与目录规范](docs/configuration.md) | XDG 持久化路径、工作区定位规则、`config.toml` 与 Profile 配置结构、技能安装目标位置。 |
| [故障排查](docs/troubleshooting.md) | 常见问题定位、各命令族 `--dry-run` 行为边界与退出码约定。 |

### 工作区、技能、Profile 与工具

| 指南 | 内容概览 |
| --- | --- |
| [技能源（Sources）](docs/workspace/sources.md) | 注册、查看、切片同步、`--reanchor` 重置与移除本地或 Git 技能源。 |
| [技能（Skills）](docs/workspace/skills.md) | 发现 `SKILL.md` 条目、归档过滤规则、URL/路径快捷获取与重名消歧。 |
| [配置命令](docs/workspace/config.md) | 编写可复用的技能/工具组合配置，并通过链接/复制模式与 `--with-tools` 应用到项目。 |
| [工具管理（Tools）](docs/workspace/tools.md) | 离线查看声明，用 `hgc tool check` 检查可执行文件和安装记录，管理工具安装。 |

### 文件传输与清理

| 指南 | 内容概览 |
| --- | --- |
| [SFTP 文件同步](docs/files/sftp-sync.md) | 初始化 `.vscode/sftp.json`，执行单向或双向 SFTP 传输及 `--git-changed` 增量上传。 |
| [离线同步包](docs/files/sync-bundles.md) | 离线打包、SHA-256 校验并应用便携式 ZIP 快照或 Git 补丁包。 |
| [项目构建产物清理（Purge）](docs/files/purge.md) | 在深度、根目录与二次校验保护下扫描并删除可重建的项目缓存与产物。 |
| [Agent 与缓存清理（Clean）](docs/files/clean.md) | 清理过期的 Codex、Claude Code、Copilot 历史版本、暂存目录与规则匹配文件。 |
| [清理规则语法](docs/files/cleanup-rules.md) | 编写 `cleanup.toml` 匹配表达式、体积/媒体过滤、级联规则与冻结计划校验。 |

### 服务与架构设计

| 指南 | 内容概览 |
| --- | --- |
| [本地模型代理](docs/services/model-proxy.md) | 配置 OpenAI Responses/Chat 协议转换、本地回环守护进程生命周期、Hook 扩展与 JSONL 调试追踪。 |
| [架构设计](docs/architecture.md) | 微内核边界、插件清单与协调状态机、服务依赖 DAG、能力注册表与 Python extras 封装。 |
| [开发维护指南](docs/development.md) | 模块职责映射、帮助文档快照维护、传输/文件系统安全不变量与发布前校验流程。 |
