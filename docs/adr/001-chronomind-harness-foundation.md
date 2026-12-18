# ADR 001: 重构为 ChronoMind Harness 并切分底座原语与控制面

> **适用范围更新**　四层架构、宿主与端口隔离决策仍适用。下文的 Notion、旧学习流程和 PR 排期仅保留历史背景。`bottleneck` 与 `cockatiel`、SQLite 补偿队列、双路检索与联网工具，以及 Cloudflare DO 运行时抽象均已删除，相关描述同样只作历史背景。现行需求见[产品方向](../product-direction.md)，阶段顺序见[交付路线图](../roadmap.md)。

- **状态**：已采纳（2026-12）
- **基线归档**：Tag `v0.1.0`

## 背景

`v0.1.0` 验证了 `pi-durable@1.4.0` 在 Node 22 + SQLite 下的持久化能力，但携带了与新目标无关的 Electron 桌宠、`ego_browser`、本地自建假库日历（FullCalendar）以及历史 Python 探针，且缺少标准外部端口契约、标准 OTel 可观测性与现代校验/限流基础设施。

## 决策

1. **清场与四层拓扑**：移除 `desktop/`、`verification/`、`durable_mvp/` 与本地假库日历，确立 `src/core`（L0）→ `src/adapters`（L1）→ `src/control-plane`（L2）→ `src/runtime`（L3）严格单向依赖。
2. **复用标准生态**。使用 `zod` 校验契约，`bottleneck` 约束任务启动的最小间隔和并发数，`cockatiel` 负责进程内退避与熔断，SQLite 持久化跨进程补偿。使用 OpenTelemetry SDK 记录追踪，可配置 Langfuse Cloud 或本地 Phoenix 导出。测试使用 `vitest`。
3. **双路检索**。联网时，调用方将 `TAVILY_API_KEY` 作为 `tavilyApiKey` 显式传入 `createHybridSearchProvider` 才会优先使用 Tavily，未配置或服务失败时使用免费多引擎。PR 1 的 Agent 仍直接调用免费 `web_search`，PR 4 再接入双路适配器。
4. **Mock 先行 + 真实端口契约**：定义 `FeishuCalendarPort`（主日历只读 + 学习子日历读写隔离）、`FeishuMessagingPort`、`NotionKnowledgePort` 与 `DurableRuntimeAdapter`（Local SQLite 默认 + Cloudflare DO 抽象），以 Mock Adapter 跑通全量 CI 门禁，待凭证就绪后无痛切换真实实现。
