**简体中文** | [English](./skill.en.md)

# Folio Plugin（Skill）契约（v1）

> 本规范定义 Folio 客户端侧轻量 Plugin（Skill）的职责边界、正交三件套 Skill（**`ckpt` / `report` / `curate`**）与最佳实践纪律。
> 结构防腐化由 [MCP 服务端写门](./mcp.md) 保证；语义高质量与全生命周期协作好品味由本层 Skill 引导（详见 [ADR-0003](../adr/0003-runtime-agnostic-thin-skill-plugin.md)、[ADR-0005](../adr/0005-history-ledger-ckpt-and-drop-status-enum.md)、[ADR-0006](../adr/0006-simplify-v1-contract.md)）。

---

接手未知 Case 时先用 `folio_list(case_id)`，按文件名选读，文件清单可以为空。以下 Work 流程仅适用于有受保护封面和只追加账本的 Work Case。不要自动补建缺失的封面或账本。

增删文件前通过 `folio_list(case_id)` 查看 `fixed_files` 和文件的 `rule`。模板名只说明创建来源。

## 1. 边界定位

- **纯 Skill 分发**：Plugin 与具体 Agent Runtime 解耦，仅向外部 Agent 提供按需加载的 Skill（方法论与操作指引），不引入客户端生命周期 Hook、Session 绑定或执行循环控制。
- **可独立演进**：任何能调用 Folio MCP 的 Agent，即使未安装 Plugin 也能靠服务端写门不破坏结构；安装 Plugin 后则获得覆盖「写与交接 / 只读接手与汇报 / 整理与治理」全生命周期的一致协作习惯。

---

## 2. 三枚正交核心 Skill

为避免单一 Skill 路由失配或上下文膨胀，Plugin 收敛为 **3 个正交、克制的核心 Skill**：

### 2.1 `ckpt`（写侧：建档、盘中留痕、交接与结案归档）

核心写纪律入口——用于新工作建档、盘中实时沉淀人类约束、阶段推进/换 session 交接以及任务收官归档：

1. **盘中实时沉淀人类意志（`golden-order.md`）**：讨论中一旦出现目标澄清、取舍、否决、纠偏、质量标准或范围变化，**当轮即调用 `folio_add_golden_order` 追加**（不等换 session；改主意用 `supersedes`；保留必要原话与可核实来源，严禁编造出处或把单次选择外推成普遍原则）。
2. **四步交接外化流**：阶段推进或移交时依次执行：① 补齐本轮新对齐的 `golden-order.md` → ② 用 `folio_append_history` 记录里程碑进展、实测证据与被取代方案 → ③ 用 `folio_edit_doc`（优先）或 `folio_write_doc` 将相关自由文件更新为最新最终态（授权范围内删废稿前须在 `history.md` 留痕）→ ④ 按最终态刷新一页纸 `index.md`（目标、现状、指向 `golden-order.md #n` 的约束指针、未决与 Agent 推断、下一步、与 `folio_list(case_id)` 一致的材料清单；超 `8 KiB` 收到 `INDEX_TOO_LARGE` 时拆分细节到自由文件）。
3. **交付复核与收官归档**：宣称阶段完成前对照 `golden-order.md` 核对实际产出与缺口；事项结束或无限期暂停时，通过 `folio_list(case_id)` 取 Case 元数据 `revision` 并显式调用 `folio_update_case(..., archived: true)` 归档，避免僵尸 Active 堆积。

### 2.2 `report`（读侧：纯只读接手、现场核实与讨论综述）

纯只读认知入口——用于“resume 一下”“做到哪了”“把多轮讨论综述给人 review”等场景：

