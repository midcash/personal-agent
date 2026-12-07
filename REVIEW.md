# 代码审查基准（REVIEW.md）

## 主干锁定基线原则

所有 PR 与代码复核必须以 **`origin/main` 分支上的 `REVIEW.md`（及对应校验脚本）** 为裁决基线。严禁在同一个 PR 中先放宽 `REVIEW.md`、Linter、Hook 或 CI 规则，再以放宽后的标准宣布自身通过。

每当变更触及以下任意**裁决与门禁文件**时，必须执行强制人工复核，并对照 `origin/main` 逐行核对判定边界是否被削弱：

- `REVIEW.md`
- `.dependency-cruiser.mjs`
- `eslint.config.mjs`
- `scripts/check.ts`
- `scripts/harness-check.ts`
- `scripts/generate-schema-doc.ts`
- `scripts/hooks/`
- `.agents/rules/`
- `.agents/hooks.json`
- `.github/workflows/`

## 历史缺陷核查清单（提炼自 PR #58–#70）

1. **事务幂等性与待确认竞态（PR #58 / #59 / #68）**
   - 确认重叠前必须重新核对当前最新冲突并记录已展示清单；出现未展示的新冲突时撤回授权、更新清单并将完整 `needs_confirmation` 结果在同一事务内落库。
   - 修改/改期确认必须校验 `updateId` 与 `original` 快照一致性：若目标已被修改或删除，必须拒绝覆盖或复活。
   - 创建工具（`create_calendar_event`）schema 与执行边界不得接受 `eventId`，防止静默重复创建；长文本分页（如 `read_note`）必须按 Unicode 码点切片避免截断代理对，并随索引调整同步清理冗余 SQLite 索引。

2. **SSRF、DNS Rebinding 与 `ego_browser` 安全边界（PR #70）**
   - `web_fetch` 必须在首次请求及每次手动重定向前校验全部 DNS 解析记录（禁止直接跟随自动重定向），并通过自定义 `lookup` 将实际 TCP 连接固定到已校验 IP，消除 TOCTOU 窗口；拦截非 `http`/`https` 协议、内嵌凭据、环回/私网/链路本地/云元数据 IPv4 与 IPv6。
   - `ego_browser` 仅允许动作与参数字段白名单，必须使用 `spawn(..., { shell: false })` 与结构化 stdin JSON（严禁命令拼接）；`open` 前做 DNS 预检、拦截受限子资源并在导航/点击后复核落地 URL，命中受限地址立即撤离至 `about:blank` 并拒绝读取正文。
   - 遇到登录态、验证码或人机质询时必须调用 `hand_off` 交由用户完成，严禁任何绕过尝试。

3. **固定 UTC+8 时钟与时区一致性（PR #59 / #65）**
   - 默认时区统一为固定 UTC+8（`Etc/GMT-8`），模型系统提示词注入的当前时刻必须携带 `+08:00` 偏移（防止 16:00–24:00 UTC 跨日错位）。
   - 页面显示、FullCalendar 实例与工具解析不得随宿主或浏览器本地时区漂移；缺少标题、日期或精确起止时间时必须先追问，不得默认补全时长或静默修正无效日期。

4. **离线隔离（无 `.env` / 无外网）**
   - `--mode offline` 绝不调用 `loadEnv()`、不读取 `.env`、不发起外部模型请求，且对 `web_search`、`web_fetch`、`ego_browser` 一律在执行边界直接拒绝。
   - 同一 `--data` 目录禁止混用 `offline` 与 `deepseek` 模式；`host.lock.sqlite` 独占锁不得退化为手工清理 PID 文件。

5. **前端状态同步、缓存与零 CDN（PR #58 / #69）**
   - 静态 HTML/JS/CSS 与 `/state` 响应必须包含 `Cache-Control: no-store` 与 `'self'` CSP；前端源文件与样式禁止出现任何 `http://` 或 `https://` 外部 CDN 引用。
   - 待确认操作需区分新建与修改语义并保留输入框未发送草稿；桌面壳（`desktop/`）仅接受本地 `http://127.0.0.1:<port>` `--url`，退出时必须清理自启后端子进程。

6. **证据真实性与测试替身边界（PR #66 / #67）**
   - 测试替身只允许放在模型（`faux`）、外部网络或外部子进程边界，禁止 mock 掉真实的 HTTP、Pi Durable 与 SQLite 实现；非平凡逻辑必须同时覆盖正常、边界与拒绝路径（确认状态未变）。
   - 交付报告只陈述本次实测通过的命令、退出码、用例数与浏览器观察；离线检查、CI、真实模型检查与用户验收须严格分列，未运行项不得计为通过。
