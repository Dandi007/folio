**简体中文** | [English](./0002-semantic-mcp-over-engine-primitives.en.md)

# ADR-0002：底层引擎 5 原语与语义层 MCP 适配分离

- **状态**：Accepted
- **日期**：2026-12-10

## 背景（Context）

底层文档存储与检索只需要极简的 5 个通用原语（`list / search / read / write / append`）。但如果把这 5 个泛化原语直接原样暴露给 LLM Agent：
- 模型容易困惑：`append` 能不能用来追加普通文件？更新 `Index` 和更新普通文档参数为什么混在一起？
- 反过来，如果为每种实体机械展开整套 CRUD（如 `case_*` + `doc_*` 共十几个工具），又会造成工具面膨胀、增加模型选工具的认知负担。

## 决策（Decision）

将接口明确分为两层：
1. **底层引擎层**：保持极简通用的 5 原语（`list / search / read / write / append`），便于用任意存储后端（SQLite / MongoDB / PostgreSQL）实现；
2. **MCP 语义层**：在 5 原语之上做极薄适配，面向 Agent 暴露 8 个语义明确的工具（3 读：`folio_list` / `folio_search` / `folio_read`；3 一等公民写：`folio_create_case` / `folio_update_index` / `folio_add_golden_order`；2 自由文件写：`folio_write_doc` / `folio_delete_doc`）。特别地，**不暴露泛化的 `append` 工具**，只暴露专用的 `folio_add_golden_order`。

## 后果（Consequences）

- **正面**：底层引擎极易实现与替换；面向模型的 MCP 工具面既精简（仅 8 个），又把一等公民规则直接固化进工具名与参数形状，大幅降低误用率。
- **代价**：新增一等公民或语义操作时需同时更新引擎原语映射与 MCP 语义层规范（但因一等公民严格锁定为 2 个，变更频率极低）。
