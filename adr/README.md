**简体中文** | [English](./README.en.md)

# 架构决策记录（ADR）

本目录记录 Folio 演进过程中的关键设计取舍与背后的原因。

- **`README` / `PHILOSOPHY` / `spec/` 只写最终态**：永远描述「当下是什么」，不夹杂历史纠偏过程；
- **`adr/` 只增不改**：记录「为什么做这个取舍」（Context → Decision → Consequences）；若未来推翻某条决策，新增一条 ADR 标明 `Supersedes`，不原地篡改旧记录。

## 索引

| 编号 | 标题 | 状态 |
|---|---|---|
| [0001](./0001-two-first-class-citizens.md) | 每个 Case 仅设 `Index` 与 `Golden Order` 两个一等公民 | Superseded by 0005 |
| [0002](./0002-semantic-mcp-over-engine-primitives.md) | 底层引擎 5 原语与语义层 MCP 适配分离 | Superseded by 0006 |
| [0003](./0003-runtime-agnostic-thin-skill-plugin.md) | 客户端保持 Runtime 无关，仅提供轻量 Skill Plugin | Accepted |
| [0004](./0004-flat-case-and-llm-ergonomic-edits.md) | Case 平铺单层文件与顺应大模型直觉的读写编辑接口 | Amended by 0008 |
| [0005](./0005-history-ledger-ckpt-and-drop-status-enum.md) | 纳入 `History` 过程账本、定义 `ckpt` Skill，并砍掉 `status` 四态枚举 | Amended by 0006 |
| [0006](./0006-simplify-v1-contract.md) | 精简 v1 核心契约——统一 `index.md` 文件模型、去除冗余约束并解耦多租户扩展 | Accepted |
| [0007](./0007-docker-blackbox-e2e-and-stateful-verification.md) | 以纯 Docker 黑盒端到端测试、状态机模型对照与分层防线作为核心验收体系 | Accepted |
| [0008](./0008-virtual-paths-and-s3-binary-files.md) | S3 风格相对虚拟路径与 S3 兼容协议二进制文件支持 | Accepted |
| [0009](./0009-case-metadata.md) | Case 自定义 Metadata | Accepted |
| [0010](./0010-work-scaffold.md) | 仅在创建时应用 Work 骨架 | Accepted |
| [0011](./0011-metadata-patch.md) | Metadata 局部更新 | Accepted |
| [0012](./0012-declarative-templates.md) | 声明式 Case 模板 | Accepted |
| [0013](./0013-materialize-templates.md) | 一次性补齐历史实例的模板快照 | Accepted |
