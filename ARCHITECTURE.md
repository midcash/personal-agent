# ChronoMind 架构与模块地图

本文在里程碑合入时集中核对。开发中的实现以源码和回归证据为准。产品目标见[产品方向](docs/product-direction.md)，预期行为见[业务场景](docs/product-behavior.md)。

## 运行路径

- **Console** 是核心入口。[本地服务](src/runtime/console-server.ts)提供构建后的网页和同源 HTTP 接口。[会话管理](src/runtime/console/sessions.ts)为每个会话在各自的数据目录中打开宿主，串行处理用户消息、确认操作和定时复盘。正常模式只有一个长期会话，开发模式可建立多个独立测试会话并推进模拟时钟。
- **宿主** 负责数据目录锁、SQLite 控制库、模型、追踪和 Harness 的装配与释放。[CLI 自检](src/runtime/server.ts)启动后即关闭宿主。[复盘时钟](src/control-plane/review-clock.ts)用持久化定时器在约定时间主动投递复盘，停机后按补发规则补投。日历只在用户确认后写入。
- **飞书** 是可选扩展。[常驻进程](src/runtime/feishu-server.ts)校验专属日历，接收私聊和卡片回调。[飞书适配器](src/adapters/feishu.ts)把它们转换为通道无关的[规划输入](src/core/planning-channel.ts)，再把规划回复渲染成文本或卡片。Console 无需飞书账号。

## 模块与依赖

服务端依赖方向为 L3 → L2 → L1 → L0，各层可直接引用更低层。

| 层 | 职责 | 关键入口 |
| --- | --- | --- |
| L0 [核心](src/core/) | 时间与偏好规则、排期、日间调整规则、模型读取契约、数据契约与端口 | [规划](src/core/planning.ts)、[调整规则](src/core/replanning.ts)、[读取契约](src/core/turn-intent.ts)、[日历端口](src/core/calendar-port.ts) |
| L1 [适配器](src/adapters/) | 存储、模型、追踪、本地日历与外部服务 | [控制库](src/adapters/sqlite-store.ts)、[本地日历](src/adapters/local-calendar.ts)、[Console 索引与对话记录](src/adapters/console-store.ts) |
| L2 [控制面](src/control-plane/) | 规划与调整会话、模型读取、交互状态、确认、写入复核、复盘与唤醒 | [规划会话](src/control-plane/planning-session.ts)、[调整会话](src/control-plane/replanning-session.ts)、[消息读取](src/control-plane/turn-agent.ts)、[交互状态](src/control-plane/interaction.ts) |
| L3 [运行时](src/runtime/) | 入口、资源生命周期、请求路由与会话隔离 | [宿主](src/runtime/host.ts)、[Console 路由](src/runtime/console/routes.ts) |

[前端](src/web/)通过 HTTP 与服务端通信，只共享 [Console 契约](src/core/console-contracts.ts)。分层、循环引用、前后端隔离和飞书通道边界由[依赖规则](.dependency-cruiser.mjs)检查。只有飞书入口能引用飞书适配器，只有该适配器能引用飞书 SDK。SQLite 入口和前端导入 Node.js 内置模块的限制见 [ESLint](eslint.config.mjs)。

## Console 本地网页工作台

1. [页面](src/web/main.tsx)经同源接口把文本或按钮操作交给会话。查看排期、核对日历、已核对和带编号的确认或拒绝是固定协议，不经模型。其他聊天由[消息读取](src/control-plane/turn-agent.ts)交给模型，得到受限的[读取结果](src/core/turn-intent.ts)。读取只能选一种意图，只能引用本轮的任务和日程别名，只含枚举、整数分钟、24 小时时刻和原文摘录。模型调用不带工具，只返回 JSON，由 Zod 校验。
2. 服务端解析别名、计算日期并复核每个效果。进度只记录有原文支撑、互不矛盾的说法，有歧义、矛盾或重开已完成任务时先追问。目标类读取交给[目标拆解](src/control-plane/goal-agent.ts)重新阅读原文，再按偏好排期。
3. 日间调整由[确定性规则](src/core/replanning.ts)计算，包括延长与顺延、改期、并行、重叠和次日续排。方案按调整后的完整日历复核锁定、时段、上限和缓冲。并行时模型只判断宿主日程和活动的类别，能否并行由服务端的[兼容矩阵](src/core/adjustment-rules.ts)决定。
4. 调整会话只拿到[最小权限的日历端口](src/core/calendar-port.ts)：读取日程、记录进度和待办，并凭用户确认的方案提交调整。编辑、删除、恢复和锁定日程只能由用户在页面上操作。
5. 会话的进行中状态保存在一条[交互状态](src/control-plane/interaction.ts)中，包括目标澄清、复盘反馈、待答的顺延问题、重叠提示和上一轮问题。它与本轮效果在同一事务中提交。同一消息编号重放时沿用记录的结果，不再调用模型。
6. 提案和调整都要用户确认具体方案。确认后，[写入流程](src/control-plane/calendar-write.ts)逐项复核授权和冲突，保存未决状态，写入后回读。结果未知时停止后续写入，核对期间不补写。[开发模式](README.md#本地网页工作台)可分别查询控制库和日历，核实方案与实际事件是否一致。控制库的成功标志不能代替日历记录。

## 存储与恢复

- **Console** 的数据根目录按模式分为个人和开发两个目录，各有会话索引和单进程锁。每个会话目录保存控制库、对话记录、本地日历和 Harness 会话。同一路径、同一模式重启后恢复原会话、提案、调整、任务、偏好、复盘时间和日历。正常模式拒绝打开多个会话或测试数据。
- **宿主与飞书** 使用独立数据目录。控制库及 Harness 会话可能含私人内容。飞书消息队列只在内存中，协议回执不能证明操作完成。[人工结案](README.md#飞书常驻模式)不会将未核实的写入记为成功。

## 架构决策

[ADR 001](docs/adr/001-chronomind-harness-foundation.md)记录宿主与分层的历史决策。[ADR 002](docs/adr/002-constrained-reading-and-single-interaction-state.md)记录受限模型读取、单一交互状态、最小权限调整端口和并行兼容矩阵。后续只为已确定、影响长期实现的技术取舍另记 ADR。
