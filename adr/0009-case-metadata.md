# ADR-0009 · Case 自定义 Metadata

标题可重复。调用方需要在分页前按结构化条件发现对象，无需读取正文。

应用字段存入 `Entry.meta.metadata`。Vellum 用 `metaFilter` 筛选，通过 Case CAS 和 `metaMerge` 替换该键。冲突时调用方需重读并合并。Folio 不解释业务角色，也不据此授权。HTTP 和 MCP 共用参数校验与分发。
