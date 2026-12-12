# ChronoMind Harness 验收基线

本文档记录 ChronoMind Harness 的阶段验收目标（与 7 个 PR 切分一一对应）：

- **PR 1（当前分支）**：清场旧桌宠、`ego_browser` 与本地假库日历；确立 `src/core → src/adapters → src/control-plane → src/runtime` 四层单向架构；接入 `zod`、`bottleneck`、`cockatiel`、标准 OTel GenAI 埋点（默认 Langfuse Cloud 免费版 / 可切本地 Phoenix）、DeepSeek 快/强双模型、双路检索（Tavily 优先 + 免费多引擎 SSRF 抓取降级）及飞书/Notion 外部端口契约与 Mock Adapters；`npm run check` 全门禁通过。
- **PR 2**：三层偏好（硬偏好 + 软风格 + HITL 行为反思提案）、DAG 环/粒度校验、纯代码空闲槽预计算 + Constraint Policy Guard 自修复 + 写前 TOCTOU 二次冲突复核。
- **PR 3**：弹性 Durable 状态机、乐观锁防重放、休眠聚合补偿、飞书单聊双通道焦点路由（防串台）与 `event_id` 去重网关。
- **PR 4**：L0/L1 DAG 切片/L2 动态 Compaction 三层 Context Engineering、阶段化 `SKILL.md` 与只读阶段 Scoped MCP 工具隔离、Gap-Aware 溯源检索与 Notion 429 降级补偿。
- **PR 5**：费曼二元验收（`PASS` / `PARTIAL`）、Notion 两阶段幂等落盘、Harness 硬熔断与 30 次 `SIGKILL` 故障注入验证。
- **PR 6**：3 视图专属 Local Web Console（只读 DAG 与偏好审批、Durable Checkpoint Time-Travel Fork + Trace 外链、一键 Fault Injection）。
- **PR 7**：60/40 Dev/Held-out 切分的 Vitest + Promptfoo 分层 Eval、3 组消融实验（含强 Prefix Cache 规模梯度拐点）与 Bad Case 归因报告。
