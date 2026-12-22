**简体中文** | [English](./mcp.en.md)

# Folio MCP 工具规范（v1）

> 本规范定义直接暴露给 AI Agent 的 MCP 工具面、错误码、`initialize` 指令与黑盒一致性验收清单。
> 工具设计建立在 [数据模型与写门契约](./engine.md) 之上，兼顾大模型原生文件读写直觉与一等公民硬护栏（详见 [ADR-0004](../adr/0004-flat-case-and-llm-ergonomic-edits.md)、[ADR-0006](../adr/0006-simplify-v1-contract.md)）。

---

## 1. 工具清单（共 10 个；启用鉴权扩展时只读凭据仅暴露前 3 个）

### Case 自定义 Metadata

局部更新优先用 `folio_update_case` 的 `metadata_patch`，传对象和 `expected_revision`。嵌套对象递归合并，`null` 删除键，数组和标量整体替换。例如 `{"app":{"color":null}}` 只删除颜色，保留角色。空补丁保留全部字段。与 `metadata` 同传返回 `INVALID_INPUT`。

`folio_create_case`、`folio_update_case` 可传 JSON 对象 `metadata`。更新时通过 `expected_revision` 校验后整体替换，省略保留原值，传 `{}` 清空。创建、更新和 `folio_list` 两种模式均返回该字段，旧数据默认 `{}`。

列举集合时，`metadata_filter` 按 JSON 包含关系匹配，例如 `{"app":{"role":"editor"}}`。空对象匹配全部。服务端先按可见范围、归档、标签、`pinned` 和 Metadata 联合筛选，再按游标分页。与 `case_id` 同传报错。

HTTP 客户端将相同参数 POST 到 `/v1/cases/create`、`/v1/cases/update` 或 `/v1/cases/list`，直接接收结果对象。鉴权与权限检查同 MCP。

创建时用 `template` 选择模板，MCP 参数枚举列出可用名称。普通 Case 默认 `work`，`kind="memory"` 默认 `memory`。单传 `template="memory"` 自动选用 Memory 命名空间。类型与模板冲突、名称未知或没有可写的封面却传入 `index_body` 时返回 `INVALID_INPUT`。创建参数中的 Metadata 按顶层键覆盖模板默认值。`empty` 创建零文件。

