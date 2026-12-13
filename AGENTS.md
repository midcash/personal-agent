# 协作与开发约定

## 常用命令与文档导航

- `npm run check` 运行文档检查、TypeScript 类型检查、ESLint、dependency-cruiser 和 Vitest。可单独运行 `npm run typecheck`、`npm run lint`、`npm run lint:deps`、`npm run test -- <文件>`。有界真实模型检查 `npm run check:real` 按下方授权执行。
- 文档索引：[ARCHITECTURE.md](ARCHITECTURE.md)（模块地图与分层边界）、[README.md](README.md)（启动与能力边界）、[CONTEXT.md](CONTEXT.md)（领域术语）、[docs/product-behavior.md](docs/product-behavior.md)（已确认验收目标）、[.agents/skills/verify/SKILL.md](.agents/skills/verify/SKILL.md)。

## 项目事实与决策边界

- 开始工作先读 `README.md`、`CONTEXT.md`、`docs/product-behavior.md` 与 `ARCHITECTURE.md`。
- `CONTEXT.md` 定义领域术语与语义；`docs/product-behavior.md` 定义已确认的业务验收目标；源码与测试描述当前实现事实。
- 不要把历史方案、已关闭 Issue、已归档 PR 或现有测试中的旧约束自动视为当前需求。技术架构决定必须由明确批准的当前任务确定。
- 不重复维护同一事实的多份文档。若业务要求与实现不一致，保留业务要求，报告实现缺口，不要悄悄改写业务语义。

## 开发流程与 DoD

- 修改前先检查 `git status --short --branch`，确认当前分支和工作区状态。工作区有未提交或未跟踪内容时，先报告，不得擅自覆盖或清理。
- 每个增量从最新 `origin/main` 创建独立分支；不要直接提交到 `main`。
- 先做满足验收的最小必要改动，不提前增加尚无验收需求的机制；用户决定阶段推进与合并。
- 每个增量都要有可观察的端到端验收场景；非平凡 Bug 先用失败测试复现，再实现修复并验证通过。
- 完成变更后确认 `npm run check` 通过。新增或移动 `src/` 模块时更新 `ARCHITECTURE.md`。跨层移动模块或调整分层边界时，同步更新 `ARCHITECTURE.md` 和 `.dependency-cruiser.mjs`。
- 不要自行创建或修改 GitHub Issue、PR、标签和评论；只有用户明确要求时才操作。提交代码前先提供变更摘要和实际检查结果。

## 验证

- 实现和验证类改动使用仓库 [verify 技能](.agents/skills/verify/SKILL.md)，规则变更遵守 [验证规则要求](.agents/skills/verify/SKILL.md#验证规则变更)。改动前写清可观察验收结果，改后按 diff 跑针对性检查及 `npm run check`。
- 默认检查使用离线合成模型、临时 SQLite 和本地测试服务，无密钥、零费用。真实模型与浏览器验收分别记录。
- 非平凡逻辑应有状态、证据断言及反例；测试替身只放在模型或供应商边界，不 mock 掉真实实现。
- 真实模型运行边界见 `README.md`「真实模型（主动选择，可能产生费用）」。触及提示词、模型接入、`.env` 加载、工具或对话路径时，用户已常驻授权在本地使用全新临时数据目录运行有界验证（`npm run check:real` 及受影响浏览器场景），交付须写明实际模型与调用次数。严禁触碰用户 `.durable-mvp/deepseek/`、`.chronomind/deepseek/` 或提交密钥和运行记录。大批量或高成本调用仍须事先确认。
- 不得编造工具返回、网页来源或模型调用结果；缺失信息先核实或追问。
- 日期、当前时刻与相对日期算术归服务端确定性代码，不交模型推算；模型只映射受限参数，歧义先追问用户。

## Agent 验收与交付

- 源码导航见 `ARCHITECTURE.md`，按 [verify 技能](.agents/skills/verify/SKILL.md) 选择可复跑场景。优先维护现有入口，不另建规则副本。
- 当前宿主通过实际 CLI、Harness 会话和持久化状态验收。涉及可运行页面或浏览器用户路径时，启动应用并用 Ego Lite 操作实际页面，结合请求记录、日志或程序断言核对业务事实，不以简化 DOM 替身代替。
- 本次范围内必要检查和场景全部通过且无已知未解决问题后，才可报告“Agent 验收通过”并附依据交用户验收；未验证项如实标明。
- 交付及获准创建的 PR 写清问题、用户可见变化、关联业务场景、实际命令与结果、浏览器输入和观察、必要截图/日志引用及未验证范围。
- 本地检查、CI、Agent 验收、用户验收与合并是不同事实；须核对 CI 触发条件、对应提交与实际步骤，`skipped`、部署成功或 Agent 自述不替代测试证据。

## 安全与本地数据

- 不提交密钥、`.env`、凭证、个人数据或本机运行记录；保留用户密钥、SQLite 数据库与历史数据，未经授权不迁移、覆盖或删除。
- `experiments/` 禁止读取；`artifacts/`、`.tmp/` 仅在明确指定的诊断或验收范围内访问。
- `.git/` 只通过 Git 命令查询；`.venv/`、`node_modules/`、`**/node_modules/`、`build/`、`dist/` 禁止通读，安装、测试或核对锁定接口的精确访问除外。
- 不执行强制重置、历史改写或强推；本地分支与远端分叉时先调查报告，未经确认不丢弃任何提交。
