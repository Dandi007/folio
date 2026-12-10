**简体中文** | [English](./README.en.md)

# Folio

> 面向 AI Agent 与人类协作的外置上下文档案体系：把围绕「一件事」演进的全部上下文聚合为一个 **Case**，随时可接手，长期不腐化。

**本仓库首先是一套哲学与契约，其次才是一个参考实现。在这个仓库里，人类维护的东西本质只有文档。**

哲学、契约与方法论由人类持续打磨和把关；具体代码实现完全可以由 AI 按这份文档生成，或者在社区出现更好的开源实现时直接替换、停止维护——但 **Folio 背后的问题定义、设计哲学与读写契约是不变的**。它与 Karpathy 提出的 LLM Wiki 思路一致：真正有生命力的是这套组织信息与协作的范式，具体实现只是可替换的载体。

完整阐述见 **[PHILOSOPHY.md](./PHILOSOPHY.md)**。

---

## 核心模型：Folio 与 Case

**Folio** 是整个体系，里面的每一个聚合单元叫做一个 **Case**——就像桌面上一只硬壳文件夹，装着「这一件事」的全部材料。

每个 **Case** 底下可以包含任意多个文件，命名与格式完全自由；但有且只有 **两个一等公民（First-Class Citizens）**：

- **`Index`**（封面）：永远保持**最终态**。谁打开这个 Case，第一眼就能看清目标、当前状态、下一步、未决项与材料目录，不需要翻几十页聊天记录。
- **`Golden Order`**（人类意图底账——命名取自于《艾尔登法环》中的黄金律法）：只追加（append-only）。记录人类的明确诉求、拍板与纠偏，保留原话与出处，不可原地篡改；改主意靠追加新条目取代旧条目。

其余材料（调研、方案、证据、过程记录、草稿等）全部自由命名、按需读写，互不阻塞。

## 四层架构

Folio 整体收敛为清晰的 4 层，与任何具体 Agent Runtime 解耦：

1. **哲学层**：核心问题定义（Case + `Index` / `Golden Order` 两个一等公民）、设计哲学与协作方法论——这是不变的内核，也是人类唯一需要长期维护的部分。
2. **MCP（语义层）**：面向 Agent 的极薄语义适配，把一等公民规则直接固化进工具名与参数形状（例如暴露专用的 `add_golden_order` 而不是泛化的 `append`，确保 `Golden Order` 只可追加、无法误用）。
3. **Plugin（Skill）**：分发 Skill 最佳实践，教外部 Agent 如何把 Folio 用好——例如将人类的约束与意志整理、理解、对齐后再写入 `Golden Order`，交接时按最终态刷新 `Index`。
4. **底层引擎**：极简通用的 5 原语（`list / search / read / write / append`）+ 乐观锁 CAS、版本快照与全文检索；存储底座完全解耦（SQLite / MongoDB 等皆可替换）。

| 底层引擎原语 | 底层职责 | MCP 语义层适配示例 |
|---|---|---|
| `list` | 列出 Case 或 Case 内文件清单 | 列表与状态筛选 |
| `search` | 跨 Case 或单 Case 全文检索 | 按需定位片段 |
| `read` | 读取 `Index`、`Golden Order` 或任意文件（含分页/历史） | 渐进读取 |
| `write` | 新建 Case、更新 `Index`、读写自由文件（带 CAS） | 如 `update_index`（按节更新最终态）与自由文件写入 |
| `append` | 只追加写入（自动编号、校验 `supersedes`） | 如 `add_golden_order`（专用于只追加的 `Golden Order`） |

## 文档

- [PHILOSOPHY.md](./PHILOSOPHY.md)（[English](./PHILOSOPHY.en.md)）— 第一性原理、设计哲学与使用的方法论
- [SPEC.md](./SPEC.md)（[English](./SPEC.en.md)）— 对外 API、引擎 5 原语、语义层 MCP 工具面与文档读写契约（存储无关）
