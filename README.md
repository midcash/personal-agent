# ChronoMind Harness

ChronoMind 计划把飞书日历、Notion 双库、公开检索和费曼验收串成主动学习流程。PR 1 基于 `@earendil-works/pi-durable` 搭建持久化宿主，飞书和 Notion 目前提供端口与模拟适配器。

> 历史版本 `v0.1.0` 已通过 Git Tag 归档；本分支起按 [ADR 001](docs/adr/001-chronomind-harness-foundation.md) 正式重构为 ChronoMind Harness 四层架构。

## 当前进度（PR 1：底座重构与清场）

- 已移除旧桌宠（Electron）、`ego_browser`、本地自建假库日历/FullCalendar、旧聊天前端与历史 Python 探针；
- 已确立 `src/core` → `src/adapters` → `src/control-plane` → `src/runtime` 四层单向架构（由 `.dependency-cruiser.mjs` 与 `eslint.config.mjs` 守护，详情见 [ARCHITECTURE.md](ARCHITECTURE.md)）；
- 已集成 `zod`、`bottleneck`、`cockatiel`、OpenTelemetry SDK 与 `vitest`。可配置 OTLP/HTTP 导出至 Langfuse Cloud 或本地 Arize Phoenix。使用默认 Langfuse 地址且未配置凭证时关闭导出。
- 已接入 DeepSeek 快/强双模型（`src/adapters/models.ts`）及飞书/Notion 外部端口与 Mock Adapters（`src/core/ports.ts`、`src/adapters/mocks.ts`）。
- 双路检索目前在适配器层可用。联网时向 `src/adapters/search-provider.ts` 的 `createHybridSearchProvider` 传入 `tavilyApiKey` 即优先使用 Tavily，未传入或服务失败时使用免费多引擎。取消请求会终止检索。当前 Agent 的 `web_search` 仍使用免费引擎，PR 4 接入完整检索管线。

## 校验与启动

需要 Node 22.19+ 与 npm：

```powershell
npm.cmd run check
```

运行离线启动检查

```powershell
npm.cmd start
```

独立离线 CLI 会阻止本进程的 `fetch` 和 Socket 连接。通过 `startChronoMindHost` 嵌入离线宿主时，模型使用 faux，联网工具禁用，其他宿主的网络连接不受影响。传入 `blockNetworkInOffline: true` 还会阻止该离线宿主显式启用 OTLP 外发，仍可使用内存追踪。

PR 1 的两个启动命令都执行一次性检查。成功时依次输出 `chronomind.host.started`、关闭宿主并释放锁、输出 `chronomind.host.stopped` 后退出。失败时输出 `chronomind.host.failed` 并返回退出码 1。兼容参数 `--port` 仅校验格式，显式传入会提示忽略，当前不监听 HTTP 端口。Web Console 计划在 PR 6 交付。

测试可用 `--now-file` 传入带时区偏移的 ISO 时间或包含该时间的文件，固定时钟只作用于本次宿主。

## 真实模型（主动选择，可能产生费用）

在本地 `.env` 中配置 `DEEPSEEK_API_KEY`，可参考 `.env.example`。已存在的环境变量优先。以下命令检查真实模式能否启动，模型调用另行验证。

```powershell
npm.cmd run start:deepseek
```

使用 `npm.cmd run check:real` 单独检查快、强两档模型。脚本创建全新临时宿主数据目录，按不同模型 ID 各发一次固定短请求，最多两次，每次最多 64 个输出 token，30 秒超时，关闭重试和工具。检查回复、调用次数和内存 Span 后清理临时目录，不向外部追踪服务导出。默认 `npm.cmd run check` 不会执行此脚本。

## 追踪配置

真实模式默认使用 [Langfuse Cloud OTLP/HTTP](https://langfuse.com/integrations/native/opentelemetry)。同时填写 `LANGFUSE_SECRET_KEY` 和 `LANGFUSE_PROJECT_ID` 启用导出。两项都留空时关闭导出，只填一项时启动会报错。模型和工具自动记录调用状态，模型还记录用量、缓存命中比例和 SDK 估算费用。自动埋点不发送对话内容、工具参数或错误正文。

美区可将 `OTEL_EXPORTER_OTLP_ENDPOINT` 设为 `https://us.cloud.langfuse.com/api/public/otel`。官方区域 HTTPS 根地址也会自动补齐 Langfuse 路径。切换本地 Phoenix 时改为 `http://127.0.0.1:6006`，原有 Langfuse 配置可保留。基础地址会自动补齐 `/v1/traces`，也可传入已有此后缀的完整地址。仅官方区域 HTTPS 地址和本机回环地址的 `/api/public/otel` 路径会使用 Langfuse 请求头。离线宿主默认关闭追踪导出。

## 架构决策记录

- [ADR 001](docs/adr/001-chronomind-harness-foundation.md)：重构为 ChronoMind Harness，清理历史包袱并确立标准可观测与端口契约底座。
