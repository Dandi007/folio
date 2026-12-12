**简体中文** | [English](./README.en.md)

# Folio Skill Plugin

面向所有支持 MCP 与 Agent Skills 的客户端（Claude Code、Codex、Antigravity / T3 Code、OpenCode、Raft 等）的轻量、Runtime 无关 Skill 插件，严格遵循 [spec/skill.md](../spec/skill.md)。

## 包含内容

- **`skills/ckpt/SKILL.md`**（含 `references/index-example.md`）：核心写侧 Skill（Checkpoint / Handover / Close），规范建档、盘中实时沉淀 `golden-order.md`、四步交接外化流、结案归档（`folio_update_case`）与安全编辑自纠。
- **`skills/report/SKILL.md`**：纯只读接手与汇报 Skill（Resume / Status Brief / Review Synthesis），规范渐进披露、现场真值核验、讨论综述与不空写回纪律。
- **`skills/curate/SKILL.md`**：治理维护 Skill（Slim / Merge / Archive Hygiene），规范超长 `index.md` 终态瘦身、碎片 Case 安全合并重定向、僵尸 Active 归档与保守清理冗余草稿。

## 安装方式

### 1. 安装 Skill

将 `plugin/skills/ckpt`、`plugin/skills/report`、`plugin/skills/curate` 链接或复制到你的 Agent Skills 目录（例如 `~/.agents/skills/folio-{ckpt,report,curate}` 或 `~/.claude/skills/folio-{ckpt,report,curate}`），或直接通过插件清单 `plugin/.claude-plugin/plugin.json` / `plugin/.codex-plugin/plugin.json` 安装。

### 2. 配置 Folio MCP Server

**多租户 HTTP 模式（推荐团队 / 跨机 / Raft 使用）**：

```json
{
  "mcpServers": {
    "folio": {
      "type": "http",
      "url": "https://<your-folio-host>/mcp",
      "headers": {
        "Authorization": "Bearer ${FOLIO_TOKEN}"
      }
    }
  }
}
```

**单机本地 `stdio` 模式（零常驻服务、单文件 SQLite，需 Node 24+）**：

> 注意：MCP 客户端配置中的 `args` 不会经过 Shell 展开 `~`，`--db` 请务必填写**绝对路径**。

```json
{
  "mcpServers": {
    "folio": {
      "command": "node",
      "args": ["/abs/path/to/folio/server/dist/index.js", "--stdio", "--db", "/abs/path/to/folio.db"]
    }
  }
}
```