1. **渐进披露，严守只读**：先 `folio_read(case_id)` 读一页纸 `index.md`，按需 `folio_list(case_id)` 看元数据与文件清单、读 `golden-order.md` 并用 `folio_search` + 行号区间 `folio_read` 定向补读；**绝不为“读过了”顺手写回**（避免污染 `updated_at` 排序或误改归档态）。
2. **区分线索与现场**：Case 记录是高价值线索而非实时真值；汇报依赖“正在运行 / 已合并 / 已上线 / 已阻塞”等结论时，能核验真实环境就核验，无法核验则标明记录时间与“未验证”，与现场矛盾时明确指出差异。
3. **结构化表达与交接分流**：严格区分「人类已确认决定」「实测观察」「Agent 推断与建议」；若对话中同时要求保存或出现新的人类约束，转由 `ckpt` 写入，不另造写流程。

### 2.3 `curate`（治理侧：瘦身、合并与周期性清理）

防腐化维护入口——用于压缩超长 `index.md`（`> 8 KiB`）、合并同名/同源碎片 Case、清点僵尸 Active 与保守清理冗余草稿/机器噪音：

1. **底账只读、零捏造、归档优先于删除**：绝不改删 `golden-order.md` / `history.md` 既有条目；终态重写严禁捏造路径/PR/数字并完整保留有效指针；拿不准时宁可保留或 `archived: true`，绝不误删。
2. **三大标准治理流**：① **单 Case 终态瘦身**（明细下沉自由文件、过时过程记入 `history.md`、`index.md` 收束至 8 KiB 内）；② **碎片 Case 安全合并**（先迁移独有自由文件与约束指针到主 Case 并记入双方 `history.md`，再将旧 Case `index.md` 改为重定向说明并 `archived: true`，按需更新可检出的活跃反链）；③ **僵尸归档与保守删杂**（仅在授权范围内删明确机器噪音/重复副本/废弃草稿，并在 `history.md` 留痕）。

---

## 3. Skill 必须传达的五条日常纪律

1. **一事一 Case，严禁当自动化草稿垃圾桶**
   - 开新工作前先 `folio_list` / `folio_search` 确认是否已有对应 Case；能复用就不重复建。
   - 不把整个部门的无限期流水、完整代码库、大二进制，或自动化跑批产生的 `prompt`、`draft-*`、`.jsonl`/`.log`、trace、一次性 smoke test 塞进 Case。
   - 明确系统边界：Case 是围绕一件事的显学工作台；长期通用知识沉淀到 Wiki/文档库，跨任务个人偏好留在 Memory。

2. **`Golden Order` 盘中实时沉淀、高密度克制**
   - `golden-order.md` 不是原始聊天转储，也不收录单次临时操作指令；但只要出现影响方向或验收的人类约束与纠偏，当轮即整理对齐并追加。
   - Agent 自己的推断、假设与未决问题写在 `index.md` 或自由文件中，绝不冒充人类定论；交付前须对照 `golden-order.md` 核对缺口。

3. **文档保持最终态，历史下沉到 `history.md`，收官显式归档**
   - 不论 `index.md` 还是自由文件，都不叠加「以前是 X / 最新是 Y」的历史叙事；被取代且值得留档的内容统一下沉进 `history.md`。
   - 任务收官或长期停摆时显式 `folio_update_case(..., archived: true)`，不留僵尸 Active；无新进展时不空刷写入，保护 `updated_at` 信噪比。

4. **渐进读取、截断防覆盖与写后免重读**
   - 首次接手先 `folio_read(case_id)` 读 `index.md`，再按需局部读取；看到 `has_more: true`（默认上限 400 行 / 32 KiB）必须分页读全，**严禁拿截断片段执行整篇 `folio_write_doc` 覆盖**。
   - 已有文件优先用 `folio_edit_doc` 局部编辑；连续编辑复用回执返回的最新 `revision`；遇 `REVISION_CONFLICT` 重读合并，遇 `EDIT_AMBIGUOUS` 直接按返回行号补上下文重试。

5. **只读汇报核实真值，不空写回**
   - 接手或汇报现状时，对影响下一步判断的关键状态尽量核对现实环境；无法核对时标明时间与“未验证”；纯只读查询不触发任何写操作。
