---
trigger: glob
globs: "**/tests/**, **/verification/**, **/scripts/**, **/.agents/**"
description: 测试替身边界、Red/Green TDD、Harness 门禁自检与主干基线复核规范
---

# 验证、测试与 Harness 规范

修改 `tests/`、`verification/`、`scripts/` 或 `.agents/` 时，必须遵守以下约束：

1. **离线无密钥与替身边界**：
   - 默认测试（`npm run check`、`npm run check:fast`）必须无密钥、零外网运行。
   - 测试替身只允许放在模型（`faux`）、外部 HTTP 或子进程边界，禁止 mock 掉真实的 HTTP、Pi Durable 与 SQLite 实现。
2. **Red/Green TDD 与正反例**：
   - 修复非平凡 Bug 前先用失败的 `node:test` 用例复现，再实现修复。
   - 每个规则、校验器或工具测试必须同时包含合法通过用例与非法拒绝用例（写入路径拒绝后需断言状态未变）。
3. **文档与配置健康**：保持 `AGENTS.md` 精简（目标 <= 90 行，硬上限 120 行）；`.agents/rules/` 配置文件必须使用严格 snake_case YAML frontmatter（`trigger`、`globs`/`description`）。
4. **引用与链接有效性**：活文档中的路径引用与链接须指向真实存在文件，不得残留已退役目录引用；`docs/generated/db-schema.md` 仅通过 `npm run docs:generate` 生成，严禁手工编辑。
5. **Hook 脚本安全边界**：`scripts/hooks/` 必须兼容 Antigravity 将工作目录设为 `.agents/` 的执行环境，并通过 `stdin`/`stdout` JSON 协议与真实 `spawnSync` 集成测试覆盖；`scripts/hooks/pre-tool-guard.ts` 对文件工具做严格路径拦截，对 `run_command` 仅作为高置信度安全护栏而非完整 shell 解析器。
6. **裁决文件主干锁定复核**：修改 `REVIEW.md`、`.dependency-cruiser.mjs`、`eslint.config.mjs`、`scripts/check.ts`、`scripts/harness-check.ts`、`scripts/generate-schema-doc.ts`、`scripts/hooks/`、`.agents/rules/`、`.agents/hooks.json` 或 `.github/workflows/` 时，必须对照 `origin/main` 的 `REVIEW.md` 基线验证“正确场景通过、已知错误被拦截”，并交由人工复核。
