**简体中文** | [English](./engine.en.md)

# Folio 底层引擎规范（v1）

> 本规范定义 Folio 的数据模型、写门不变量与底层文档引擎 5 原语。
> 本规范**完全存储无关**：无论底层采用 SQLite、MongoDB、PostgreSQL 还是其他后端，只要满足以下不变量与原语语义，即视为合规的 Folio 引擎实现。

---

## 1. 数据模型与对象标识

### 1.1 Case（聚合单元）

一个 **Case** 聚合围绕「一件事」演进的全部外置上下文。

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | `string` | 租户内唯一不可变标识，推荐格式 `c-<6hex>`（或实现约定前缀） |
| `title` | `string` | Case 主题，自由文本，非空（≤ 300 字符），不要求唯一 |
| `archived` | `boolean` | 是否归档，默认 `false`（归档后默认列表隐藏；活跃度由 `updated_at` 客观体现，不设人工四态状态机） |
| `tags` | `string[]` | 可选标签列表；服务端自动转为小写并去重 |
| `revision` | `integer` | 单调递增版本号，创建为 `1`，每次更新 `+1` |
| `body` | `string` | **`Index`（封面）** 正文（Markdown，由服务端按节规范化渲染） |
| `created_at` / `updated_at` | `ISO 8601` | UTC 时间戳 |
| `created_by` / `updated_by` | `string` | 写入者身份（`actor`） |

### 1.2 三个一等公民（First-Class Citizens）

每个 Case 内有且只有三个一等公民享有服务端强契约保护（详见 [ADR-0005](../adr/0005-history-ledger-ckpt-and-drop-status-enum.md)）：

1. **`Index`（一页纸封面）**
   - 存在位置：即 Case 自身的 `body`。
   - 写入规则：**只能按节（`sections`）增量更新**，不接受裸 `body` 整篇覆盖。
   - 必有核心节：由部署配置定义（不向内核硬编码特定语言文案）；默认提供一组极简中立节名（例如 `["Goal", "Status", "Next"]`，或中文部署配置为 `["目标", "当前状态", "下一步"]`）。必有节永远置顶且不可删除，其余节名自由（如 `Open Questions`、`Materials` 等）。
   - 结构约束：一级标题 `# <title>` 与二级标题 `## <section>` 均由服务端生成；节正文内禁止在代码块之外出现 `#` / `##` 标题（`###` 及以下可用）。
   - **体积软护栏**：`Index` 是一页纸总览，细节应拆入自由文件；渲染后正文超过阈值（默认 `8 KiB`）时，写入仍成功但回执返回 `INDEX_TOO_LARGE` 警告提示拆分。

2. **`Golden Order`（人类意图底账——命名取自于《艾尔登法环》中的黄金律法）**
   - 存在位置：Case 内保留文档 `golden-order.md`（逻辑槽位 `golden-order`）。
   - 写入规则：**只可 `append`**。任何通过 `write` / `edit` / `delete` 原地覆盖、局部修改或删除 `golden-order.md` 的请求均被服务端拒绝（`APPEND_ONLY`）。
   - 条目格式：服务端自动生成日期（默认部署时区 `YYYY-MM-DD`）与单调递增编号 `#n`（从 `1` 起）。
   - 纠偏机制：人类改主意时追加新条目，通过 `supersedes: [旧编号...]` 显式声明取代哪些旧条目；服务端校验被取代编号必须存在（否则 `SUPERSEDES_NOT_FOUND`）。

3. **`History`（过程账本）**
   - 存在位置：Case 内保留文档 `history.md`（逻辑槽位 `history`）。
   - 写入规则：**只可 `append`**（按一个个带编号的 chunk 追加）。拒绝任何 `write` / `edit` / `delete` 原地修改或删除（`APPEND_ONLY`）。
   - 条目格式：服务端自动生成日期与单调递增编号 `#n`，条目包含单行 `title`、正文 `body`（正文内禁止代码块外 H1–H3 标题，避免破坏条目切分）以及可选 `supersedes: [旧编号...]`。
   - 角色定位：作为所有最终态文档的记账兜底与溯源日志；平时接手无需通读，需要查因果链时通过 `search` 精准命中对应 chunk。

### 1.3 自由文件（Free Docs）

除 `Index`、`Golden Order` 与 `History` 之外，Case 下所有其他文件均为**自由文件**。Case 是**平铺的单层文件夹**，不允许嵌套多级子目录（详见 [ADR-0004](../adr/0004-flat-case-and-llm-ergonomic-edits.md)）：

