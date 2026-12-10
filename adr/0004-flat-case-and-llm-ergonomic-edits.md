**简体中文** | [English](./0004-flat-case-and-llm-ergonomic-edits.en.md)

# ADR-0004：Case 平铺单层文件与顺应大模型直觉的读写编辑接口

- **状态**：Accepted
- **日期**：2026-12-10

## 背景（Context）

两个直接影响模型操作效率与上下文消耗的接口设计问题：

1. **是否允许 Case 内嵌套多级目录**：如果允许 `a/b/c/note.md` 这类多级子目录，模型需要先递归探索目录树、容易拼错路径，而真实的一只 Case 通常只包含几个到十几个文件，树形层级收益极低、噪音很高。
2. **模型编辑文件时的重复全量重读问题**：现代大模型经过海量 coding harness 训练，对 `Read（行号区间）/ Write / Edit（局部精准替换）/ Search（命中行号）` 有极强的肌肉记忆。如果外部存储只提供字符偏移分页、写后不返回最新 `revision`、或把整篇写入与局部编辑混在一个接口里，模型很容易被迫在每次编辑前全量重读整个文件，白白消耗大量上下文。

## 决策（Decision）

1. **Case 采用平铺单层文件夹模型**：禁止文件名包含 `/`（及 `\`、`.`、`..`），`case_id + filename` 为唯一坐标；一次 `folio_list(case_id)` 即可看全整只 Case。
2. **读写与编辑接口全面贴合大模型原生文件直觉**：
   - **行号优先**：`folio_read` 采用 1-based 行号区间（`start_line / end_line`）并返回带行号的正文，取代反直觉的字符 `offset`；`folio_search` 直接返回命中行号 `line` 与片段；
   - **拆分 `folio_write_doc` 与 `folio_edit_doc`**（延伸 [ADR-0002](./0002-semantic-mcp-over-engine-primitives.md)）：新建/整篇写入与局部精准替换各自独立，贴合模型原生的 `Write / Edit` 肌肉记忆；
   - **写后免重读**：每次写/编辑回执均返回最新 `revision / lines / bytes`，模型可基于回执连续编辑而无需重读；`EDIT_AMBIGUOUS` 直接返回命中的行号列表供即时自纠。

## 后果（Consequences）

- **正面**：寻址零歧义、`list` 一次看全、局部编辑与连续修改几乎零冗余重读，显著节省上下文窗口并降低模型调用出错率。
- **代价**：当单只 Case 文件非常多时，无法用子目录分组，需依赖清晰的文件名前缀（如 `research-a.md`、`design-b.md`）和 `Index` 里的材料目录组织。
