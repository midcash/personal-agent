# 系统架构与边界

本文档定义 Personal Agent（Pi Durable MVP）的模块边界、单向依赖拓扑、核心不变量与不可违背的黄金原则。运行与启动方式见 [README.md](README.md)，业务目标见 [docs/product-behavior.md](docs/product-behavior.md)，数据库结构见 [docs/generated/db-schema.md](docs/generated/db-schema.md)。

## 领域边界

- **核心聚焦**：单机、单用户、单进程、多会话共享同一个人业务库的个人日程管理（S01–S05）、持久化笔记、后台计时（`Timer`）及三级递进公开网页信息查询。
- **存储隔离**：
  - Pi Durable 运行时会话消息、文档条目与任务调度状态保存在各自数据目录的 `session.sqlite`。
  - 日程事件、待确认态、个人笔记与请求去重保存在独立开放 schema 的 `personal.sqlite`，跨会话共享且不绑死在单个会话文档中。
- **单宿主互斥**：同一 `--data` 目录通过 `host.lock.sqlite` 的独占事务锁保证同时仅有一个 Node 宿主进程运行，进程退出或强杀后由操作系统回收锁，禁止多进程并发写入同一目录。
- **重放语义**：普通工具（如日历读写、`save_note`、`read_note`）通过 `personal.sqlite` 幂等键防止重复写入；`ego_browser` 标记为 `replay: 'unsafe'` 且串行执行；停机期间后台计时不触发，重启后补做已到期任务。
- **不包含**：多用户隔离、生产级预算计费、自动数据备份/迁移与通用 MCP 执行；原差旅子能力与 Python 启动壳已按 [ADR 003](docs/adr/003-retire-travel-and-unify-node.md) 正式退役。

## 分层架构与单向依赖

`durable_mvp/` 服务端模块划分为四个严格单向的层次：上层仅可依赖同层或更低层模块，禁止反向引用、循环依赖或新增未登记文件。依赖方向与 `durable_mvp/web/` 隔离由 `.dependency-cruiser.mjs`（`dependency-cruiser`）自动校验，未登记模块成员由 `scripts/harness-check.ts` 校验。

```text
L3 编排与宿主层: agent.ts, http.ts, server.ts
        ↓
L2 工具层:       calendar.ts, web-tools.ts, ego-tool.ts
        ↓
L1 存储与模型层: personal-store.ts, models.ts
        ↓
L0 基础层:       calendar-time.ts, env.ts, documents.ts
```

### 各层职责边界

- **L0 基础层**：
  - `durable_mvp/calendar-time.ts`：固定 UTC+8（`Etc/GMT-8`）时钟、严格日期时间校验、半开区间校验与相对日期解析。
  - `durable_mvp/env.ts`：CLI 启动参数解析（`--mode`、`--data`、`--port`）与白名单 `.env` 字面量加载（禁止 shell 展开）。
  - `durable_mvp/documents.ts`：Pi Durable 会话元信息、模型切换审计（`ModelChanged`）与后台计时文档定义。
- **L1 存储与模型层**：
  - `durable_mvp/personal-store.ts`：唯一业务 SQLite 访问入口，维护 `personal.sqlite` 开放表结构、事务去重与滑动窗口裁剪。
  - `durable_mvp/models.ts`：离线合成模型（`faux`）与真实 DeepSeek 提供商（`pi-ai`）装配与白名单校验。
- **L2 工具层**：
  - `durable_mvp/calendar.ts`：五个日历工具边界校验、重叠检测与用户确认授权流程。
  - `durable_mvp/web-tools.ts`：`web_search`（多引擎公开搜索）与带 SSRF 纵深防御及 Markdown 提取的 `web_fetch`。
  - `durable_mvp/ego-tool.ts`：面向本机 Ego Lite 的受限白名单 `ego_browser` 降级工具（`replay: 'unsafe'` 串行执行）。
- **L3 编排与宿主层**：
  - `durable_mvp/agent.ts`：系统提示词、工具装配、长笔记按码点分页读取及后台 `Timer` 任务定义。
  - `durable_mvp/http.ts`：本地静态资产分发、严格 CSP/缓存头、请求校验与 HTTP JSON API。
  - `durable_mvp/server.ts`：Pi Durable 宿主启动、单进程排他锁、会话同步与优雅停机生命周期。

### 独立表现层

