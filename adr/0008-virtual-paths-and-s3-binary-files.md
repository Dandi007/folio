**简体中文** | [English](./0008-virtual-paths-and-s3-binary-files.en.md)

# ADR-0008：S3 风格相对虚拟路径与 S3 兼容协议二进制文件支持

- **状态**：Accepted（Amends [ADR-0004](./0004-flat-case-and-llm-ergonomic-edits.md)）
- **日期**：2026-12-18

## Context

随着 Folio 承接完整调研产物、工程实验资产与历史档案归档，两类约束成为瓶颈：
1. **扁平单层命名空间**无法保留多批次实验或历史归档的自然相对路径（如 `phase4/inputs/C1.png`、`archive/2025/report.md`），强行拍扁会破坏文档内相对引用并造成命名拥挤。
2. **纯文本边界**无法托管图片、PDF、录屏或压缩包等二进制产物，迫使 Agent 将附件散落回本地文件系统，破坏单一真源（SSOT）。

同时我们仍希望保留 ADR-0004 的核心优势：**不引入目录树实体与递归浏览税**，且 **MCP 工具面保持 10 个不膨胀、不在 JSON-RPC 中传 base64**。

## Decision

1. **S3 风格虚拟相对路径（修订 ADR-0004）**
   - `filename` 允许 `/` 分隔的相对 POSIX 路径（总长 `1–512`，单段 `1–255`），严格拒绝前导/尾随 `/`、`//`、`.`、`..`、`\` 与控制字符。
   - 不建 `directories` 表，无 `mkdir`/`rmdir`/`mvdir`；`folio_list(case_id, prefix?)` 仍一次平铺列出文件，支持字面量 `prefix` 过滤。
   - 三个一等公民（`index.md`、`golden-order.md`、`history.md`）继续锁定在 Case 根层；嵌套同名路径（如 `sub/index.md`）视为普通自由文件。
2. **S3 兼容协议二进制文件（走 Folio HTTP 流式写门）**
   - 底层接入 `@dandi007/vellum` v0.2.0 的 `S3BlobStore`（支持 `forcePathStyle`，兼容自建 RustFS/MinIO 与云端 S3/对象存储），按 `<tenant>/sha256/<h[0:2]>/<h[2:4]>/<h>` 内容寻址落盘。
   - 二进制字节传输走 Folio HTTP 流式端点（复用现有 Bearer Token 鉴权）：
     - `PUT /v1/cases/:case_id/files/<path>[?expected_revision=N]`（支持 `If-Match` 与 `Content-Type`，默认上限 `100 MiB`）；
     - `GET /v1/cases/:case_id/files/<path>[?at_revision=N]`（流式回传字节 + `ETag` + `X-Folio-Revision` + `X-Folio-Sha256`，同时兼容纯文本原样下载）；
     - `DELETE /v1/cases/:case_id/files/<path>?expected_revision=N`。
   - MCP 工具面保持 10 个：`folio_list` 返回 `content_kind / mime_type / sha256`；`folio_read` 遇二进制返回结构化元信息与 `download_path`；`folio_search` 支持按文件名/标题检索二进制附件；`folio_write_doc` / `folio_edit_doc` 拒绝静默跨类型覆盖二进制文件。
   - 提供 `folio-cli asset put/get`（流式 HTTP 客户端 + SHA-256 校验）与 `folio-cli gc-blobs --offline`（仅扫描符合 `<tenant>/sha256/<h[0:2]>/<h[2:4]>/<h>` 格式且带有效时间戳的孤儿对象，删除前二次核验 DB 引用，安全回收未引用对象）。
   - S3 未配置或故障时仅二进制操作返回 `STORAGE_UNAVAILABLE`（HTTP `503`），所有纯文本能力不受影响。

## Consequences

- 既有单层文本 Case、Memory Card、一等公民护栏与 10 工具 MCP 契约 100% 向后兼容。
- 二进制与虚拟路径资产统一纳入 Folio 的多租户隔离、只读鉴权、CAS 乐观锁与 `at_revision` 历史快照体系，且客户端零接触底层 S3 凭据。
