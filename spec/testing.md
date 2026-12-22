**简体中文** | [English](./testing.en.md)

# Folio 端到端测试与验收规范（v1）

> 本规范定义 Folio 的纯 Docker 隔离黑盒端到端测试架构、防作弊纪律、分层验证体系与黑盒接口约定。
> 目标：**把验收护城河独立立在实现代码之外**——无论由人类还是 AI Agent 以何种语言、何种存储底座持续迭代，只要完整通过本规范定义的验证体系，即证明满足 [数据模型与写门契约](./engine.md) 与 [MCP 工具规范](./mcp.md)（详见 [ADR-0007](../adr/0007-docker-blackbox-e2e-and-stateful-verification.md)）。

---

## 1. 五条测试原则

1. **真实端到端优先，不以白盒单测替代验收**：核心验收必须通过真实 MCP 协议（`@modelcontextprotocol/sdk` Client）、真实 HTTP 端口、真实持久卷与真实生产镜像执行，不依赖内存 mock 或内部函数直调。
2. **纯黑盒物理隔离，杜绝 Reward Hacking**：
   - E2E 测试套作为独立包维护，**物理上零 `import` 服务端源码**；
   - 实现迭代 PR **严禁删除、跳过或放宽既有 E2E 断言**来换取绿灯；只有经人类显式批准变更契约（并同步更新 `spec/` 与新增 ADR）后，才可调整对应断言。
3. **纯 Docker 瞬态隔离，支持多 Agent 并行**：
   - 每次测试运行使用独立 Compose 项目名（`folio-e2e-<run_id>`）、`internal: true` 断网隔离网络与一次性命名卷，**不绑定宿主机固定端口**，多个并行 worktree 互不踩踏；
   - 无论成功或失败，退出时通过 `trap` 自动回收全部容器、网络、卷与临时镜像，保证零残留。
4. **独立证据链与 Fail-Closed**：被测服务返回成功状态本身不构成充分证据，须从独立观察视角交叉验证（例如删除后独立 `list / read / search / at_revision` 四路核对；Token 安全直接扫描底层存储文件原始字节确认零明文落盘）。
5. **面向 Agent 可读性的失败诊断**：失败时自动将服务端容器日志、失败用例与状态机 shrink 后的最小复现步骤落盘到独立诊断目录，便于 coding agent 直接定位根因并自纠。

---

## 2. 纯 Docker 隔离运行拓扑

```text
独立隔离网络: folio-e2e-<run_id> (internal: true，无宿主机固定端口)
├── folio-server 容器（真实生产 Dockerfile 镜像）
│   ├── Streamable HTTP MCP 端点 (:8080/mcp) + 健康检查 (:8080/healthz)
│   ├── 持久化命名卷 (/data/folio.db，WAL + FTS5)
│   └── 容器内管理 CLI（token 签发/吊销、docstore 迁移、索引重建）
└── e2e-runner 容器（纯黑盒测试客户端，零服务端源码）
    ├── HTTP 模式：经隔离网络连 folio-server:8080/mcp（带 Bearer Token）
    └── stdio 模式：以独立子进程黑盒拉起编译产物 `--stdio --db <tmp>` 验证单机等价
```

> 宿主机仅在需要通过代理拉取依赖的 `docker build` 阶段透传构建参数；运行期测试容器始终运行在 `internal: true` 断网隔离网络内，绝不访问外网或宿主机生产库。

---

## 3. 分层验证体系（Tier 1 / Tier 2 / Offline Holdout）

为兼顾「日常 CI 确定性」与「上线前终极真实性」，验证体系严格分为三层：

| 层级 | 触发时机 | 确定性 / 成本 | 验证目标 |
|---|---|---|---|
| **Tier 1（PR 必过门禁）** | 每次实现 PR 与主干 CI | 100% 确定性、纯 Docker、零 LLM 成本 | 8 套场景 E2E + 黑盒状态机模型对照 + 写门/鉴权定点变异校验 + HTTP/stdio 双传输等价 |
| **Tier 2（Agent 行为冒烟）** | 修改 MCP 工具面、`initialize` 指令或 `ckpt` Skill 时按需触发 | 真实小模型 LLM 调用（隔离容器内） | 验证工具命名、报错信息与 `ckpt` Skill 对真实 Agent 足够顺手，不诱发误用 |
| **Offline Holdout（离线留存门禁）** | 生产发版或现网 `docstore` 切流前 | 100% 确定性、纯 Docker、数据对 coding agent 不可见 | 使用脱敏/真实现网全量历史工作目录执行端到端迁移、字节守恒、中文检索与账本续号验收，彻底杜绝针对公开样例过拟合 |

---

## 4. Tier 1 详细验收矩阵

### 4.1 场景 E2E（8 套真实端到端套件）

