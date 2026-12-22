**简体中文** | [English](./engine.en.md)

# Folio 数据模型与写门契约（v1）

> 本规范定义 Folio 的数据结构、一等公民护栏、核心写门不变量以及可选的多租户部署扩展。
> 本规范**完全存储无关**：无论是单人本地的 SQLite / 文件目录，还是团队托管的 MongoDB / PostgreSQL，只要满足核心模型与 4 条写门不变量，即视为合规的 Folio 实现。

---

## 1. 数据模型

每个 **Case** 由「案件级元数据」与「一组采用 S3 风格相对虚拟路径的文件」组成（详见 [ADR-0004](../adr/0004-flat-case-and-llm-ergonomic-edits.md)、[ADR-0006](../adr/0006-simplify-v1-contract.md)、[ADR-0008](../adr/0008-virtual-paths-and-s3-binary-files.md)）。

### 1.1 Case（案件元数据）

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | `string` | 唯一不可变标识，推荐格式 `c-<6hex>`（或实现约定前缀） |
| `title` | `string` | Case 主题，自由文本，非空（≤ 300 字符），不要求唯一 |
| `metadata` | JSON object | 应用自定义字段，默认 `{}`，使用 Case revision。与 `description`、`pinned`、权限、文件版本相互独立。 |
| `archived` | `boolean` | 是否归档，默认 `false`（归档后默认列表隐藏；活跃度由 `updated_at` 客观体现） |
| `tags` | `string[]` | 可选标签列表；服务端自动转为小写并去重 |
| `revision` | `integer` | Case 元数据版本号，创建为 `1`，每次显式更新元数据 `+1` |
| `created_at` / `updated_at` | `ISO 8601` | UTC 时间戳（Case 内任意文件写入、追加或删除也会刷新 `updated_at`） |
| `created_by` / `updated_by` | `string` | 写入者身份（`actor`；本地单人实现可默认 `"local"`） |

### 1.2 File（文件：S3 风格相对路径 + 文本/二进制统一模型）

Case 内的所有文件——包括三个根层一等公民与全部自由文件（含文本与可选 S3 二进制附件）——统一采用同一套 `File` 模型；不建目录树实体，通过 `/` 分隔的相对路径键与字面量 `prefix` 过滤组织层级：

| 字段 | 类型 | 说明 |
|---|---|---|
| `case_id` | `string` | 所属 Case ID |
| `filename` | `string` | S3 风格相对 POSIX 路径（总长 `1–512`，单段 `1–255`；禁止前导/尾随 `/`、`//`、`\`、控制字符、`.`、`..`）；`<case_id>/<filename>` 为唯一坐标 |
| `content_kind` | `"text" \| "binary"` | 内容类型（默认 `"text"`）；同一存活路径禁止跨类型静默覆盖（`CONTENT_KIND_MISMATCH`） |
| `mime_type` | `string` | 媒体类型（文本默认 `text/plain; charset=utf-8`，二进制默认 `application/octet-stream`） |
| `sha256` | `string \| null` | 二进制文件的 64 位小写 hex SHA-256 摘要（文本行可为空） |
| `body` | `string` | UTF-8 纯文本正文（默认上限 `1 MiB`）；二进制文件正文为空字符串，真实字节按租户内容寻址存放在可插拔 S3 兼容对象存储中（默认上限 `100 MiB`） |
| `revision` | `integer` | 该文件独立版本号，创建为 `1`，每次更新或追加 `+1`；不同文件并发修改互不阻塞 |
| `lines` | `integer` | 文本总行数（二进制文件为 `0`） |
| `bytes` | `integer` | UTF-8 或二进制真实字节数 |
| `created_at` / `updated_at` | `ISO 8601` | UTC 时间戳 |
| `created_by` / `updated_by` | `string` | 写入者身份（`actor`） |

> **S3 二进制可选性**：未配置 S3 凭据或 S3 不可用时，仅二进制读写返回 `STORAGE_UNAVAILABLE`（HTTP `503`），所有纯文本操作与 MCP 读/写/检索均不受影响。

<a id="templates"></a>

### 声明式 Case 模板

Template 在创建时写入文件、Metadata 和规则。修改或删除模板不影响已有实例。`memory` 固定为一个受保护的 `index.md`。`agent`、`user`、`workspace` 各自初始化可编辑的 `AGENTS.md`，默认 `metadata.role` 为模板名。业务含义由应用解释。

可选环境变量 `FOLIO_TEMPLATES_FILE` 指向服务端 UTF-8 JSON 文件。启动时加载，所有租户共用，勿放私密内容。重启后加载变更。定义不合法或与内置名称冲突时启动失败。

```json
{
  "project": {
    "metadata": { "category": "project" },
    "fixed_files": true,
    "files": {
      "notes/main.md": { "body": "# {{title}}", "rule": "protected" }
    }
  }
}
```

每个命名定义必须有 `files` 对象，以相对路径为键。`metadata` 为可选对象。文件正文默认空文本，模板正文只替换一轮 `{{title}}`。省略 `rule` 表示自由文件，`protected` 只允许更新文本。`append_only` 初始正文必须为空，限有专用追加工具的两个根账本路径。`fixed_files: true` 要求每个文件显式声明规则，创建后禁止增删文件。默认允许新增文件。

### 1.3 Work 骨架与文件规则

创建时原子写入初始文件及规则，后续改动 Template 不影响已有实例。存量库需先[离线补齐模板快照](../adr/0013-materialize-templates.md)。缺少快照时拒绝文件变更。空骨架不保留任何文件名，包含 `index.md`。Memory Card 始终只含一个受保护的文本文件。

Case 可从零个文件开始（`template: "empty"`）。省略 `template` 时使用 Work 骨架，三个初始文件各有以下保护规则。

1. **`index.md`（一页纸封面）**
   - 角色：打开 Case 的第一页，维护目标、当前状态、下一步、未决项与材料目录的**最终态**总览。
   - 护栏：创建 Work Case 时自动生成极简骨架；与自由文件共用统一的 `Write / Edit` 读写语义（读取 Case 省略文件名时默认读 `index.md`）；**禁止删除**（`PROTECTED_FILE`）。
   - 体积软护栏：渲染/写入后字节数超过阈值（默认 `8 KiB`）时，写入仍成功，但回执返回 `INDEX_TOO_LARGE` 警告提示将细节拆分至自由文件。

2. **`golden-order.md`（人类意图底账——命名取自于《艾尔登法环》中的黄金律法）**
   - 角色：记录经整理、理解、对齐后的人类约束、意志与取舍，保留原话与出处。
   - 护栏：**严格只追加**。任何 `write / edit / delete` 请求均被拒绝（`APPEND_ONLY`）。
   - 编号与纠偏：服务端自动生成日期（默认部署时区 `YYYY-MM-DD`）与单调递增编号 `#n`（从 `1` 起）；人类改主意时追加新条目并用 `supersedes: [旧编号...]` 声明取代关系，服务端校验被取代编号必须存在（否则 `SUPERSEDES_NOT_FOUND`）。

