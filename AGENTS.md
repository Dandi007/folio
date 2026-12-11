# AGENTS.md

本仓库（Folio）首先是一套哲学与契约，其次才是一个参考实现。

## 核心纪律

1. **文档为真源**：所有行为以 [PHILOSOPHY.md](./PHILOSOPHY.md)、[spec/engine.md](./spec/engine.md)、[spec/mcp.md](./spec/mcp.md)、[spec/skill.md](./spec/skill.md) 与 [adr/](./adr/README.md) 为准。
2. **E2E 红线（防 Reward Hacking）**：
   - `e2e/` 是独立纯黑盒端到端集成测试套，**严禁在 `e2e/` 中 import `server/src` 的任何内部模块**。
   - 迭代 `server/` 实现时，**禁止删除、跳过（`.skip`）或放宽 `e2e/` 中的既有断言**来换取绿灯；只有经人类明确批准变更契约（并同步更新 `spec/` 与新增 ADR）时，才能调整对应 E2E 断言。
   - 新增功能或修复线上 Bug 时，必须先在 `e2e/` 补充可复现的真实端到端场景，再改实现，最终以纯 Docker 隔离的 `make e2e` 全绿作为完成标准。
3. **开发流程**：
   - 代码与文档改动在独立 worktree 与分支上进行，走 PR 合并，不直接 commit 到 `main`。
   - 文档保持中英双语同步（默认简体中文），`README` / `PHILOSOPHY` / `spec/` 只写最终态，`adr/` 只增不改。

## 常用命令

```bash
make e2e              # 在纯 Docker 隔离环境中运行全套端到端集成测试（HTTP + 重启 + 迁移 + stdio）
make e2e-core         # 仅运行 HTTP 核心 01–06 场景
make e2e-restart      # 仅运行容器重启持久化场景（07）
make e2e-migrate      # 仅运行 docstore 迁移全链路场景（08）
make e2e-stdio        # 仅运行单机 stdio 模式等价验收
```
