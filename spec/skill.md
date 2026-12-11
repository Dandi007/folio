**简体中文** | [English](./skill.en.md)

# Folio Plugin（Skill）契约（v1）

> 本规范定义 Folio 客户端侧的轻量 Plugin（Skill）职责边界、核心 Skill **`ckpt`** 与最佳实践纪律。
> 结构防腐化由 [MCP 服务端写门](./mcp.md) 保证；语义高质量与协作好品味由本层 Skill 引导（详见 [ADR-0003](../adr/0003-runtime-agnostic-thin-skill-plugin.md)、[ADR-0005](../adr/0005-history-ledger-ckpt-and-drop-status-enum.md)、[ADR-0006](../adr/0006-simplify-v1-contract.md)）。

---

## 1. 边界定位

- **纯 Skill 分发**：Plugin 与具体 Agent Runtime 解耦，仅向外部 Agent 提供可按需加载的 Skill（方法论与操作指引），不介入客户端执行循环。
- **可独立演进**：任何能调用 Folio MCP 的 Agent，即使未安装 Plugin 也能靠服务端写门不破坏结构；安装 Skill 后则获得统一的高质量协作习惯。

---

## 2. 核心 Skill：`ckpt`（Checkpoint / Handover）

Plugin 必须提供一个名为 **`ckpt`** 的核心 Skill——本质等同于 **Handover**，在阶段推进、准备切换 session 或移交下一位协作者时使用，引导 Agent 把**当前认知里应该外化进 Case 的全部信息完整、有序地 dump 进去**：

1. **沉淀人类意志（`golden-order.md`）**：提炼本轮新对齐的人类约束、目标与取舍（不含单次临时操作指令），经理解对齐后调用 `folio_add_golden_order` 追加（改主意用 `supersedes`）。
2. **记录过程账本（`history.md`）**：将本阶段关键进展、实测结论与被取代的旧方案按 chunk 调用 `folio_append_history` 记账，确保历史脉络可检索可回溯。
3. **更新权威事实（Free Docs）**：用 `folio_write_doc` / `folio_edit_doc` 刷新相关自由文件，确保**每一份自由文件都是对应主题最新最准确的最终态**。
4. **刷新一页纸封面（`index.md`）**：用 `folio_write_doc` / `folio_edit_doc` 按最终态重写 `index.md` 中的目标、现状、下一步、未决项与材料索引，保持一页纸克制体积（若收到 `INDEX_TOO_LARGE` 警告，将细节拆分到自由文件）。

---

## 3. Skill 必须传达的四条日常纪律

1. **一事一 Case，不为一轮闲聊或长期部门总账建单袋**
   - 开新工作前先 `folio_list` / `folio_search` 确认是否已有对应 Case；能复用就不重复建，避免碎片化。
   - 不把整个部门的无限期流水、原始大日志或无关事项塞进同一只 Case。

2. **`Golden Order` 高密度克制，严禁机械流水化**
   - `golden-order.md` 不是原始聊天转储，也不收录单次具体操作指令。
   - 只沉淀经整理、理解、对齐后的约束、红线与判断依据（带关键原话与出处）；Agent 自己的推断与未决问题写在 `index.md` 或自由文件中，绝不冒充人类定论。

3. **文档保持最终态，历史下沉到 `history.md`**
   - 不论 `index.md` 还是自由文件，都不叠加「以前是 X / 最新是 Y」的历史叙事；被取代且值得留档的内容统一下沉进 `history.md` chunk。

4. **渐进读取与写后免重读，克制上下文**
   - 首次接手时先 `folio_read(case_id)` 读一页纸 `index.md`（以及按需读相关 `golden-order.md` 条目），再结合 `folio_search` 命中的行号与 `folio_read(start_line, end_line)` 局部按需读取自由文件；需要查历史因果链时再搜 `history.md`。
   - 每次写入或局部编辑后直接复用回执返回的最新 `revision` 连续修改，不因准备下一次编辑而例行全量重读。
