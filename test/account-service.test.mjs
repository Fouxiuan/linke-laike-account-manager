import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { AccountService } from '../desktop/account-service.mjs';
import { AccountStore } from '../desktop/account-store.mjs';
import { captureAuthState, normalizeAuthState, validatePlatformSession } from '../desktop/platforms.mjs';
import {
  accountProfileDir as realAccountProfileDir,
  beginAccountProfileRemoval as realBeginProfileRemoval,
  finalizeAccountProfileRemoval as realFinalizeProfileRemoval,
  rollbackAccountProfileRemoval as realRollbackProfileRemoval,
} from '../desktop/profile-ops.mjs';

const A = '00000000-0000-4000-8000-000000000001';
const B = '00000000-0000-4000-8000-000000000002';

function coded(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function account(id, { platform = 'laike', active = false } = {}) {
  return {
    id, platform, alias: id === A ? '甲' : '乙', status: 'ready', active,
    created_at: '2026-09-09T00:00:00.000Z', updated_at: '2026-09-09T00:00:00.000Z',
  };
}

function harness({
  accounts = [account(A, { active: true }), account(B)],
  startAccount,
  startRestore,
  validate,
  validateLogin,
  commitRestore,
  readSnapshot,
  capture,
} = {}) {
  const state = {
    accounts: accounts.map((item) => ({ ...item })),
    snapshots: new Map(accounts.map((item) => [item.id, { platform: item.platform, cookies: [{ name: 'sessionid_ls', value: item.id }], origins: [] }])),
    commits: [], setActive: [], closed: [], left: [], progress: [], restores: [], authRestores: [], discards: [], rollbacks: [],
    formal: new Map(accounts.map((item) => [item.id, `formal:${item.id}`])),
  };
  const store = {
    async list() { return state.accounts.map((item) => ({ ...item })); },
    async get(id) { return state.accounts.find((item) => item.id === id) ? { ...state.accounts.find((item) => item.id === id) } : null; },
    async create(input) {
      const created = { ...account(B, { platform: input.platform }), alias: input.alias, status: 'login_required', active: false };
      state.accounts.push(created);
      return { ...created };
    },
    async readSnapshot(id) {
      state.snapshotReads = (state.snapshotReads || 0) + 1;
      if (readSnapshot) return readSnapshot(id, state);
      return structuredClone(state.snapshots.get(id) || null);
    },
    async validateLogin(id, identity) {
      if (validateLogin) return validateLogin(id, identity, state);
      return this.get(id);
    },
    async commitLogin(id, candidate) {
      state.commits.push([id, structuredClone(candidate)]);
      state.snapshots.set(id, structuredClone(candidate.snapshot));
      const found = state.accounts.find((item) => item.id === id);
      found.status = 'ready';
      return { ...found };
    },
    async setActive(id) {
      state.setActive.push(id);
      for (const item of state.accounts) item.active = item.id === id;
      return this.get(id);
    },
    async setAlias(id, alias) {
      const found = state.accounts.find((item) => item.id === id);
      found.alias = alias;
      return { ...found };
    },
    async markLoginRequired(id) {
      const found = state.accounts.find((item) => item.id === id);
      found.status = 'login_required';
      if (found.active) found.active = false;
      return { ...found };
    },
    async removeSession(id, { stage, finalize } = {}) {
      const staged = stage ? await stage() : undefined;
      if (finalize) await finalize(staged);
      const found = state.accounts.find((item) => item.id === id);
      found.status = 'removed';
      found.active = false;
      state.snapshots.delete(id);
      return { ...found };
    },
  };
  const deps = {
    store,
    accountsRoot: 'C:\\account-tests',
    getPlatform: (platform) => ({ id: platform, url: platform === 'laike' ? 'https://life.douyin.com/' : 'https://www.life-partner.cn/vmok/' }),
    accountProfileDir: (_root, id) => `profile:${id}`,
    startAccountEdge: startAccount || (async ({ accountId }) => ({ accountId, profileDir: `profile:${accountId}`, owned: true, kind: 'canonical' })),
    startRestoreEdge: startRestore || (async ({ restore }) => ({ accountId: restore.accountId, profileDir: restore.temporaryDir, owned: true, kind: 'restore' })),
    leaveEdgeRunning: async (session) => { state.left.push(session); session.detached = true; },
    closeOwnedEdge: async (session) => {
      if (session.owned !== true) return false;
      state.closed.push(session);
      session.detached = true;
      return true;
    },
    isAccountEdgeRunning: async () => false,
    validatePlatformSession: validate || (async (platform, session) => {
      assert.equal(typeof platform, 'string');
      return {
        platform,
        authenticated: true,
        rootAccountId: '12345678',
        loginIdentity: { user_id: session.accountId === A ? 'user-a' : 'user-b' },
      };
    }),
    captureAuthState: capture || (async (platform, session) => {
      assert.equal(typeof platform, 'string');
      return {
        platform,
        cookies: [{ name: 'sessionid_ls', domain: '.life.douyin.com', path: '/', value: session.accountId }],
        origins: [{ origin: 'https://life.douyin.com', localStorage: [{ name: 'root_life_account_id', value: '12345678' }] }],
        cookieFingerprint: `fingerprint:${session.accountId}`,
      };
    }),
    restoreAuthState: async (platform, session, snapshot) => {
      assert.equal(typeof platform, 'string');
      assert.ok(session);
      assert.ok(snapshot);
      state.authRestores.push({ platform, session, snapshot });
      return { restored: true };
    },
    beginProfileRestore: async ({ accountId }) => {
      const restore = { accountId, temporaryDir: `restore:${accountId}`, profileDir: `profile:${accountId}`, hadProfile: true };
      state.restores.push(restore);
      return restore;
    },
    commitProfileRestore: commitRestore || (async (restore, { validate: check }) => {
      if (!await check({ path: restore.temporaryDir })) throw coded('PROFILE_VALIDATION_FAILED');
      state.formal.set(restore.accountId, `candidate:${restore.accountId}`);
      return { ...restore, committed: true };
    }),
    rollbackProfileRestore: async (restore) => {
      state.rollbacks.push(restore);
      state.formal.set(restore.accountId, `formal:${restore.accountId}`);
      return { ...restore, rolledBack: true };
    },
    finalizeProfileRestore: async () => {},
    discardProfileRestore: async (restore) => { state.discards.push(restore); },
    beginAccountProfileRemoval: async ({ accountId }) => ({ accountId, staged: true }),
    rollbackAccountProfileRemoval: async () => {},
    finalizeAccountProfileRemoval: async () => {},
    emitProgress: (progress) => state.progress.push(progress),
    waitImpl: async () => { throw new Error('test should not poll'); },
  };
  if (validate !== validatePlatformSession) {
    const probe = deps.validatePlatformSession;
    deps.validatePlatformSession = async (platform, session, options) => {
      const snapshot = platform === 'laike' ? await deps.captureAuthState(platform, session) : undefined;
      return { ...await probe(platform, session, options), snapshot };
    };
  }
  return { service: new AccountService(deps), state };
}

test('目标 Edge 启动失败不会改变活动账号', async () => {
  const { service, state } = harness({ startAccount: async () => { throw coded('EDGE_EXITED'); } });
  await assert.rejects(service.switch({ id: B }), (error) => error.code === 'EDGE_START_FAILED');
  assert.equal(state.accounts.find((item) => item.active).id, A);
  assert.deepEqual(state.setActive, []);
});

test('登录后关闭 Edge 再次访问应重开原 Profile，而非用断开的会话恢复快照', async () => {
  const { service, state } = harness({ accounts: [account(A, { active: true })] });
  const added = await service.add({ platform: 'linke', alias: '测试' });
  const old = service.sessions.get(added.id);
  old.cdp = { closed: true, send: async () => { throw coded('CDP_CLOSED'); } };
  old.focus = () => old.cdp.send('Target.getTargets');
  const validate = service.validatePlatformSession;
  service.validatePlatformSession = (platform, session, options) => session === old
    ? { authenticated: false } : validate(platform, session, options);
  service.startRestoreEdge = async () => { throw coded('CDP_COMMAND_FAILED'); };
  const result = await service.switch({ id: added.id });
  assert.equal(result.active, true);
  assert.notEqual(service.sessions.get(added.id), old);
  assert.equal(state.snapshotReads || 0, 0);
  assert.equal(state.restores.length, 0);
});

test('错误来客身份重登不替换旧 Profile 或快照', async () => {
  const { service, state } = harness({
    validateLogin: async () => { throw coded('LAIKE_IDENTITY_MISMATCH'); },
  });
  const before = structuredClone(state.snapshots.get(B));
  await assert.rejects(service.relogin({ id: B }), (error) => error.code === 'LAIKE_IDENTITY_MISMATCH');
  assert.equal(state.formal.get(B), `formal:${B}`);
  assert.deepEqual(state.snapshots.get(B), before);
  assert.equal(state.commits.length, 0);
  assert.equal(state.discards.length, 1);
});

test('切换后不关闭无法确认归属的上一个 Edge', async () => {
  const { service, state } = harness();
  const previous = { accountId: A, profileDir: `profile:${A}`, owned: false, kind: 'canonical' };
  service.sessions.set(A, previous);
  service.liveSessions.add(previous);
  await service.switch({ id: B });
  assert.equal(state.accounts.find((item) => item.active).id, B);
  assert.equal(state.closed.includes(previous), false);
  assert.equal(state.left.includes(previous), true);
  assert.equal(state.progress.some((item) => item.accountId === A && item.phase === 'warning'), true);
});

test('快照在临时 Profile 验证失败时保持正式 Profile 不变', async () => {
  const { service, state } = harness({
    validate: async () => ({ authenticated: false }),
  });
  await assert.rejects(service.switch({ id: B }), (error) => error.code === 'PROFILE_RECOVERY_FAILED');
  assert.equal(state.formal.get(B), `formal:${B}`);
  assert.equal(state.accounts.some((item) => item.id === A && item.active), true);
  assert.deepEqual(state.setActive, []);
  assert.equal(state.discards.length, 1);
});

test('替换后的正式 Profile 在线复验失败会回滚', async () => {
  const { service, state } = harness({
    validate: async (_platform, session) => session.kind === 'restore'
      ? { authenticated: true, rootAccountId: '12345678', loginIdentity: { user_id: 'user-b' } }
      : { authenticated: false },
  });
  await assert.rejects(service.switch({ id: B }), (error) => error.code === 'PROFILE_RECOVERY_FAILED');
  assert.equal(state.formal.get(B), `formal:${B}`);
  assert.equal(state.rollbacks.length, 1);
  assert.deepEqual(state.authRestores.map(({ session }) => session.kind), ['restore', 'canonical']);
  assert.equal(state.accounts.find((item) => item.active).id, A);
  assert.deepEqual(state.setActive, []);
});

test('正式 Profile 在线有效时不读取损坏的旧快照', async () => {
  const { service, state } = harness({
    readSnapshot: async () => { throw coded('SECURE_STORE_CORRUPT'); },
  });
  await service.switch({ id: B });
  assert.equal(state.accounts.find((item) => item.active).id, B);
  assert.equal(state.snapshotReads || 0, 0);
  assert.equal(state.commits.some(([id]) => id === B), true);
});

test('应用退出中断登录时只断开 CDP 并保留 Edge', async () => {
  let opened;
  const openedPromise = new Promise((resolve) => { opened = resolve; });
  const { service, state } = harness({
    accounts: [account(A, { active: true })],
    startAccount: async ({ accountId }) => {
      const session = { accountId, profileDir: `profile:${accountId}`, owned: true, kind: 'canonical' };
      opened();
      return session;
    },
    validate: async () => ({ authenticated: false }),
  });
  const adding = service.add({ platform: 'linke', alias: '新林客' });
  await openedPromise;
  const shuttingDown = service.shutdown();
  await assert.rejects(adding, (error) => error.code === 'LOGIN_CANCELLED');
  await shuttingDown;
  assert.equal(state.closed.length, 0);
  assert.equal(state.left.length, 1);
});

test('验证后抓取期间来客身份变化不覆盖旧账号', async () => {
  let validations = 0;
  const { service, state } = harness({
    validate: async () => {
      validations += 1;
      const user = validations === 1 ? 'user-b' : 'user-a';
      return { authenticated: true, rootAccountId: '12345678', loginIdentity: { user_id: user } };
    },
    capture: async (platform) => ({
      platform,
      cookies: [{ name: 'sessionid_ls', value: validations ? 'session-a' : 'session-b' }],
      origins: [{ origin: 'https://life.douyin.com', localStorage: [{ name: 'root_life_account_id', value: '12345678' }] }],
    }),
  });
  const before = structuredClone(state.snapshots.get(B));
  await assert.rejects(service.switch({ id: B }), (error) => error.code === 'SESSION_CHANGED_DURING_CAPTURE');
  assert.deepEqual(state.snapshots.get(B), before);
  assert.equal(state.commits.length, 0);
  assert.equal(state.accounts.find((item) => item.active).id, A);
});

test('同一来客子账号切换时，普通 Cookie 刷新及登录 Cookie 续期不影响身份', async () => {
  let reads = 0;
  const { service, state } = harness({
    capture: async () => normalizeAuthState('laike', {
      cookies: [
        { name: 'sessionid_ls', value: 'same-session', domain: '.douyin.com', expires: 2100000000 + ++reads },
        { name: 'analytics', value: String(reads), domain: '.douyin.com' },
      ],
      origins: [{ origin: 'https://life.douyin.com', localStorage: [
        { name: 'root_life_account_id', value: reads === 1 ? '{"id":"12345678"}' : '12345678' },
      ] }],
    }),
  });
  assert.equal((await service.switch({ id: B })).active, true);
  assert.equal(state.commits.length, 1);
});

function laikeSwitchHarness({ available }) {
  let identityRequests = 0;
  const rootAccountId = '12345678';
  const { service, state } = harness({
    startAccount: async ({ accountId }) => ({
      accountId,
      cdp: {
        async send(method) {
          if (method === 'Network.getCookies') {
            return { cookies: [{ name: 'sessionid_ls', value: 'test-session', domain: '.douyin.com' }] };
          }
          return {};
        },
      },
      async evaluate(expression) {
        if (expression.includes('document.readyState')) return true;
        if (expression.includes('Object.entries(localStorage)')) {
          return {
            origin: 'https://life.douyin.com',
            localStorage: [{ name: 'root_life_account_id', value: rootAccountId }],
          };
        }
        assert.match(expression, /\/life\/gate\/v1\/user\/login_info\//);
        identityRequests++;
        return available && identityRequests === 1 ? { ok: true, userId: 'user-b' } : { ok: false, reason: 'request_failed' };
      },
    }),
    validate: validatePlatformSession,
    capture: captureAuthState,
  });

  return { service, state, requests: () => identityRequests };
}

test('来客切换使用同一次在线核验和快照，不受随后重复请求失败影响', async () => {
  const { service, state, requests } = laikeSwitchHarness({ available: true });
  assert.equal((await service.switch({ id: B })).active, true);
  assert.equal(state.commits[0][1].loginIdentity.user_id, 'user-b');
  assert.equal(state.snapshots.get(B).cookies[0].value, 'test-session');
  assert.equal(requests(), 1);
});

test('来客首次身份请求不可用时保留账号状态和快照', async () => {
  const { service, state } = laikeSwitchHarness({ available: false });
  const before = structuredClone(state.snapshots.get(B));
  await assert.rejects(service.switch({ id: B }), { code: 'SESSION_NOT_CONFIRMED' });
  assert.deepEqual(state.snapshots.get(B), before);
  assert.deepEqual(state.setActive, []);
  assert.equal(state.restores.length, 0);
  assert.equal(state.accounts.find(item => item.id === B).status, 'ready');
});

for (const stable of [true, false]) {
  test(stable ? '来客登录凭据轮换一次后重新验证再保存' : '来客登录凭据持续变化时保留旧快照和活动账号', async () => {
    let reads = 0;
    const { service, state } = harness({ capture: async () => {
      reads++;
      return normalizeAuthState('laike', {
        cookies: [{ name: 'sessionid_ls', domain: '.douyin.com', value: String(stable ? Math.min(reads, 2) : reads) }],
        origins: [{ origin: 'https://life.douyin.com', localStorage: [{ name: 'root_life_account_id', value: '12345678' }] }],
      });
    } });
    const previous = structuredClone(state.snapshots.get(B));
    if (stable) {
      await service.switch({ id: B });
      assert.equal(state.snapshots.get(B).cookies[0].value, '2');
      assert.deepEqual(state.setActive, [B]);
    } else {
      await assert.rejects(service.switch({ id: B }), { code: 'SESSION_CAPTURE_UNSTABLE' });
      assert.deepEqual(state.snapshots.get(B), previous);
      assert.deepEqual(state.setActive, []);
    }
    assert.equal(reads, 4);
  });
}

test('已移除或清理中的账号不可直接访问', async () => {
  let starts = 0;
  const removed = account(B);
  removed.status = 'removed';
  const pending = account(A, { active: false });
  pending.status = 'error';
  const { service } = harness({
    accounts: [pending, removed],
    startAccount: async () => { starts += 1; throw new Error('must not start'); },
  });
  await assert.rejects(service.switch({ id: B }), (error) => error.code === 'LOGIN_REQUIRED');
  await assert.rejects(service.relogin({ id: A }), (error) => error.code === 'ACCOUNT_REMOVAL_PENDING');
  assert.equal(starts, 0);
});

test('已移除账号可以通过全新 Profile 重新登录', async () => {
  const removed = account(B);
  removed.status = 'removed';
  const { service, state } = harness({ accounts: [removed] });
  const result = await service.relogin({ id: B });
  assert.equal(result.status, 'ready');
  assert.equal(result.active, true);
  assert.equal(state.restores.length, 1);
  assert.equal(state.commits.some(([id]) => id === B), true);
});

test('删除在 stage 后崩溃可由新 service/store 续清原 tombstone', async (t) => {
  class MemorySecureStore {
    values = new Map();
    async read(key) { return this.values.has(key) ? structuredClone(this.values.get(key)) : null; }
    async write(key, value) { this.values.set(key, structuredClone(value)); }
    async remove(key) { this.values.delete(key); }
  }
  const secureStore = new MemorySecureStore();
  const firstStore = new AccountStore({ secureStore, idFactory: () => B });
  const created = await firstStore.create({ platform: 'linke', alias: '崩溃续清' });
  await firstStore.commitLogin(created.id, { snapshot: { cookies: [{ value: 'encrypted-by-real-store' }] } });
  const accountsRoot = await mkdtemp(join(tmpdir(), 'account-removal-resume-'));
  t.after(() => rm(accountsRoot, { recursive: true, force: true }));
  const profile = realAccountProfileDir(accountsRoot, created.id);
  await mkdir(profile, { recursive: true });
  await writeFile(join(profile, 'fixture.txt'), 'profile fixture');

  await assert.rejects(firstStore.removeSession(created.id, {
    stage: async () => {
      await realBeginProfileRemoval({ accountsRoot, accountId: created.id, isProfileRunning: async () => false });
      throw new Error('simulated crash after stage');
    },
  }), /simulated crash/);

  const secondStore = new AccountStore({ secureStore });
  const replacement = harness({ accounts: [] }).service;
  Object.assign(replacement, {
    store: secondStore,
    accountsRoot,
    accountProfileDir: realAccountProfileDir,
    beginAccountProfileRemoval: realBeginProfileRemoval,
    finalizeAccountProfileRemoval: realFinalizeProfileRemoval,
    rollbackAccountProfileRemoval: realRollbackProfileRemoval,
  });
  const removed = await replacement.removeSession({ id: created.id });
  assert.equal(removed.status, 'removed');
  assert.equal((await secondStore.get(created.id)).status, 'removed');
  assert.equal(await secondStore.readSnapshot(created.id), null);
  assert.equal((await readdir(accountsRoot)).some((name) => name.startsWith(`.deleted-${created.id}`)), false);
});
