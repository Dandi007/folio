# Folio 纯 Docker 隔离端到端测试套（Black-Box E2E）

本目录是 Folio 的**核心验收护城河**：独立子包、零 `server/src` 代码依赖，仅通过真实 MCP 协议（`@modelcontextprotocol/sdk`）、真实 HTTP 端口与容器内 CLI 对最终生产 Docker 镜像执行黑盒端到端集成测试。

## 设计原则

1. **纯黑盒、防 Reward Hacking**：`e2e/package.json` 物理上不依赖 `server/` 源码；实现迭代不得删减或放宽既有 E2E 断言。
2. **纯 Docker 隔离、支持多 Agent 并行**：每次运行生成独立 `docker compose -p folio-e2e-<run_id>` 与 `internal: true` 隔离网络，不绑定宿主机固定端口，结束时 `trap` 自动回收全部容器、网络与匿名卷；失败时自动保存服务端日志到 `/tmp/folio-e2e/<run_id>/`。
3. **双传输等价 + 真实运维生命周期**：覆盖 Streamable HTTP 多租户模式、单机 `--stdio` 模式、容器真实重启持久化、高并发 CAS 竞态、明文 Token 零落盘扫描，以及现网 `docstore` 全特征迁移验收。

## 8 套端到端场景

| 文件 | 覆盖范围 |
|---|---|
| `01-lifecycle-crud.e2e.ts` | Case 骨架、独立元数据版本、`write / edit / read / delete` 闭环、链式免重读、多条 `edits` 原子回滚、`EDIT_AMBIGUOUS` 行号、大文件截断与区间读、`at_revision` 历史快照（含删后回溯与重建） |
| `02-first-class-guardrails.e2e.ts` | `index.md` 8192 vs 8193 UTF-8 字节（中文）`INDEX_TOO_LARGE` 边界与 `PROTECTED_FILE` 禁删；`golden-order.md` `#n` + `supersedes` + `APPEND_ONLY`；`history.md` `#n` + `APPEND_ONLY`；非法文件名与超 `1 MiB` `INVALID_INPUT` |
| `03-search-and-listing.e2e.ts` | `folio_list` 倒序/归档过滤/`updated_since`/`tag`/`cursor` 翻页；`INV-4` 归档态保真；`folio_search` 中英文检索（含 1–2 汉字短词、FTS 特殊字符防崩）、四类文件覆盖与精确 1-based 行号 |
| `04-concurrency-cas.e2e.ts` | 10 并发同版本写/改（严格 1 胜 9 `REVISION_CONFLICT`）；16 并发账本追加（严格 `#1..#16` 无重无漏）；同 Case 不同文件并发互不阻塞 |
| `05-multitenant-auth.e2e.ts` | HTTP 401（缺头/错格式/未知/过期/吊销 Token）；跨租户零泄漏（`list`、`search`、直调 10 工具全拒）；只读凭据 `tools/list` 裁剪与直调 7 写工具 `FORBIDDEN`；同租户多 Actor 归属审计；原始 SQLite 文件字节流零明文 Token 扫描 |
| `06-protocol-robustness.e2e.ts` | `/healthz`、畸形 JSON / 错参容错不崩服；Agent A → `ckpt` → 冷启动 Agent B 端到端交接闭环 |
| `07-restart-persistence.e2e.ts` | 真实 `docker compose restart folio-server` 重启后数据、快照、中文检索、吊销 Token 与 `#3` 账本续号验证 |
| `08-docstore-migration.e2e.ts` | 基于 [docstore-export.sample.json](./fixtures/docstore-export.sample.json) 验证多租户迁移、`wf-*` ID 保留、四态 `status` 映射（`archived+completed -> true`，`active+paused -> false`）、嵌套 `/` 路径扁平化与重名消歧、>8 KiB 大 Index、历史 timestamps 保真、SHA-256 守恒、中文检索、账本 `#8/#4` 续号与二次运行幂等 |
| `09-stateful-pbt.e2e.ts` | 黑盒状态机模型对照测试（`fast-check` Commands）：纯内存 Reference Oracle 对抗真实容器，随机交错执行创建/改元数据/写/改/删/归档/追加账本/历史快照校验，失败自动 shrink 最小复现序列 |
| `run-mutation-check.sh` | 定点变异校验（`spec/testing.md §4.3`）：对 CAS、一等公民保护、`8192` 阈值、显式归档、只读拦截、FTS 租户过滤注入 7 个定点故障，要求 Tier 1 E2E 100% 击杀 |

## 运行方式

```bash
make e2e              # 跑完整 4 阶段（HTTP 核心 + 状态机 PBT + 容器重启 + docstore 迁移 + stdio 等价）
make e2e-core         # 仅 HTTP 核心 01-06 + 09 状态机 PBT
make e2e-pbt          # 仅跑黑盒状态机模型对照测试（09）
make e2e-restart      # 仅容器重启持久化 07
make e2e-migrate      # 仅 docstore 迁移 08
make e2e-stdio        # 仅单机 stdio 模式等价验收
make e2e-mutation     # 定点变异校验（验证 Tier 1 E2E 击杀 100% 写门与安全变异体）
```
