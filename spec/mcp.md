**简体中文** | [English](./mcp.en.md)

# Folio MCP 语义层规范（v1）

> 本规范定义直接暴露给 AI Agent 的 MCP 工具面、错误码、`initialize` 指令与黑盒一致性验收清单。
> MCP 层建立在 [底层引擎 5 原语](./engine.md) 之上，通过极薄语义适配把一等公民规则直接编码进工具名与参数形状（详见 [ADR-0002](../adr/0002-semantic-mcp-over-engine-primitives.md)）。

---

## 1. 工具清单（共 10 个；只读凭据仅暴露前 3 个）

### 1.1 读与发现（3 个，只读安全）

1. **`folio_list`**
   - 入参：`case_id?`、`updated_since?`（ISO 8601 时间下限）、`tag?`、`include_archived?`（默认 `false`）、`limit?`、`cursor?`
   - 行为：未传 `case_id` 时按 `updated_at` 倒序列出未归档 Case；传 `case_id` 时一次列出该 Case 的全部平铺文件清单（含 `revision`、`lines` 与 `bytes`）。
2. **`folio_search`**
   - 入参：`q`（必填）、`case_id?`、`include_archived?`（默认 `false`）、`limit?`
   - 行为：跨 Case 或限定单 Case 全文检索（含 `History` 溯源），返回轻量命中（含 `filename`、**命中行号 `line`**、`snippet` 与 `revision`），便于直接局部读取或编辑。
3. **`folio_read`**
   - 入参：`case_id`（必填）、`filename?`（省略时读 `Index`；传 `"golden-order.md"` / `"history.md"` 读对应底账；传其他平铺文件名读自由文件）、`start_line?`、`end_line?`（1-based 闭区间）、`at_revision?`
   - 行为：按行号区间读取带行号的正文或历史快照（返回 `total_lines` 与 `has_more`），不逼模型拉取全文。

### 1.2 Case 与一等公民写入（4 个）

4. **`folio_create_case`**
   - 入参：`title`（必填）、`sections?`（初始封面节）、`tags?`、`request_id?`
   - 行为：创建 Case，自动生成 `Index` 骨架（必有核心节置顶）与空的只追加 `golden-order.md`、`history.md`。
5. **`folio_update_index`**
   - 入参：`case_id`（必填）、`expected_revision`（必填）、`sections?`（`Record<string, string | null>`，只传要改的节，`null` 删非必有节）、`title?`、`archived?`、`tags?`、`request_id?`
   - 行为：按最终态增量更新一页纸 `Index` 封面或显式修改 Case 元数据/归档标记；若渲染后正文超过 `8 KiB`，回执附 `INDEX_TOO_LARGE` 警告。
6. **`folio_add_golden_order`**
   - 入参：`case_id`（必填）、`title`（单行摘要，必填）、`quote`（人类关键原话，必填）、`source?`（来源定位，如 session/msg ID 或时间）、`points?`（对齐后的要点数组）、`supersedes?`（被取代的旧条目正整数编号数组）、`request_id?`
   - 行为：专用于向 `golden-order.md` 追加带编号条目。
7. **`folio_append_history`**
   - 入参：`case_id`（必填）、`title`（单行摘要，必填）、`body`（本 chunk 的阶段进展、关键证据或被取代旧结论，必填，禁止代码块外 H1–H3 标题）、`supersedes?`（可选，被取代的旧历史条目编号）、`request_id?`
   - 行为：专用于向 `history.md` 追加带编号的过程 chunk。**不暴露泛化的 `append` 工具**，确保两本底账各司其职、无法误用。

### 1.3 自由文件写入与编辑（3 个，贴合模型 `Write / Edit` 肌肉记忆）

8. **`folio_write_doc`**
   - 入参：`case_id`（必填）、`filename`（必填，平铺文件名，禁止 `/`、`"golden-order.md"` 与 `"history.md"`）、`body`（必填）、`expected_revision?`（创建时省略，整篇覆盖已有文件时必填）、`meta?`（如二进制指针 `url` / `sha256`）、`request_id?`
   - 行为：新建自由文件或整篇替换；回执返回最新 `revision / lines / bytes`，后续连续编辑无需重读。
9. **`folio_edit_doc`**
   - 入参：`case_id`（必填）、`filename`（必填，禁止 `/`、`"golden-order.md"` 与 `"history.md"`）、`expected_revision`（必填）、`edits`（`[{old, new}]`，必填，精准局部替换）、`request_id?`
   - 行为：顺应大模型原生 `Edit` 直觉的局部精准修改。回执返回最新 `revision / lines / bytes`，支持连续多次编辑免重读；多处命中时报错并直接返回匹配的行号列表。
10. **`folio_delete_doc`**
    - 入参：`case_id`（必填）、`filename`（必填，禁止 `/`、`"golden-order.md"` 与 `"history.md"`）、`expected_revision`（必填）、`request_id?`
    - 行为：软删除自由文件（历史快照保留；之后若再次创建同名文件，在同一文档线上继续递增 `revision`）。

---

