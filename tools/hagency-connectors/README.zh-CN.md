# @hagency/connectors (`hgcn`)

基于 `@hagency/harness-core` 与 `@hagency/driver-acp` 的多源信息连接器、受控 ACP 固定任务双语摘要引擎与原子化 Git 内容树发布 CLI。

## 快速开始

```bash
pnpm add -g @hagency/connectors
hgcn setup
hgcn doctor
hgcn help
```

- 默认配置文件：`~/.config/hagency/connectors/connectors.jsonc`
- 默认数据库：`~/.local/share/hagency/connectors/connectors.sqlite`
- 安装配套运维技能：`hgcn skill install <DIR>`

## 许可证

MIT
