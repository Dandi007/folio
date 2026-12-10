**简体中文** | [English](./0003-runtime-agnostic-thin-skill-plugin.en.md)

# ADR-0003：客户端保持 Runtime 无关，仅提供轻量 Skill Plugin

- **状态**：Accepted
- **日期**：2026-12-10

## 背景（Context）

一种常见诱惑是在客户端侧围绕特定 Agent Runtime（如 Claude Code、Codex、OpenCode）编写重型生命周期 Hook——自动做 session 绑定、在 compact 前拦截检查、按 token 用量催促写 checkpoint、甚至接管 Stop 循环。

实践表明这类客户端重型钩子有三个结构性缺陷：
1. **强绑特定 Runtime**：换一个模型客户端、IDE 或自研 Agent 就完全失效，适配与维护成本远高于服务端本身；
2. **与模型演进逆行**：模型本身的工具使用与上下文管理能力持续增强，客户端硬拦截与高频催促越来越成为干扰；
3. **职责错位**：结构完整性本应由服务端写门保障，语义好品味本应由 Skill 引导，而不是靠客户端盯梢。

## 决策（Decision）

Folio 客户端侧**不引入任何 Runtime 生命周期 Hook、Session 绑定或循环控制**。客户端交付收敛为一个极轻的 **Plugin（仅分发 Skill）**，只负责把使用 Folio 的最佳实践（如先整理对齐再写入 `Golden Order`、交接刷新 `Index` 最终态、渐进读取）提供给外部 Agent。

## 后果（Consequences）

- **正面**：彻底零 Runtime 耦合，任何支持 MCP 的 Agent 接上即用；维护面极小，客户端几乎无升级破坏风险。
- **代价**：是否及时刷新 `Index` 与写入 `Golden Order` 依赖 Agent 遵循 Skill 纪律与人类在协作中的引导，不再由客户端强制拦截。
