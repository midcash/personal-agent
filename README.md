# ChronoMind

ChronoMind 是一个根据实际进度调整日程的个人规划 Agent。[Console](#快速开始) 是核心产品入口。你可以在本机提出目标、查看计划并确认排期，无需接入飞书。完整的日常使用体验见[产品方向](docs/product-direction.md#一个人的一天)。

## 当前能运行什么

- **正常使用。** Console 打开唯一的长期会话。聊天、提案、任务、偏好和本地日历跨重启保留。需要[真实模型配置](#真实模型主动选择可能产生费用)，发送规划请求可能产生费用。
- **开发测试。** 独立会话、模拟时钟和故障注入用于复现问题。默认使用 Mock，无需密钥。也可主动选择真实模型。
- **当前边界。** 支持用户报告偏差、确认改期、定时复盘与次日续排。复盘依据本地日历和用户明确反馈。尚未接入 PR C 的截图感知。详见[交付路线图](docs/roadmap.md)。

## 快速开始

需要 Node.js 22.19+ 和 npm。首次检出后，在项目根目录按锁文件安装依赖。已安装依赖时可以跳过第一行。

```powershell
npm.cmd ci --ignore-scripts --no-audit --no-fund
npm.cmd run dev:console
```

打开 [Console](http://127.0.0.1:8765/)。首次进入时，查看 CAL-01 示例的待确认提案，点击「确认安排」，在日历中核对蓝色事件的时间和数量。这个示例无需模型密钥，也不会写入外部日历。

### 本地网页工作台

开发测试用 `npm.cmd run dev:console`，会先构建网页。正常使用先执行 `npm.cmd run build:console`，再用 `npm.cmd run start:console -- --port 8766`，打开[个人 Console](http://127.0.0.1:8766/)。修改前端后重新构建。

- **数据。** 两种命令均可追加 `--data <目录>`（通过 npm 传参时放在 `--` 之后）。默认根目录是 `.chronomind/console`，下设 `personal` 和 `development` 两个隔离目录。同一路径、同一模式重启会恢复原数据。仅监听本机回环地址，无多用户隔离。请勿提交或转发个人记录。
- **日历与任务。** 点「+ 日程」新建，点击事件可编辑、关联任务、锁定或允许并行。拖动事件改期，拖动下沿调整时长。手动删除后可在「已删除」中恢复。重叠时可保留安排或请 Agent 提议调整。点「任务」管理进度，也可以先说“有空研究一下 MCP 协议”。
- **调整与复盘。** 在「设置 → 排期偏好」设置单次时长上限、每日上限、缓冲和每日复盘时间（默认未开启，UTC+8）。宿主运行时自动投递，错过时按[补发规则](docs/product-direction.md#睡前总结与纠正)处理。点「常用说法」试用顺延、并行和进度纠正。核对具体方案后点击「确认调整」。可用“计划外收获：学会了使用调试器”补充复盘。
- **输入范围。** 模型拆解目标，也负责理解调整、复盘反馈和待办，但只给出受限的结构化结果。日期计算、进度写入和日历改动由服务端复核。进度有歧义、前后矛盾或要重开已完成任务时会先追问，日历改动都要点按钮确认。模拟模型只拆解固定演示或术语表任务，聊天中的调整与复盘需要真实模型，也可以在「任务」和日历里直接编辑。开发模式在模拟和真实模型之间切换时会新建会话。
- **故障复现。** 开发模式的「设置 → 开发者工具」可加载四个示例，推进模拟时间、重投消息或注入单次故障。「回执丢失且首次回读失败」会停写，点「核对日历」只检查已发生的写入。重置只替换当前测试会话。

使用 `dev:console` 时，网页 `#work` 的 `data-session-id` 与每轮的 `data-run-id` 可供浏览器验收定位。将以下占位符替换后使用本机 GET 请求核对，接口可能含个人目标和日程，请勿公开转发。

| 只读路径 | 用途 |
| --- | --- |
| `/diagnostics/sessions/:id/state` | 核对提案版本、偏好、逐项状态及执行编号 |
| `/diagnostics/sessions/:id/runs/:runId` | 核对本次执行的回放片段、创建与回读次数 |
| `/diagnostics/sessions/:id/calendar` | 从独立日历回读实际事件和软删除记录，排除提案预览 |

默认关闭外部追踪。主动配置接收端并使用 `npm.cmd run dev:console -- --otlp` 才会为真实模型会话启用 OTLP。导出内容包括执行标识、业务节点、模型名称、用量与耗时，不包含聊天和日历正文。Mock 不导出。

## 离线检查与宿主自检

- `npm.cmd run check:docs` 无需安装依赖。检查根目录、`docs/` 和 `.github/` 下 Markdown 的仓内相对链接、标题锚点，以及 README 中的仓内代码路径和必要运行文件。它无法判断内容是否过时，也不会执行文档中的命令。
- `npm.cmd run check` 依次执行上述文档检查、类型检查、ESLint、依赖边界检查、死代码检查、属性测试清单检查、Vitest 与测试名清单核对，最后构建 Console。ESLint 启用 JS 与 TypeScript 推荐规则，前端另启用 React Hooks 规则，警告也算失败。单独运行测试可用 `npm.cmd run test -- tests/host-foundation.test.ts`。
- 死代码检查按 [knip 配置](knip.json)运行两遍。第一遍把测试也算作使用方，拦截未使用的文件、导出、类型和依赖。第二遍只看生产入口，拦截只被测试引用的整个源码文件和依赖，不拦存活文件里只供单元测试调用的导出。不设临时豁免名单，确实不用的代码直接删除。可单独运行 `npm.cmd run lint:dead`。
- [属性测试清单](tests/property-coverage.json)把 `src/core/` 的每个运行时导出标为属性测试、豁免或暂缓，后两类须写明理由。标为属性测试的导出必须由 fast-check 断言实际调用到，同名的回调参数等遮蔽绑定不算。新增未标注的导出、删掉属性测试或留下过期条目都会失败。
- [测试名清单](tests/test-inventory.json)记录 Vitest 实际收集并通过的全部用例。用例被删除、改名、跳过、重名或未登记时检查失败。有意新增、删除或改名用例后运行 `npm.cmd run test:inventory` 重写清单。新增用例无需说明，删除或改名的用例要在 PR 中逐项说明原因。

[CI](.github/workflows/ci.yml) 对仅修改 Markdown 的 PR 跳过依赖安装，只运行文档检查。其他 PR、无法判定变更范围的 PR 和推送到 `main` 的提交均运行完整检查。

`npm.cmd start` 在离线模式启动并关闭宿主，无需模型密钥。成功时输出 `chronomind.host.started`，释放锁后输出 `chronomind.host.stopped`。失败时输出 `chronomind.host.failed` 并返回退出码 1。它和 `start:deepseek` 都只执行一次自检，不监听 HTTP 端口。兼容参数 `--port` 仅校验格式，显式传入会提示忽略。

宿主自检默认数据目录按模式分开。验证时指定全新目录，避免使用已有会话。下面的时间只对该次宿主生效，`--now-file` 也可传入包含带时区 ISO 时间的文件路径。

```powershell
$data = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString('N'))
npm.cmd start -- --data $data --now-file 2026-12-14T15:30:00+08:00
```

## 真实模型（主动选择，可能产生费用）

在本地 `.env` 中配置 `DEEPSEEK_API_KEY`，可参考 `.env.example`。已存在的环境变量优先。以下命令检查真实模式能否启动，模型调用另行验证。

```powershell
$data = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString('N'))
npm.cmd run start:deepseek -- --data $data
```

使用 `npm.cmd run check:real` 单独检查快、强两档模型。脚本创建全新临时宿主数据目录，按不同模型 ID 各发一次固定短请求，最多两次，每次最多 64 个输出 token，30 秒超时，关闭重试。宿主不注册工具。检查回复、调用次数和内存 Span 后清理临时目录，不向外部追踪服务导出。默认 `npm.cmd run check` 不会执行此脚本。

另用 `npm.cmd run check:planning-real` 验证目标规划。该脚本在全新临时目录中用快模型处理两条合成输入，每次最多 900 个输出 token、限时 30 秒、无重试。第一次应追问期限，补充后应给出两项各 30 分钟的任务。脚本断言确认前零写入、确认后两项回读一致。日历为内存模拟，不连接飞书，脚本结束后释放宿主并清理临时目录。

用 `npm.cmd run check:intent-real` 评测聊天理解。脚本用快模型逐条读取合成消息，每条一次调用，调用设置同上，再按服务端规则核对会记录什么、是否追问。用例覆盖进度纠正、含糊或否定说法、任务简称（含提示词未举例的说法）、顺延改期、并行和待办，共 56 条。可追加 `-- --limit 5` 或 `-- --only 联调` 缩小范围。不写日历，结束后清理临时目录。以上真实检查都不纳入默认离线检查。

## 可选集成

### 飞书常驻模式

现有适配器支持单人私聊提出目标、澄清期限、确认排期和回读新日程。飞书集成按[路线图](docs/roadmap.md#交付顺序)独立验收，以下步骤仅用于明确开展的飞书集成任务。

此模式会向 DeepSeek 发送目标与相关上下文，收发真实消息，并在用户确认后创建日程。只在明确授权的测试范围内启动。保持电脑开机和联网，同一应用只运行一个测试实例。

1. 在飞书自建测试应用启用机器人。按[官方卡片机器人教程](https://open.feishu.cn/document/uAjLw4CM/ukzMukzMukzM/feishu-cards/quick-start)配置应用身份的单聊接收 `im:message.p2p_msg:readonly` 和机器人发送 `im:message:send_as_bot` 权限。在事件配置中订阅 `im.message.receive_v1`，在回调配置中订阅新版 `card.action.trigger`，两处均选择长连接。开通下文列出的日历权限，确保配置生效且测试账号可使用应用。
2. 准备一个专属测试共享日历，让测试账号能在飞书中看到它，给应用 `writer` 或 `owner` 角色。主日历只查忙闲。子日历必须是 `shared` 类型，启动时检查日历 ID、类型和角色。
3. 按 [.env.example](.env.example) 在本地设置 DeepSeek 密钥、飞书应用 ID 与密钥、测试用户在该应用下的 `FEISHU_OWNER_OPEN_ID` 和专属测试子日历 `FEISHU_CALENDAR_ID`。旧键 `FEISHU_STUDY_CALENDAR_ID` 可兼容，两个值冲突时拒绝启动。不要在聊天中发送凭证。
4. 在项目根目录运行以下命令，看到 `chronomind.feishu.connected` 后开始私聊。按 Ctrl+C 关闭。首次测试用全新目录，检查中断恢复时沿用该次测试目录。

```powershell
$data = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString('N'))
npm.cmd run start:feishu -- --data $data
```

**权限排查**

如果接口返回 `99991672`，先核对飞书后台的**应用身份权限**及当前生效版本。按最小范围分别检查日历信息 `calendar:calendar:read`、主日历忙闲 `calendar:calendar.free_busy:read`、读取日程 `calendar:calendar.event:read` 和创建日程 `calendar:calendar.event:create`。不需要日程更新或删除权限。应用的接口权限和测试日历上的写入角色都要满足。连接成功只表明长连接握手完成，私聊收发和卡片回调需分别实测。参见[飞书权限申请说明](https://open.feishu.cn/document/faq/trouble-shooting/how-to-fix-the-99991672-error?lang=zh-CN)。

**飞书集成验收步骤**

- 私聊发送“准备一次工具调用演示，喜欢先看术语表，23:00 到 08:30 勿扰”。应先追问截止时间，此时日历无写入。再回复“明天 18:00 截止，先整理术语表，再调试一次工具调用，各 30 分钟”。
- 核对提案的顺序、产出、时段和约束。按固定 UTC+8 处理今天、明天、后天、周几和明确日期。只安排近期 14 天内的至多 8 项任务，偏好仅用于本次规划。没有可行安排时不写入。
- 可以说“每天最多 1.5 小时，晚上 21 点后不排任务”。修改时说“每日上限恢复默认值”，只恢复该项的基础设置。跨天再次说“明天”按本轮日期计算，只改截止时刻则沿用原日期。已过期的提案不能确认写入。
- 点原卡片确认，或发送“确认 提案编号”。单独发送“确认”不会创建日程。临时新增冲突时原提案失效，新提案需要再次确认。拒绝可点击按钮或发送“拒绝 提案编号”。
- 收到结果后在手机端核对专属日历中的标题、时间和数量，主日历、固定事件及无关事件保持不变。重复点击、旧确认均不应多建日程。发送“查看排期”可查看最近状态，写入未决时先核对外部结果。测试事件不会被应用自动清理。

**处理未决写入**

如果创建结果无法核实，机器人会停止后续写入。先在专属日历检查每项日程，回复“查看排期”可再次回读。人工检查完成后，可按提示回复 `已核对 提案编号`。机器人会再核对一次，如果仍然无法确认，会保留未决记录并结束该提案，允许提交新目标。结案不会补写、删除或把未核实的日程记作成功。

常驻模式不监听公网端口，默认目录为 `.chronomind/feishu`。保留目录以便核对历史，实际会话和业务库可能含私人内容，请勿提交或分享。只对外提供必要的脱敏验收摘要。

## 追踪配置

飞书常驻模式、`npm.cmd run check:real`、`npm.cmd run check:planning-real` 和 `npm.cmd run check:intent-real` 都只在内存中记录追踪数据，不向外部服务导出。

默认配置的真实模型宿主可通过 [Langfuse Cloud OTLP/HTTP](https://langfuse.com/integrations/native/opentelemetry) 导出追踪数据。同时填写 `LANGFUSE_SECRET_KEY` 和 `LANGFUSE_PROJECT_ID` 启用导出。两项都留空时关闭导出，只填一项时启动会报错。模型调用自动记录调用状态、用量、缓存命中比例和 SDK 估算费用。宿主不注册工具，所以没有工具级埋点。自动埋点不发送对话内容或错误正文。

美区可将 `OTEL_EXPORTER_OTLP_ENDPOINT` 设为 `https://us.cloud.langfuse.com/api/public/otel`。官方区域 HTTPS 根地址也会自动补齐 Langfuse 路径。切换本地 Phoenix 时改为 `http://127.0.0.1:6006`，原有 Langfuse 配置可保留。基础地址会自动补齐 `/v1/traces`，也可传入已有此后缀的完整地址。仅官方区域 HTTPS 地址和本机回环地址的 `/api/public/otel` 路径会使用 Langfuse 请求头。离线宿主默认关闭追踪导出。

## 文档导航

- [产品方向与领域术语](docs/product-direction.md)和[业务验收场景](docs/product-behavior.md)描述用户怎样使用、哪些结果可以验收。
- [交付路线图](docs/roadmap.md)维护阶段顺序、里程碑范围与验收规格。
- [协作约定](AGENTS.md)说明日常检查方式，准备提 PR 或明确验收时使用[交付清单](docs/delivery-checklist.md)。
- [架构与模块地图](ARCHITECTURE.md)记录现状及决策索引。旧版已归档到 Git 标签 `v0.1.0`。
