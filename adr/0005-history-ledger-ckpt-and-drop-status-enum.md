**简体中文** | [English](./0005-history-ledger-ckpt-and-drop-status-enum.en.md)

# ADR-0005：纳入 `History` 过程账本、定义 `ckpt` Skill，并砍掉 `status` 四态枚举

- **状态**：Accepted（取代 [ADR-0001](./0001-two-first-class-citizens.md) 中「仅设两个一等公民」的边界）
- **日期**：2026-12-10

## 背景（Context）

对真实生产环境 1,486 个历史工作目录的实证盘点暴露了三个核心规律：

1. **人工 `status` 四态状态机失效**：标为 `active` 的条目中超过 76% 已超过 30 天无人更新，大量已完成或已停止的工作永远停在 `active`，人工几乎不记得显式切换 `active / paused / completed / archived`，导致列表信噪比极低。
2. **最终态文档需要「记账减压阀」**：不仅是 `Index`，Case 内的每一份自由文件也应保持最新最准确的最终态；若没有一个只追加的过程账本承接阶段里程碑与被取代的旧结论，写作方要么不敢删旧内容导致文档腐化，要么删掉后失去溯源线索。
3. **`Index` 缺少体积护栏容易失控**：极端案例中 `Index` 膨胀至 112 KB，失去「一页纸快速接手」价值；而交接时缺少统一的「把认知中应外化的信息完整 dump 进 Case」的标准动作。

## 决策（Decision）

1. **三类一等公民**：每个 Case 设 `Index`（一页纸最终态封面，超 `8 KiB` 返回 `INDEX_TOO_LARGE` 软警告）、`Golden Order`（只追加人类意图底账）、`History`（只追加 chunk 过程账本），MCP 层分别暴露 `folio_add_golden_order` 与 `folio_append_history`。
2. **自由文件同样保持最终态**：每份自由文件维护各自主题最新最准确的权威事实，历史过程统一下沉进 `History`（按需通过 `folio_search` 溯源）。
3. **砍掉 `status` 四态枚举**：以客观 `updated_at`（默认倒序 + `updated_since` 过滤）加极简 `archived: boolean`（默认 `false`）取代 `active / paused / completed / archived`；服务端对 `tags` 自动小写去重。
4. **核心 Skill `ckpt`**：Plugin 层将 **`ckpt`**（等价于 Handover）定为核心 Skill，规范阶段收口与交接时的四步外化流程（`Golden Order` → `History` chunk → 权威自由文件 → 一页纸 `Index`）。

## 后果（Consequences）

- **正面**：`Index` 与所有自由文件得以长期保持干净的最终态，同时保留完整的不可篡改审计与溯源账本；彻底消灭僵尸 `active` 噪音；交接动作经 `ckpt` 标准化。
- **代价**：MCP 工具面由 9 个增至 10 个（新增 `folio_append_history`），但两本底账语义完全正交，无误用歧义。
