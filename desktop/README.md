# Personal Agent Desktop Pet Shell

Electron 桌面壳，为 Personal Agent 提供透明置顶的像素小猫桌宠窗口（`/pet`）和可按需展开的完整主面板窗口（`/`）。Electron 依赖隔离在 `desktop/` 目录内，不影响仓库根目录的 `npm ci --ignore-scripts` 与 `npm run check`。

## 安装与启动

首次使用前先安装根目录与桌面壳依赖，并构建前端静态资源：

```powershell
npm.cmd ci --ignore-scripts --no-audit --no-fund
npm.cmd run pet:install
npm.cmd run build
```

启动离线合成模式桌宠：

```powershell
npm.cmd run pet
```

启动真实 DeepSeek 模型桌宠（需先在仓库根目录配置 `.env` 或环境变量，可能产生费用）：

```powershell
npm.cmd run pet:deepseek
```

## 支持的命令行参数

通过 `npm.cmd --prefix desktop start -- <args>` 或 `npm.cmd run pet -- <args>` 传递参数：

- `--mode offline|deepseek`：运行模式，默认 `offline`。
- `--data <dir>`：指定独立数据目录，透传给 `durable_mvp/server.ts`。
- `--port <port>`：后端监听端口，默认 `0`（自动分配空闲端口）。
- `--url <http://127.0.0.1:PORT>`：直接附着到已运行的本地后端，不拉起子进程；出于安全限制（桌宠窗口会加载 `preload.cjs`），仅允许本地 `http://127.0.0.1:<port>` 地址（拒绝 `https:`、非 `127.0.0.1` 主机、内嵌凭据以及非根路径、查询串或片段）。
- `--smoke-test`：启动后端、加载 `/pet` 并校验 `window.desktopPet` 预加载桥接，成功后输出 `DESKTOP_PET_SMOKE_OK <url>` 并自动清理退出。

环境变量 `PERSONAL_AGENT_NODE` 可覆盖用于启动 `durable_mvp/server.ts` 的 Node 22.19+ 可执行文件路径（默认使用 `PATH` 中的 `node`）。

## 窗口与进程生命周期

- **桌宠窗口**：`380×480` 透明无边框置顶窗口，默认停靠主屏右下角，通过 `desktop/preload.cjs` 暴露 `window.desktopPet`（`setIgnoreMouseEvents`、`moveWindow`、`openPanel`、`quitApp`）。
- **主面板窗口**：点击打开主面板时按需创建（`1180×760`），关闭主面板不会退出桌宠。
- **单宿主清理**：退出桌宠或收到 `SIGINT`/`SIGTERM` 时会优雅停止由桌面壳拉起的 Node 后端子进程，释放 `host.lock.sqlite`。

## Windows 排错说明

- 若仓库目录带有继承的 `Mandatory Label\Low Mandatory Level`（例如曾由沙箱工具设置），Windows 会以低完整性级别启动位于该目录下的 `electron.exe`，Chromium 会直接以 `0x80000003`（`2147483651`）中止。可将 Electron 二进制解压到常规目录后通过 Electron 官方环境变量 `ELECTRON_OVERRIDE_DIST_PATH` 指向该目录运行，或在确认安全前提下由用户自行恢复工作目录的常规完整性级别。