3. **`history.md`（过程账本）**
   - 角色：按带编号 chunk 记录阶段进展、里程碑与被取代的旧结论；作为所有最终态文档的记账兜底，平时无需通读，溯源时按需检索。
   - 护栏：**严格只追加**。任何 `write / edit / delete` 请求均被拒绝（`APPEND_ONLY`）。
   - 格式：服务端自动生成日期与单调递增编号 `#n`，条目仅包含单行 `title` 与 Markdown `body`。

其余任意合法相对路径（如 `context.md`、`phase4/notes.md`、`phase4/inputs/C1.png`）均为**自由文件**：服务端不强加任何模板或章节校验；三个一等公民仅锁定在根层（拒绝二进制写入），嵌套同名路径（如 `archive/index.md`）视为普通自由文件。

---

## 2. 核心写门不变量（Write Gate Invariants）

所有写入请求必须经同一道写门校验，以下 **4 条不变量** 对所有存储实现强制生效：

- **`INV-1` 乐观锁（Revision CAS）**：更新 Case 元数据，或更新/编辑/删除已有文件，必须携带 `expected_revision`；若与当前 `revision` 不等，拒绝写入并返回 `REVISION_CONFLICT`（附当前 `revision`）。向 `golden-order.md` / `history.md` 追加由服务端原子取当前最大编号加一，不需要传 `expected_revision`。
- **`INV-2` 整份版本快照（Versioning）**：每次更新、追加或删除前，服务端在同一事务内保存旧版本完整快照，支持按 `at_revision` 只读回溯任意历史版本。删除自由文件后，该文件从默认列表隐藏，但历史快照仍可按 `at_revision` 读取（不强制同名新建续接旧版本号）。
- **`INV-3` Work Case 一等公民保护**：`golden-order.md` 与 `history.md` 拒绝任何非 `append` 的写/改/删操作（`APPEND_ONLY`）；`index.md` 拒绝删除（`PROTECTED_FILE`），并在超过 `8 KiB` 时于写回执附 `INDEX_TOO_LARGE` 软警告。
- **`INV-4` 显式归档与活跃时间**：Case 内文件的写入、追加或删除会刷新 Case 的 `updated_at`，但**不会**隐式取消 `archived: true`；`archived` 只能经显式更新 Case 元数据改变。

---

## 3. 可选部署扩展：多租户与鉴权（Optional Profile）

单人本地实现（如单文件 SQLite 或本地目录服务）只需满足第 1–2 节即可完全合规。团队共享或云端托管部署可按需启用以下扩展约束：

- **租户隔离**：所有读写、列表与检索严格限定在当前凭据所属 `tenant` 内，跨租户不可见不可写。
- **归属审计**：从鉴权凭据解析可信 `actor`，记录每次写入的 `created_by` / `updated_by`。
- **只读凭据隔离**：只读凭据在 MCP `tools/list` 中仅暴露读工具（`folio_list` / `folio_search` / `folio_read`），强行调用任何写工具均返回 `FORBIDDEN`。

面向 Agent 的工具面、错误码与黑盒一致性清单见 **[spec/mcp.md](./mcp.md)**。
