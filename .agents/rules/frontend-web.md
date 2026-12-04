---
trigger: glob
globs: "**/durable_mvp/web/**, **/durable_mvp/*.html, **/durable_mvp/*.css"
description: Web 前端浏览器原生 ESM、零外部 CDN、固定 UTC+8 显示与状态同步规范
---

# Web 前端规范（durable_mvp/web）

修改 `durable_mvp/web/` 源码或 `durable_mvp/*.html`、`durable_mvp/*.css` 时，必须遵守以下约定：

1. **纯浏览器 ESM 边界**：`durable_mvp/web/` 仅允许在同目录内部使用 `./*.js` 相对导入，严禁导入 `node:*` 内置模块或 `durable_mvp/` 服务端 TypeScript 文件。
2. **构建同步**：修改前端 TypeScript 后必须通过 `durable_mvp/tsconfig.web.json` 类型检查并运行 `npm run build` 更新输出目录，确保与静态页引用一致。
3. **零外部 CDN 与严格 CSP**：HTML、CSS 与前端 TS 中严禁出现任何 `http://` 或 `https://` 外部资源链接。FullCalendar、Luxon 等依赖全部由本地 `node_modules` 提供并受 `'self'` CSP 与 `Cache-Control: no-store` 约束。
4. **固定 UTC+8 与中文界面**：日历显示、时间格式化与详情展示统一按 `Etc/GMT-8`（+08:00）渲染并使用中文语言包，不得随浏览器本地时区漂移。
5. **待确认交互与草稿保护**：
   - 待确认卡片须明确区分新建与修改语义，确认或取消按钮在忙碌或断线期间禁用。
   - 操作确认或切换会话时保留输入框未发送草稿；轮询失败提示须在后续请求恢复后自动清除。
6. **响应式与状态同步**：
   - 保证窄屏与桌面端无非预期横向溢出，容器缩放后正确触发日历尺寸更新。
   - 正确处理 `/state` 中的 `model-changed` 系统提示，并同步主面板（`/`）与桌宠气泡页（`/pet`）状态。
7. **浏览器端到端验收**：涉及用户路径变更时，启动离线服务并用 Ego Lite 操作实际页面核对 DOM 与 `/state` 断言。
