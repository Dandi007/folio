**简体中文** | [English](./README.en.md)

# Folio Skill Plugin

面向所有支持 MCP 与 Agent Skills 的客户端（Claude Code、Codex、Antigravity / T3 Code、OpenCode、Raft 等）的轻量、Runtime 无关 Skill 插件，严格遵循 [spec/skill.md](../spec/skill.md)。

## 包含内容

- **`skills/ckpt/SKILL.md`**：核心 `ckpt`（Checkpoint / Handover）Skill，规范四步认知外化流（`golden-order.md` → `history.md` → 权威自由文件 → 一页纸 `index.md`）与四条日常纪律。

## 安装方式

### 1. 安装 Skill

将 `plugin/skills/ckpt` 链接或复制到你的 Agent Skills 目录（例如 `~/.agents/skills/folio-ckpt` 或 `~/.claude/skills/folio-ckpt`），或通过 Claude Code 插件清单 `plugin/.claude-plugin/plugin.json` 安装。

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
