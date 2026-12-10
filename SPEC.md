**简体中文** | [English](./SPEC.en.md)

# Folio 规范（v1 草案）：对外 API 与文档读写语义

> 本文档定义 **Folio 的对外契约**：数据模型、写门不变量、底层引擎 5 原语、语义层 MCP 工具面、错误码与轻量 Skill 边界。
> 本文档**完全存储无关**：无论底层采用 SQLite、MongoDB、PostgreSQL 还是其他后端，只要对外满足本规范并通过第 7 节的黑盒契约测试，即视为兼容的 Folio 实现。

---

## 1. 数据模型与对象标识

### 1.1 Case（聚合单元）

一个 **Case** 代表围绕「一件事」演进的全部外置上下文。

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | `string` | 租户内唯一不可变标识，推荐格式 `c-<6hex>`（或实现约定前缀） |
| `title` | `string` | Case 主题，自由文本，非空（≤ 300 字符），不要求唯一 |
| `status` | `enum` | `active`（默认）\| `paused` \| `completed` \| `archived` |
| `tags` | `string[]` | 可选标签列表 |
| `revision` | `integer` | 单调递增版本号，创建为 `1`，每次更新 `+1` |
| `body` | `string` | **Index（封面）** 正文（Markdown，由服务端按节规范化渲染） |
| `created_at` / `updated_at` | `ISO 8601` | UTC 时间戳 |
| `created_by` / `updated_by` | `string` | 写入者身份（`actor`） |

### 1.2 两个一等公民（First-Class Citizens）

每个 Case 内有且只有两个一等公民享有服务端强契约保护：

1. **`Index`（封面）**
   - 存在位置：即 Case 自身的 `body`。
   - 写入规则：**只能按节（`sections`）增量更新**，不接受裸 `body` 整篇覆盖（防止模型把封面写成流水账或删丢核心节）。
   - 必有核心节：由部署配置定义（**不向内核硬编码固定语言文案**）；默认提供一组极简中立节名（例如 `["Goal", "Status", "Next"]`，或中文部署配置为 `["目标", "当前状态", "下一步"]`）。必有节永远置顶且不可删除，其余节名自由（如 `Open Questions`、`Materials` 等）。
   - 结构约束：一级标题 `# <title>` 与二级标题 `## <section>` 均由服务端生成；节正文内禁止在代码块之外出现 `#` / `##` 标题（可用 `###` 及以下）。

2. **`Golden Order`（人类意图与约束底账）**
   - 存在位置：Case 内保留文档 `golden-order.md`（逻辑槽位 `golden-order`）。
   - 写入规则：**只可 `append`**。任何通过 `write` / `delete` 原地覆盖、局部修改或删除 `golden-order.md` 的请求均被服务端拒绝（`APPEND_ONLY`）。
   - 条目格式：服务端自动生成日期（默认部署时区 `YYYY-MM-DD`）与单调递增编号 `#n`（从 `1` 起）。
   - 纠偏机制：人类改主意时追加新条目，通过 `supersedes: [旧编号...]` 显式声明取代哪些旧条目；服务端校验被取代编号必须存在（否则 `SUPERSEDES_NOT_FOUND`）。

### 1.3 自由文件（Free Docs）

除 `Index` 与 `Golden Order` 之外，Case 下所有其他文件均为**自由文件**：

