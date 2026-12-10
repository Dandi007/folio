**简体中文** | [English](./skill.en.md)

# Folio Plugin（Skill）契约（v1）

> 本规范定义 Folio 客户端侧的轻量 Plugin（Skill）职责边界与核心最佳实践。
> 结构防腐化由 [MCP 服务端写门](./mcp.md) 保证；语义高质量与协作好品味由本层 Skill 引导（详见 [ADR-0003](../adr/0003-runtime-agnostic-thin-skill-plugin.md)）。

---

## 1. 边界定位

- **纯 Skill 分发**：Plugin 与具体 Agent Runtime 解耦，仅向外部 Agent 提供可按需加载的 Skill（方法论与操作指引），不介入客户端执行循环。
- **可独立演进**：任何能调用 Folio MCP 的 Agent，即使未安装 Plugin 也能靠服务端写门不破坏结构；安装 Skill 后则获得统一的高质量协作习惯。

---

## 2. Skill 必须传达的四条核心实践

1. **一事一 Case，不为一轮闲聊建档**
   - 开新工作前先 `folio_list` / `folio_search` 确认是否已有对应 Case；能复用就不重复建，避免碎片化。
   - 仅当事项需要跨 session 续航、跨 Agent 协作或沉淀阶段产出时建 Case。

2. **把人类的约束与意志整理、理解、对齐后再写入 `Golden Order`**
   - `Golden Order` 不是原始聊天转储，也不是人说一句就机械抄录一句。
   - Agent 应先提炼人类的真实诉求、红线、取舍与判断依据，在理解与对齐后再调用 `folio_add_golden_order`（附关键原话与可核实出处）。
   - Agent 自己的推断、假设与未决问题写在 `Index` 或自由文件中，绝不冒充人类定论。
   - 人类改主意时追加新条目并用 `supersedes` 指向旧编号，不试图修改历史。

3. **阶段推进与交接即刷新 `Index` 最终态**
   - 每次阶段推进或准备换人/换 session 接手时，调用 `folio_update_index` 按最终态重写现状与下一步。
   - 不在 `Index` 上叠加「以前是 X / 最新是 Y」的历史叙事；被取代且值得留档的过程信息按需记入自由文件。

4. **渐进读取与写后免重读，克制上下文**
   - 首次接手时先 `folio_read` 读 `Index`（以及按需读相关 `Golden Order` 条目），再结合 `folio_search` 命中的行号与 `folio_read(start_line, end_line)` 局部按需读取自由文件。
   - 每次写入或局部编辑后直接复用回执返回的最新 `revision` 连续修改，不因准备下一次编辑而例行全量重读。
