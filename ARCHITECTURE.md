# ChronoMind 架构与模块地图

本文在里程碑合入时集中核对。开发中的实现以源码和回归证据为准。产品目标见[产品方向](docs/product-direction.md)，预期行为见[业务场景](docs/product-behavior.md)。

## 运行路径

- **Console** 是核心入口。[本地服务](src/runtime/console-server.ts)提供构建后的网页和同源 HTTP 接口。[会话管理](src/runtime/console/sessions.ts)为每个会话创建临时宿主，串行处理用户消息与确认操作。
- **宿主** 负责数据目录锁、SQLite 控制库、模型、追踪和 Harness 的装配与释放。[CLI 自检](src/runtime/server.ts)启动后即关闭宿主。基础定时器可记录到期事件，尚未接通主动复盘或定时日历写入。
- **飞书** 是可选扩展。[常驻进程](src/runtime/feishu-server.ts)校验专属日历，接收私聊和卡片回调，通过独立的消息与日历适配器接入规划流程。Console 无需飞书账号。

## 模块与依赖

服务端依赖方向为 L3 → L2 → L1 → L0，各层可直接引用更低层。

| 层 | 职责 | 关键入口 |
| --- | --- | --- |
| L0 [核心](src/core/) | 时间与偏好规则、排期、数据契约与端口 | [规划](src/core/planning.ts)、[端口](src/core/ports.ts) |
| L1 [适配器](src/adapters/) | 存储、模型、追踪、日历与外部服务 | [控制库](src/adapters/sqlite-store.ts)、[Console 日历](src/adapters/console-calendar.ts) |
| L2 [控制面](src/control-plane/) | 规划会话、确认、写入复核、异常核对与唤醒处理 | [规划会话](src/control-plane/planning-session.ts)、[定时任务](src/control-plane/foundation-agent.ts) |
| L3 [运行时](src/runtime/) | 入口、资源生命周期、请求路由与会话隔离 | [宿主](src/runtime/host.ts)、[Console 路由](src/runtime/console/routes.ts) |

[前端](src/web/)通过 HTTP 与服务端通信，只共享 [Console 契约](src/core/console-contracts.ts)。分层、循环引用和前后端隔离由[依赖规则](.dependency-cruiser.mjs)检查，SQLite 入口和前端导入 Node.js 内置模块的限制见 [ESLint](eslint.config.mjs)。

## Console 本地网页工作台

1. [页面](src/web/main.tsx)经同源接口把文本或确认操作交给会话。会话复用规划消息结构与模拟消息适配器，离线示例和真实模型共用日期解析、偏好校验与排期规则。
2. 用户看到的提案来自控制库。确认后，[写入流程](src/control-plane/calendar-write.ts)逐项复核授权和冲突，保存未决状态，创建事件后回读。结果未知时停止后续写入，核对期间不补写。
3. 页面上的事件来自模拟日历。[开发模式](README.md#本地网页工作台)可分别查询控制库和日历，核实提案与实际事件是否一致。控制库的成功标志不能代替日历记录。

## 存储与恢复限制

- **Console 无法跨重启恢复。** 会话索引、消息、运行索引、模拟日历和日历幂等记录都在内存中。提案、偏好与回放虽写入 SQLite，会话关闭时仍会清理临时目录。业务时钟取建会话时刻或示例时间，之后须手动调整。
- **宿主与飞书** 使用独立数据目录。控制库及 Harness 会话可能含私人内容。飞书消息队列只在内存中，协议回执不能证明操作完成。[人工结案](README.md#飞书常驻模式)不会将未核实的写入记为成功。
- **幂等账本** 在中断后以 `PENDING` 阻止重复领取，现有查询无法找回遗失的 `attemptId`。这与提案逐项核对的 `pending` 不同。恢复范围见 [PR B.0 规格](docs/roadmap.md#pr-b0-验收清单)。

## 架构决策

[ADR 001](docs/adr/001-chronomind-harness-foundation.md)记录宿主与分层的历史决策。Notion 和费曼学习流程等历史代码已退出当前产品范围。后续只为已确定、影响长期实现的技术取舍另记 ADR。
