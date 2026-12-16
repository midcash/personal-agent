# ChronoMind 架构与模块地图

本文只描述当前实现及限制。用户目标见[产品方向](docs/product-direction.md)，预期行为见[业务验收场景](docs/product-behavior.md)。判断某项功能是否可用，先看实际调用路径及回归证据。

## 运行路径

- **Console（核心入口）。** [Console 服务](src/runtime/console-server.ts) 在本机提供网页和同源 HTTP 接口。浏览器操作经会话队列进入[规划会话](src/control-plane/planning-session.ts)，当前使用临时宿主与内存日历，详见[调用路径](#console-本地网页工作台)。
- **宿主自检。** [CLI](src/runtime/server.ts) 解析模式和时间，离线时阻止本进程的 `fetch` 和 Socket 连接，真实模式按白名单加载环境变量。输出启动信息后关闭宿主并释放锁。
- **飞书（可选集成）。** [常驻入口](src/runtime/feishu-server.ts) 独立启动 DeepSeek 宿主。校验专属日历身份与角色后，长连接接收私聊和新版卡片回调。收到操作先快速响应，再由单用户队列顺序处理。停止时关闭连接、等待队列结束并释放宿主。

Console 进程本身不装配宿主；创建会话时由 [sessions](src/runtime/console/sessions.ts) 为每个会话启动临时宿主。宿主自检、飞书入口和嵌入式调用方通过[宿主](src/runtime/host.ts)取得数据目录的排他锁，打开控制库，装配追踪、模型、基础扩展和 Harness。离线模式使用 `faux` 并禁用联网工具，不改变其他宿主的网络连接。指定 `blockNetworkInOffline: true` 还可禁止该宿主的自动追踪导出，内存追踪仍可用。

基础扩展注册时钟、网页工具和持久化 Alarm。到期后写入 `AlarmFired` 并完成定时任务，尚未接通主动复盘消息或定时日历写入。

## 模块与依赖

Node.js / TypeScript，基于 `@earendil-works/pi-durable` 和 `@earendil-works/pi-ai`。依赖方向为 `L3 → L2 → L1 → L0`，各层可直接使用更低层。

| 层 | 模块 | 职责 |
| --- | --- | --- |
| L0 基础与协议 | [calendar-time](src/core/calendar-time.ts)、[env](src/core/env.ts) | 固定 UTC+8 的时间解析、区间校验、环境变量与 CLI 参数校验。 |
| L0 | [documents](src/core/documents.ts)、[schemas](src/core/schemas.ts)、[ports](src/core/ports.ts) | 会话与定时事件、结构化输入、偏好和外部接口契约。 |
| L0 | [planning](src/core/planning.ts)、[planning-preferences](src/core/planning-preferences.ts) | 限制模型意向，按用户表达日期的轮次解析期限，核对禁排时段、时长和恢复默认值的范围。基于日历和生效偏好排期及复核。 |
| L1 适配器 | [sqlite-store](src/adapters/sqlite-store.ts)、[resilience](src/adapters/resilience.ts) | 控制面存储、幂等、补偿队列，以及限流、退避和熔断。 |
| L1 | [models](src/adapters/models.ts)、[telemetry](src/adapters/telemetry.ts) | 离线模型与 DeepSeek 快、强两档、OpenTelemetry 调用记录和可选导出。 |
| L1 | [feishu](src/adapters/feishu.ts) | 飞书 SDK 长连接、私聊、卡片、主日历忙闲、专属共享日历读取和创建。 |
| L1 | [web-tools](src/adapters/web-tools.ts)、[search-provider](src/adapters/search-provider.ts)、[mocks](src/adapters/mocks.ts) | 网页检索与抓取、双路检索适配器、外部服务的内存模拟。 |
| L2 控制面 | [foundation-agent](src/control-plane/foundation-agent.ts) | 基础 Agent 配置与定时任务的注册、唤醒和完成。 |
| L2 | [goal-agent](src/control-plane/goal-agent.ts)、[planning-session](src/control-plane/planning-session.ts)、[calendar-write](src/control-plane/calendar-write.ts) | 无工具的目标拆解会话、版本化确认、逐项写前复核、创建、回读和未决核对。 |
| L3 | [feishu-server](src/runtime/feishu-server.ts) | 常驻进程、飞书连接与队列生命周期。 |
| L3 运行时 | [host](src/runtime/host.ts)、[server](src/runtime/server.ts) | 宿主装配、实例时钟、数据目录隔离、资源生命周期和 CLI。 |

[依赖规则](.dependency-cruiser.mjs)禁止循环依赖、跨层向上导入和服务端引用前端代码。[ESLint](eslint.config.mjs) 限制直接导入 `node:sqlite` 的入口为 `src/adapters/sqlite-store.ts` 与 `src/runtime/host.ts`。

## 应用与适配器的接入状态

### Console 本地网页工作台

1. **页面与接口。** Fastify 从 Vite 构建目录提供静态资源。[React 入口](src/web/main.tsx) 渲染会话与提案，[设置页](src/web/preferences.tsx) 管理外观、偏好与测试控制，[工作区](src/web/workspace.tsx) 展示[日历](src/web/calendar.tsx)和[壁纸](src/web/wallpaper.tsx)。[API 客户端](src/web/api.ts) 通过同源 HTTP 访问服务，前后端共享 L0 [console-contracts](src/core/console-contracts.ts) 类型。
2. **会话与时间。** L3 [routes](src/runtime/console/routes.ts) 校验请求，在进程内维护会话索引。[sessions](src/runtime/console/sessions.ts) 为每个会话创建临时宿主并串行处理请求。业务时钟取[示例](src/runtime/console/scenarios.ts)的固定时间或建会话时的系统时间，之后仅按手动设置变化。调整这个值尚不能驱动到期业务。
3. **规划与日历。** 文本和确认操作转换为现有 `FeishuInboundEvent` 结构，由规划会话直接处理，回复通过模拟消息适配器发送并记录，无需连接飞书。L1 [console-model](src/adapters/console-model.ts) 提供离线固定任务，也可选已配置的真实模型。两者复用规划会话的日期解析、偏好校验、排期和[写前复核与回读](src/control-plane/calendar-write.ts)。L1 [console-calendar](src/adapters/console-calendar.ts) 包装内存模拟日历并支持单次故障注入。页面的提案来自控制库，实际事件来自模拟日历。
4. **诊断与追踪。** `--dev` 开启[只读诊断接口](README.md#本地网页工作台)，分别查询控制库和模拟日历。每次收件创建独立根 Span，以显式上下文关联模型 Span。规划回放的受限字段用于日志和 Span 事件。按运行编号定位回放区间，诊断接口不返回原始对话。默认不导出，外部 OTLP 只在真实模型模式显式启用。

### 其他运行能力

| 能力 | 现状 |
| --- | --- |
| 模型与追踪 | 默认模型 ID 为 `deepseek-flash` 和 `deepseek-v4-pro`，可通过环境变量覆盖。[真实模型检查](scripts/check-real.ts)只验证短请求与内存 Span。 |
| 飞书日历与消息 | [飞书适配器](src/adapters/feishu.ts) 负责 SDK 连接、私聊收发、卡片及回调。当前[规划日历端口](src/core/ports.ts) `PlanningCalendar` 只查主日历忙闲、读取和创建专属共享日历事件。历史模拟端口的更新、删除能力未提供给规划流程。真实收发和写入仅在获授权的集成任务中执行。 |
| 桌面与规划 | 尚未接入屏幕采样、活动识别、主动复盘和动态排期。偏好与提案已有存储接口，尚未形成基于实际反馈的规划流程。 |
| 公开检索 | 当前 Agent 的 `web_search` 使用免费引擎。单独调用 `createHybridSearchProvider` 时，联网且显式传入 `tavilyApiKey` 才优先使用 Tavily。服务失败时降级，调用方取消时停止检索。 |
| 历史实现 | Notion 双库契约与模拟适配器、知识快照、旧学习任务及费曼状态仍在代码中。它们已退出当前产品范围，新功能不以这些契约为前提。 |

## 存储与恢复限制

- **Console 目前不能跨重启恢复。** 会话索引、消息列表、运行索引及模拟日历的事件和幂等缓存均在内存中。提案、偏好和回放虽写入 SQLite，但每个会话使用独立临时目录。刷新页面能重新获取进程内会话，正常关闭时清理目录，异常退出后的残留也不能作为恢复依据。关闭诊断接口或选用真实模型都不改变存储方式。
- 宿主未指定目录时默认使用 `.chronomind/<mode>`，同一目录不能混用离线与真实模型模式。`host.lock.sqlite` 管理排他锁，`control-plane.sqlite` 保存控制面状态，默认会话数据在 `session.sqlite`。
- 飞书常驻模式独立使用 `.chronomind/feishu`，控制库绑定用户与专属日历组合。`planning_proposals` 按版本保存目标、顺序任务、适用偏好、时段和事件 ID。`planning_replay` 只写时间、约束、用量、版本、操作和结果等筛选过的字段。业务库和 Harness 会话含原始目标等私人数据，不能作为脱敏记录分享。
- 提案编号绑定文本确认，卡片还要匹配版本。截止已过时直接作废。仅首个时段已过时，按未过期的期限重新提案。每项写入前保存独立业务键和未决状态，按事件 ID 或唯一描述标记回读并比对标题和时段。
- 明确的飞书权限拒绝记为 `rejected`。结果未知时停写并只核对未决项。[人工结案](README.md#飞书常驻模式)只解除当前提案对后续规划的阻塞，未核实的项仍保留 `pending`，不会自动重发创建请求或删除已写项。消息接收队列只在内存中，协议回执不能证明业务已完成。
- 默认使用本地 SQLite 与 Harness 定时器。可注入 `runtimeAdapter` 提供 Storage 和 `onWake`，由平台管理唤醒并调用 `Harness.resume()`。控制库与宿主锁仍在本地。
- 飞书事件去重默认保留最近 2000 个首次接收的 ID。幂等账本默认保留最近 2000 条成功记录，旧库的历史记录沿用原序号。提交或标记失败须带回本次领取的 `attemptId`。
- **恢复缺口。** 底层幂等账本在中断后以 `PENDING` 阻止重复领取，现有查询无法取回遗失的 `attemptId`。这与提案中逐项核对的 `pending` 不同。重建空模拟日历无法证明“日历写入成功但本地未提交”时的恢复行为。

[PR B.0 规划](docs/roadmap.md#pr-b0--console-本地产品化基础)将补齐 Console 持久化和独立日历回读。上述底层账本缺口与完整自动续跑仍按路线图后置。

## 架构决策

[ADR 001](docs/adr/001-chronomind-harness-foundation.md) 记录宿主与分层的历史决策。后续只有已确定、影响长期实现的技术取舍才另记 ADR。
