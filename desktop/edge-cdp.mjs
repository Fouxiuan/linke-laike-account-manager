import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  accountProfileDir,
  assertAccountId,
  assertSafeAccountProfilePath,
  assertSafeRestoreProfilePath,
  temporaryRestoreProfileDir,
} from './profile-ops.mjs';
import { getPlatform } from './platforms.mjs';

export { accountProfileDir } from './profile-ops.mjs';

export const CDP_COMMAND_TIMEOUT_MS = 30_000;
const EDGE_START_TIMEOUT_MS = 15_000;
const GPU_CACHE_PATHS = ['GPUPersistentCache', 'GrShaderCache', 'ShaderCache', 'Default/GPUCache', 'Default/DawnWebGPUCache'];
const OWNED_SESSIONS = new WeakSet();

function cdpError(code, message, cause) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.code = code;
  return error;
}

export class Cdp {
  constructor(url, {
    WebSocketImpl = globalThis.WebSocket,
    commandTimeoutMs = CDP_COMMAND_TIMEOUT_MS,
    connectTimeoutMs = 15_000,
  } = {}) {
    if (typeof WebSocketImpl !== 'function') throw cdpError('WEBSOCKET_UNAVAILABLE', '当前 Node 运行时不支持 WebSocket');
    this.WebSocketImpl = WebSocketImpl;
    this.ws = new WebSocketImpl(url);
    this.commandTimeoutMs = commandTimeoutMs;
    this.connectTimeoutMs = connectTimeoutMs;
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Set();
    this.closed = false;
    this.closeError = null;
  }

  get openState() {
    return this.WebSocketImpl.OPEN ?? 1;
  }

  markClosed(error = cdpError('CDP_CLOSED', 'CDP WebSocket 已关闭')) {
    if (this.closed) return;
    this.closed = true;
    this.closeError = error;
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const request of pending) {
      clearTimeout(request.timer);
      request.reject(error);
    }
  }

  async open() {
    await new Promise((resolveOpen, rejectOpen) => {
      let settled = false;
      const resolveOnce = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveOpen();
      };
      const rejectOnce = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rejectOpen(error);
      };
      const timer = setTimeout(() => {
        const error = cdpError('CDP_CONNECT_TIMEOUT', 'CDP WebSocket 连接超时');
        this.markClosed(error);
        try { this.ws.close(); } catch {}
        rejectOnce(error);
      }, this.connectTimeoutMs);
      this.ws.onopen = resolveOnce;
      this.ws.onerror = () => {
        const error = cdpError('CDP_CONNECT_FAILED', 'CDP WebSocket 连接失败');
        this.markClosed(error);
        rejectOnce(error);
      };
      this.ws.onclose = () => {
        const error = cdpError('CDP_CLOSED', 'CDP WebSocket 已关闭');
        this.markClosed(error);
        rejectOnce(error);
      };
      this.ws.onmessage = ({ data }) => {
        let message;
        try { message = JSON.parse(String(data)); } catch { return; }
        if (message.id && this.pending.has(message.id)) {
          const request = this.pending.get(message.id);
          this.pending.delete(message.id);
          clearTimeout(request.timer);
          if (message.error) request.reject(cdpError('CDP_COMMAND_FAILED', String(message.error.message || 'CDP 命令失败')));
          else request.resolve(message.result);
          return;
        }
        for (const listener of this.listeners) listener(message);
      };
      if (this.ws.readyState === this.openState) resolveOnce();
    });
    return this;
  }

  on(listener) {
    if (typeof listener !== 'function') throw new TypeError('CDP listener 必须是函数');
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  send(method, params = {}, sessionId) {
    if (this.closed || this.ws.readyState !== this.openState) {
      return Promise.reject(this.closeError || cdpError('CDP_NOT_CONNECTED', 'CDP WebSocket 未连接'));
    }
    const id = ++this.id;
    const promise = new Promise((resolveSend, rejectSend) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectSend(cdpError('CDP_COMMAND_TIMEOUT', `CDP 命令超时：${method}`));
      }, this.commandTimeoutMs);
      this.pending.set(id, { resolve: resolveSend, reject: rejectSend, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectSend(cdpError('CDP_SEND_FAILED', `CDP 命令发送失败：${method}`, error));
      }
    });
    promise.catch(() => {});
    return promise;
  }

  close() {
    this.markClosed(cdpError('CDP_CLOSED', 'CDP 会话已关闭'));
    try { this.ws.close(); } catch {}
  }
}

export function findEdge({ env = process.env, existsSyncImpl = existsSync } = {}) {
  const candidates = [
    env.EDGE_PATH,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  ];
  return candidates.find((path) => path && existsSyncImpl(path)) || null;
}

