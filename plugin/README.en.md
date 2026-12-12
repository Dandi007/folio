[简体中文](./README.md) | **English**

# Folio Skill Plugin

A lightweight, runtime-agnostic Skill plugin for any MCP- and Skills-capable client (Claude Code, Codex, OpenCode, multi-agent orchestrators, etc.), conforming to [spec/skill.en.md](../spec/skill.en.md).

## Contents

- **`skills/ckpt/SKILL.md`** (with `references/index-example.md`): Core write-side Skill (Checkpoint / Handover / Close) codifying Case creation, mid-session `golden-order.md` capture, the four-step externalization flow, explicit archiving (`folio_update_case`), and safe editing/error recovery.
- **`skills/report/SKILL.md`**: Strictly read-only Skill (Resume / Status Brief / Review Synthesis) codifying progressive disclosure, live reality verification, structured discussion synthesis, and zero read-side mutation.
- **`skills/curate/SKILL.md`**: Hygiene Skill (Slim / Merge / Archive Maintenance) codifying oversized `index.md` compression, safe fragmented-Case merging with redirects, zombie active auditing, and conservative free-doc pruning.

## Installation

### 1. Install the Skills

Copy or symlink `plugin/skills/ckpt`, `plugin/skills/report`, and `plugin/skills/curate` into your agent's skills directory (e.g., `~/.agents/skills/folio-{ckpt,report,curate}` or `~/.claude/skills/folio-{ckpt,report,curate}`), or install via `plugin/.claude-plugin/plugin.json` / `plugin/.codex-plugin/plugin.json`.

### 2. Connect Folio MCP Server

**Multi-tenant HTTP mode (recommended for teams, multi-machine, and multi-agent setups)**:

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