| 套件 | 覆盖的核心路径与必测边界 |
|---|---|
| **01. 完整读写删改闭环（CRUD）** | `folio_create_case` 骨架生成与 `tags` 小写去重；`folio_update_case` 独立递增 Case `revision` 不影响 `index.md`；新建同名文件不传 `expected_revision` 返 `REVISION_CONFLICT`；写后复用回执 `revision` 连续链式 `folio_edit_doc` 免重读；多条 `edits` 局部失败整次原子回滚；`EDIT_AMBIGUOUS` 精确返回 1-based 命中行号（含跨行）；大文件默认截断（400 行 / 32 KiB + `has_more`）与区间续读；`at_revision` 历史快照（含删除后回溯与删后同名重建）；空文件、Emoji、CRLF 边界。 |
| **02. 一等公民硬写门与输入护栏** | `index.md` 精确测 **`8192` UTF-8 字节（多字节中文）无警告 vs `8193` 字节成功且带 `INDEX_TOO_LARGE`**；删 `index.md` 返 `PROTECTED_FILE`；`golden-order.md` 自动 `#1/#2/#3`、`supersedes` 合法与越界返 `SUPERSEDES_NOT_FOUND`；`history.md` 自动 `#1/#2`；对两本底账调 `write / edit / delete` 全返 `APPEND_ONLY`；非法文件名矩阵（`/`、`\`、`.`、`..`、控制字符、空串、>255 字符）、非法标题与超单文件上限（`1 MiB`）均返 `INVALID_INPUT`。 |
| **03. 列表排序、显式归档与中英文检索** | `folio_list` 默认隐藏已归档、按 `updated_at` 严格倒序、`include_archived`、`updated_since` 边界、`tag` 大小写无关、`limit + cursor` 稳定翻页无重无漏；`INV-4`（对 `archived: true` Case 写/改/删/追加文件均刷新 `updated_at` 但不取消归档）；`folio_search` 覆盖四类文件、返回精确 1-based 命中行号、支持 **1–2 汉字短词**与 ≥3 字中文词、特殊 FTS 字符（`C++`、`"quote"`、`AND`、`*`）不崩、改删后索引实时同步、归档默认不可搜。  通过 HTTP 和 MCP 验证分页前发现、保留同级字段、null 删除、数组替换及过期 revision 拒写。 |
| **04. 真实多客户端并发与 CAS** | ≥10 独立客户端并发以同一 `expected_revision` 写/改同一文件或 `folio_update_case` → **严格 1 胜 + N-1 `REVISION_CONFLICT`**；≥16 独立客户端并发追加 `golden-order.md` 与 `history.md` → 全部成功且 `#1..#N` **严格连续无重号、无跳号**；同 Case 下并发写不同自由文件全部成功互不阻塞。 |
| **05. 多租户零泄漏与鉴权安全** | 缺头/错格式/未知/过期/已吊销 Bearer Token 一律 HTTP `401`；原始存储文件（`.db` / `-wal` / `-shm`）字节流扫描断言**零明文 Token**；跨租户零泄漏（`folio_list`、`folio_search`、持对方真实 `case_id` 直调全部 10 工具全被拒，源租户数据零变动）；只读凭据 `tools/list` 仅暴露 3 读工具、直调 7 写工具全返 `FORBIDDEN`；同租户多 Actor 交替写入准确记录 `created_by / updated_by` 与快照归属。 |
| **06. 协议容错与多 Agent 交接闭环** | `/healthz` 无鉴权存活；`initialize` 指令含 `index.md` 引导；畸形 JSON / 错参 / 缺参返回规范错误且不崩服；模拟 Agent A 建 Case → 写调研 → 记 Golden Order → 执行 `ckpt`（记 History + 刷 `index.md`）→ 冷启动 Agent B 仅靠渐进读取接手并推进。 |
| **07. 真实容器重启持久化** | 写入 Case、多版本文件、账本 `#1..#2` 并吊销特定 Token → 宿主机执行真实 **`docker compose restart folio-server`** → 等待健康恢复 → 验证最新正文、`at_revision=1` 历史快照、中文 FTS 检索、已吊销 Token 仍返 `401`，且继续追加账本严格从 `#3` 续接。 |
| **08. `docstore` 全特征迁移验收** | 仿真导出含多租户、原 `wf-*` ID、四态 `status`（`archived + completed -> true`，`active + paused -> false`）、嵌套 `/` 路径及扁平重名冲突、>8 KiB 历史大 `Index`、已有 `#1..#7` 账本与历史 timestamps → 验证 `--dry-run` 零写入 → 正式迁移与二次运行幂等 → 验证数量与正文 SHA-256 100% 字节守恒、原 ID 与时间戳保真、多租户隔离、中文检索命中、继续追加账本严格从 `#8` / `#4` 续接。 |

> **双传输等价**：单机 `--stdio` 模式须在隔离容器内复用 `01`–`04` 与 `06` 场景，验证与 HTTP 模式语义 100% 等价（含多进程共享同一 SQLite WAL 的并发测试）。