function readEdgeCdpEndpoint(profileDir, { readFileSyncImpl = readFileSync } = {}) {
  const [port, browserPath] = String(readFileSyncImpl(resolve(profileDir, 'DevToolsActivePort'), 'utf8')).trim().split(/\r?\n/);
  const numericPort = Number(port);
  if (!/^\d{1,5}$/.test(port || '') || !Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65_535) {
    throw cdpError('INVALID_CDP_ENDPOINT', 'Edge 动态调试端点无效');
  }
  return validateLocalDevToolsUrl(`ws://127.0.0.1:${numericPort}${browserPath}`);
}

export function validateLocalDevToolsUrl(value) {
  let url;
  try { url = new URL(String(value || '')); } catch { throw cdpError('INVALID_CDP_ENDPOINT', 'Edge 动态调试端点无效'); }
  const loopback = ['127.0.0.1', '[::1]', '::1'].includes(url.hostname);
  const port = Number(url.port);
  if (url.protocol !== 'ws:' || !loopback || url.username || url.password || url.search || url.hash
    || !Number.isInteger(port) || port < 1 || port > 65_535
    || !/^\/devtools\/browser\/[A-Za-z0-9._-]+$/.test(url.pathname)) {
    throw cdpError('INVALID_CDP_ENDPOINT', 'Edge 动态调试端点必须是本机浏览器端点');
  }
  return url.href;
}

async function assertPlainFile(path, { lstatImpl = lstat } = {}) {
  const stats = await lstatImpl(path);
  if (stats?.isSymbolicLink?.() || stats?.isReparsePoint?.() || stats?.reparsePoint === true) {
    throw cdpError('PROFILE_REPARSE_POINT', 'Profile 路径包含符号链接或重解析点');
  }
  if (!stats?.isFile?.()) throw cdpError('INVALID_CDP_ENDPOINT', 'DevToolsActivePort 不是普通文件');
}

async function assertPlainSubtree(path, { lstatImpl = lstat, readdirImpl = readdir } = {}) {
  let stats;
  try { stats = await lstatImpl(path); } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  if (stats?.isSymbolicLink?.() || stats?.isReparsePoint?.() || stats?.reparsePoint === true) {
    throw cdpError('PROFILE_REPARSE_POINT', 'GPU 缓存路径包含符号链接或重解析点');
  }
  if (!stats.isDirectory()) return;
  for (const entry of await readdirImpl(path, { withFileTypes: true })) {
    await assertPlainSubtree(join(path, entry.name), { lstatImpl, readdirImpl });
  }
}

async function assertPlainCachePath(profileDir, relativePath, deps = {}) {
  const { lstatImpl = lstat } = deps;
  const parts = relativePath.split('/');
  let current = profileDir;
  for (let index = 0; index < parts.length; index += 1) {
    current = join(current, parts[index]);
    let stats;
    try { stats = await lstatImpl(current); } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    if (stats?.isSymbolicLink?.() || stats?.isReparsePoint?.() || stats?.reparsePoint === true) {
      throw cdpError('PROFILE_REPARSE_POINT', 'GPU 缓存路径包含符号链接或重解析点');
    }
    if (index < parts.length - 1 && !stats.isDirectory()) {
      throw cdpError('PROFILE_NOT_DIRECTORY', 'GPU 缓存路径组件不是目录');
    }
  }
  await assertPlainSubtree(current, deps);
}

async function assertGpuCachePaths(profileDir, deps = {}) {
  for (const child of GPU_CACHE_PATHS) await assertPlainCachePath(profileDir, child, deps);
}

export async function readAccountEdgeCdpEndpoint({ accountsRoot, accountId } = {}, deps = {}) {
  const profileDir = await assertSafeAccountProfilePath({ accountsRoot, accountId }, {
    lstatImpl: deps.lstatImpl,
  });
  await assertPlainFile(resolve(profileDir, 'DevToolsActivePort'), deps);
  return readEdgeCdpEndpoint(accountProfileDir(accountsRoot, accountId), deps);
}

export function isSameTargetUrl(actualUrl, targetUrl) {
  try {
    return new URL(actualUrl).href === new URL(targetUrl).href;
  } catch {
    return false;
  }
}

function normalizedTargetUrl(value) {
  let target;
  try { target = new URL(String(value || '')); } catch { throw cdpError('INVALID_TARGET_URL', '浏览器目标地址无效'); }
  if (target.protocol !== 'https:') throw cdpError('INVALID_TARGET_URL', '浏览器目标地址必须使用 HTTPS');
  return target.href;
}

function createCdpFactory(deps) {
  return deps.createCdp || ((url) => new Cdp(url, {
    WebSocketImpl: deps.WebSocketImpl,
    commandTimeoutMs: deps.commandTimeoutMs,
    connectTimeoutMs: deps.connectTimeoutMs,
  }));
}

