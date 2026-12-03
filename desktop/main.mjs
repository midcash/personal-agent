import {spawn} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {app, BrowserWindow, dialog, ipcMain, screen} from 'electron';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const PET_WIDTH = 380;
const PET_HEIGHT = 480;
const PET_MARGIN = 16;
const BACKEND_START_TIMEOUT_MS = 20_000;
const BACKEND_STOP_TIMEOUT_MS = 3_000;
const SMOKE_LOAD_TIMEOUT_MS = 15_000;

let backendChild = null;
let stopBackendPromise = null;
let petWindow = null;
let panelWindow = null;
let isQuitting = false;
let shutdownPromise = null;

function parseCliArgs(argv) {
  let mode = 'offline';
  let data;
  let port = 0;
  let url;
  let smokeTest = false;

  const args = argv.slice(1);
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === '--') continue;

    if (token === '--smoke-test') {
      smokeTest = true;
      continue;
    }

    const eqIdx = token.indexOf('=');
    const flag = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
    const inlineValue = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;

    if (flag === '--mode' || flag === '--data' || flag === '--port' || flag === '--url') {
      const value = inlineValue !== undefined ? inlineValue : args[++i];
      if (value === undefined) {
        throw new Error(`Missing value for ${flag}`);
      }
      if (flag === '--mode') {
        mode = value;
      } else if (flag === '--data') {
        data = value;
      } else if (flag === '--port') {
        if (!/^\d+$/.test(value)) throw new Error(`Invalid --port value: ${value}`);
        const parsedPort = Number(value);
        if (parsedPort > 65535) throw new Error(`Invalid --port value: ${value}`);
        port = parsedPort;
      } else if (flag === '--url') {
        url = value;
      }
    }
  }

  if (mode !== 'offline' && mode !== 'deepseek') {
    throw new Error(`Invalid --mode value "${mode}": expected offline or deepseek`);
  }

  let resolvedData;
  if (data !== undefined) {
    const trimmed = data.trim();
    if (!trimmed) throw new Error('Invalid --data directory');
    const baseDir = process.env.INIT_CWD || REPO_ROOT;
    resolvedData = path.resolve(baseDir, trimmed);
  }

  let normalizedUrl;
  if (url !== undefined) {
    const trimmedUrl = url.trim();
    let parsed;
    try {
      parsed = new URL(trimmedUrl);
    } catch {
      throw new Error(`Invalid --url value: ${url}`);
    }
    if (
      parsed.protocol !== 'http:' ||
      parsed.hostname !== '127.0.0.1' ||
      parsed.username ||
      parsed.password ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash ||
      trimmedUrl.includes('?') ||
      trimmedUrl.includes('#') ||
      trimmedUrl.includes('@')
    ) {
      throw new Error(`Unsupported --url "${url}": only local http://127.0.0.1:<port> URLs are allowed`);
    }
    normalizedUrl = parsed.origin;
  }

  return {
    mode,
    data: resolvedData,
    port,
    url: normalizedUrl,
    smokeTest,
  };
}

function startBackend(options) {
  const webDistDir = path.join(REPO_ROOT, 'durable_mvp', 'dist', 'web');
  if (!fs.existsSync(webDistDir)) {
    process.stderr.write(
      `[desktop] Warning: ${webDistDir} not found. Run "npm run build" in the repo root first.\n`,
    );
  }

  const nodeBin = process.env.PERSONAL_AGENT_NODE || 'node';
  const serverScript = path.join(REPO_ROOT, 'durable_mvp', 'server.ts');
  const serverArgs = [
    serverScript,
    '--mode',
    options.mode,
    '--port',
    String(options.port),
    ...(options.data ? ['--data', options.data] : []),
  ];

  const env = {...process.env};
  delete env.ELECTRON_RUN_AS_NODE;

  return new Promise((resolve, reject) => {
    const child = spawn(nodeBin, serverArgs, {
      cwd: REPO_ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    backendChild = child;

    let settled = false;
    let stdoutBuffer = '';
    const recentStderr = [];
    const recentStdout = [];

    const remember = (bucket, line) => {
      bucket.push(line);
      if (bucket.length > 40) bucket.shift();
    };

    const fail = message => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stderrTail = recentStderr.join('\n').trim();
      const stdoutTail = recentStdout.join('\n').trim();
      const details = [message, stderrTail ? `stderr:\n${stderrTail}` : '', stdoutTail ? `stdout:\n${stdoutTail}` : '']
        .filter(Boolean)
        .join('\n\n');
      reject(new Error(details));
    };

    const timer = setTimeout(() => {
      void stopBackend();
      fail(`Timed out after ${BACKEND_START_TIMEOUT_MS}ms waiting for durable_mvp/server.ts to print DURABLE_MVP URL.`);
    }, BACKEND_START_TIMEOUT_MS);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      stdoutBuffer += chunk;
      let newlineIdx = stdoutBuffer.indexOf('\n');
      while (newlineIdx >= 0) {
        const line = stdoutBuffer.slice(0, newlineIdx).replace(/\r$/, '');
        stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
        if (line) {
          remember(recentStdout, line);
          const match = /^DURABLE_MVP\s+(https?:\/\/\S+)/.exec(line);
          if (match && !settled) {
            settled = true;
            clearTimeout(timer);
            resolve({child, baseUrl: match[1].replace(/\/+$/, '')});
          }
        }
        newlineIdx = stdoutBuffer.indexOf('\n');
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      process.stderr.write(chunk);
      for (const line of chunk.split(/\r?\n/)) {
        if (line) remember(recentStderr, line);
      }
    });

    child.once('error', err => {
      const hint =
        err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT'
          ? ` Could not find "${nodeBin}". Ensure Node 22.19+ is on PATH or set PERSONAL_AGENT_NODE.`
          : '';
      fail(`Failed to spawn backend (${nodeBin}): ${err.message}.${hint}`);
    });

    child.once('exit', (code, signal) => {
      if (backendChild === child) {
        backendChild = null;
      }
      if (!settled) {
        fail(`Backend exited before becoming ready (code=${code ?? 'null'}, signal=${signal ?? 'null'}).`);
      }
    });
  });
}