## 2. MCP `initialize` 指令

服务端在 MCP `initialize` 响应的 `instructions` 中注入一段极短的通用提示（区分读写与只读凭据），提醒接入的 Agent：

- 先 `folio_read` 看 `Index` 再按需读自由文件，不全量加载整个 Case；
- `Golden Order` 须经整理对齐后用 `folio_add_golden_order` 追加；
- 阶段推进或交接时按最终态更新 `Index`；
- 只读连接下仅读取并应用已有判断，不尝试写回。

---

## 3. 统一错误码（Error Codes）

业务失败以 MCP 正常工具错误（`isError: true`）返回，携带结构化 `code` 与可直接指导 Agent 自纠的 `message`：

| 错误码 | 触发场景 | Agent 自纠建议 |
|---|---|---|
| `NOT_FOUND` | Case、文件或指定 `at_revision` 不存在 | 用 `folio_list` 核对 `case_id` 或 `filename` |
| `REVISION_CONFLICT` | `expected_revision` 与当前版本不匹配 | 先 `folio_read` 拿最新正文与 `revision`，合并并发改动后换新 `request_id` 重试 |
| `IDEMPOTENCY_CONFLICT` | 复用同一 `request_id` 但请求载荷不同 | 修改内容时使用新的 `request_id` |
| `APPEND_ONLY` | 试图用 `folio_write_doc` / `folio_edit_doc` / `folio_delete_doc` 改删 `golden-order.md` 或 `history.md` | 分别改用 `folio_add_golden_order` / `folio_append_history` 追加新条目 |
| `INDEX_SECTION_REQUIRED` | 试图删除 `Index` 必有核心节 | 清空内容请传空字符串 `""`，不能传 `null` |
| `INDEX_SECTION_HEADING` | `Index` 节正文在代码块外包含 `#` / `##` 标题 | 节内分层改用 `###` 及以下 |
| `SUPERSEDES_NOT_FOUND` | `supersedes` 引用的 `#n` 编号不存在 | 先读 `golden-order.md` 核对已有条目编号 |
| `EDIT_NOT_FOUND` / `EDIT_AMBIGUOUS` | `edits[].old` 在正文中未命中或命中多处（`EDIT_AMBIGUOUS` 附带命中行号列表） | 依据返回行号补足上下文行确保唯一匹配，无需全量重读 |
| `INVALID_INPUT` | 文件名含 `/`、超长、缺必填字段、超 8 MiB 等 | 按返回字段提示修正参数 |
| `FORBIDDEN` | 凭据无效、只读凭据尝试写入或跨租户访问 | 停止写入并报告权限不足 |

---

## 4. 黑盒一致性测试清单（Conformance Checklist）

任何 Folio 服务端实现（SQLite / MongoDB / 第三方）须通过以下 8 项最小黑盒测试：

1. **Case 与骨架**：`folio_create_case` 生成 `revision=1` 的 `Index`（含全部必有核心节置顶）与空的 `golden-order.md`、`history.md`；`tags` 自动小写去重。
2. **`Index` 写门与体积护栏**：按节局部更新保留未提及的节；传 `null` 删除非必有节成功、删除必有节返 `INDEX_SECTION_REQUIRED`；节内代码块外写 `##` 返 `INDEX_SECTION_HEADING`、代码块内放行；正文超 `8 KiB` 成功并附 `INDEX_TOO_LARGE` warning。
3. **`Golden Order` 与 `History` 只追加**：`folio_add_golden_order` 与 `folio_append_history` 各自自动生成 `#1`、`#2` 并校验 `supersedes`；`folio_write_doc` / `folio_edit_doc` / `folio_delete_doc` 指向两本底账均返 `APPEND_ONLY`。
4. **平铺自由文件与连续免重读编辑**：允许平铺文件名（如 `survey.md`），拒绝含 `/` 的多级路径（如 `research/a.md`、`../escape.md`）；`folio_write_doc` 后直接拿回执 `revision` 连续两次 `folio_edit_doc` 成功；`EDIT_AMBIGUOUS` 返回命中行号列表。
5. **并发 CAS 与幂等**：旧 `expected_revision` 返 `REVISION_CONFLICT`；同 `request_id` 同载荷返回 `replayed: true` 且 `revision` 不递增；同 `request_id` 换载荷返 `IDEMPOTENCY_CONFLICT`。
6. **版本快照与软删复活**：`folio_read(at_revision=1)` 返回历史快照；软删自由文件后 `folio_list` 不可见，再创建同名文件继续递增 `revision`。
7. **显式归档与行号渐进披露**：对 `archived: true` Case 写文件或追加底账后 `archived` 仍为 `true`；`folio_list` 默认按 `updated_at` 倒序隐藏已归档并支持 `updated_since`；`folio_search` 返回命中行号且可搜到 `History` chunk；`folio_read(start_line, end_line)` 返回带行号区间正文与 `has_more`。
8. **租户与只读隔离**：跨租户不可见不可写；只读凭据 `tools/list` 不含写工具，强调写工具返 `FORBIDDEN`。
