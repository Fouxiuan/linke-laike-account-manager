import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog, ipcMain, safeStorage } from 'electron';
import { AccountView } from './account-view.mjs';
import { WeeklyError, WeeklyReports } from './weekly.mjs';

import { AccountService, publicAccountError } from './account-service.mjs';
import { AccountStore } from './account-store.mjs';
import {
  accountProfileDir,
  closeOwnedEdge,
  isAccountEdgeRunning,
  leaveEdgeRunning,
  startAccountEdge,
  startRestoreEdge,
} from './edge-cdp.mjs';
import {
  beginAccountProfileRemoval,
  beginProfileRestore,
  commitProfileRestore,
  discardProfileRestore,
  finalizeAccountProfileRemoval,
  finalizeProfileRestore,
  rollbackAccountProfileRemoval,
  rollbackProfileRestore,
} from './profile-ops.mjs';
import {
  captureAuthState,
  getPlatform,
  restoreAuthState,
  validatePlatformSession,
} from './platforms.mjs';
import { EncryptedFileStore } from './secure-store.mjs';

app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-gpu');
app.setName('林客来客多账号管理');
app.setPath('userData', join(app.getPath('appData'), '林客来客多账号管理'));

const HERE = fileURLToPath(new URL('.', import.meta.url));
const USER_DATA = app.getPath('userData');
const ACCOUNTS_ROOT = join(USER_DATA, 'accounts');
const PROGRESS_PHASES = new Set([
  'launching', 'waiting_login', 'validating', 'restoring', 'saving', 'switching',
  'cleaning', 'ready', 'removed', 'warning', 'error',
]);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

let mainWindow = null;
let accountService = null;
let exitStarted = false;
let browser;
let reports;
let dataRoot;

function createAccountService() {
  const secureStore = new EncryptedFileStore({
    directory: join(USER_DATA, 'secure'),
    safeStorage,
  });
  const store = new AccountStore({ secureStore });
  return new AccountService({
    store,
    accountsRoot: ACCOUNTS_ROOT,
    getPlatform,
    accountProfileDir,
    startAccountEdge,
    startRestoreEdge,
    leaveEdgeRunning,
    closeOwnedEdge,
    isAccountEdgeRunning,
    validatePlatformSession,
    captureAuthState,
    restoreAuthState,
    beginProfileRestore,
    commitProfileRestore,
    rollbackProfileRestore,
    finalizeProfileRestore,
    discardProfileRestore,
    beginAccountProfileRemoval: async options => {
      await browser.clear(options.accountId);
      return beginAccountProfileRemoval(options);
    },
    rollbackAccountProfileRemoval,
    finalizeAccountProfileRemoval,
    emitProgress(progress) {
      if (!mainWindow || mainWindow.isDestroyed() || !PROGRESS_PHASES.has(progress?.phase)
        || !UUID_PATTERN.test(String(progress?.accountId || ''))) return;
      mainWindow.webContents.send('accounts:progress', {
        accountId: String(progress.accountId),
        phase: progress.phase,
        message: String(progress.message || '').slice(0, 160),
      });
    },
  });
}

function expose(channel, handler, { noPayload = false } = {}) {
  ipcMain.handle(channel, async (event, payload) => {
    if (!mainWindow || event.sender !== mainWindow.webContents ||
        event.senderFrame !== mainWindow.webContents.mainFrame) throw new Error('请求来源无效');
    try {
      if (noPayload && payload !== undefined) throw Object.assign(new Error('请求参数无效'), { code: 'ACCOUNT_PAYLOAD_INVALID' });
      return await handler(payload);
    } catch (error) {
      if (error instanceof WeeklyError) throw new Error(error.message);
      const visible = publicAccountError(error);
      const sanitized = new Error(visible.message);
      sanitized.code = visible.code;
      throw sanitized;
    }
  });
}

function installIpc() {
  expose('accounts:list', () => accountService.list(), { noPayload: true });
  expose('accounts:add', (payload) => accountService.add(payload));
  expose('accounts:switch', (payload) => accountService.switch(payload));
  expose('accounts:relogin', (payload) => accountService.relogin(payload));
  expose('accounts:update-alias', (payload) => accountService.updateAlias(payload));
  expose('accounts:remove-session', (payload) => accountService.removeSession(payload));
  expose('accounts:cancel-login', () => accountService.cancelLogin(), { noPayload: true });
  expose('browser:open', ({ id }) => accountService.exclusive(async () => {
    await browser.open(id);
    return true;
  }));
  expose('browser:close', () => { if (!reports.busy) browser.close(); }, { noPayload: true });
  expose('weekly:directory', async () => {
    const result = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory', 'createDirectory'] });
    if (!result.canceled) dataRoot = result.filePaths[0];
    return dataRoot;
  }, { noPayload: true });
  expose('weekly:latest', () => reports.latest(), { noPayload: true });
  expose('weekly:history', () => reports.history(), { noPayload: true });
  expose('weekly:batch', ({ id }) => reports.latest(id));
  expose('weekly:preview-summary', async payload => {
    const { scope, counts, blockers, changes, action, confirmation } = await reports.previewSummary(payload);
    return { scope, counts, blockers, changes, action, confirmation };
  });
  expose('weekly:publications', () => reports.publications(), { noPayload: true });
  expose('weekly:publish-summary', payload => reports.publishSummary(payload));
  expose('weekly:resume-summary', payload => reports.resumeSummary(payload));
  expose('weekly:run', payload => reports.run(payload, dataRoot));
  expose('weekly:take-over', () => reports.takeOver(), { noPayload: true });
  expose('weekly:resume', payload => reports.resume(payload));
  expose('weekly:roster', payload => reports.getRoster(payload));
  expose('weekly:configure-roster', payload => reports.configureRoster(payload));
  expose('weekly:revise-roster', payload => reports.reviseRoster(payload));
  expose('weekly:confirm-zero', payload => reports.confirmZero(payload));
}

function rendererUrl() {
  const value = process.env.ELECTRON_RENDERER_URL;
  if (!value) return null;
  const url = new URL(value);
  if (url.protocol !== 'http:'
    || !['127.0.0.1', 'localhost'].includes(url.hostname)
    || url.port !== '5173'
    || url.pathname !== '/'
    || url.search || url.hash || url.username || url.password) {
    throw new Error('开发服务器地址无效');
  }
  return url.href;
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 920,
    minHeight: 620,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#f5f7fa',
    webPreferences: {
      preload: join(HERE, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url !== mainWindow?.webContents.getURL()) event.preventDefault();
  });
  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.on('closed', () => { mainWindow = null; });
  browser = new AccountView(mainWindow, accountService);
  reports = new WeeklyReports(accountService, browser, accountService.store.secureStore, join(USER_DATA, 'weekly'));
  const devUrl = rendererUrl();
  if (devUrl) void mainWindow.loadURL(devUrl);
  else void mainWindow.loadFile(join(HERE, 'renderer-dist', 'index.html'));
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
  app.whenReady().then(() => {
    accountService = createAccountService();
    createWindow();
    installIpc();
    void reports.latest().then(last => { if (!dataRoot) dataRoot = last?.root; }).catch(() => {});
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', (event) => {
    if (exitStarted) return;
    event.preventDefault();
    exitStarted = true;
    Promise.resolve(accountService?.shutdown()).finally(() => app.exit(0));
  });
}
