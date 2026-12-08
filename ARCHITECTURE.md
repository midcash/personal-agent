# 架构与模块地图

本项目服务端与前端核心基于 Node 22 / TypeScript（Pi Durable 1.4.0），另配有独立的 Electron 桌面壳（`desktop/`），分为服务端四层拓扑与两个独立表现层。依赖与静态边界由 `.dependency-cruiser.mjs`（`npm run lint:deps`）与 `eslint.config.mjs`（`npm run lint`）校验。

## 服务端四层拓扑（`durable_mvp/*.ts`）

仅允许自上而下依赖（`L3 → L2 → L1 → L0`），严禁跨层反向导入、循环依赖或导入前端 `durable_mvp/web/`；新增 `durable_mvp/*.ts` 模块时须同步更新本文件与 `.dependency-cruiser.mjs` 中的分层定义。

- **L0 基础与协议层**（不依赖 L1–L3）：
  - `durable_mvp/calendar-time.ts`：固定 UTC+8（`Etc/GMT-8`）时钟、时区校验与相对日期解析。
  - `durable_mvp/env.ts`：白名单 `.env` 字面量读取（仅真实模式加载，禁止 shell 展开）。
  - `durable_mvp/documents.ts`：Pi Durable 会话元信息、模型切换审计与后台计时文档定义。
- **L1 存储与模型层**（不依赖 L2–L3）：
  - `durable_mvp/personal-store.ts`：业务 `personal.sqlite` 唯一读写入口（日程、笔记、确认态、幂等键与窗口裁剪）。
  - `durable_mvp/models.ts`：离线合成模型（`faux`）与真实 DeepSeek（`pi-ai`）模型装配与白名单校验。
- **L2 工具层**（不依赖 L3）：
  - `durable_mvp/calendar.ts`：五个日历工具校验、重叠检测与确认授权流程。
  - `durable_mvp/web-tools.ts`：`web_search`（多引擎公开搜索）与带 SSRF 防护的 `web_fetch`。
  - `durable_mvp/ego-tool.ts`：受限白名单 `ego_browser` 降级工具（`replay: 'unsafe'` 串行执行）。
- **L3 编排与宿主层**：
  - `durable_mvp/agent.ts`：系统提示词、工具装配、笔记读取与后台 `Timer` 任务定义。
  - `durable_mvp/http.ts`：本地静态资源分发、CSP/缓存头、请求校验与 HTTP JSON API。
  - `durable_mvp/server.ts`：Pi Durable 宿主启动、单进程 SQLite 排他锁（`host.lock.sqlite`）与优雅停机生命周期。

## 独立表现层与隔离边界

- **Web 前端（`durable_mvp/web/`）**：
  - 纯浏览器原生 ES 模块，经 `durable_mvp/tsconfig.web.json` 构建至 `durable_mvp/dist/web/`，配合 `durable_mvp/index.html`、`pet.html`、`style.css`、`pet.css` 运行（主面板入口 `app.ts`，桌宠气泡入口 `pet.ts`）。
  - 边界：本地模块仅允许在 `durable_mvp/web/` 内部互相导入，严禁导入 `node:*` 或任何 `durable_mvp/` 服务端模块；第三方依赖仅限本地静态资源及纯类型声明，严禁引用外部 `http(s)://` 资源。
- **桌面壳（`desktop/`）**：
  - 独立 Electron 应用（`desktop/main.mjs`、`desktop/preload.cjs`），依赖隔离在 `desktop/package.json` 内。
  - 边界：仅通过子进程或本地 `http://127.0.0.1:<port>` 与服务端交互，退出时清理子进程释放数据目录锁。

## 关键静态约束

- **SQLite 入口收敛**：`node:sqlite` 仅允许在 `durable_mvp/personal-store.ts`（业务库）与 `durable_mvp/server.ts`（进程锁库）中导入使用。
- **前后端与依赖隔离**：禁止循环依赖、向上跨层导入、服务端导入前端、前端导入服务端/Node 内置模块，以及前端 TS 出现外部 `http(s)://` URL。