async function assertMicrosoftEdge(cdp) {
  const version = await cdp.send('Browser.getVersion');
  if (!/(?:^|\s)(?:Edg|Microsoft Edge)[\/\s]/i.test(String(version?.product || ''))) {
    throw cdpError('NOT_MICROSOFT_EDGE', '调试端点不是 Microsoft Edge');
  }
  return version;
}

async function connectEdgeEndpoint(profileDir, profileGuard, deps = {}) {
  await profileGuard({ allowMissing: false });
  await assertPlainFile(resolve(profileDir, 'DevToolsActivePort'), deps);
  const endpoint = readEdgeCdpEndpoint(profileDir, deps);
  const cdp = createCdpFactory(deps)(endpoint);
  try {
    await cdp.open();
    await assertMicrosoftEdge(cdp);
    await cdp.send('Target.getTargets');
    return { cdp };
  } catch (error) {
    cdp.close();
    throw error;
  }
}

function clearGpuCaches(profileDir, { rmSyncImpl = rmSync } = {}) {
  for (const child of GPU_CACHE_PATHS) {
    try { rmSyncImpl(resolve(profileDir, child), { recursive: true, force: true }); } catch {}
  }
}

async function waitForExit(child, timeoutMs = 5_000) {
  if (!child || child.exitCode !== null) return;
  await Promise.race([
    new Promise((done) => child.once?.('exit', done)),
    new Promise((done) => setTimeout(done, timeoutMs)),
  ]);
}

function waitForSpawnEndpoint(browser, timeoutMs = EDGE_START_TIMEOUT_MS) {
  return new Promise((resolveEndpoint, rejectEndpoint) => {
    let settled = false;
    const timer = setTimeout(() => finish(rejectEndpoint, cdpError('EDGE_START_TIMEOUT', 'Edge CDP 启动超时')), timeoutMs);
    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      settle(value);
    };
    browser.stderr?.on?.('data', (chunk) => {
      const match = String(chunk).match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        try { finish(resolveEndpoint, validateLocalDevToolsUrl(match[1])); }
        catch (error) { finish(rejectEndpoint, error); }
      }
    });
    browser.once?.('error', (error) => finish(rejectEndpoint, cdpError('EDGE_START_FAILED', 'Edge 启动失败', error)));
    browser.once?.('exit', () => finish(rejectEndpoint, cdpError('EDGE_EXITED', 'Edge 在 CDP 连接前退出')));
  });
}

async function prepareTaskEdgeProfile(profileDir, profileGuard, deps) {
  await profileGuard({ allowMissing: true });
  (deps.mkdirSyncImpl || mkdirSync)(profileDir, { recursive: true });
  await profileGuard({ allowMissing: false });
  // ponytail: validate cache subtrees before recursive cleanup so junctions cannot redirect deletion.
  await assertGpuCachePaths(profileDir, deps);
  clearGpuCaches(profileDir, deps);
}