### 4.2 黑盒状态机模型对照测试（Stateful PBT）

固定场景难以覆盖任意状态交错组合。Tier 1 必须包含一层黑盒状态机属性测试（TypeScript 参考实现使用 `fast-check` Commands）：

- 在测试侧维护一个极简纯内存参考模型（Reference Oracle：`Map<caseId, CaseModel>`），编码 `Case`、`File`、版本号、历史快照、归档态与账本编号的理想语义；
- 随机生成 **50–200 步交错命令序列**（涵盖创建、改元数据、写/局部 edit/删自由文件、写 `index.md`、追加两本底账、回溯 `at_revision`、归档、检索与列表），每一步同时驱动真实 Docker `folio-server` 与内存模型并逐态比对；
- 任何状态偏差由框架自动 **shrink（缩减）** 为最短复现命令序列并输出，专治 AI 实现中的隐蔽状态机 Bug。


### 4.3 定点变异校验（Targeted Mutation Check）

为杜绝「测试全绿但关键断言漏测」的绿灯幻觉，针对以下高危防线必须定期（或在修改写门/鉴权模块时）执行定点变异校验（如 TypeScript `Stryker` 定点目录扫描或自动化变异脚本），要求变异体被 Tier 1 E2E **100% 击杀**：

1. **CAS 乐观锁校验**（`INV-1`）：破坏 `expected_revision` 比对条件；
2. **一等公民写门**（`INV-3`）：放开 `golden-order.md` / `history.md` 覆写、放开 `index.md` 删除、将 `8192` 字节软警告阈值偏移 1 字节；
3. **显式归档不变量**（`INV-4`）：文件写入时隐式改写 `archived`；
4. **多租户与只读隔离**：去掉查询或 FTS 检索中的 `tenant` 过滤条件、去掉只读 `scope` 拦截。

---

## 5. 黑盒交互与 CLI 契约（供多实现复用同一套 E2E）

任何希望直接运行 Folio 黑盒 E2E 的服务端实现，只需满足以下极简线协议与 CLI 契约：

### 5.1 MCP 工具返回结构
- **成功响应**：`isError: false`，`content[0].text` 为 JSON 序列化对象（可选同时填入 `structuredContent`）；触发软护栏时携带 `warnings: [{ code, message }]`。
- **业务失败响应**：`isError: true`，`content[0].text` 为 JSON `{ code, message, details? }`：
  - `REVISION_CONFLICT` 须在顶层或 `details` 提供 `current_revision`；
  - `EDIT_AMBIGUOUS` 须在顶层或 `details` 提供 1-based `matching_lines: number[]`。

### 5.2 管理与迁移 CLI 契约
当实现支持多租户扩展与 `docstore` 迁移时，提供以下带 `--json` 输出的容器内 CLI：

- `token issue --db <path> --tenant <t> --actor <a> --scope <read|write> [--ttl <dur>] [--label <l>] --json` → `{ id, token, tenant, actor, scope, expires_at }`
- `token revoke --db <path> --id <token_id> --json` → `{ id, revoked: true }`
- `token list --db <path> [--tenant <t>] --json` → `{ tokens: [...] }`（严禁输出明文 `token`）
- `migrate-docstore --db <path> --input <export.json> [--dry-run] --json` → `{ dry_run, cases_imported, cases_skipped, files_imported, path_mappings: [{ case_id, old_path, new_filename }] }`
- `rebuild-index --db <path> --json` → `{ ok: true, indexed_files }`

---

## 6. Tier 2（真实 Agent 行为冒烟）与离线 Holdout 门禁

### 6.1 Tier 2：真实 Agent + `ckpt` Skill 行为冒烟
- **不进入日常 PR 门禁**，避免 LLM 非确定性污染 CI；在变更 [spec/mcp.md](./mcp.md)、[spec/skill.md](./skill.md) 或发版前手动/定期触发。
- 在隔离容器中启动真实 `folio-server` 与挂载 `ckpt` Skill 的轻量 Agent，执行完整多轮任务（立项 → 调研 → 人类中途纠偏 → `ckpt` 收口 → 销毁会话并启动新冷会话接手），检查工具调用流与落盘产物是否遵守四条纪律（不瞎造多级路径、不把闲聊倒进 `golden-order.md`、纠偏正确使用 `supersedes`、新会话先读 `index.md`）。

### 6.2 离线 Holdout：现网全量迁移门禁
- 正式切换现网工作目录前，在本地隔离 Docker 容器中使用**真实导出的现网全量历史工作目录**（存于仓库外，coding agent 写代码阶段不可见）跑通一次性迁移验证；
- 通过标准：租户/Case/文件数量 100% 守恒、正文 SHA-256 字节级一致、所有嵌套路径均产出无冲突扁平映射、历史时间戳与原 `wf-*` ID 完整保留、随机抽样中文关键词与历史账本均可检索命中、且对迁入 Case 继续追加账本严格续接既有最大 `#n`。