- **标识**：`<case_id>/<filename>`（平铺单层文件名，如 `context.md`、`survey.md`、`design.md`）。
- **文件名安全**：`filename` 长度 ≤ 255，**禁止 `/`**、`\`、控制字符，且不能为 `.` 或 `..`。
- **命名与格式**：完全自由，服务端不强加任何模板或章节校验；语义上同样维护各自主题最新最准确的最终态。
- **纯文本边界**：UTF-8 纯文本，单文档上限 `8 MiB`。图片、录屏、压缩包等大二进制不进文档库，可上传外部对象存储后在元数据中记 `url` + `sha256`，正文只写一句说明。
- **独立版本**：每份自由文件拥有独立的 `revision`，并发修改互不阻塞。

---

## 2. 写门不变量（Write Gate Invariants）

所有写入请求必须经同一道写门校验，以下 6 条不变量对所有存储实现强制生效：

- **`INV-1` 乐观锁（Revision CAS）**：更新或删除已有文档（含 `Index` 与自由文件）必须携带 `expected_revision`；若与当前 `revision` 不等，拒绝写入并返回 `REVISION_CONFLICT`（附当前 `revision`）。`append` 由服务端原子取当前最大编号加一，不需要调用方传 `expected_revision`。
- **`INV-2` 写入幂等（`request_id`）**：所有写操作支持可选 `request_id`。同一 `(tenant, actor, request_id)`：请求载荷一致时重放原回执（标记 `replayed: true`）；载荷不同时拒绝并返回 `IDEMPOTENCY_CONFLICT`。
- **`INV-3` 整份版本快照（Versioning）**：每次更新或删除前，服务端在同一事务内保存旧文档的完整快照，支持按 `at_revision` 只读回溯任意历史版本。
- **`INV-4` 一等公民保护**：`golden-order.md` 与 `history.md` 拒绝任何非 `append` 的写/删操作（`APPEND_ONLY`）；`Index` 必有核心节拒绝传 `null` 删除（`INDEX_SECTION_REQUIRED`），节正文含代码块外 H1/H2 拒绝（`INDEX_SECTION_HEADING`）。
- **`INV-5` 显式归档控制**：创建或更新自由文件、追加 `Golden Order` 或 `History` **不会**隐式取消 Case 的 `archived: true` 状态；`archived` 只能经显式更新改变。
- **`INV-6` 租户隔离与归属审计**：所有读写与检索严格限定在当前凭据所属 `tenant` 内；每次写入记录 `actor` 与时间戳；只读凭据拒绝任何写操作。

---

## 3. 底层引擎 5 原语（Engine Primitives）

底层文档引擎收敛为 **5 个正交原语**。遵循**渐进披露（Progressive Disclosure）**原则：`list` 与 `search` 永远只返回轻量索引与字节大小提示，不吐全文。

| 原语 | 语义与关键参数 | 返回要点 |
|---|---|---|
| `list` | 不传 `case_id`：默认按 `updated_at` 倒序列出未归档 Case，支持 `updated_since` / `tag` / `include_archived` / `limit` / `cursor`；传 `case_id`：一次列出该 Case 内所有平铺文件（含 `golden-order.md` 与 `history.md`）。 | 轻量条目：`id / title(或 filename) / archived / revision / lines / bytes / updated_at` |
| `search` | 按 `q`（全文检索）+ 可选 `case_id` / `include_archived` / `limit` 检索（覆盖 `Index`、自由文件与两本底账）。 | 命中列表：`case_id / filename(或 index) / line / snippet / revision / lines / bytes` |
| `read` | 读 `Index`（不传 `filename`）或指定 `filename`；支持行号区间 `start_line / end_line`（1-based，含首尾，默认上限 400 行或 32 KiB）与 `at_revision`。 | 完整元数据 + 带行号 `body` + `total_lines / start_line / end_line / has_more` |
| `write` | 新建 Case（`scaffold=true` 时同步初始化 `Index` 与空的 `golden-order.md`、`history.md`）；按 `sections` 更新 `Index` 或改 `title/archived/tags`；创建/覆盖自由文件（`body`）或局部精准编辑（`edits: [{old, new}]`）；软删自由文件。 | 写入回执：`id / revision / lines / bytes / updated_at / replayed` + 可选 `warnings`（如 `INDEX_TOO_LARGE`；回执直接携带新 `revision`，写后可连续编辑无需重读） |
| `append` | 向只追加底账（`golden-order.md` / `history.md`）追加结构化条目（服务端原子编号 `#n`、日期、校验 `supersedes`）。 | 写入回执：`id / revision / entry(#n) / lines / updated_at / replayed` |

面向 Agent 的语义层适配见 **[spec/mcp.md](./mcp.md)**。
