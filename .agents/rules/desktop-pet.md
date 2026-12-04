---
trigger: glob
globs: "**/desktop/**"
description: Electron 像素小猫桌宠壳依赖隔离、URL 安全白名单与后端子进程生命周期规范
---

# Electron 桌面壳规范（desktop）

修改 `desktop/` 目录下的桌面壳代码或文档时，必须遵守以下约定：

1. **依赖完全隔离**：
   - 桌面壳依赖仅维护在 `desktop/package.json`（通过 `npm run pet:install` 按需安装）。
   - 严禁将 Electron 引入仓库根目录 `package.json`，不得影响根目录 `npm ci --ignore-scripts` 与 `npm run check`。
2. **入口语法可检**：`desktop/main.mjs` 与 `desktop/preload.cjs` 为门禁入口，任何修改后必须通过 `node --check desktop/main.mjs` 与 `node --check desktop/preload.cjs`（已纳入 `npm run check:fast` 与 `npm run check`）。
3. **最小 Preload 桥接**：`desktop/preload.cjs` 仅通过 `contextBridge.exposeInMainWorld('desktopPet', ...)` 暴露最小必要能力，严禁向渲染进程暴露 Node API 或通用 `ipcRenderer`。
4. **本地 URL 白名单**：`--url` 参数必须严格限制为本地 `http://127.0.0.1:<port>` 根路径，拒绝 `https:`、非 `127.0.0.1` 主机、内嵌凭据、查询串、片段或非 `/` 路径。
5. **单宿主锁与进程清理**：
   - 桌面壳自启 `durable_mvp/server.ts` 时，在窗口退出及 `SIGINT`/`SIGTERM` 时必须优雅终止后端子进程。
   - 确保退出后 `host.lock.sqlite` 及时释放，避免后续启动报错 `Store is already in use`。
6. **参数与文档同步**：新增或修改 CLI 参数、环境变量（如 `PERSONAL_AGENT_NODE`）或 Windows 排错说明时，须同步更新 [desktop/README.md](../../desktop/README.md)。
