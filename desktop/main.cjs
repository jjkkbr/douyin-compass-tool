const path = require('node:path');
const fs = require('node:fs');
const { randomBytes } = require('node:crypto');
const { app, BrowserWindow, Menu, dialog, shell, utilityProcess } = require('electron');

app.setName('DouyinCompass');
const profile = app.commandLine.getSwitchValue('user-data-dir');
if (profile && path.isAbsolute(profile)) {
  fs.mkdirSync(profile, { recursive: true });
  app.setPath('userData', profile);
}

let window;
let backend;
let quitting = false;
let startupError = false;

function backendEnvironment(key) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(?:(?:PG|SSH|APP_).+|NODE_OPTIONS|NODE_PATH|ELECTRON_RUN_AS_NODE|DATABASE_URL|DB_CONNECTION_MODE|DESKTOP_ALLOW_REMOTE|DESKTOP_REMOTE_SCHEDULER|JWT_SECRET|PORT|HOST)$/i.test(name)
  ));
  const userData = app.getPath('userData');
  return {
    ...env,
    APP_DESKTOP_MODE: '1',
    APP_DESKTOP_KEY: key,
    APP_DATA_DIR: path.join(userData, 'data'),
    APP_ENV_FILE: path.join(userData, '.env'),
  };
}

function startBackend(key) {
  const root = app.isPackaged ? process.resourcesPath : path.resolve(__dirname, '..');
  const modulePath = path.join(root, 'backend', 'dist', 'desktop.js');
  return new Promise((resolve, reject) => {
    const process = backend = utilityProcess.fork(modulePath, [], {
      env: backendEnvironment(key), serviceName: 'Douyin Compass Backend', stdio: 'pipe',
    });
    process.stdout?.on('data', (chunk) => console.log(chunk.toString().trimEnd()));
    process.stderr?.on('data', (chunk) => console.error(chunk.toString().trimEnd()));
    let ready = false;
    const timer = setTimeout(() => reject(new Error('本地服务启动超时。')), 60_000);
    process.once('message', (message) => {
      clearTimeout(timer);
      if (!Number.isInteger(message?.port) || message.port < 1 || message.port > 65_535) {
        reject(new Error('无法启动本地服务，请检查数据目录和数据库配置。'));
        return;
      }
      ready = true;
      resolve(message.port);
    });
    process.once('exit', (code) => {
      clearTimeout(timer);
      if (backend === process) backend = undefined;
      if (!ready) reject(new Error(`本地服务已退出 (${code})。`));
      else if (!quitting) showStartupError(new Error('本地服务异常退出，请重新启动应用。'));
    });
  });
}

async function openDesktop() {
  const key = randomBytes(32).toString('hex');
  const port = await startBackend(key);
  if (quitting) return;
  const origin = `http://127.0.0.1:${port}`;
  window = new BrowserWindow({
    title: '罗盘选品工具', width: 1440, height: 960, minWidth: 900, minHeight: 640, show: false,
    icon: path.join(__dirname, 'assets', 'app-icon-a-rhythm.png'),
    webPreferences: { partition: 'compass-desktop', sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false },
  });
  const contents = window.webContents;
  const isAppUrl = (url) => new URL(url).origin === origin;
  contents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  contents.session.setPermissionCheckHandler(() => false);
  // Only this window can send the per-launch capability to the local HTTP listener.
  contents.session.webRequest.onBeforeSendHeaders({ urls: ['http://127.0.0.1/*'] }, (details, callback) => {
    if (details.webContentsId === contents.id && isAppUrl(details.url)) {
      details.requestHeaders['X-Compass-Desktop'] = key;
    }
    callback({ requestHeaders: details.requestHeaders });
  });
  contents.on('will-frame-navigate', (event) => { if (!isAppUrl(event.url)) event.preventDefault(); });
  contents.on('will-redirect', (event) => { if (!isAppUrl(event.url)) event.preventDefault(); });
  contents.setWindowOpenHandler(({ url }) => {
    const target = new URL(url);
    if (target.protocol === 'https:' && !target.username && !target.password) {
      void shell.openExternal(target.href).catch(() => {});
    }
    return { action: 'deny' };
  });
  window.once('ready-to-show', () => window?.show());
  window.once('closed', () => { window = undefined; });
  await window.loadURL(`${origin}/luopan/`);
}

function showStartupError(error) {
  if (startupError || quitting) return;
  startupError = true;
  console.error(error);
  void dialog.showMessageBox({ type: 'error', title: '罗盘选品工具', message: error.message })
    .finally(() => app.quit());
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', (event) => {
    if (!backend) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    const process = backend;
    const timer = setTimeout(() => process.kill(), 10_000);
    process.once('exit', () => {
      clearTimeout(timer);
      app.quit();
    });
    process.postMessage('shutdown');
  });
  app.whenReady().then(() => {
    app.setAppUserModelId('com.douyincompass.selectiontool');
    Menu.setApplicationMenu(null);
    return openDesktop();
  }).catch(showStartupError);
}
