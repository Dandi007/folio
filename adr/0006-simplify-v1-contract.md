**简体中文** | [English](./0006-simplify-v1-contract.en.md)

# ADR-0006：精简 v1 核心契约——统一 `index.md` 文件模型、去除冗余约束并解耦多租户扩展

- **状态**：Accepted（取代 [ADR-0002](./0002-semantic-mcp-over-engine-primitives.md) 中「底层 5 原语映射层」，并修订 [ADR-0005](./0005-history-ledger-ckpt-and-drop-status-enum.md) 中 `Index` 按节解析与 `History.supersedes` 约束）
- **日期**：2026-12-11

## 背景（Context）

在 v1 文档契约初成后重新按 YAGNI 与实现复杂度通盘审视，发现规范仍残留若干来自企业级多租户服务端与老模型防呆时期的重量设计：

1. **全链路 `request_id` 幂等表**：Folio 已有 `expected_revision` 乐观锁 CAS 防重复覆盖，仅剩极低频的 `append` 场景；强行要求所有存储实现维护幂等表、载荷哈希比对与 `IDEMPOTENCY_CONFLICT`，收益与复杂度严重倒挂。
2. **`Index` 服务端按节解析与多语言配置**：把 `Index` 挂在 `Case.body` 上、强制走异构 `sections` JSON 协议、维护代码块感知的 H1/H2 解析器及部署可配的核心节名，既让模型偏离统一的 `Write / Edit` 直觉，也让改一个 `tag` 都可能撞 `Index` 的乐观锁。
3. **`History` 照搬 `supersedes` 与 H1–H3 校验**：`Golden Order` 是现行有效约束底账，需要 `supersedes` 划掉旧规矩；`History` 是客观过程日志，发生过的事不会被「取代」，照搬只增加无谓复杂度。
4. **自由文件自定义 `meta` 字段**：仅为了给外部二进制留 `url / sha256` 指针，却在存储与 API 上维护一个 `folio_edit_doc` 改不到的半吊子 JSON 字典；外部链接直接写在 Markdown 正文中更直观。
5. **软删同名复活续递增 `revision`**：把极罕见的边角状态机写进跨实现必过一致性清单，徒增轻量 SQLite/文件实现的主键与历史表负担。
6. **内核强绑多租户与只读凭据裁剪**：与「单人本地极简 SQLite/目录即可合规」的定位矛盾。
7. **「底层 5 原语」抽象层与缺失的 `File` 字段表**：`write` 原语已混入 5 种操作失去正交意义，同时 `File` 对象缺少与 `Case` 对等的正式字段表。

## 决策（Decision）

1. **统一 `Case` + `File` 两张正式数据表，三个一等公民全部是平铺文件**：
   - `Case` 仅持有案件级元数据（`id / title / archived / tags / revision / created_at / updated_at / created_by / updated_by`），由独立的 `folio_update_case` 修改；
   - `index.md`、`golden-order.md`、`history.md` 与所有自由文件统一为 `File` 对象（同一张字段表：`case_id / filename / body / revision / lines / bytes / created_at / updated_at / created_by / updated_by`）。
   - `index.md` 取消服务端按节解析与多语言必有节校验，统一使用 `folio_write_doc` / `folio_edit_doc` 读写，`folio_read(case_id)` 省略 `filename` 时默认读它；保留禁删保护（`PROTECTED_FILE`）与超 `8 KiB` 软警告（`INDEX_TOO_LARGE`）。
2. **砍掉 `request_id` 幂等机制**：从核心写门不变量与 MCP 工具面移除 `request_id` 与 `IDEMPOTENCY_CONFLICT`（分布式托管实现如有需要，可在传输层自行扩展）。
3. **精简 `History`**：`folio_append_history` 仅保留 `case_id`、`title`、`body`，移除 `supersedes` 与代码块外 H1–H3 强校验。
4. **砍掉自由文件自定义 `meta`**：外部资源链接与校验和直接记在 Markdown 正文内；单文档默认上限设为 `1 MiB`（实现可按需配置）。
5. **简化删除契约**：删除自由文件后 `folio_list` 不可见、历史快照仍可按 `at_revision` 读取，不再强制要求同名新建续接旧 `revision`。
6. **多租户与鉴权拆为可选部署扩展（Optional Profile）**：核心写门收敛为 4 条通用不变量（`INV-1` 乐观锁 CAS、`INV-2` 版本快照、`INV-3` 一等公民保护、`INV-4` 显式归档与活跃时间），单机本地实现可直接 100% 通过核心 6 项黑盒一致性测试；多租户隔离与只读凭据裁剪单列为第 7 项可选扩展验收。
7. **取消冗余的「底层 5 原语」映射层**：规范直接以 `Case` + `File` 数据模型、4 条写门不变量与 10 个语义 MCP 工具定义契约。

## 后果（Consequences）

- **正面**：核心模型彻底对称（`Case` 元数据 + 平铺 `File` 集合），模型只需一套 `Read / Write / Edit` 直觉即可操作 `index.md` 与全部自由文件；错误码从 10 个收束为 7 个核心码（+ 1 个扩展码 `FORBIDDEN`）；极简 SQLite 单文件参考实现几百行代码即可完全合规。
- **代价**：`index.md` 的章节结构不再由服务端硬校验，转由 `folio_create_case` 默认骨架与 `ckpt` Skill 引导；若分布式托管部署需要跨网络幂等或租户隔离，需按可选扩展自行补齐。