function spawnTaskEdge(edgePath, profileDir, options, deps) {
  return (deps.spawnImpl || spawn)(edgePath, [
    `--user-data-dir=${profileDir}`,
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--disable-default-apps',
    '--disable-extensions',
    '--disable-component-extensions-with-background-pages',
    '--disable-gpu',
    `--window-size=${options.width},${options.height}`,
    options.targetUrl,
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
}

async function startEdgeForProfile(options, profileDir, profileGuard, deps = {}) {
  const platform = getPlatform(options.platform);
  if (options.targetUrl != null && normalizedTargetUrl(options.targetUrl) !== platform.url) {
    throw cdpError('TARGET_OVERRIDE_FORBIDDEN', '不允许覆盖平台固定入口');
  }
  const targetUrl = platform.url;
  const normalized = {
    targetUrl,
    width: Number.isInteger(options.width) && options.width >= 800 ? options.width : 1440,
    height: Number.isInteger(options.height) && options.height >= 600 ? options.height : 900,
  };
  let browser = null;
  let connection = null;
  try { connection = await connectEdgeEndpoint(profileDir, profileGuard, deps); } catch (error) {
    if (['PROFILE_REPARSE_POINT', 'PROFILE_NOT_DIRECTORY', 'NOT_MICROSOFT_EDGE'].includes(error?.code)) throw error;
  }

  if (!connection) {
    const edgePath = findEdge(deps);
    if (!edgePath) throw cdpError('EDGE_NOT_FOUND', '未找到 Microsoft Edge，可通过 EDGE_PATH 指定路径');
    await prepareTaskEdgeProfile(profileDir, profileGuard, deps);
    browser = spawnTaskEdge(edgePath, profileDir, normalized, deps);
    try {
      const endpoint = await waitForSpawnEndpoint(browser, deps.edgeStartTimeoutMs);
      const cdp = createCdpFactory(deps)(endpoint);
      await cdp.open();
      await assertMicrosoftEdge(cdp);
      connection = { cdp };
    } catch (error) {
      if (browser.exitCode === null && !browser.killed) browser.kill();
      await waitForExit(browser);
      throw error;
    }
  }

  const { cdp } = connection;
  try {
    const { targetInfos = [] } = await cdp.send('Target.getTargets');
    let page = targetInfos.find((target) => target.type === 'page' && isSameTargetUrl(target.url, targetUrl));
    let createdTarget = false;
    if (!page) {
      const created = await cdp.send('Target.createTarget', { url: targetUrl });
      page = { targetId: created.targetId, url: targetUrl };
      createdTarget = true;
    }
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
    await cdp.send('Target.activateTarget', { targetId: page.targetId });
    const session = {
      browser,
      cdp,
      sessionId,
      targetId: page.targetId,
      targetUrl,
      profileDir,
      accountId: assertAccountId(options.accountId),
      platform: platform.id,
      owned: Boolean(browser),
      reusedBrowser: !browser,
      createdTarget,
      detached: false,
    };
    session.focus = async () => {
      const { targetInfos: targets } = await cdp.send('Target.getTargets');
      const current = targets.find(({ targetId }) => targetId === session.targetId);
      if (!current || !current.url.startsWith(`${platform.origin}/`)) {
        const { targetId } = await cdp.send('Target.createTarget', { url: targetUrl });
        const attached = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
        session.targetId = targetId;
        session.sessionId = attached.sessionId;
      }
      await cdp.send('Target.activateTarget', { targetId: session.targetId });
    };
    session.close = () => leaveEdgeRunning(session);
    if (browser) OWNED_SESSIONS.add(session);
    return session;
  } catch (error) {
    cdp.close();
    if (browser && browser.exitCode === null && !browser.killed) browser.kill();
    await waitForExit(browser);
    throw error;
  }
}

async function startAccountEdgeOnce(options, deps = {}) {
  if ('profile' in options || 'profileDir' in options) throw cdpError('PROFILE_OVERRIDE_FORBIDDEN', '不允许指定任意 Profile 路径');
  const profileDir = accountProfileDir(options.accountsRoot, options.accountId);
  const profileGuard = ({ allowMissing }) => assertSafeAccountProfilePath({
    accountsRoot: options.accountsRoot,
    accountId: options.accountId,
  }, { allowMissing, lstatImpl: deps.lstatImpl });
  return startEdgeForProfile(options, profileDir, profileGuard, deps);
}

async function withTwoAttempts(options, deps, defaultAttempt) {
  const attempt = deps.startOnceImpl || defaultAttempt;
  let lastError;
  for (let index = 0; index < 2; index += 1) {
    try { return await attempt(options, deps); } catch (error) {
      lastError = error;
      if (index === 0) await (deps.sleepImpl || ((ms) => new Promise((done) => setTimeout(done, ms))))(1_000);
    }
  }
  throw lastError;
}

export async function startAccountEdge(options = {}, deps = {}) {
  return withTwoAttempts(options, deps, startAccountEdgeOnce);
}

export async function startRestoreEdge({ restore, platform, targetUrl, width, height } = {}, deps = {}) {
  const profileDir = temporaryRestoreProfileDir(restore);
  const options = { accountId: restore.accountId, platform, targetUrl, width, height };
  const profileGuard = () => assertSafeRestoreProfilePath(restore, { lstatImpl: deps.lstatImpl });
  const attempt = async (current, currentDeps) => startEdgeForProfile(current, profileDir, profileGuard, currentDeps);
  return withTwoAttempts(options, deps, deps.startOnceImpl || attempt);
}

export function leaveEdgeRunning(session) {
  if (!session || session.detached) return;
  session.detached = true;
  session.cdp?.close?.();
  session.browser?.stderr?.destroy?.();
  session.browser?.unref?.();
}

export async function closeOwnedEdge(session) {
  if (!session || !OWNED_SESSIONS.has(session)) {
    session?.cdp?.close?.();
    return false;
  }
  OWNED_SESSIONS.delete(session);
  try {
    if (!session.detached) await session.cdp.send('Browser.close').catch(() => {});
  } finally {
    session.cdp?.close?.();
    if (session.browser && session.browser.exitCode === null && !session.browser.killed) session.browser.kill();
    await waitForExit(session.browser);
    session.detached = true;
  }
  return true;
}

export async function isAccountEdgeRunning({ accountsRoot, accountId } = {}, deps = {}) {
  const profileDir = accountProfileDir(accountsRoot, accountId);
  const profileGuard = ({ allowMissing }) => assertSafeAccountProfilePath({ accountsRoot, accountId }, {
    allowMissing,
    lstatImpl: deps.lstatImpl,
  });
  let connection;
  try {
    connection = await connectEdgeEndpoint(profileDir, profileGuard, deps);
    return true;
  } catch {
    return false;
  } finally {
    connection?.cdp?.close?.();
  }
}
