# ChronoMind

ChronoMind 是一个根据实际进度调整日程的个人规划 Agent。目标体验是让你早上看飞书日历，白天在任务超时时一次确认顺延，睡前用几句话纠正当天的总结，第二天只安排剩下的工作。详见[产品方向](docs/product-direction.md)。

## 当前能运行什么

仓库目前提供持久化宿主、SQLite 存储、定时唤醒原语、模型适配、网页工具和调用追踪。可以运行离线检查，也可以选择验证真实模型。

飞书消息与日历目前只有接口和模拟实现。启动命令执行一次检查后退出，尚不能采集屏幕、主动发起复盘或更新真实日历。各模块的接入状态和恢复限制见[架构与模块地图](ARCHITECTURE.md)。

## 快速开始

需要 Node.js 22.19+ 和 npm。首次检出后，在项目根目录按锁文件安装依赖。已安装依赖时可以跳过第一行。

```powershell
npm.cmd ci --ignore-scripts --no-audit --no-fund
npm.cmd start
npm.cmd run check
```

- `npm.cmd start` 在离线模式启动并关闭宿主，无需模型密钥。成功时输出 `chronomind.host.started`，释放锁后输出 `chronomind.host.stopped`。失败时输出 `chronomind.host.failed` 并返回退出码 1。
- `npm.cmd run check` 依次执行文档路径检查、类型检查、ESLint、依赖边界检查和 Vitest。单独运行测试可用 `npm.cmd run test -- tests/host-foundation.test.ts`。
- 两种启动模式都不监听 HTTP 端口。兼容参数 `--port` 仅校验格式，显式传入会提示忽略。

默认数据目录按模式分开。验证时可指定全新目录，避免使用已有会话。下面的时间只对该次宿主生效，`--now-file` 也可传入包含带时区 ISO 时间的文件路径。

```powershell
$data = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString('N'))
npm.cmd start -- --data $data --now-file 2026-12-14T15:30:00+08:00
```

## 真实模型（主动选择，可能产生费用）

在本地 `.env` 中配置 `DEEPSEEK_API_KEY`，可参考 `.env.example`。已存在的环境变量优先。以下命令检查真实模式能否启动，模型调用另行验证。

```powershell
$data = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString('N'))
npm.cmd run start:deepseek -- --data $data
```

使用 `npm.cmd run check:real` 单独检查快、强两档模型。脚本创建全新临时宿主数据目录，按不同模型 ID 各发一次固定短请求，最多两次，每次最多 64 个输出 token，30 秒超时，关闭重试和工具。检查回复、调用次数和内存 Span 后清理临时目录，不向外部追踪服务导出。默认 `npm.cmd run check` 不会执行此脚本。

## 追踪配置

真实模式默认使用 [Langfuse Cloud OTLP/HTTP](https://langfuse.com/integrations/native/opentelemetry)。同时填写 `LANGFUSE_SECRET_KEY` 和 `LANGFUSE_PROJECT_ID` 启用导出。两项都留空时关闭导出，只填一项时启动会报错。模型和工具自动记录调用状态，模型还记录用量、缓存命中比例和 SDK 估算费用。自动埋点不发送对话内容、工具参数或错误正文。

美区可将 `OTEL_EXPORTER_OTLP_ENDPOINT` 设为 `https://us.cloud.langfuse.com/api/public/otel`。官方区域 HTTPS 根地址也会自动补齐 Langfuse 路径。切换本地 Phoenix 时改为 `http://127.0.0.1:6006`，原有 Langfuse 配置可保留。基础地址会自动补齐 `/v1/traces`，也可传入已有此后缀的完整地址。仅官方区域 HTTPS 地址和本机回环地址的 `/api/public/otel` 路径会使用 Langfuse 请求头。离线宿主默认关闭追踪导出。

## 文档导航

- [产品方向与领域术语](docs/product-direction.md)和[业务验收场景](docs/product-behavior.md)描述用户怎样使用、哪些结果可以验收。
- [交付路线图](docs/roadmap.md)维护阶段顺序、当前进度与 PR 范围。
- [协作约定](AGENTS.md)和[验证流程](.agents/skills/verify/SKILL.md)说明如何修改与交付。
- [架构与模块地图](ARCHITECTURE.md)记录现状及决策索引。旧版已归档到 Git 标签 `v0.1.0`。
