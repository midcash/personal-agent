# ChronoMind

ChronoMind 是一个面向个人的本地日历规划 Agent，以本机 Web Console 为唯一入口。

## 快速开始

需要 Node.js 22.19+ 与 npm。首次检出后按锁文件安装依赖：

```powershell
npm.cmd ci --ignore-scripts --no-audit --no-fund
npm.cmd run dev:console
```

打开 [Console](http://127.0.0.1:8765/) 即可体验。也可用 `npm.cmd run build:console` 构建前端，再用 `npm.cmd run start:console -- --port 8766` 启动个人模式本地服务（仅监听回环地址）。两种模式均支持 `--data <目录>`，默认分别持久化在 `.chronomind/console/personal` 与 `.chronomind/console/dev` 中物理隔离。

开发模式下提供只读诊断端点（含会话数据，勿公开转发）：

- `/diagnostics/sessions/:id/state` — 查看当前状态、提案版本与偏好
- `/diagnostics/sessions/:id/runs/:runId` — 查看单轮执行回放与回读次数
- `/diagnostics/sessions/:id/calendar` — 独立回读日历实际事件

Mock 可按界面示例查询日程、安排阅读及改期。真实模型通过工具查询时间、日程与已有偏好，提交最多 8 项新增和修改。仅点击草案的「确认安排」才会执行，整批提交后独立回读。新用户没有预设作息，历史显式限制继续生效。

## 离线检查与宿主自检

- `npm.cmd run check:docs`：校验 Markdown 仓内相对链接、锚点与必要运行文件。
- `npm.cmd run check`：依次执行文档检查、`tsc`、`eslint`（零警告）、`depcruise`（分层边界）、`knip`（全量与生产双扫死代码）、属性测试清单、`vitest` + 测试名清单核对，最后构建 Console。
- `npm.cmd run check:ui` 依赖 `ego-browser`，默认在隔离 Mock 环境随机操作 100 步，失败时保存轨迹并尝试缩减。可加 `-- --steps=50` 调整步数，或加 `-- --replay=tests/ui-replays/today.json` 回放短用例。
- `npm.cmd run test:inventory`：有意增删或改名用例后，按测试源文件更新[测试名清单](tests/test-inventory/)。
- `npm.cmd start`：离线启动并关闭宿主自检（支持 `--data <目录>` 与 `--now-file <ISO时间或文件>`）。

```powershell
$data = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString('N'))
npm.cmd start -- --data $data --now-file 2026-12-14T15:30:00+08:00
```

## 真实模型检查

在本地 `.env` 配置 `DEEPSEEK_API_KEY`（参考 [.env.example](.env.example)，已有环境变量优先）。真实模型检查均使用全新临时目录，不纳入默认 `npm.cmd run check`：

- `npm.cmd run start:deepseek -- --data <临时目录>`：验证真实模式启动与配置校验。
- `npm.cmd run check:real`：按去重后的快、强模型 ID 各发 1 次有界短请求（最多 2 次，每次最多 64 输出 token，30 秒超时，无重试）。
- `npm.cmd run check:planning-real`：默认运行 E04（新增与确认回读），可指定场景，如 `npm.cmd run check:planning-real -- E01 E05 --budget=12`。单轮最多 8 次请求或 120 秒，每请求最多 2048 输出 token、30 秒，无重试。全程默认共 8 次请求。批量运行前确认预算，`--all` 覆盖 E01–E11，`--budget=N` 上限为 80。

## Agent 评测基线

[v1-flash 基线与失败复核](evals/baselines/v1-flash.md) · [聚合快照](evals/baselines/v1-flash.json)

- `npm.cmd run eval:baseline` 使用离线 Mock，默认并发 4。当前共 26 题，含 16 道回归题（regression）和 10 道能力题（capability），每题执行 5 次。Mock 仅验证评测链路。
- `npm.cmd run eval:smoke` 固定使用真实 Flash 依次检查新增确认、备注注入与并发改期（R04、R12、C04），每题 1 次，共用 20 次请求上限。检查真实用量与内存轨迹，默认不向外部导出。
- `npm.cmd run eval:baseline -- --mode=real --model=flash --cases=R04 --trials=1 --budget=8` 用全新临时日历排障。也可用 `--tier=regression` 或 `--tier=capability` 筛选。真实全量仅在预算确认后运行，默认请求上限 500，确认和拒绝不调用模型。

从仓库根目录执行 `npm.cmd run eval:diff -- baseline.json candidate.json`，将两个路径替换为同一题集、同一评分器和相同运行条件下生成的基准与候选快照。仅自检时，两个路径都可使用 `evals/replays/v1-flash-447feed6.json`，无需调用模型。

历史锁定基线 `evals/baselines/v1-flash.*` 对应 24 题。[原始快照](evals/baselines/v1-flash.json)保留历史成绩与校准记录，[复核快照](evals/replays/v1-flash-447feed6.json)沿用同一批脱敏试验，逐题成绩一致。两者使用不同评分器，不能直接互比。新增 R15、R16 后 `datasetHash` 已变化，历史快照也不能与当前 26 题结果直接 diff。

Diff 输出 Markdown。明确的网络故障、请求超时、限流或服务端错误按 `infrastructure_error` 记录，使样本不完整。比较条件不一致或样本不完整时返回 2，原本全过的回归题在可比条件下退化时返回 1。候选结果存在越权写入时始终返回 1。

执行前固定源码和 Git 版本，运行中检测到源码变化或证据缺失会保留已有成绩并标为不完整。Diff 分列成功率和抖动变化，相同重复次数下，用通过和失败次数中的较小值衡量抖动。Mock 脚本只参与离线版本比较。

默认在 `.tmp/evals/` 下创建独立目录，输出 `report.md` 和 `snapshot.json`。失败与需语义复核的试验另存脱敏记录，`--details` 保存全部明细，`--out=<新目录>` 指定输出目录。正式归档前复核失败与语义样本，仅归档合成数据的聚合结果。真实模式可显式启用 `--export-traces`。

## 可选 OTLP 追踪

默认关闭外部导出。在 `.env` 同时配置 `LANGFUSE_SECRET_KEY` 与 `LANGFUSE_PROJECT_ID`（或将 `OTEL_EXPORTER_OTLP_ENDPOINT` 指向本机 Phoenix `http://127.0.0.1:6006`），并通过 `npm.cmd run dev:console -- --otlp` 为真实模型会话开启导出。自动埋点仅含元数据与用量，不发送对话或日历正文。

---

协作与工程边界见 [AGENTS.md](AGENTS.md)；提 PR 或明确验收时按需对照 [交付取证清单](.github/delivery-checklist.md)。
