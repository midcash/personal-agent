# ChronoMind Harness

基于 `@earendil-works/pi-durable` 底层轮次持久化原语自研控制面的持久化主动式学习 Agent 系统（联通飞书日历 + Notion 双库 MCP + 实时公网检索 + 费曼二元闭环）。

> 历史版本 `v0.1.0` 已通过 Git Tag 归档；本分支起按 [ADR 001](docs/adr/001-chronomind-harness-foundation.md) 正式重构为 ChronoMind Harness 四层架构。

## 当前进度（PR 1：底座重构与清场）

- 已移除旧桌宠（Electron）、`ego_browser`、本地自建假库日历/FullCalendar、旧聊天前端与历史 Python 探针；
- 已确立 `src/core` → `src/adapters` → `src/control-plane` → `src/runtime` 四层单向架构（由 `.dependency-cruiser.mjs` 与 `eslint.config.mjs` 守护，详情见 [ARCHITECTURE.md](ARCHITECTURE.md)）；
- 已集成标准生态基础设施：`zod`、`bottleneck`、`cockatiel`、OpenTelemetry SDK（默认 OTLP/HTTP 导出至 Langfuse Cloud 免费版，可切换本地 Arize Phoenix）与 `vitest`；
- 已打通 DeepSeek 快/强双模型配置（`src/adapters/models.ts`）、双路检索（Tavily 优先 + 免费多引擎 SSRF 抓取降级 `src/adapters/search-provider.ts`）及飞书/Notion 外部端口契约与 Mock Adapters（`src/core/ports.ts`、`src/adapters/mocks.ts`）。

## 校验与启动

需要 Node 22.19+ 与 npm：

```powershell
npm.cmd run check
```

离线模式启动底座：

```powershell
npm.cmd start
```

真实 DeepSeek 模式（需先复制 `.env.example` 为 `.env` 并填写 `DEEPSEEK_API_KEY`）：

```powershell
npm.cmd run start:deepseek
```

## 架构决策记录

- [ADR 001](docs/adr/001-chronomind-harness-foundation.md)：重构为 ChronoMind Harness，清理历史包袱并确立标准可观测与端口契约底座。
