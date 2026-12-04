---
name: verify
description: 验证本项目的实现和验证流程变更，按 diff 选择单元、离线进程、Ego Lite 浏览器或真实模型检查，交付可复跑的通过与失败证据。
---

# 验证项目变更

改动前从 [业务验收目标](../../../docs/product-behavior.md) 选出受影响场景，写下输入、预期和判断依据。流程变更以已批准的流程预期为准。复用能覆盖预期的现有测试。

## Red/Green TDD 与断路器

- **Red/Green TDD**：修复非平凡 Bug 前，先编写一个稳定失败的 `node:test` 测试复现问题（Red），确认失败原因与预期一致后，再修改实现并验证全部测试通过（Green）。
- **三振断路器（3-Strike Circuit Breaker）**：若同一检查项连续 3 次修复尝试仍失败，立即停止盲目试错，向用户完整报告根因分析、已尝试方案与可选路径，等待决策。

## 按 diff 路由检查

| diff 触及范围 | 检查 |
|---|---|
| 纯规则、日期和输入解析 | 固定输入、时钟和时区，检查正常返回、边界和拒绝路径。 |
| 持久化、重试或确认 | 用真实 HTTP、Durable 和 SQLite 比较操作前后的状态。按影响检查旧数据恢复、同一请求重试或确认前后的状态。 |
| 页面或用户路径 | [使用 Ego Lite 操作实际页面](../../../verification/durable-mvp/README.md#可复跑的浏览器验收)，再用 HTTP 状态、日志或程序断言核对业务事实。 |
| `desktop/` 桌面壳 | 运行 `node --check desktop/main.mjs` 与 `node --check desktop/preload.cjs`；若本机 Electron 环境就绪，运行桌面壳启动/`--smoke-test` 并核对退出后 `host.lock.sqlite` 锁释放。 |
| Harness、Hooks、规则或 CI（`scripts/`、`.agents/`、`.github/`） | 运行对应正反例单元测试、`npm run check:fast` 与 `npm run check`，并对照 `origin/main` 基线执行下方「验证规则变更」。 |
| 影响真实对话的提示词、模型接入、自然语言意图或参数映射、工具选择或组合，以及确认后的对话行为 | 在本地运行有界真实模型验证：`npm run check:real` 及[真实模型浏览器验收](../../../verification/durable-mvp/README.md#真实模型浏览器验收)中的受影响场景（使用全新临时 `--data` 目录）。 |
| 验证规则或脚本 | 按下方「验证规则变更」执行。 |

先跑针对性检查（或 `npm run check:fast`），再运行 `npm run check`。失败时先定位原因，修复后重跑失败项和受影响场景。保留失败输出，避免用反复重试掩盖不稳定检查。

`npm run check` 和默认 CI 使用离线模型；按用户常驻授权，触及真实对话、模型、工具或环境加载的改动应在本地补跑有界 `npm run check:real`（及受影响浏览器场景；批量或高成本调用仍须先确认），仅在缺少 `.env`/密钥或网络环境时标明阻塞原因与待补验收项。

## 验证规则变更

同一变更若调整检查脚本、断言、`.agents/rules/`、Hooks 或 `REVIEW.md`，必须以 **`origin/main` 的 [REVIEW.md](../../../REVIEW.md)** 为基线核对判定标准是否被削弱；交付时说明判定标准的变化，并验证正确场景能通过、已知错误会失败。

## 单元测试模板

正式回归测试写法、规则来源标注与反例验证演示见 [单元测试模板](./references/unit-test-template.md)。

## 交付与复盘收尾

- 按 [交付证据模板](../../../verification/durable-mvp/README.md#交付证据模板) 报告最终改动对应的验证结果，用 `AGENTS.md` 的标准判断是否可以报告 Agent 验收通过。
- 若本轮刚修复了非平凡 Bug 或完成了一轮 PR Review（如 Cubic 复核），可按需使用 [compound 技能](../compound/SKILL.md) 将关键教训沉淀为回归测试或提案。
