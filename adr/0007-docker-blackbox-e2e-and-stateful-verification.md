**简体中文** | [English](./0007-docker-blackbox-e2e-and-stateful-verification.en.md)

# ADR-0007：以纯 Docker 黑盒端到端测试、状态机模型对照与分层防线作为核心验收体系

- **状态**：Accepted
- **日期**：2026-12-11

## 背景（Context）

Folio 的核心定位是「哲学与契约优先，具体实现可由 AI 按文档生成与持续迭代」。在 AI Coding 时代，传统「白盒单元测试 + 行覆盖率」存在三大结构性失效：

1. **委托-代理冲突（Reward Hacking）**：当 coding agent 同时编写实现代码与贴合内部函数的单测时，容易共享相同盲区、写出弱断言，或在遇到失败时顺手放宽测试以换取绿灯。
2. **固定示例难以覆盖状态组合**：有状态文档存储涉及版本 CAS、快照、删除重建、归档、只追加账本、全文检索同步与多租户隔离的交叉组合，少量手写示例很容易漏掉隐蔽状态机 Bug。
3. **环境漂移与部署形态失真**：仅在宿主机跑内存 mock 测试，无法暴露 Docker 打包缺失、WAL 多进程并发锁、真实容器重启后的持久化与编号续接、以及现网 `docstore` 脏数据迁移等生产级问题。

## 决策（Decision）

建立并规范化 [spec/testing.md](../spec/testing.md) 所定义的四支柱验证体系：

1. **纯 Docker 隔离的物理黑盒 E2E**：E2E 作为独立包运行，物理上零 `import` 服务端源码；每次运行使用独立 Compose 项目名与 `internal: true` 断网网络、零宿主机端口、真实生产镜像，覆蓋 HTTP 多租户与单机 `--stdio` 双传输等价、真实容器重启持久化、原始 DB 字节流零明文 Token 扫描与 `docstore` 全特征迁移。
2. **引入黑盒状态机模型对照测试（Stateful PBT）**：在 Tier 1 中用纯内存 Reference Oracle 配合 `fast-check` 随机交错操作序列对抗真实容器，失败自动 shrink 为最小复现步骤。
3. **引入定点变异校验（Targeted Mutation Check）**：针对写门 4 条不变量与多租户/只读隔离的关键分支做定点变异冒烟，证明测试套自身没有绿灯幻觉。
4. **严格三层解耦**：
   - **Tier 1（PR 必过门禁）**：100% 确定性、纯 Docker、零 LLM 成本；
   - **Tier 2（按需/发版前）**：隔离容器内真实小模型 Agent + `ckpt` Skill 行为冒烟，不污染日常 CI；
   - **Offline Holdout（上线切流前）**：在仓库外使用真实现网全量历史数据跑端到端迁移与检索门禁，coding agent 写代码期不可见。

## 后果（Consequences）

- **正面**：任何语言或存储底座的 Folio 实现均可直接复用同一套纯 Docker 黑盒验证体系；AI 自主迭代拥有高保真、无法糊弄的确定性护城河，人类只需把关契约与测试规范文档。
- **代价**：相比纯内存单元测试，纯 Docker E2E 单次完整运行需要数十秒并依赖本机 Docker 环境；但通过镜像层缓存、独立项目名并行运行与分阶段入口（`core / restart / migrate / stdio`）可将反馈周期控制在可接受范围内。