创建、列表与更新回执返回只读的 `template`（已知时）与 `fixed_files`。按角色发现请用 `metadata_filter`。详见[模板定义](./engine.md#templates)。

`folio_list(case_id)` 的文件项可含 `rule`。`protected` 仅允许文本更新，`append_only` 只允许对应账本工具追加，账本工具拒绝普通文件。无规则文件即使与 Work 根文件同名也按普通文件处理。没有 `index.md` 时默认读返回 `NOT_FOUND`。封面大小警告只适用于受保护封面。

### 1.1 读与发现（3 个，只读安全）

1. **`folio_list`**
   - 入参：`case_id?`、`prefix?`（仅在传入 `case_id` 时有效，字面量相对路径前缀过滤）、`updated_since?`（ISO 8601 时间下限）、`tag?`、`include_archived?`（默认 `false`）、`limit?`、`cursor?`、`kind?`、`pinned?`、`metadata_filter?`
   - 行为：未传 `case_id` 时按 `updated_at` 倒序列出未归档 Case（返回轻量元数据）；传 `case_id` 时一次返回该 Case 的完整元数据以及全部（或匹配 `prefix` 的）平铺文件清单（含 `filename`、`content_kind`、`mime_type`、`sha256`、`revision`、`lines`、`bytes`、`updated_at`）。
2. **`folio_search`**
   - 入参：`q`（必填）、`case_id?`、`include_archived?`（默认 `false`）、`limit?`
   - 行为：跨 Case 或限定单 Case 全文检索（覆盖 `index.md`、自由文件、两本底账以及二进制文件的文件名/标题），返回轻量命中（含 `case_id`、`filename`、**命中行号 `line`**（二进制文件为 `0`）、`snippet`、`revision`、`lines`、`bytes`）。
3. **`folio_read`**
   - 入参：`case_id`（必填）、`filename?`（省略时默认 `"index.md"`）、`start_line?`、`end_line?`（1-based 闭区间，默认上限 400 行或 32 KiB）、`at_revision?`
   - 行为：文本文件返回完整元数据 + 带行号正文区间 + `total_lines / start_line / end_line / has_more`；二进制文件返回结构化元信息（`content_kind: "binary"`、`mime_type`、`sha256`、`bytes`、`revision`）及流式 HTTP 下载路径 `download_path`，不返回原始字节或 base64。

### 1.2 Case 元数据管理（2 个）

4. **`folio_create_case`**
   - 入参：`title`（必填）、`kind?`、`template?`、`index_body?`（可选初始 `index.md` 正文；省略时生成极简默认骨架）、`tags?`、`description?`、`pinned?`、`metadata?`
   - 行为：默认创建 Work Case（`revision=1`），同步生成 `index.md`（`revision=1`）及空的只追加 `golden-order.md`、`history.md`。
5. **`folio_update_case`**
   - 入参：`case_id`（必填）、`expected_revision`（必填，Case 元数据版本）、`title?`、`archived?`、`tags?`、`description?`、`pinned?`、`metadata?`、`metadata_patch?`
   - 行为：显式修改 Case 级元数据或归档状态，与文件正文版本完全解耦；回执返回最新 Case `revision` 与 `updated_at`。

### 1.3 只追加底账写入（2 个）

6. **`folio_add_golden_order`**
   - 入参：`case_id`（必填）、`title`（单行摘要，必填）、`quote`（人类关键原话，必填）、`source?`（来源定位，如 session/msg ID 或时间）、`points?`（对齐后的要点数组）、`supersedes?`（被取代的旧条目正整数编号数组）
   - 行为：专用于向 `golden-order.md` 追加带编号条目，服务端原子分配 `#n` 并校验 `supersedes`。回执返回 `revision / entry(#n) / lines / bytes / updated_at`。
7. **`folio_append_history`**
   - 入参：`case_id`（必填）、`title`（单行摘要，必填）、`body`（本 chunk 的阶段进展、关键证据或被取代旧结论，必填）
   - 行为：专用于向 `history.md` 追加带编号过程 chunk，服务端原子分配 `#n`。**不暴露泛化的 `append` 工具**，确保两本底账语义正交、无法误用。

### 1.4 统一文件写入与编辑（3 个，覆盖 `index.md` 与所有自由文件）

8. **`folio_write_doc`**
   - 入参：`case_id`（必填）、`filename`（必填，合法相对路径，禁止只追加文件）、`body`（必填）、`expected_revision?`（创建新自由文件时省略，整篇覆盖已有文件或 `index.md` 时必填）
   - 行为：新建纯文本自由文件，或整篇更新 `index.md` / 已有纯文本自由文件（试图覆盖二进制文件返 `CONTENT_KIND_MISMATCH`）；写受保护的 `index.md` 超过 `8 KiB` 时仍成功并在回执附 `INDEX_TOO_LARGE` 警告。回执返回最新 `revision / lines / bytes / updated_at`，后续连续编辑无需重读。
9. **`folio_edit_doc`**
   - 入参：`case_id`（必填）、`filename`（必填，合法相对路径，禁止只追加文件）、`expected_revision`（必填）、`edits`（`[{old, new}]`，必填，精准局部替换）
   - 行为：顺应大模型原生 `Edit` 直觉的局部精准修改（对二进制文件调用返 `BINARY_FILE`），同样适用于 `index.md` 与自由文件（改受保护的 `index.md` 超 `8 KiB` 附 `INDEX_TOO_LARGE` 警告）。回执返回最新 `revision / lines / bytes / updated_at`，支持连续多次编辑免重读；多处命中时报错并直接返回匹配的行号列表。
10. **`folio_delete_doc`**
    - 入参：`case_id`（必填）、`filename`（必填，合法相对路径，禁止受保护文件和只追加文件）、`expected_revision`（必填）
    - 行为：删除文本或二进制自由文件（从默认列表隐藏，此前版本快照仍可按 `at_revision` 只读回溯）。

### 1.5 HTTP 流式二进制端点（复用 Bearer Token 鉴权）

- `PUT /v1/cases/:case_id/files/<path>[?expected_revision=N]`（同时支持 `If-Match` 与 `Content-Type`，默认上限 `100 MiB`）：流式写入二进制文件并返回 `{ case_id, filename, content_kind, mime_type, bytes, sha256, revision, updated_at, updated_by }`。
- `GET /v1/cases/:case_id/files/<path>[?at_revision=N]`：流式回传原始字节（同时兼容二进制与纯文本），附 `Content-Type`、`Content-Length`、`ETag`、`X-Folio-Revision`、`X-Folio-Content-Kind`、`X-Folio-Sha256`。
- `DELETE /v1/cases/:case_id/files/<path>?expected_revision=N`（支持 `If-Match`）：删除自由文件。

---

## 2. MCP `initialize` 指令

服务端在 MCP `initialize` 响应的 `instructions` 中注入一段极短的通用提示（启用只读凭据时附只读说明），提醒接入的 Agent：

- 接手未知 Case 时先用 `folio_list(case_id)`，按文件名选读，文件清单可以为空。以下 Work 流程仅适用于有受保护封面和只追加账本的 Work Case。不要自动补建缺失的封面或账本。
- Work Case 先 `folio_read(case_id)` 看一页纸 `index.md`，再按需局部读取自由文件，不全量加载整个 Case；
- `Golden Order` 须经整理对齐后用 `folio_add_golden_order` 追加；
- 阶段推进或交接时记账进 `history.md`、更新权威自由文件，并按最终态刷新 `index.md`。

---

## 3. 统一错误码（Error Codes）

业务失败以 MCP 正常工具错误（`isError: true`）返回，携带结构化 `code` 与可直接指导 Agent 自纠的 `message`：

| 错误码 | 触发场景 | Agent 自纠建议 |
|---|---|---|
| `NOT_FOUND` | Case、文件或指定 `at_revision` 不存在 | 用 `folio_list` 核对 `case_id` 或 `filename` |
| `REVISION_CONFLICT` | `expected_revision` 与当前版本不匹配 | 先 `folio_read`（或 `folio_list(case_id)` 查 Case 元数据）拿最新 `revision`，合并并发改动后重试 |
| `APPEND_ONLY` | 试图用 `folio_write_doc` / `folio_edit_doc` / `folio_delete_doc` 改删 Work Case 的 `golden-order.md` 或 `history.md` | 分别改用 `folio_add_golden_order` / `folio_append_history` 追加新条目 |
| `PROTECTED_FILE` | 试图用 `folio_delete_doc` 删除受保护的 `index.md` | 受保护封面不可删除；需要改写请用 `folio_write_doc` 或 `folio_edit_doc` |
| `SUPERSEDES_NOT_FOUND` | `folio_add_golden_order` 的 `supersedes` 引用了不存在的 `#n` 编号 | 先读 `golden-order.md` 核对已有条目编号 |
| `EDIT_NOT_FOUND` / `EDIT_AMBIGUOUS` | `edits[].old` 在正文中未命中或命中多处（`EDIT_AMBIGUOUS` 附带命中行号列表） | 依据返回行号补足上下文行确保唯一匹配，无需全量重读 |
| `BINARY_FILE` / `CONTENT_KIND_MISMATCH` | 对二进制文件执行纯文本编辑/覆写，或用二进制接口覆写已有纯文本文件 | 二进制资产走 HTTP `/v1/cases/:case_id/files/<path>` 或 `folio-cli asset`；跨类型替换需先删后建 |
| `STORAGE_UNAVAILABLE` | S3 二进制存储未配置、不可达或对象字节/摘要校验不通过 | 仅二进制路径受影响（HTTP `503`），检查 S3 配置与连通性；纯文本操作可继续 |
| `INVALID_INPUT` | 路径越界（`..`、前导/尾随 `/`、`//`、`\`）、缺必填字段、超体积上限等 | 按返回字段提示修正参数 |
| `FORBIDDEN` *(可选鉴权扩展)* | 凭据无效、只读凭据尝试写入或跨租户访问 | 停止写入并报告权限不足 |

---

## 4. 黑盒一致性测试清单（Conformance Checklist）

### 4.1 核心必过（6 项，适用于所有实现）

1. **Work Case 骨架与独立元数据**：`folio_create_case` 创建 `revision=1` 的 Case 与三个初始文件（`index.md`、`golden-order.md`、`history.md`），`tags` 自动小写去重；`folio_update_case` 独立递增 Case `revision`，不改变 `index.md` 版本。
2. **Work Case 一等公民保护与 `index.md` 护栏**：`index.md` 可用 `folio_write_doc` / `folio_edit_doc` 读写，超 `8 KiB` 成功并附 `INDEX_TOO_LARGE` 警告，`folio_delete_doc` 删 `index.md` 返 `PROTECTED_FILE`；`folio_add_golden_order` 自动生成 `#1`、`#2` 并校验 `supersedes`；`folio_append_history` 自动生成 `#1`、`#2`；对两本底账调用 `write/edit/delete` 均返 `APPEND_ONLY`。
3. **虚拟相对路径与连续免重读编辑**：允许根层及 S3 风格相对路径（如 `survey.md`、`phase4/notes.md`），拒绝越界或非法路径（如 `../escape.md`、`/abs.md`、`a//b.md`）；`folio_write_doc` 后直接拿回执 `revision` 连续两次 `folio_edit_doc` 成功；`EDIT_AMBIGUOUS` 返回命中行号列表。
4. **并发 CAS 与历史快照**：旧 `expected_revision`（不论 Case 元数据或文件）返 `REVISION_CONFLICT`；`folio_read(at_revision=1)` 返回历史快照；删除自由文件后 `folio_list` 不可见，但其既有版本快照仍可按 `at_revision` 读取。
5. **显式归档与活跃度排序**：对 `archived: true` 的 Case 写文件或追加底账会刷新 `updated_at` 但不取消 `archived: true`；`folio_list` 默认隐藏已归档、按 `updated_at` 倒序排列并支持 `updated_since` 与 `tag` 过滤。 通过 HTTP 和 MCP 验证分页前发现、保留同级字段、null 删除、数组替换及过期 revision 拒写。
6. **渐进披露与行号检索**：`folio_read(case_id)` 省略 `filename` 默认读 `index.md`；传 `start_line / end_line` 返回带行号区间正文与 `has_more`；`folio_search` 返回命中行号且覆盖 `index.md`、`golden-order.md`、`history.md` 与自由文件。

### 4.2 可选扩展（1 项，启用多租户与鉴权部署时验证）

7. **租户与只读隔离**：跨租户数据不可见不可写；只读凭据在 `tools/list` 中不含写工具，强行调用写工具返 `FORBIDDEN`。

完整的纯 Docker 黑盒端到端测试架构、状态机模型对照与分层验证规范见 **[spec/testing.md](./testing.md)**。