function stopBackend() {
  if (stopBackendPromise) return stopBackendPromise;
  const child = backendChild;
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    backendChild = null;
    return Promise.resolve();
  }

  stopBackendPromise = new Promise(resolve => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(escalateTimer);
      clearTimeout(hardTimer);
      if (backendChild === child) backendChild = null;
      stopBackendPromise = null;
      resolve();
    };

    child.once('exit', finish);
    child.once('close', finish);

    try {
      if (process.platform === 'win32') {
        child.kill();
      } else {
        child.kill('SIGINT');
      }
    } catch {
      finish();
      return;
    }

    const escalateTimer = setTimeout(() => {
      if (finished || child.exitCode !== null || child.signalCode !== null) return;
      if (process.platform === 'win32' && child.pid) {
        try {
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          });
        } catch {
          // Best-effort fallback.
        }
      } else {
        try {
          child.kill('SIGKILL');
        } catch {
          // Best-effort fallback.
        }
      }
    }, 1500);

    const hardTimer = setTimeout(finish, BACKEND_STOP_TIMEOUT_MS);
  });

  return stopBackendPromise;
}

function attachNavigationGuard(win, allowedOrigin) {
  win.webContents.setWindowOpenHandler(() => ({action: 'deny'}));
  win.webContents.on('will-navigate', (event, navigationUrl) => {
    try {
      const target = new URL(navigationUrl);
      if (target.origin !== allowedOrigin) {
        event.preventDefault();
      }
    } catch {
      event.preventDefault();
    }
  });
}