- **标识**：`<case_id>/<path>`（`path` 为 Case 内相对路径，可含 `/` 分层，如 `context.md`、`research/survey.md`、`history.md`）。
- **路径安全**：`path` 长度 ≤ 512，禁止 `\`、控制字符、空段、`.` 与 `..`。
- **命名与格式**：完全自由，服务端不强加任何模板或章节校验。
- **纯文本边界**：UTF-8 纯文本，单文档上限 `8 MiB`。图片/录屏/二进制不进文档库，可上传外部对象存储后在元数据中记 `url` + `sha256`，正文只写一句说明。
- **独立版本**：每份自由文件拥有独立的 `revision`，并发修改互不阻塞。

---

## 2. 写门不变量（Write Gate Invariants）

所有写入请求必须经同一道写门校验，以下 6 条不变量对所有存储实现强制生效：

- **`INV-1` 乐观锁（Revision CAS）**：更新或删除已有文档（含 `Index` 与自由文件）必须携带 `expected_revision`；若与当前 `revision` 不等，拒绝写入并返回 `REVISION_CONFLICT`（附当前 `revision`）。`append` 由服务端原子取当前最大编号加一，不需要调用方传 `expected_revision`。
- **`INV-2` 写入幂等（`request_id`）**：所有写操作支持可选 `request_id`。同一 `(tenant, actor, request_id)`：请求载荷一致时重放原回执（标记 `replayed: true`）；载荷不同时拒绝并返回 `IDEMPOTENCY_CONFLICT`。
- **`INV-3` 整份版本快照（Versioning）**：每次更新或删除前，服务端在同一事务内保存旧文档的完整快照，支持按 `at_revision` 只读回溯任意历史版本。
- **`INV-4` 一等公民保护**：`golden-order.md` 拒绝任何非 `append` 的写/删操作（`APPEND_ONLY`）；`Index` 必有核心节拒绝传 `null` 删除（`INDEX_SECTION_REQUIRED`），节正文含代码块外 H1/H2 拒绝（`INDEX_SECTION_HEADING`）。
- **`INV-5` 显式状态流转**：创建或更新自由文件、追加 `Golden Order` **不会**隐式改变 Case 的 `status`（例如不会把 `paused` 或 `archived` 的 Case 自动切回 `active`）；`status` 只能经显式更新改变。
- **`INV-6` 租户隔离与归属审计**：所有读写与检索严格限定在当前凭据所属 `tenant` 内；每次写入记录 `actor` 与时间戳；只读凭据拒绝任何写操作。

---

## 3. 底层文档引擎 5 原语（Engine Primitives）

底层文档引擎面向存储适配与内部调用，收敛为 **5 个正交原语**。遵循**渐进披露（Progressive Disclosure）**原则：`list` 与 `search` 永远只返回轻量索引与文档大小提示，不吐全文。

| 原语 | 语义与关键参数 | 返回要点 |
|---|---|---|
| `list` | 不传 `case_id`：按 `status` / `tag` / `limit` / `cursor` 列 Case；传 `case_id`：列该 Case 内所有文件（含 `golden-order.md`）。 | 轻量条目：`id / title(或 path) / status / revision / bytes / updated_at` |
| `search` | 按 `q`（全文检索）+ 可选 `case_id` / `status` / `limit` 检索。 | 命中列表：`case_id / path(或 index) / title / revision / bytes / snippet` |
| `read` | 读 `Index`（不传 `path`）或指定 `path`；支持 `offset / limit`（默认 12,000 字符，上限 64,000）与 `at_revision`。 | 完整元数据 + `body` + `total_chars / offset / next_offset` |
| `write` | 新建 Case（`scaffold=true` 时同步初始化 `Index` 与空 `golden-order.md`）；按 `sections` 更新 `Index` 或改 `title/status/tags`；创建或更新自由文件（支持局部 `edits: [{old, new}]` 或整篇 `body`）；软删自由文件。 | 写入回执：`id / revision / updated_at / replayed` + 可选 `warnings`（如空节提示） |
| `append` | 向只追加文档追加结构化条目（服务端原子编号 `#n`、日期、校验 `supersedes`）。 | 写入回执：`id / revision / entry(#n) / updated_at / replayed` |

---

## 4. 语义层 MCP 工具面（Semantic MCP Surface）

直接暴露给 AI Agent 的 MCP 工具面，在引擎 5 原语之上做一层**极薄语义适配**——把一等公民契约直接编码进工具名与参数形状里，压缩误用空间。

### 4.1 工具清单（共 8 个，只读凭据仅暴露前 3 个）

#### 读与发现（3 个，只读安全）
1. **`folio_list`**
   - 入参：`case_id?`、`status?`、`tag?`、`limit?`、`cursor?`
   - 行为：未传 `case_id` 时列 Case；传 `case_id` 时列该 Case 的全部文件清单（含 `revision` 与 `bytes`）。
2. **`folio_search`**
   - 入参：`q`（必填）、`case_id?`、`status?`、`limit?`
   - 行为：跨 Case 或限定单 Case 全文检索，返回轻量命中与 `snippet`。
3. **`folio_read`**
   - 入参：`case_id`（必填）、`path?`（省略时读 `Index`；传 `"golden-order.md"` 读 Golden Order；传其他路径读自由文件）、`at_revision?`、`offset?`、`limit?`
   - 行为：按需分页读取正文或历史快照。

#### Case 与一等公民写入（3 个）
4. **`folio_create_case`**
   - 入参：`title`（必填）、`sections?`（初始封面节）、`tags?`、`request_id?`
   - 行为：创建 Case，自动生成 `Index` 骨架（必有核心节置顶）与空的只追加 `golden-order.md`。
5. **`folio_update_index`**
   - 入参：`case_id`（必填）、`expected_revision`（必填）、`sections?`（`Record<string, string | null>`，只传要改的节，`null` 删非必有节）、`title?`、`status?`、`tags?`、`request_id?`
   - 行为：按最终态增量更新 `Index` 封面或显式修改 Case 元数据/状态。
