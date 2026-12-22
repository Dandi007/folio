**简体中文** | [English](./README.en.md)

# Folio

> 面向 AI Agent 与人类协作的外置上下文档案体系：把围绕「一件事」演进的全部上下文聚合为一个 **Case**，随时可接手，长期不腐化。

**本仓库首先是一套哲学与契约，其次才是一个参考实现。在这个仓库里，人类维护的东西本质只有文档。**

哲学、契约与方法论由人类持续打磨和把关；具体代码实现完全可以由 AI 按这份文档生成，或者在社区出现更好的开源实现时直接替换、停止维护——但 **Folio 背后的问题定义、设计哲学与读写契约是不变的**。它与 Karpathy 提出的 LLM Wiki 思路一致：真正有生命力的是这套组织信息与协作的范式，具体实现只是可替换的载体。

完整阐述见 **[PHILOSOPHY.md](./PHILOSOPHY.md)**。

---

## 核心模型：Folio 与 Case

**Folio** 是整个体系，里面的每一个聚合单元叫做一个 **Case**——就像桌面上一只硬壳文件夹，装着「这一件事」的全部材料。

每个 **Case** 由两部分组成：**极简的案件元数据**（`title / metadata / archived / tags / updated_at`）+ **一组采用 S3 风格相对虚拟路径的文件**（无目录树实体，支持按 `prefix` 过滤与可选 S3 二进制附件）。

Template 在创建时写入文件、Metadata 和规则。修改或删除模板不影响已有实例。`memory` 固定为一个受保护的 `index.md`。`agent`、`user`、`workspace` 各自初始化可编辑的 `AGENTS.md`，默认 `metadata.role` 为模板名。业务含义由应用解释。

例如用 `folio_create_case(title="Ada", template="agent")` 创建 Agent。JSON 格式和启动参数见[自定义模板](./spec/engine.md#templates)。

Case 可从零个文件开始（`template: "empty"`）。省略 `template` 时使用 Work 骨架，三个初始文件各有以下保护规则。

- **`index.md`**（一页纸封面）：永远保持**最终态**总览与目录。谁打开这个 Case，第一眼就能看清目标、当前状态、下一步、未决项与材料索引；不可删除，超 `8 KiB` 提示拆分，与自由文件共用统一的 `Read / Write / Edit` 接口。
- **`golden-order.md`**（人类意图底账——命名取自于《艾尔登法环》中的黄金律法）：严格**只追加（append-only）**。记录经整理、理解、对齐后的人类约束、意志与取舍，保留原话与出处，不可原地篡改；改主意靠追加新条目并 `supersedes` 旧条目。
- **`history.md`**（过程账本）：严格**只追加（append-only）**。按一个个带编号的 chunk 记录阶段进展、里程碑与被取代的历史；作为最终态文档的记账兜底，平时不需通读，溯源时按需检索。

其余自由文件（调研、方案、台账、草稿等）同样围绕各自主题维护**最新最准确的最终态**，各自拥有独立版本，按需读写，互不阻塞。

## 四层架构

Folio 整体收敛为清晰的 4 层，与任何具体 Agent Runtime 和存储后端解耦：

1. **哲学层**：核心问题定义（Case + `index.md` / `golden-order.md` / `history.md` 三个一等公民）、设计哲学与协作方法论——这是不变的内核，也是人类唯一需要长期维护的部分。
2. **数据模型与写门契约**：`Case` 与 `File` 两张极简结构 + 4 条核心写门不变量（乐观锁 CAS、版本快照、一等公民保护、显式归档），存储底座完全可替换（本地 SQLite / 目录、团队 MongoDB / PostgreSQL 等）；多租户与鉴权作为可选部署扩展解耦。
3. **MCP 工具层**：面向 Agent 暴露 10 个语义明确的工具（3 读 + 2 Case 元数据 + 2 只追加底账 + 3 统一文件 `Write / Edit / Delete`），贴合大模型原生文件直觉，把一等公民规则直接编码进工具名与参数形状。
4. **Plugin（Skill）**：Runtime 无关的轻量 Skill 分发，提供三枚正交核心 Skill——**`ckpt`**（写/交接/收官归档）、**`report`**（纯只读接手与现状汇报）、**`curate`**（瘦身/合并/清理治理）——教外部 Agent 把 Folio 用好，不介入客户端执行循环。

| 能力分组 | MCP 工具 | 职责摘要 |
|---|---|---|
| 读与发现 | `folio_list` / `folio_search` / `folio_read` | 按最近活跃度列 Case、列平铺文件、行号检索、默认读 `index.md` 与区间渐进读取 |
| Case 管理 | `folio_create_case` / `folio_update_case` | 创建 Case（按模板创建，默认 Work）、更新 `title / metadata / archived / tags` |
| 只追加底账 | `folio_add_golden_order` / `folio_append_history` | 分别向 `golden-order.md`（支持 `supersedes`）与 `history.md` 追加带编号条目 |
| 统一文件操作 | `folio_write_doc` / `folio_edit_doc` / `folio_delete_doc` | 统一读写编辑 `index.md` 与自由文件（带 CAS 与写后免重读）；自由文件可删、一等公民禁删 |

## 文档

- [PHILOSOPHY.md](./PHILOSOPHY.md)（[English](./PHILOSOPHY.en.md)）— 哲学层：第一性原理、核心模型与方法论
- [spec/engine.md](./spec/engine.md)（[English](./spec/engine.en.md)）— 数据模型与写门契约：Case/File 模型、4 条核心不变量与可选多租户扩展（存储无关）
- [spec/mcp.md](./spec/mcp.md)（[English](./spec/mcp.en.md)）— MCP 工具规范：10 个语义工具、错误码与黑盒一致性清单
- [spec/skill.md](./spec/skill.md)（[English](./spec/skill.en.md)）— Plugin（Skill）契约：`ckpt` / `report` / `curate` 三件套 Skill 与日常纪律
- [spec/testing.md](./spec/testing.md)（[English](./spec/testing.en.md)）— 端到端测试与验收规范：纯 Docker 黑盒 E2E、状态机模型对照与分层防线
- [adr/README.md](./adr/README.md)（[English](./adr/README.en.md)）— 架构决策记录（ADR）：关键取舍与背后原因

### 升级已有 Vellum 库

使用新镜像，沿用目标库的存储参数和 schema。先备份并停止所有写入方，启动新版服务前依次执行以下命令。最后一次检查须返回 `pending=0`。核对数量、版本及保护规则后再开放写入。失败时保持停写，恢复备份和旧镜像。详见 [ADR-0013](./adr/0013-materialize-templates.md)。

```bash
node dist/cli.js migrate-templates --dry-run
node dist/cli.js migrate-templates --offline
node dist/cli.js migrate-templates --dry-run
```