function parsePositiveInt(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

function createPetWindow(baseUrl, smokeTest) {
  const {workArea} = screen.getPrimaryDisplay();
  const x = Math.max(workArea.x, Math.round(workArea.x + workArea.width - PET_WIDTH - PET_MARGIN));
  const y = Math.max(workArea.y, Math.round(workArea.y + workArea.height - PET_HEIGHT - PET_MARGIN));

  const win = new BrowserWindow({
    width: PET_WIDTH,
    height: PET_HEIGHT,
    x,
    y,
    show: !smokeTest,
    transparent: true,
    frame: false,
    alwaysOnTop: true,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(import.meta.dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  attachNavigationGuard(win, new URL(baseUrl).origin);

  win.on('closed', () => {
    petWindow = null;
    if (!isQuitting) {
      void shutdownAndQuit(0);
    }
  });

  petWindow = win;
  return win;
}

function openPanelWindow(baseUrl, conversationId) {
  const validId = parsePositiveInt(conversationId);
  const targetUrl = validId !== undefined ? `${baseUrl}/?conversationId=${validId}` : `${baseUrl}/`;

  if (panelWindow && !panelWindow.isDestroyed()) {
    if (panelWindow.isMinimized()) panelWindow.restore();
    panelWindow.show();
    panelWindow.focus();
    if (validId !== undefined) {
      try {
        const current = new URL(panelWindow.webContents.getURL());
        if (current.searchParams.get('conversationId') !== String(validId)) {
          void panelWindow.loadURL(targetUrl);
        }
      } catch {
        void panelWindow.loadURL(targetUrl);
      }
    }
    return;
  }

  const win = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 820,
    minHeight: 560,
    autoHideMenuBar: true,
    backgroundColor: '#FAF5EC',
    title: '小橘助手 · Personal Agent',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  attachNavigationGuard(win, new URL(baseUrl).origin);

  win.on('closed', () => {
    panelWindow = null;
  });

  panelWindow = win;
  void win.loadURL(targetUrl);
}

function registerIpc(baseUrl) {
  ipcMain.on('pet:ignore-mouse', (event, ignore) => {
    if (!petWindow || petWindow.isDestroyed() || event.sender !== petWindow.webContents) return;
    if (ignore) {
      petWindow.setIgnoreMouseEvents(true, {forward: true});
    } else {
      petWindow.setIgnoreMouseEvents(false);
    }
  });

  ipcMain.on('pet:move', (event, delta) => {
    if (!petWindow || petWindow.isDestroyed() || event.sender !== petWindow.webContents) return;
    const dx = Math.round(Number(delta?.dx) || 0);
    const dy = Math.round(Number(delta?.dy) || 0);
    if (dx === 0 && dy === 0) return;
    const bounds = petWindow.getBounds();
    petWindow.setBounds({
      x: bounds.x + dx,
      y: bounds.y + dy,
      width: PET_WIDTH,
      height: PET_HEIGHT,
    });
  });

  ipcMain.on('pet:open-panel', (event, conversationId) => {
    if (!petWindow || petWindow.isDestroyed() || event.sender !== petWindow.webContents) return;
    openPanelWindow(baseUrl, conversationId);
  });

  ipcMain.on('pet:quit', event => {
    if (!petWindow || petWindow.isDestroyed() || event.sender !== petWindow.webContents) return;
    void shutdownAndQuit(0);
  });
}

async function runSmokeTest(win, petUrl, baseUrl) {
  let httpStatus = null;
  let loadFailedMessage = null;

  const onDidNavigate = (_event, _url, httpResponseCode) => {
    httpStatus = httpResponseCode;
  };
  const onDidFailLoad = (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return;
    loadFailedMessage = `did-fail-load (${errorCode}): ${errorDescription} for ${validatedURL}`;
  };

  win.webContents.on('did-navigate', onDidNavigate);
  win.webContents.on('did-fail-load', onDidFailLoad);

  try {
    await Promise.race([
      win.loadURL(petUrl),
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error(`Timed out loading ${petUrl}`)), SMOKE_LOAD_TIMEOUT_MS);
      }),
    ]);

    if (loadFailedMessage) {
      throw new Error(loadFailedMessage);
    }
    if (httpStatus === null || httpStatus < 200 || httpStatus >= 400) {
      throw new Error(`Expected HTTP 2xx/3xx for ${petUrl}, got ${httpStatus ?? 'unknown'}`);
    }

    const bridgeReady = await win.webContents.executeJavaScript(
      `Boolean(
        window.desktopPet &&
        typeof window.desktopPet.setIgnoreMouseEvents === 'function' &&
        typeof window.desktopPet.moveWindow === 'function' &&
        typeof window.desktopPet.openPanel === 'function' &&
        typeof window.desktopPet.quitApp === 'function'
      )`,
    );
    if (!bridgeReady) {
      throw new Error('Preload bridge window.desktopPet is missing or incomplete');
    }

    process.stdout.write(`DESKTOP_PET_SMOKE_OK ${baseUrl}\n`);
  } finally {
    win.webContents.off('did-navigate', onDidNavigate);
    win.webContents.off('did-fail-load', onDidFailLoad);
  }
}

async function shutdownAndQuit(exitCode = 0) {
  if (shutdownPromise) return shutdownPromise;
  isQuitting = true;
  shutdownPromise = (async () => {
    if (panelWindow && !panelWindow.isDestroyed()) {
      panelWindow.destroy();
      panelWindow = null;
    }
    if (petWindow && !petWindow.isDestroyed()) {
      petWindow.destroy();
      petWindow = null;
    }
    await stopBackend();
    app.exit(exitCode);
  })();
  return shutdownPromise;
}

function reportFatalError(error, smokeTest) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[desktop] Fatal error: ${message}\n`);
  if (!smokeTest && app.isReady()) {
    dialog.showErrorBox('小橘桌宠启动失败', message);
  }
}

app.on('before-quit', event => {
  if (!isQuitting) {
    event.preventDefault();
    void shutdownAndQuit(0);
  }
});

app.on('window-all-closed', () => {
  if (!isQuitting) {
    void shutdownAndQuit(0);
  }
});

process.once('SIGINT', () => {
  void shutdownAndQuit(0);
});

process.once('SIGTERM', () => {
  void shutdownAndQuit(0);
});

async function main() {
  let options;
  try {
    options = parseCliArgs(process.argv);
  } catch (error) {
    reportFatalError(error, true);
    app.exit(1);
    return;
  }

  await app.whenReady();

  try {
    const baseUrl = options.url ?? (await startBackend(options)).baseUrl;
    registerIpc(baseUrl);
    const win = createPetWindow(baseUrl, options.smokeTest);
    const petUrl = `${baseUrl}/pet`;

    if (options.smokeTest) {
      await runSmokeTest(win, petUrl, baseUrl);
      await shutdownAndQuit(0);
      return;
    }

    await win.loadURL(petUrl);
  } catch (error) {
    reportFatalError(error, options.smokeTest);
    await shutdownAndQuit(1);
  }
}

void main();