- **Web 前端（`durable_mvp/web/`）**：
  - 纯浏览器原生 ES 模块，经 `durable_mvp/tsconfig.web.json` 编译为标准 JS 输出至 `durable_mvp/dist/web/`（由 `npm run build` 生成，`.gitignore` 忽略），配合 `durable_mvp/index.html`、`durable_mvp/pet.html`、`durable_mvp/style.css` 与 `durable_mvp/pet.css` 运行。
  - 主面板入口为 `durable_mvp/web/app.ts`，桌宠气泡入口为 `durable_mvp/web/pet.ts`；严禁导入 `node:*` 内置模块，严禁导入任何 `durable_mvp/` 服务端 TypeScript 文件，仅允许在 `durable_mvp/web/` 内部互相导入。
- **桌面壳（`desktop/`）**：
  - 独立 Electron 应用（`desktop/main.mjs` 与 `desktop/preload.cjs`），依赖隔离在 `desktop/package.json` 内。
  - 负责拉起本地 `durable_mvp/server.ts` 子进程或附着已校验的 `http://127.0.0.1:<port>`，退出时必须清理子进程释放数据目录锁。

## 黄金原则

1. **确定性服务端时间**：
   - 全系统统一固定 UTC+8（IANA `Etc/GMT-8`）。
   - 当前时刻与相对日期算术集中在 `durable_mvp/calendar-time.ts`，禁止交由模型推算；页面与模型提示均不受宿主或浏览器本地时区影响。
2. **事务性 SQLite 与幂等键**：
   - `new DatabaseSync` 仅允许出现在 `durable_mvp/personal-store.ts`（业务库）与 `durable_mvp/server.ts`（`host.lock.sqlite` 排他锁）。
   - 日程写入、HTTP 请求去重（`conversation_id, request_id`）、工具幂等键（`conversationId:taskId:callId`）与待确认态 `calendar_pending` 在 `personal.sqlite` 同一事务内提交并按窗口裁剪。
3. **离线隔离零网络 / 零 `.env`**：
   - `--mode offline` 绝不读取 `.env`，并拒绝任何外部模型请求、外网搜索抓取或 `ego_browser` 子进程拉起。
   - 同一 `--data` 目录禁止混用 `offline` 与 `deepseek` 模式。
4. **SSRF 纵深防御与最小执行边界**：
   - `web_fetch` 拦截非 `http`/`https` 协议、凭据 URL 与内网/保留 IP，每跳手动重定向前校验全部 DNS 记录并通过自定义 `lookup` 固定建连 IP 防 DNS rebinding。
   - `ego_browser` 使用 `spawn(..., { shell: false })` 与动作白名单，执行前置 DNS 预检、CDP 子资源阻断及落地 URL 复核，遇到登录或验证码必须调用 `hand_off` 交由用户处理。
5. **前端零外链 CDN**：
   - `durable_mvp/*.html`、`durable_mvp/*.css` 与 `durable_mvp/web/` 严禁出现 `http://` 或 `https://` 外部资源引用。
   - FullCalendar 与 Luxon 等前端依赖全部从本地 `node_modules` 提供，并受严格 `'self'` CSP 与 `Cache-Control: no-store` 约束。

## 工程治理与自动检查索引

- **自动生成文档**：[docs/generated/db-schema.md](docs/generated/db-schema.md)（由 `scripts/generate-schema-doc.ts` 基于 Node 22 内置 `node:sqlite` 提取 `durable_mvp/personal-store.ts` schema 生成，运行 `npm run docs:generate` 更新）。
- **静态门禁**：`.dependency-cruiser.mjs`（`dependency-cruiser` 校验四层拓扑与前端边界）、`eslint.config.mjs`（`eslint` 限制 `DatabaseSync` 与前端 TS 外链）、`scripts/harness-check.ts`（`yaml` + `remark-parse` 校验文档/frontmatter/HTML-CSS 外链与模块登记）。
- **路径级规则与门禁**：`.agents/rules/`（覆盖后端运行时、Web 前端、桌面壳、验证与 Harness 规范）、`.agents/skills/`（`verify` 与 `compound`）、`.agents/hooks.json`（安全守卫与停止前快检）。
- **PR 复核基准**：[REVIEW.md](REVIEW.md) 定义结合仓库历史提炼的审查清单与主干锁定基线。
