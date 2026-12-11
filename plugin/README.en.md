[简体中文](./README.md) | **English**

# Folio Skill Plugin

A lightweight, runtime-agnostic Skill plugin for any MCP- and Skills-capable client (Claude Code, Codex, Antigravity / T3 Code, OpenCode, Raft, etc.), conforming to [spec/skill.en.md](../spec/skill.en.md).

## Contents

- **`skills/ckpt/SKILL.md`**: Core `ckpt` (Checkpoint / Handover) Skill codifying the four-step externalization flow (`golden-order.md` → `history.md` → authoritative free docs → one-page `index.md`) and four daily habits.

## Installation

### 1. Install the Skill

Copy or symlink `plugin/skills/ckpt` into your agent's skills directory (e.g., `~/.agents/skills/folio-ckpt` or `~/.claude/skills/folio-ckpt`), or install via `plugin/.claude-plugin/plugin.json`.

### 2. Connect Folio MCP Server

**Multi-tenant HTTP mode (recommended for teams, multi-machine, and Raft)**:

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

**Single-user local `stdio` mode (zero daemon, single-file SQLite; requires Node 24+)**:

> Note: MCP client JSON `args` are passed directly to `node` without shell `~` expansion. Always pass an **absolute path** to `--db`.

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
