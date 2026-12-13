# 架构与模块地图（ChronoMind Harness）

本项目基于 Node 22 / TypeScript（`@earendil-works/pi-durable@1.4.0` + `@earendil-works/pi-ai@1.4.0`），采用严格四层单向依赖架构（`L3 → L2 → L1 → L0`）。依赖与静态边界由 `.dependency-cruiser.mjs`（`npm run lint:deps`）与 `eslint.config.mjs`（`npm run lint`）强制校验。

## 服务端四层拓扑（`src/`）

- **L0 基础与协议层（`src/core/`，不依赖 L1–L3）**：
  - `src/core/calendar-time.ts`：固定 UTC+8（`Etc/GMT-8`）时钟、时区校验与相对日期解析。日历事件与查询范围共用毫秒精度的时间区间校验。
  - `src/core/env.ts`：白名单 `.env` 字面量加载与 CLI 参数 `zod` 校验。
  - `src/core/documents.ts`：`pi-durable` 会话元信息、模型切换与 Alarm 持久化文档定义。
  - `src/core/schemas.ts`：领域 `zod` 强契约（硬偏好、软风格、行为反思提案、Notion 双库、学习任务、日历事件与检索命中）。
  - `src/core/ports.ts`：外部能力端口契约（飞书主日历只读/学习子日历读写、飞书消息卡片、Notion 双库、双路检索、Local/CF DO 运行时适配抽象）。
- **L1 适配器与基础设施层（`src/adapters/`，仅依赖 L0）**：
  - `src/adapters/sqlite-store.ts` 统一读写任务状态、幂等账本、持久化补偿队列、飞书事件、知识 DAG 快照、用户偏好与提案。`feishu_event_dedup` 默认保留最近 2000 个首次接收的不同事件 ID，重复投递不刷新顺序。
  - `src/adapters/resilience.ts` 通过 `bottleneck` 限制任务启动的最小间隔和并发数，使用 `cockatiel` 退避重试和熔断。限流重试至少等待供应商指定的 `retryAfterMs`。
  - `src/adapters/telemetry.ts`：宿主独立的 OpenTelemetry Tracer、模型流与工具执行埋点、OTLP/HTTP 后端选择及内存 Span 捕获。
  - `src/adapters/models.ts`：DeepSeek 快/强两档模型（`deepseek-flash` / `deepseek-v4-pro`）与离线 `faux` 合成模型装配。
  - `src/adapters/web-tools.ts`：免费多引擎公开搜索与带防 DNS-rebinding SSRF 防护的 `web_fetch`。
  - `src/adapters/search-provider.ts` 在 `webToolsDeps.offline` 为真时跳过 Tavily 并阻止联网检索。联网且调用方传入 `tavilyApiKey` 时优先使用 Tavily，未配置或服务失败时使用 `web-tools`，调用方取消时停止检索。
  - `src/adapters/mocks.ts`：飞书日历（含主日历只读隔离）、飞书消息、Notion 双库（支持 429 故障注入）Mock Adapters。
- **L2 控制面层（`src/control-plane/`，仅依赖 L0–L1）**：
  - `src/control-plane/foundation-agent.ts`：基于 `pi-durable` 的持久化 Alarm 原语与基础 Extension（PR 2–5 将在此层增量接入偏好排期/TOCTOU、弹性状态机/焦点路由、Context Engineering 与费曼验收）。
- **L3 运行时与宿主层（`src/runtime/`，仅依赖 L0–L2）**：
  - `src/runtime/host.ts`：为 Harness、控制库与提示词注入同一实例时钟，管理 `host.lock.sqlite` 排他锁和资源释放。会话默认使用本地 SQLite 和 Harness 定时器。可通过 `runtimeAdapter` 注入 Storage 与 `onWake`，由平台设置或取消 Alarm，到期调用 `Harness.resume()`。当前控制库与宿主锁仍在本地，未部署 Cloudflare DO。
  - `src/runtime/server.ts` 执行一次性 CLI 启动检查并关闭宿主。进程级断网限制只在独立离线 CLI 中安装，嵌入式宿主在模型、工具和导出器边界限制联网。

## 幂等账本的保留与恢复

每次成功领取幂等键都会返回新的 `attemptId`，提交或标记失败时必须带回本次编号。账本默认按提交顺序保留最近 2000 条成功记录，失败和执行中的记录不占名额。

旧版开发库的成功记录沿用首次创建时的序号。PR 1 不重排历史记录，因此创建较早、完成较晚的旧操作可能提前被淘汰。新提交的记录按实际提交顺序排列。

进程退出后，`PENDING` 记录仍会阻止重复领取。PR 1 的查询接口无法取回丢失的 `attemptId`。PR 2 接入业务写入时，需验证执行编号与操作上下文已持久化，重启后先核对外部结果，避免盲目重试。PR 5 的故障注入验收应覆盖外部写入已成功、本地尚未提交时中断的场景，确认恢复后没有重复写入。

## 关键静态约束

- **SQLite 入口收敛**：`node:sqlite` 仅允许在 `src/adapters/sqlite-store.ts`（业务控制面库）与 `src/runtime/host.ts`（进程排他锁）中导入。
- **单向依赖门禁**：严禁循环依赖、向上跨层导入或服务端引用前端代码。