6. **`folio_add_golden_order`**
   - 入参：`case_id`（必填）、`title`（单行摘要，必填）、`quote`（人类关键原话，必填）、`source?`（来源定位，如 session/msg ID 或时间）、`points?`（对齐后的要点数组）、`supersedes?`（被取代的旧条目正整数编号数组）、`request_id?`
   - 行为：专用于向 `golden-order.md` 追加带编号条目。**不暴露泛化的 `append` 工具**，确保模型一眼明确语义、无法误用。

#### 自由文件写入（2 个）
7. **`folio_write_doc`**
   - 入参：`case_id`（必填）、`path`（必填，禁止 `"golden-order.md"`）、`expected_revision?`（创建时省略，更新已有文件时必填）、`body?`、`edits?`（`[{old, new}]`，局部精确替换）、`meta?`（如二进制指针 `url` / `sha256`）、`request_id?`
   - 行为：新建或更新自由文件。`body` 与 `edits` 二选一；已有文件优先用 `edits` 局部修改。
8. **`folio_delete_doc`**
   - 入参：`case_id`（必填）、`path`（必填，禁止 `"golden-order.md"`）、`expected_revision`（必填）、`request_id?`
   - 行为：软删除自由文件（历史快照保留；之后若再次创建同名路径，在同一文档线上继续递增 `revision`）。

### 4.2 MCP `initialize` 指令

服务端在 MCP `initialize` 响应的 `instructions` 中注入一段极短的通用提示（区分读写与只读凭据），提醒接入的 Agent：先 `folio_read` 看 `Index` 再按需读材料、`Golden Order` 须经整理对齐后用 `folio_add_golden_order` 追加、交接时按最终态更新 `Index`。

---

## 5. 统一错误码（Error Codes）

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

## 6. 轻量 Skill Plugin 契约（最佳实践层）

客户端不提供任何运行时 Hook（不做 SessionStart 注入、PreCompact 拦截、Stop 催促或 Session 绑定），仅通过一个轻量 Plugin 分发 Skill，负责把**语义层的好品味**教给外部 Agent：

1. **一事一 Case**：先 `folio_list` / `folio_search` 查已有 Case，能复用就不重复建；不为单轮闲聊建档。
2. **`Golden Order` 先对齐再写入**：不机械逐字转储聊天记录；提炼人类的真实意图、红线、取舍与判断依据，理解对齐后再调 `folio_add_golden_order`（带关键原话与出处）。Agent 自己的推断与未决问题放 `Index` 或自由文件，绝不冒充人类定论。
3. **交接即刷新 `Index` 最终态**：推进阶段或换人/换 session 前，用 `folio_update_index` 按最终态重写现状与下一步，不留「以前是 X / 最新是 Y」的叠加叙事。
4. **渐进读取，克制上下文**：先看 `Index`（与相关 `Golden Order`），再按需 `folio_read` 或 `folio_search` 具体自由文件，不全量拉取整个 Case。

---

## 7. 黑盒契约测试清单（Conformance Checklist）

任何 Folio 后端实现（SQLite / MongoDB / 其他）须通过以下最小黑盒测试集：

1. **Case 与骨架**：`folio_create_case` 生成 `revision=1` 的 `Index`（含全部必有核心节置顶）与空 `golden-order.md`。
2. **`Index` 写门**：按节局部更新保留未提及的节；传 `null` 删除非必有节成功、删除必有节返 `INDEX_SECTION_REQUIRED`；节内代码块外写 `##` 返 `INDEX_SECTION_HEADING`、代码块内写 `##` 放行。
3. **`Golden Order` 只追加**：`folio_add_golden_order` 自动生成 `#1`、`#2`；`supersedes: [1]` 成功、`supersedes: [99]` 返 `SUPERSEDES_NOT_FOUND`；`folio_write_doc` / `folio_delete_doc` 指向 `golden-order.md` 均返 `APPEND_ONLY`。
4. **自由文件与局部编辑**：支持子路径（如 `research/a.md`），拒绝 `../escape.md`；`edits` 精确替换成功、未命中返 `EDIT_NOT_FOUND`、多处命中返 `EDIT_AMBIGUOUS`。
5. **并发 CAS 与幂等**：旧 `expected_revision` 返 `REVISION_CONFLICT`；同 `request_id` 同载荷返回 `replayed: true` 且 `revision` 不递增；同 `request_id` 换载荷返 `IDEMPOTENCY_CONFLICT`。
6. **版本快照与软删复活**：`folio_read(at_revision=1)` 返回历史快照；软删自由文件后 `folio_list` 不可见，再创建同名路径继续递增 `revision`。
7. **显式状态与渐进披露**：对 `paused` Case 写文件或追加 `Golden Order` 后 `status` 仍为 `paused`；`folio_list` / `folio_search` 不返回文档全文；长文 `folio_read` 正确分页（`next_offset`）。
8. **租户与只读隔离**：跨租户不可见不可写；只读凭据 `tools/list` 不含写工具，强调写工具返 `FORBIDDEN`。
