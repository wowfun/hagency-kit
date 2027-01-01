# @hagency/connectors (`hgcn`)

基于 `@hagency/harness-core` 与 `@hagency/driver-acp` 的多源信息连接器、受控 ACP 固定任务双语摘要引擎与原子化 Git 内容树发布 CLI。

## 环境要求

- Node.js `>=24.0.0`（使用内置 `node:sqlite`）
- 支持 ACP 协议的模型后端（`opencode` v2 或 `@deepseek-ai/dsh`），用于双语摘要、播客转录归纳与关联分析
- 可选：Ruby + Bundler（用于本地构建和校验 `jekyll` 格式发布目标）

## 快速开始与日常工作流

```bash
# 1. 安装并初始化实例
pnpm add -g @hagency/connectors
hgcn setup --timezone Asia/Shanghai
hgcn doctor --text

# 2. 查看采集渠道并管理订阅
hgcn channels
hgcn subscriptions list
hgcn subscriptions add rss example --url https://example.com/feed.xml

# 3. 按数据源与固定日期窗口后台采集并生成摘要
hgcn sync --source hackernews --day 2026-12-30 --detach
hgcn status --latest --wait-seconds 10 --text

# 4. 本地无锁检索或读取已采集条目
hgcn items search "模型"
hgcn items read hackernews 42000000

# 5. 导出已通过校验的双语内容并发布至 Git 仓库
hgcn targets add main --repository https://github.com/you/content-repo.git --format jekyll --prefix content
hgcn export --target main
hgcn publish --target main --dry-run
hgcn publish --target main

# 6. 实例备份（需手动恢复）与过期数据清理
hgcn backup
hgcn instance cleanup --dry-run
```

## 输出协议与退出码

除 `hgcn help` 外，所有命令均在 `stdout` 输出单条 JSON 信封（`schemaVersion: 1`；传入 `--text` 可输出 2 空格缩进的格式化 JSON，`hgcn help --json` 输出完整机器可读契约），运行日志写入 `stderr` 与 `<dataDir>/state/runs/<runId>.log`。

| 退出码 | 状态 | 说明 |
| --- | --- | --- |
| `0` | `completed` / `queued` / `running` | 执行成功或后台任务已入队 |
| `1` | `failed` | 运行时、网络传输或校验失败 |
| `2` | `BAD_INPUT` / `CONFIG_INVALID` | 参数、配置或不安全路径错误 |
| `3` | `partial` | 部分数据源或批次成功、部分失败 |
| `4` | `deferred` | 触发每日调用预算或模型配额冷却（返回 `retryAt`） |
| `5` | `BUSY` | 当前实例已有另一个 `hgcn` 任务持有运行锁 |
| `130` | `interrupted` | 任务被取消或后台进程异常中断 |

## 存储目录与安全边界

- 默认配置文件：`~/.config/hagency/connectors/connectors.jsonc`
- 默认数据库：`~/.local/share/hagency/connectors/connectors.sqlite`
- 默认维护主题词表：`~/.local/share/hagency/connectors/topics.json`
- 安装配套运维技能：`hgcn skill install <DIR>`
- **SSRF 与公网 IP 绑定**：所有外部抓取在每一跳重定向均校验公网 IPv4 / 全局单播 IPv6，并将连接固定到已校验的 IP。
- **受控模型沙箱**：摘要、转录与关联任务仅暴露 `hgcn_input` 与 `hgcn_result` 两个固定工具，原始网页与评论始终作为不可信数据处理。

## 许可证

MIT
