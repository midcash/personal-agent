# ChronoMind Harness 领域术语

- **学习任务（Study Task）** 绑定到单个待学知识点，主流程为 `DRAFT_PROPOSED → TOCTOU_REVERIFY → SCHEDULED → WAITING_CHECKIN / SNOOZED / PAUSED → ACTIVE_STUDY → FEYNMAN_ROUND1 → FEYNMAN_PROBE → FEYNMAN_SETTLE → COMMITTING → COMPLETED`。已排期任务在休眠期间错过唤醒时，聚合补偿分支使用 `MERGED_RECOVERY` 状态。
- **硬偏好（Hard Preferences）**：经 `zod` 强校验的结构化刚性时间边界（黄金时段、轻时段、勿扰窗、每日学习上限、单块时长范围、缓冲间隔），排期前由纯代码预计算空闲槽，并由 Policy Guard 强制拦截违例。
- **软风格记忆（Soft Style Memory）**：仅注入 L0 上下文的非强制学习表达偏好，不参与硬排期约束。
- **行为反思提案（Behavioral Reflection Proposal）**：基于客观执行统计生成的偏好修改建议，必须经用户显式确认（HITL）后才反写偏好存储。
- **TOCTOU 二次冲突复核**：用户点击确认写日历后、实际落盘飞书子日历前，实时重查飞书主日历快照防止确认等待期间新增会议撞车。
- **费曼二元验收**：1 轮针对盲区的反例追问 + 4 维 Rubric 结构化判定，仅输出 `PASS`（两阶段幂等写回 Notion 已学库并置待学库 `Done`）或 `PARTIAL`（保留已懂草稿，仅拆薄弱点微补漏重排）。
