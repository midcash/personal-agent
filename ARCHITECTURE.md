# ChronoMind 架构与模块地图

本文只描述当前实现及限制。用户目标见[产品方向](docs/product-direction.md)，预期行为见[业务验收场景](docs/product-behavior.md)。判断某项功能是否可用，先看实际调用路径及回归证据。

## 运行路径

1. [CLI](src/runtime/server.ts) 解析模式和时间，离线时阻止本进程的 `fetch` 和 Socket 连接，真实模式按白名单加载环境变量。
2. [宿主](src/runtime/host.ts) 取得数据目录的排他锁，打开控制库，装配追踪、模型、基础扩展和 Harness。CLI 输出启动信息后关闭宿主并释放锁，不常驻。
3. 嵌入式调用方可通过 `startChronoMindHost` 运行持久化会话。离线模式使用 `faux` 并禁用联网工具，不改变其他宿主的网络连接。指定 `blockNetworkInOffline: true` 还可禁止该宿主的自动追踪导出，内存追踪仍可用。
4. 基础扩展注册时钟、网页工具和持久化 Alarm。到期后写入 `AlarmFired` 并完成定时任务，尚未触发飞书复盘或日历写入。

## 模块与依赖

Node.js / TypeScript，基于 `@earendil-works/pi-durable` 和 `@earendil-works/pi-ai`。依赖方向为 `L3 → L2 → L1 → L0`，各层可直接使用更低层。

| 层 | 模块 | 职责 |
| --- | --- | --- |
| L0 基础与协议 | [calendar-time](src/core/calendar-time.ts)、[env](src/core/env.ts) | 固定 UTC+8 的时间解析、区间校验、环境变量与 CLI 参数校验。 |
| L0 | [documents](src/core/documents.ts)、[schemas](src/core/schemas.ts)、[ports](src/core/ports.ts) | 会话与定时事件、结构化输入、偏好和外部接口契约。 |
| L1 适配器 | [sqlite-store](src/adapters/sqlite-store.ts)、[resilience](src/adapters/resilience.ts) | 控制面存储、幂等、补偿队列，以及限流、退避和熔断。 |
| L1 | [models](src/adapters/models.ts)、[telemetry](src/adapters/telemetry.ts) | 离线模型与 DeepSeek 快、强两档、OpenTelemetry 调用记录和可选导出。 |
| L1 | [web-tools](src/adapters/web-tools.ts)、[search-provider](src/adapters/search-provider.ts)、[mocks](src/adapters/mocks.ts) | 网页检索与抓取、双路检索适配器、外部服务的内存模拟。 |
| L2 控制面 | [foundation-agent](src/control-plane/foundation-agent.ts) | 基础 Agent 配置与定时任务的注册、唤醒和完成。 |
| L3 运行时 | [host](src/runtime/host.ts)、[server](src/runtime/server.ts) | 宿主装配、实例时钟、数据目录隔离、资源生命周期和 CLI。 |

[依赖规则](.dependency-cruiser.mjs)禁止循环依赖、跨层向上导入和服务端引用前端代码。[ESLint](eslint.config.mjs) 限制直接导入 `node:sqlite` 的入口为 `src/adapters/sqlite-store.ts` 与 `src/runtime/host.ts`。

## 外部能力的接入状态

| 能力 | 现状 |
| --- | --- |
| 模型与追踪 | 默认模型 ID 为 `deepseek-flash` 和 `deepseek-v4-pro`，可通过环境变量覆盖。[真实模型检查](scripts/check-real.ts)只验证短请求与内存 Span。 |
| 飞书日历与消息 | 已有主日历只读、专属子日历读写和消息收发契约，仅有内存模拟。接口包含 `deleteStudyEvent`，尚无用户删除审批链路。 |
| 桌面与规划 | 尚未接入屏幕采样、活动识别、主动复盘和动态排期。偏好与提案已有存储接口，尚未形成基于实际反馈的规划流程。 |
| 公开检索 | 当前 Agent 的 `web_search` 使用免费引擎。单独调用 `createHybridSearchProvider` 时，联网且显式传入 `tavilyApiKey` 才优先使用 Tavily。服务失败时降级，调用方取消时停止检索。 |
| 历史实现 | Notion 双库契约与模拟适配器、知识快照、旧学习任务及费曼状态仍在代码中。它们已退出当前产品范围，新功能不以这些契约为前提。 |

## 存储与恢复限制

- 默认数据目录为 `.chronomind/<mode>`，同一目录不能混用离线与真实模型模式。`host.lock.sqlite` 管理排他锁，`control-plane.sqlite` 保存控制面状态，默认会话数据在 `session.sqlite`。
- 默认使用本地 SQLite 与 Harness 定时器。可注入 `runtimeAdapter` 提供 Storage 和 `onWake`，由平台管理唤醒并调用 `Harness.resume()`。控制库与宿主锁仍在本地。
- 飞书事件去重默认保留最近 2000 个首次接收的 ID。幂等账本默认保留最近 2000 条成功记录，旧库的历史记录沿用原序号。提交或标记失败须带回本次领取的 `attemptId`。
- **恢复缺口。** 中断后 `PENDING` 会阻止重复领取，现有查询无法取回遗失的 `attemptId`。内存模拟日历的事件和幂等缓存也不会跨进程保留。重建空模拟实例无法证明“外部写入成功但本地未提交”时的恢复行为。

## 架构决策

[ADR 001](docs/adr/001-chronomind-harness-foundation.md) 记录宿主与分层的历史决策。后续只有已确定、影响长期实现的技术取舍才另记 ADR。
