# ADR-0010 · 仅在创建时应用 Work 骨架

Case 可从零个文件开始（`template: "empty"`）。省略 `template` 时使用 Work 骨架，三个初始文件各有以下保护规则。

创建时原子写入初始文件及规则，后续改动 Template 不影响已有实例。没有规则快照的存量 Case 沿用 Work v1 保护。空骨架不保留任何文件名，包含 `index.md`。Memory Card 始终只含一个受保护的文本文件。

Vellum 将路径到规则的映射作为只读快照存入 Entry 内部字段，与调用方 Metadata 隔离。文本、二进制和账本共用检查，无需迁移。通用规则编辑另行设计。
