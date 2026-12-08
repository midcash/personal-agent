# Personal Agent（Pi Durable MVP）

本轮核心是独立的 Pi Durable MVP：在本机浏览器验证对话、工具调用、持久化笔记、取消、后台计时与服务重启后的继续执行。默认使用明确标注的离线合成模型，不连接 MCP。真实 DeepSeek 由 **pi-ai provider** 接入，再交给 Pi Durable，Pi Durable 是唯一维护的 Agent 运行路径。

产品朝 Personal Agent 方向演进，当前聚焦个人日程读取、新增、修改、删除、改期及 FullCalendar 视图；已确认目标见 `docs/product-behavior.md` 的 S01–S05。差旅子能力与 Python 启动壳已按 [ADR 003](docs/adr/003-retire-travel-and-unify-node.md) 正式退役。

这是能力 MVP，不代表完整产品或真实模型端到端验收通过。[CONTEXT.md](CONTEXT.md) 定义业务术语，[docs/product-behavior.md](docs/product-behavior.md) 定义已确认的日程验收目标。

## 安装与启动

需要 Node 22.19+ 和 npm。仅支持从完整仓库源码运行。

```powershell
npm.cmd ci --ignore-scripts --no-audit --no-fund
npm.cmd run build
npm.cmd start
```

打开 [能力实验室](http://127.0.0.1:8765)。输入普通消息观察离线回显；`/note 一条笔记` 保存笔记，`/slow 一段内容` 执行十秒工具，`/fail` 演示工具失败。页面可创建十秒后台计时。刷新不会提交新消息；关闭服务后用相同命令重启，会话、笔记和后台任务继续保留。停止服务请在运行命令的终端按 Ctrl+C；若启动时报错 `Store is already in use`，说明仍有其他存活的 `node` 进程占用该数据目录，结束对应进程后即可重启。

默认数据位于新的 `.durable-mvp/offline/`，不读取或迁移旧数据库。可直接运行服务端指定独立的新目录和端口：

```powershell
node durable_mvp/server.ts --data C:/path/to/new-mvp-store --port 8765
```

### 日历视图与工具

项目统一采用固定 UTC+8（IANA `Etc/GMT-8`，+08:00，不随夏令时变化）：页面显示时区、日历工具默认时区、模型提示与离线示例一致。页面使用本地安装的 FullCalendar 6.1.20（MIT），支持月、周、日视图；显式加载中文语言包。点击事件查看完整起止时间。五个原生工具为 `get_current_time`、`list_calendar_events`、`create_calendar_event`、`update_calendar_event` 和 `delete_calendar_event`，与页面 HTTP 查询共用独立开放 schema 的业务数据库 `personal.sqlite`（跨会话共享日程与笔记，不绑死在单个 Pi Durable 会话文档中）。

离线模式示例（仅合成模型指令，不代表自然语言理解）：

```text
/calendar {"title":"项目评审","start":"2026-11-06T15:00:00+08:00","end":"2026-11-06T16:00:00+08:00","timeZone":"Etc/GMT-8"}
/events {"start":"2026-11-06T00:00:00+08:00","end":"2026-11-07T00:00:00+08:00"}
```

真实模式使用自然语言。缺少标题、日期或开始/结束时间时先追问；未另行指定时区时采用已确认的 UTC+8，不默认补时长。工具校验时间与 IANA 时区一致，按半开区间判断重叠；重叠时保存候选并展示确认按钮并列出冲突，用户点击后通过会话提交 `确认重叠 <标识>`，服务端记录授权，工具重新核对当前冲突；出现未展示的新冲突时更新清单并要求再次确认，否则才创建。支持通过会话按查询所得 ID 修改和删除日程；修改保留未指定字段，改期保留原 ID，重叠时确认后才替换原安排。匹配不唯一时先追问。暂不支持全天、重复日程或提醒。

离线可用 `/update {"eventId":"查询返回的 ID","title":"航班"}` 和 `/delete {"eventId":"查询返回的 ID"}` 验证工具；自然语言及多工具自主组合需使用真实模型，离线命令不代表语言理解验收。

相同 HTTP 请求 ID 沿用提交去重；日程、`calendar_operations` 工具幂等键（`conversationId:taskId:callId`）与待确认状态 `calendar_pending` 在 `personal.sqlite` 同一事务提交，恢复重放返回原结果。确认候选保存原日程 ID 和最终结果，重复确认也不会新增事件。新请求表达相同内容不会自动视为重复，而会走重叠确认。取消了原有的 200 条日程与 200 次请求硬上限，改用索引表与滑动窗口清理旧幂等记录（默认保留最近 2000 条请求去重、1000 条工具操作缓存、500 条已结束确认记录）。

### 网页搜索、抓取与 Ego Lite 浏览器降级

除个人日程外，Agent 注册了三个公开网页与浏览器工具（遵循 `web_search` → `web_fetch` → `ego_browser` 三级递进策略，均在离线模式下禁用外网与子进程拉起）：

- **`web_search`**（[网页工具](durable_mvp/web-tools.ts)）：纯 Node 22/TS 多引擎免费搜索适配器（参考 `open-webSearch` 多引擎设计，无需 Docker、Python、原生二进制或商业 API Key），支持白名单引擎 `auto`（默认按语言在 Bing / DuckDuckGo / Baidu 之间自动降级）、`bing`、`duckduckgo`、`baidu`、`hackernews`，限制查询长度、返回条数（1–10）与请求超时。
- **`web_fetch`**（[网页工具](durable_mvp/web-tools.ts)）：使用 Node 22 内置 `http`/`https` 固定 IP 传输层 + `defuddle`（MIT）+ `linkedom`（ISC）抓取公开 `http`/`https` 页面并转换为干净 Markdown，支持按 `offset` / `maxChars` 分页读取。内置 SSRF 防护：拦截非 `http`/`https` 协议、凭据 URL、`localhost`/内网域名、环回/私网/链路本地/云元数据 IPv4 与 IPv6；在首次请求与每次手动重定向前解析并校验全部 DNS 记录，并在建连时通过自定义 `lookup` 直接固定已校验 IP（同时保留原始 `Host` 头与 HTTPS SNI），避免校验与建连之间的 DNS-rebinding TOCTOU；同时限制整请求超时与响应体字节上限。遇到 HTTP 401/403/429、Cloudflare/反爬质询或空白/纯 JS SPA 页面时，返回结构化 `fallback_suggested` 提示建议改用 `ego_browser`。
- **`ego_browser`**（[Ego 浏览器工具](durable_mvp/ego-tool.ts)）：面向本机 Ego Lite（`ego-browser`）的受限动作白名单降级工具（`open`/`snapshot`/`read_text`/`click`/`fill`/`press`/`scroll`/`tabs`/`hand_off`/`close`），仅在 `web_fetch` 受阻、需要登录态或必须页面交互时调用。项目不启用 `pi-durable` 内置任意 PowerShell/Bash 执行工具；`ego_browser` 使用 `spawn(..., { shell: false })` 与结构化 JSON 参数输入（无命令行拼接），标记为 `replay: 'unsafe'` 且串行执行；遇到登录、验证码/人机验证或二次验证时调用 `hand_off` 交由用户在浏览器中完成。其 SSRF 防护包括：`open` 前在 Node 侧做 DNS 预检（默认拒绝私网/环回/保留地址，且即便开启 `allowPrivateUrls` 也始终拒绝云元数据地址）、在浏览器侧通过 CDP `Network.setBlockedURLs` 拦截受限子资源请求，以及在导航/点击/弹窗后校验落地 URL 与 DNS，命中受限目标时立即将标签页撤离至 `about:blank` 并拒绝读取任何页面内容。已知边界：当前本机 Ego Lite（`ego-browser` 0.6.x）未暴露 Playwright `page.route()` 且串行化单页 CDP 调用，而 Chromium 的 `Network.setBlockedURLs` 仅作用于子资源而非顶层文档导航，因此公开 URL 的顶层 HTTP 30x 内网重定向或 Node 预检与 Chromium 自有解析之间的 DNS rebinding 仍可能在页面撤离前发出该次顶层请求，但正文提取会被阻断。

离线模式额外提供 `/search <关键词或 JSON>`、`/fetch <URL 或 JSON>` 与 `/ego <JSON>` 指令用于验证参数校验与离线拦截（离线模式下会直接拒绝外网与浏览器拉起）。

### 真实模型（主动选择，可能产生费用）

在本地 `.env` 或环境变量配置 `DEEPSEEK_API_KEY`、`DEEPSEEK_MODEL` 和可选的 `DEEPSEEK_BASE_URL`：

```powershell
node durable_mvp/server.ts --mode deepseek
```

仅真实模式由 [环境加载器](durable_mvp/env.ts) 加载 `.env`；离线模式不加载。真实模式用自然语言要求保存笔记、安排日程等。锁定版 pi-ai 默认模型为 `deepseek-flash`，还支持其目录中的 `deepseek-v4-pro`。旧配置若为 `deepseek-v4-flash`，需由用户更新；启动错误会列出支持的模型，不自动猜别名或价格。自定义地址仍由 pi-ai 传输和认证。真实模式使用单独的新目录 `.durable-mvp/deepseek/`，并允许在同一目录内切换受支持的真实模型（通过更新 `DEEPSEEK_MODEL` 重启或页面即时切换），切换记录会显式写入对应会话记录；仍禁止在同一数据目录混用 `offline` 与 `deepseek` 模式。

重启会自动恢复未完成任务，模型请求可能重新发出并产生费用。页面调用数只统计本进程，不是跨重启账单。本机若需复跑有界真实模型验证（仅在新建临时 `--data` 目录运行，不触碰 `.durable-mvp/deepseek/`），可执行：

```powershell
npm.cmd run check:real
```

详细浏览器验收流程见 [真实模型浏览器验收](verification/durable-mvp/README.md#真实模型浏览器验收)。

## 源码与能力边界

- [宿主入口](durable_mvp/server.ts) 组装 Pi Durable、SQLite 和服务生命周期，[HTTP](durable_mvp/http.ts) 提供静态资源和应用接口，[环境加载](durable_mvp/env.ts) 负责白名单 `.env` 读取。
- [Agent](durable_mvp/agent.ts) 定义提示、工具和后台任务，[模型](durable_mvp/models.ts) 选择真实或离线模型，[业务存储](durable_mvp/personal-store.ts) 维护独立开放 schema 的 `personal.sqlite`（日程、确认态、笔记与请求去重），[文档](durable_mvp/documents.ts) 定义运行时会话元信息与后台计时文档。
- [日历](durable_mvp/calendar.ts) 实现查询、变更、重叠确认和事务去重，[时间](durable_mvp/calendar-time.ts) 负责时区、时钟和相对日期解析，[网页工具](durable_mvp/web-tools.ts) 实现 `web_search` 与带 SSRF 防护和 Defuddle Markdown 提取的 `web_fetch`，[Ego 浏览器工具](durable_mvp/ego-tool.ts) 实现受限白名单 `ego_browser` 降级调用。
- [页面](durable_mvp/index.html)、[交互](durable_mvp/web/app.ts)、[样式](durable_mvp/style.css) 源码位于同一目录。Node 22 直接运行服务端 TypeScript，浏览器使用 npm 构建出的原生 ES 模块。修改浏览器代码后重新运行 `npm.cmd run build`。
- [检查脚本](scripts/check.ts) 运行文档引用校验、TypeScript 类型检查/构建与全部 `node --test` 用例；[真实模型检查](verification/durable-mvp/real-model.check.ts) 提供按需触发的有界 DeepSeek S01/S04/S05 验收入口。
- [本轮验收](verification/durable-mvp/README.md)：运行方式、断言和浏览器观察。
- [底层 Durable 探针](verification/durable-step0/README.md)：原子性、存储失败和已提交状态等历史隔离验证（需 Python 3.11+ 按其 README 单独运行）。

模块划分参考 [OpenAI Agents SDK for TypeScript](https://github.com/openai/openai-agents-js/blob/main/CONTRIBUTING.md) 的运行时与模型适配边界，以及 [Mastra](https://github.com/mastra-ai/mastra/tree/main/packages/core/src) 的 Agent、工具与持久化职责划分。运行时仍由 Pi Durable 提供。

Pi Durable、pi-ai 和 chord 精确锁定 1.4.0；Durable 是实验性 API。只支持单机、单用户、单进程，支持新建与切换多个独立会话，所有会话共享同一本机 `personal.sqlite` 个人日程与笔记库；同一数据目录拒绝第二个宿主：宿主用独立 SQLite 锁库的独占事务声明占用，进程退出或被杀后由系统释放，不依赖 pid 文件，也不需要手工清理。并发未到期后台计时上限为 20 个（已到期记录自动滚动裁剪，不再永久顶满）。应用在 `personal.sqlite` 中按 `(conversation_id, request_id)` 滑动窗口做请求去重，拒绝同 ID 不同正文；浏览器对未确认提交保留原 ID，可以显式重试。

`save_note` 与日历工具在 `personal.sqlite` 中使用工具调用幂等键（`conversationId:taskId:callId`）防止恢复重放时重复写入；笔记正文不再受 4000 字硬上限限制，注入提示词时自动截断预览至 4000 字。`slow_echo` 声明可安全重放，强杀后可能重新执行。取消本轮中止当前会话的普通工具，保留后台计时。停机期间计时任务不会执行，重启后补做已到期任务。安全重放不等于任意外部副作用恰好一次；未来 MCP 工具需要逐个决定重放策略。

不包含多用户、生产级运行预算、备份、数据库迁移或 MCP。

## 像素小猫桌宠（Desktop Pet）

除浏览器访问外，仓库提供基于 Electron 的透明置顶像素小猫桌宠壳（依赖独立安装在 `desktop/`，不影响根目录 `npm ci --ignore-scripts` 与 `npm run check`）。桌宠会自动拉起本地 `durable_mvp/server.ts`，并在退出时清理后端进程释放数据目录锁；详细参数见 [桌面壳说明](desktop/README.md)。

首次安装桌面壳依赖（需要 Node 22.19+ 与 npm）：

```powershell
npm.cmd run pet:install
```

启动离线合成模式桌宠，或主动选择真实 DeepSeek 模型桌宠（真实模式按上节说明读取 `.env` 并可能产生费用）：

```powershell
npm.cmd run pet
npm.cmd run pet:deepseek
```

## 默认离线检查

安装根目录依赖后，运行默认离线检查：

```powershell
npm.cmd run check
```

检查不加载 `.env`，不产生模型费用；其中属性测试默认使用固定种子（配置见 [pbt-config.ts](tests/pbt-config.ts)，可设 `PBT_SEED=random`、`PBT_RUNS=<n>` 进行本地高强度探索）。主 CI 在 PR 和 main 推送时运行，历史底层探针仅在触及 `verification/durable-step0`、`.github/workflows/durable-probe.yml` 或手动触发时运行；远端结果另行核实。

## 历史决策记录

- [ADR 001](docs/adr/001-retire-coding-agent.md)：退役 `pi-coding-agent`，确立 Pi Durable 为唯一维护路径。
- [ADR 002](docs/adr/002-pivot-to-schedule-assistant.md)：转向个人日程助手。
- [ADR 003](docs/adr/003-retire-travel-and-unify-node.md)：正式放下差旅并统一至纯 Node/TypeScript（清理前差旅源码可在 Git 历史查阅）。

不提交密钥、`.env` 或本机记录；历史数据库、experiments 和个人数据不迁移、覆盖或删除。
