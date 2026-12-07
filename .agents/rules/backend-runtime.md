---
trigger: glob
globs: "**/durable_mvp/*.ts"
description: 后端运行时分层依赖、确定性 UTC+8 时间、SQLite 事务幂等、离线隔离与 SSRF 防御规范
---

# 后端运行时规范（durable_mvp）

修改 `durable_mvp/` 服务端 TypeScript 模块时，必须遵守以下边界与原则：

1. **严格单向四层架构**：仅允许上层依赖同层或更低层，禁止反向导入或新增未登记文件；增删模块须同步更新 [ARCHITECTURE.md](../../ARCHITECTURE.md)、`.dependency-cruiser.mjs` 及 `scripts/harness-check.ts`（模块层级登记）：
   - L0 基础层：`calendar-time.ts`、`env.ts`、`documents.ts`
   - L1 存储与模型层：`personal-store.ts`、`models.ts`
   - L2 工具层：`calendar.ts`、`web-tools.ts`、`ego-tool.ts`
   - L3 编排与宿主层：`agent.ts`、`http.ts`、`server.ts`
2. **受限 SQLite 接入**：`new DatabaseSync` 仅允许出现在 `durable_mvp/personal-store.ts`（业务表与滑动窗口去重）及 `durable_mvp/server.ts`（`host.lock.sqlite` 单宿主排他锁）。日程写入、请求去重与待确认状态必须在 `personal.sqlite` 同一事务提交。
3. **确定性 UTC+8 时钟与时间语义**：默认时区固定 `Etc/GMT-8`（+08:00），所有当前时间与相对日期算术集中在 `durable_mvp/calendar-time.ts`；缺失字段或歧义先追问，禁止默认补全时长或交由模型推算日期。
4. **重叠确认与幂等安全**：确认前重新核对当前冲突并校验目标 `original` 未变更/未删除；`create_calendar_event` 不得暴露或接受 `eventId`；长笔记分页须按 Unicode 码点切片。
5. **离线隔离与 SSRF 防护**：`--mode offline` 绝不读取 `.env`、不发起外网请求或拉起 `ego_browser`。`web_fetch` 校验每跳手动重定向 DNS 并固定建连 IP；`ego_browser` 仅用 `spawn(..., { shell: false })` 与动作白名单，遇登录或验证码必须调用 `hand_off`。
6. **Schema 同步**：修改 `durable_mvp/personal-store.ts` 中的 `SCHEMA_SQL` 或窗口常量后，立即运行 `npm run docs:generate` 同步 `docs/generated/db-schema.md`。
