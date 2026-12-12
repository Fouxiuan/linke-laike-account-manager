import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { lstat, mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';

import {
  CDP_COMMAND_TIMEOUT_MS,
  Cdp,
  closeOwnedEdge,
  isSameTargetUrl,
  readAccountEdgeCdpEndpoint,
  startAccountEdge,
  startRestoreEdge,
  validateLocalDevToolsUrl,
} from '../desktop/edge-cdp.mjs';
import { accountProfileDir, beginProfileRestore } from '../desktop/profile-ops.mjs';

const ACCOUNT_ID = '00000000-0000-4000-8000-000000000001';
const OPERATION_ID = '00000000-0000-4000-8000-000000000002';

function tempRoot() {
  return mkdtemp(join(tmpdir(), 'edge-cdp-test-'));
}

class NeverOpenSocket {
  static OPEN = 1;

  constructor() {
    this.readyState = 0;
  }

  close() {
    this.readyState = 3;
  }
}

class SilentOpenSocket {
  static OPEN = 1;

  constructor() {
    this.readyState = SilentOpenSocket.OPEN;
    this.sent = [];
  }

  send(value) {
    this.sent.push(value);
  }

  close() {
    this.readyState = 3;
  }
}

function fakeChild(endpoint = 'ws://127.0.0.1:49631/devtools/browser/fixture') {
  const child = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stderr.destroyed = false;
  child.stderr.destroy = () => { child.stderr.destroyed = true; };
  child.exitCode = null;
  child.killed = false;
  child.unrefCalled = false;
  child.unref = () => { child.unrefCalled = true; };
  child.kill = () => {
    if (child.killed) return true;
    child.killed = true;
    child.exitCode = 0;
    queueMicrotask(() => child.emit('exit', 0));
    return true;
  };
  child.emitEndpoint = () => child.stderr.emit('data', `DevTools listening on ${endpoint}\n`);
  return child;
}

function spawnHarness(targetUrl = 'https://www.life-partner.cn/vmok/') {
  const calls = [];
  const commands = [];
  const child = fakeChild();
  const cdp = {
    closed: false,
    async open() { return this; },
    async send(method, params, sessionId) {
      commands.push({ method, params, sessionId });
      if (method === 'Browser.getVersion') return { product: 'Microsoft Edge/140.0.0.0' };
      if (method === 'Target.getTargets') {
        return { targetInfos: [{ type: 'page', targetId: 'target-1', url: targetUrl }] };
      }
      if (method === 'Target.attachToTarget') return { sessionId: 'session-1' };
      return {};
    },
    close() { this.closed = true; },
  };
  return {
    child,
    cdp,
    calls,
    commands,
    deps: {
      env: { EDGE_PATH: 'C:/fixture/msedge.exe' },
      existsSyncImpl: () => true,
      rmSyncImpl: () => {},
      readFileSyncImpl: () => { const error = new Error('missing'); error.code = 'ENOENT'; throw error; },
      spawnImpl(path, args, options) {
        calls.push({ path, args, options });
        setImmediate(() => child.emitEndpoint());
        return child;
      },
      createCdp: () => cdp,
      edgeStartTimeoutMs: 50,
      sleepImpl: async () => {},
    },
  };
}

test('账号 Profile 只能从 accountsRoot 与严格 UUID 派生', async () => {
  const root = await tempRoot();
  assert.equal(accountProfileDir(root, ACCOUNT_ID), join(root, ACCOUNT_ID, 'edge-profile'));
  assert.throws(() => accountProfileDir(root, '../escape'), { code: 'INVALID_ACCOUNT_ID' });
  assert.throws(() => accountProfileDir(root, 'not-a-uuid'), { code: 'INVALID_ACCOUNT_ID' });
  assert.throws(() => accountProfileDir('C:\\', ACCOUNT_ID), { code: 'INVALID_ACCOUNTS_ROOT' });
});

test('DevToolsActivePort 动态端点按账号 Profile 读取并校验', async () => {
  const root = await tempRoot();
  const profile = accountProfileDir(root, ACCOUNT_ID);
  await mkdir(profile, { recursive: true });
  await writeFile(join(profile, 'DevToolsActivePort'), '49631\n/devtools/browser/fixture\n');
  assert.equal(await readAccountEdgeCdpEndpoint({ accountsRoot: root, accountId: ACCOUNT_ID }),
    'ws://127.0.0.1:49631/devtools/browser/fixture');
  await writeFile(join(profile, 'DevToolsActivePort'), '0\n/devtools/browser/fixture\n');
  await assert.rejects(readAccountEdgeCdpEndpoint({ accountsRoot: root, accountId: ACCOUNT_ID }), {
    code: 'INVALID_CDP_ENDPOINT',
  });
});

test('CDP 端点只允许 loopback 的标准 browser WebSocket', () => {
  assert.equal(validateLocalDevToolsUrl('ws://127.0.0.1:9222/devtools/browser/fixture-id'),
    'ws://127.0.0.1:9222/devtools/browser/fixture-id');
  assert.throws(() => validateLocalDevToolsUrl('ws://192.0.2.1:9222/devtools/browser/fixture-id'), {
    code: 'INVALID_CDP_ENDPOINT',
  });
  assert.throws(() => validateLocalDevToolsUrl('ws://user@127.0.0.1:9222/devtools/browser/fixture-id'), {
    code: 'INVALID_CDP_ENDPOINT',
  });
  assert.throws(() => validateLocalDevToolsUrl('ws://127.0.0.1:9222/devtools/page/fixture-id'), {
    code: 'INVALID_CDP_ENDPOINT',
  });
});

test('CDP WebSocket 连接与命令均有边界超时', async () => {
  assert.equal(CDP_COMMAND_TIMEOUT_MS, 30_000);
  const connecting = new Cdp('ws://127.0.0.1/fixture', {
    WebSocketImpl: NeverOpenSocket,
    connectTimeoutMs: 5,
  });
  await assert.rejects(connecting.open(), { code: 'CDP_CONNECT_TIMEOUT' });

  const connected = new Cdp('ws://127.0.0.1/fixture', {
    WebSocketImpl: SilentOpenSocket,
    commandTimeoutMs: 5,
  });
  await connected.open();
  await assert.rejects(connected.send('Target.getTargets'), { code: 'CDP_COMMAND_TIMEOUT' });
  connected.close();
});

test('失败启动最多尝试两次', async () => {
  let attempts = 0;
  await assert.rejects(startAccountEdge({
    accountsRoot: await tempRoot(), accountId: ACCOUNT_ID, platform: 'linke',
  }, {
    startOnceImpl: async () => {
      attempts += 1;
      const error = new Error('fixture failure');
      error.code = 'FIXTURE_FAILURE';
      throw error;
    },
    sleepImpl: async () => {},
  }), { code: 'FIXTURE_FAILURE' });
  assert.equal(attempts, 2);
});

test('启动参数绑定 loopback、使用动态端口和固定平台入口', async () => {
  const root = await tempRoot();
  const harness = spawnHarness();
  const session = await startAccountEdge({
    accountsRoot: root,
    accountId: ACCOUNT_ID,
    platform: 'linke',
  }, harness.deps);
  assert.equal(session.owned, true);
  assert.equal(session.reusedBrowser, false);
  assert.equal(session.targetUrl, 'https://www.life-partner.cn/vmok/');
  assert.equal(harness.calls.length, 1);
  assert.equal(harness.calls[0].args.includes('--remote-debugging-port=0'), true);
  assert.equal(harness.calls[0].args.includes('--disable-sync'), true);
  assert.equal(harness.calls[0].args.includes('--remote-debugging-address=127.0.0.1'), true);
  assert.equal(harness.calls[0].args.includes(`--user-data-dir=${accountProfileDir(root, ACCOUNT_ID)}`), true);
  assert.equal(harness.calls[0].args.at(-1), 'https://www.life-partner.cn/vmok/');
  assert.equal(harness.commands[0].method, 'Browser.getVersion');
  await session.focus();
  assert.deepEqual(harness.commands.at(-1).params, { targetId: 'target-1' });
  assert.equal(harness.commands.at(-1).method, 'Target.activateTarget');
  assert.equal(harness.commands.filter(({ method }) => method === 'Target.attachToTarget').length, 1);
  assert.equal(await closeOwnedEdge(session), true);
  assert.equal(harness.commands.some(({ method }) => method === 'Browser.close'), true);
  assert.equal(harness.child.killed, true);
});

test('重连端点不是 Microsoft Edge 时 fail-closed 且不清缓存或启动进程', async () => {
  const root = await tempRoot();
  const profile = accountProfileDir(root, ACCOUNT_ID);
  await mkdir(profile, { recursive: true });
  await writeFile(join(profile, 'DevToolsActivePort'), '49631\n/devtools/browser/fixture\n');
  let rmCalls = 0;
  let spawnCalls = 0;
  const cdp = {
    async open() {},
    async send(method) {
      if (method === 'Browser.getVersion') return { product: 'Chrome/140.0.0.0' };
      return {};
    },
    close() {},
  };
  await assert.rejects(startAccountEdge({
    accountsRoot: root, accountId: ACCOUNT_ID, platform: 'linke',
  }, {
    createCdp: () => cdp,
    rmSyncImpl: () => { rmCalls += 1; },
    spawnImpl: () => { spawnCalls += 1; return fakeChild(); },
    existsSyncImpl: () => true,
    sleepImpl: async () => {},
  }), { code: 'NOT_MICROSOFT_EDGE' });
  assert.equal(rmCalls, 0);
  assert.equal(spawnCalls, 0);
});

test('找不到 Edge 时不会先清理 Profile 缓存', async () => {
  const root = await tempRoot();
  let rmCalls = 0;
  await assert.rejects(startAccountEdge({
    accountsRoot: root, accountId: ACCOUNT_ID, platform: 'linke',
  }, {
    existsSyncImpl: () => false,
    rmSyncImpl: () => { rmCalls += 1; },
    sleepImpl: async () => {},
  }), { code: 'EDGE_NOT_FOUND' });
  assert.equal(rmCalls, 0);
});

test('任意 targetUrl 覆盖被拒绝', async () => {
  await assert.rejects(startAccountEdge({
    accountsRoot: await tempRoot(),
    accountId: ACCOUNT_ID,
    platform: 'linke',
    targetUrl: 'https://evil.test/',
  }, { sleepImpl: async () => {} }), { code: 'TARGET_OVERRIDE_FORBIDDEN' });
});

test('恢复启动只接受 profile-ops 签发的 opaque handle', async () => {
  const root = await tempRoot();
  const restore = await beginProfileRestore({ accountsRoot: root, accountId: ACCOUNT_ID }, {
    randomUUIDImpl: () => OPERATION_ID,
  });
  let received;
  const result = await startRestoreEdge({ restore, platform: 'laike' }, {
    startOnceImpl: async (options) => { received = options; return { fixture: true }; },
  });
  assert.deepEqual(result, { fixture: true });
  assert.equal(received.accountId, ACCOUNT_ID);
  assert.equal(received.platform, 'laike');
  await assert.rejects(startRestoreEdge({
    restore: { ...restore, temporaryDir: join(root, 'arbitrary') },
    platform: 'laike',
  }, {
    startOnceImpl: async () => ({ fixture: true }),
  }), { code: 'INVALID_RESTORE_PATH' });
});

test('canonical 与恢复 Profile 的路径组件遇到重解析点时在清理前失败', async () => {
  const root = await tempRoot();
  const canonical = accountProfileDir(root, ACCOUNT_ID);
  await mkdir(canonical, { recursive: true });
  let rmCalls = 0;
  let spawnCalls = 0;
  const reparseLstat = async (path) => {
    if (path === canonical) {
      return { isDirectory: () => true, isSymbolicLink: () => true, isReparsePoint: () => true };
    }
    return lstat(path);
  };
  await assert.rejects(startAccountEdge({
    accountsRoot: root, accountId: ACCOUNT_ID, platform: 'linke',
  }, {
    lstatImpl: reparseLstat,
    rmSyncImpl: () => { rmCalls += 1; },
    spawnImpl: () => { spawnCalls += 1; return fakeChild(); },
    existsSyncImpl: () => true,
    sleepImpl: async () => {},
  }), { code: 'PROFILE_REPARSE_POINT' });
  assert.equal(rmCalls, 0);
  assert.equal(spawnCalls, 0);

  const restoreRoot = await tempRoot();
  const restore = await beginProfileRestore({ accountsRoot: restoreRoot, accountId: ACCOUNT_ID }, {
    randomUUIDImpl: () => OPERATION_ID,
  });
  const restoreLstat = async (path) => {
    if (path === restore.temporaryDir) {
      return { isDirectory: () => true, isSymbolicLink: () => true, isReparsePoint: () => true };
    }
    return lstat(path);
  };
  await assert.rejects(startRestoreEdge({ restore, platform: 'laike' }, {
    lstatImpl: restoreLstat,
    rmSyncImpl: () => { rmCalls += 1; },
    spawnImpl: () => { spawnCalls += 1; return fakeChild(); },
    existsSyncImpl: () => true,
    sleepImpl: async () => {},
  }), { code: 'PROFILE_REPARSE_POINT' });
  assert.equal(rmCalls, 0);
  assert.equal(spawnCalls, 0);
});

test('GPU 缓存重解析点在 recursive rm 前被拒绝', async () => {
  const root = await tempRoot();
  const profile = accountProfileDir(root, ACCOUNT_ID);
  const cache = join(profile, 'Default', 'GPUCache');
  await mkdir(cache, { recursive: true });
  let rmCalls = 0;
  let spawnCalls = 0;
  await assert.rejects(startAccountEdge({
    accountsRoot: root, accountId: ACCOUNT_ID, platform: 'linke',
  }, {
    lstatImpl: async (path) => {
      if (path === cache) {
        return { isDirectory: () => true, isSymbolicLink: () => true, isReparsePoint: () => true };
      }
      return lstat(path);
    },
    rmSyncImpl: () => { rmCalls += 1; },
    spawnImpl: () => { spawnCalls += 1; return fakeChild(); },
    existsSyncImpl: () => true,
    sleepImpl: async () => {},
  }), { code: 'PROFILE_REPARSE_POINT' });
  assert.equal(rmCalls, 0);
  assert.equal(spawnCalls, 0);
});

test('GPU 缓存中间 Default 目录为重解析点时不调用 recursive rm', async () => {
  const root = await tempRoot();
  const profile = accountProfileDir(root, ACCOUNT_ID);
  const defaultDir = join(profile, 'Default');
  await mkdir(defaultDir, { recursive: true });
  let rmCalls = 0;
  let spawnCalls = 0;
  await assert.rejects(startAccountEdge({
    accountsRoot: root, accountId: ACCOUNT_ID, platform: 'linke',
  }, {
    lstatImpl: async (path) => {
      if (path === defaultDir) {
        return { isDirectory: () => true, isSymbolicLink: () => true, isReparsePoint: () => true };
      }
      return lstat(path);
    },
    rmSyncImpl: () => { rmCalls += 1; },
    spawnImpl: () => { spawnCalls += 1; return fakeChild(); },
    existsSyncImpl: () => true,
    sleepImpl: async () => {},
  }), { code: 'PROFILE_REPARSE_POINT' });
  assert.equal(rmCalls, 0);
  assert.equal(spawnCalls, 0);
});

test('未知所有权的会话绝不发送 Browser.close', async () => {
  const commands = [];
  let closed = false;
  const foreign = {
    owned: true,
    cdp: {
      async send(method) { commands.push(method); },
      close() { closed = true; },
    },
  };
  assert.equal(await closeOwnedEdge(foreign), false);
  assert.deepEqual(commands, []);
  assert.equal(closed, true);
});

test('target 匹配比较完整 URL 而非前缀', () => {
  assert.equal(isSameTargetUrl('https://life.douyin.com/', 'https://life.douyin.com/'), true);
  assert.equal(isSameTargetUrl('https://life.douyin.com.evil.test/', 'https://life.douyin.com/'), false);
  assert.equal(isSameTargetUrl('https://life.douyin.com/login', 'https://life.douyin.com/'), false);
});
