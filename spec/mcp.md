**简体中文** | [English](./mcp.en.md)

# Folio MCP 语义层规范（v1）

> 本规范定义直接暴露给 AI Agent 的 MCP 工具面、错误码、`initialize` 指令与黑盒一致性验收清单。
> MCP 层建立在 [底层引擎 5 原语](./engine.md) 之上，通过极薄语义适配把一等公民规则直接编码进工具名与参数形状（详见 [ADR-0002](../adr/0002-semantic-mcp-over-engine-primitives.md)）。

---

## 1. 工具清单（共 8 个；只读凭据仅暴露前 3 个）

### 1.1 读与发现（3 个，只读安全）

1. **`folio_list`**
   - 入参：`case_id?`、`status?`、`tag?`、`limit?`、`cursor?`
   - 行为：未传 `case_id` 时列 Case；传 `case_id` 时列该 Case 的全部文件清单（含 `revision` 与 `bytes`）。
2. **`folio_search`**
   - 入参：`q`（必填）、`case_id?`、`status?`、`limit?`
   - 行为：跨 Case 或限定单 Case 全文检索，返回轻量命中与 `snippet`。
3. **`folio_read`**
   - 入参：`case_id`（必填）、`path?`（省略时读 `Index`；传 `"golden-order.md"` 读 Golden Order；传其他路径读自由文件）、`at_revision?`、`offset?`、`limit?`
   - 行为：按需分页读取正文或历史快照。

### 1.2 Case 与一等公民写入（3 个）

4. **`folio_create_case`**
   - 入参：`title`（必填）、`sections?`（初始封面节）、`tags?`、`request_id?`
   - 行为：创建 Case，自动生成 `Index` 骨架（必有核心节置顶）与空的只追加 `golden-order.md`。
5. **`folio_update_index`**
   - 入参：`case_id`（必填）、`expected_revision`（必填）、`sections?`（`Record<string, string | null>`，只传要改的节，`null` 删非必有节）、`title?`、`status?`、`tags?`、`request_id?`
   - 行为：按最终态增量更新 `Index` 封面或显式修改 Case 元数据/状态。
6. **`folio_add_golden_order`**
   - 入参：`case_id`（必填）、`title`（单行摘要，必填）、`quote`（人类关键原话，必填）、`source?`（来源定位，如 session/msg ID 或时间）、`points?`（对齐后的要点数组）、`supersedes?`（被取代的旧条目正整数编号数组）、`request_id?`
   - 行为：专用于向 `golden-order.md` 追加带编号条目。**不暴露泛化的 `append` 工具**，确保模型一眼明确语义、无法误用。

### 1.3 自由文件写入（2 个）

7. **`folio_write_doc`**
   - 入参：`case_id`（必填）、`path`（必填，禁止 `"golden-order.md"`）、`expected_revision?`（创建时省略，更新已有文件时必填）、`body?`、`edits?`（`[{old, new}]`，局部精确替换）、`meta?`（如二进制指针 `url` / `sha256`）、`request_id?`
   - 行为：新建或更新自由文件。`body` 与 `edits` 二选一；已有文件优先用 `edits` 局部修改。
8. **`folio_delete_doc`**
   - 入参：`case_id`（必填）、`path`（必填，禁止 `"golden-order.md"`）、`expected_revision`（必填）、`request_id?`
   - 行为：软删除自由文件（历史快照保留；之后若再次创建同名路径，在同一文档线上继续递增 `revision`）。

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
| `NOT_FOUND` | Case、文件或指定 `at_revision` 不存在 | 用 `folio_list` 核对 `case_id` 或 `path` |
| `REVISION_CONFLICT` | `expected_revision` 与当前版本不匹配 | 先 `folio_read` 拿最新正文与 `revision`，合并并发改动后换新 `request_id` 重试 |
| `IDEMPOTENCY_CONFLICT` | 复用同一 `request_id` 但请求载荷不同 | 修改内容时使用新的 `request_id` |
| `APPEND_ONLY` | 试图用 `folio_write_doc` / `folio_delete_doc` 改删 `golden-order.md` | 改用 `folio_add_golden_order` 追加新条目 |
| `INDEX_SECTION_REQUIRED` | 试图删除 `Index` 必有核心节 | 清空内容请传空字符串 `""`，不能传 `null` |
| `INDEX_SECTION_HEADING` | `Index` 节正文在代码块外包含 `#` / `##` 标题 | 节内分层改用 `###` 及以下 |
| `SUPERSEDES_NOT_FOUND` | `supersedes` 引用的 `#n` 编号不存在 | 先读 `golden-order.md` 核对已有条目编号 |
| `EDIT_NOT_FOUND` / `EDIT_AMBIGUOUS` | `edits[].old` 在正文中未命中或命中多处 | 补足上下文行确保唯一匹配，或重读后重试 |
| `INVALID_INPUT` | 路径非法、超长、缺必填字段、超 8 MiB 等 | 按返回字段提示修正参数 |
| `FORBIDDEN` | 凭据无效、只读凭据尝试写入或跨租户访问 | 停止写入并报告权限不足 |

---

## 4. 黑盒一致性测试清单（Conformance Checklist）

任何 Folio 服务端实现（SQLite / MongoDB / 第三方）须通过以下 8 项最小黑盒测试：

1. **Case 与骨架**：`folio_create_case` 生成 `revision=1` 的 `Index`（含全部必有核心节置顶）与空 `golden-order.md`。
2. **`Index` 写门**：按节局部更新保留未提及的节；传 `null` 删除非必有节成功、删除必有节返 `INDEX_SECTION_REQUIRED`；节内代码块外写 `##` 返 `INDEX_SECTION_HEADING`、代码块内写 `##` 放行。
3. **`Golden Order` 只追加**：`folio_add_golden_order` 自动生成 `#1`、`#2`；`supersedes: [1]` 成功、`supersedes: [99]` 返 `SUPERSEDES_NOT_FOUND`；`folio_write_doc` / `folio_delete_doc` 指向 `golden-order.md` 均返 `APPEND_ONLY`。
4. **自由文件与局部编辑**：支持子路径（如 `research/a.md`），拒绝 `../escape.md`；`edits` 精确替换成功、未命中返 `EDIT_NOT_FOUND`、多处命中返 `EDIT_AMBIGUOUS`。
5. **并发 CAS 与幂等**：旧 `expected_revision` 返 `REVISION_CONFLICT`；同 `request_id` 同载荷返回 `replayed: true` 且 `revision` 不递增；同 `request_id` 换载荷返 `IDEMPOTENCY_CONFLICT`。
6. **版本快照与软删复活**：`folio_read(at_revision=1)` 返回历史快照；软删自由文件后 `folio_list` 不可见，再创建同名路径继续递增 `revision`。
7. **显式状态与渐进披露**：对 `paused` Case 写文件或追加 `Golden Order` 后 `status` 仍为 `paused`；`folio_list` / `folio_search` 不返回文档全文；长文 `folio_read` 正确分页（`next_offset`）。
8. **租户与只读隔离**：跨租户不可见不可写；只读凭据 `tools/list` 不含写工具，强调写工具返 `FORBIDDEN`。
