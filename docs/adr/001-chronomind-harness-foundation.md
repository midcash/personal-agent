# ADR 001: 重构为 ChronoMind Harness 并切分底座原语与控制面

- **状态**：已采纳（2026-12）
- **基线归档**：Tag `v0.1.0`

## 背景

`v0.1.0` 验证了 `pi-durable@1.4.0` 在 Node 22 + SQLite 下的持久化能力，但携带了与新目标无关的 Electron 桌宠、`ego_browser`、本地自建假库日历（FullCalendar）以及历史 Python 探针，且缺少标准外部端口契约、标准 OTel 可观测性与现代校验/限流基础设施。

## 决策

1. **清场与四层拓扑**：移除 `desktop/`、`verification/`、`durable_mvp/` 与本地假库日历，确立 `src/core`（L0）→ `src/adapters`（L1）→ `src/control-plane`（L2）→ `src/runtime`（L3）严格单向依赖。
2. **复用标准生态**：引入 `zod`（强契约校验）、`bottleneck` + `cockatiel`（进程内令牌桶与瞬时退避，明确区分 SQLite 跨进程补偿账本）、标准 OpenTelemetry SDK（OTLP/HTTP 默认直连 Langfuse Cloud 免费版，可切本地 Phoenix）与 `vitest`。
3. **双路检索**：配置 `TAVILY_API_KEY` 时优先走 Tavily，未配置或故障时自动降级至继承自 `v0.1.0` 且已去除 `ego_browser` 残留的 `web_search` / `web_fetch`。
4. **Mock 先行 + 真实端口契约**：定义 `FeishuCalendarPort`（主日历只读 + 学习子日历读写隔离）、`FeishuMessagingPort`、`NotionKnowledgePort` 与 `DurableRuntimeAdapter`（Local SQLite 默认 + Cloudflare DO 抽象），以 Mock Adapter 跑通全量 CI 门禁，待凭证就绪后无痛切换真实实现。
