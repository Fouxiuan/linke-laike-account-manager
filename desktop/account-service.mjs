import { parseRootLifeAccountId } from './platforms.mjs';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PLATFORMS = new Set(['linke', 'laike']);
const PUBLIC_STATUSES = new Set(['ready', 'checking', 'login_required', 'removed', 'error']);

const SAFE_MESSAGES = new Map([
  ['ACCOUNT_PAYLOAD_INVALID', '请求参数无效'],
  ['ACCOUNT_ID_INVALID', '账号 ID 无效'],
  ['ACCOUNT_NOT_FOUND', '账号不存在'],
  ['ACCOUNT_PLATFORM_INVALID', '账号平台无效'],
  ['ACCOUNT_ALIAS_REQUIRED', '林客账号必须填写备注'],
  ['ACCOUNT_ALIAS_INVALID', '备注必须为 1–40 个字符'],
  ['ACCOUNT_ALIAS_DUPLICATE', '林客账号备注已存在'],
  ['LAIKE_IDENTITY_MISMATCH', '登录的来客子账号与该账号卡不匹配'],
  ['LAIKE_ACCOUNT_DUPLICATE', '该来客登录账号已存在'],
  ['LAIKE_IDENTITY_INVALID', '来客登录身份无效'],
  ['ACCOUNT_INDEX_INVALID', '账号索引损坏，原数据已保留'],
  ['ACCOUNT_SNAPSHOT_INVALID', '账号登录态损坏，原数据已保留'],
  ['SECURE_STORE_CORRUPT', '安全存储损坏，原数据已保留'],
  ['SECURE_STORAGE_UNAVAILABLE', 'Windows 安全存储不可用，已拒绝保存登录凭据'],
  ['LOGIN_CANCELLED', '已取消登录'],
  ['LOGIN_REQUIRED', '登录态已失效，请重新登录'],
  ['ACCOUNT_REMOVAL_PENDING', '登录态清理未完成，请重试移除登录态'],
  ['SESSION_CHANGED_DURING_CAPTURE', '登录身份在保存期间发生变化，已拒绝覆盖旧登录态'],
  ['SESSION_CAPTURE_UNSTABLE', '来客登录凭据仍在刷新，请稍后再访问。原登录态已保留'],
  ['SESSION_NOT_CONFIRMED', '平台暂未确认登录身份，请检查账号页面后再访问'],
  ['EDGE_START_FAILED', '无法启动 Microsoft Edge，活动账号未改变'],
  ['PLATFORM_PAGE_UNAVAILABLE', '平台页面未能加载，请检查 Edge 中的页面后重试'],
  ['CDP_COMMAND_FAILED', 'Edge 页面未能完成操作，请重新访问该账号'],
  ['CDP_COMMAND_TIMEOUT', 'Edge 页面响应超时，请稍后重试'],
  ['CDP_CLOSED', 'Edge 窗口已关闭，请重新访问该账号'],
  ['EDGE_OWNERSHIP_UNKNOWN', '无法确认旧 Edge 归属，已保持运行；请关闭后重试'],
  ['PROFILE_RECOVERY_FAILED', '登录态恢复失败，正式 Profile 已保留'],
  ['CLEANUP_FAILED', '清理失败，原登录数据已保留'],
  ['APP_SHUTTING_DOWN', '应用正在退出'],
]);

function serviceError(code, message = SAFE_MESSAGES.get(code), cause) {
  const error = new Error(message || '操作失败', cause ? { cause } : undefined);
  error.code = code;
  return error;
}

export function publicAccountError(error) {
  const code = SAFE_MESSAGES.has(error?.code) ? error.code : 'ACCOUNT_OPERATION_FAILED';
  return { code, message: SAFE_MESSAGES.get(code) || '操作失败，请重试' };
}

function plainPayload(payload, fields) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw serviceError('ACCOUNT_PAYLOAD_INVALID');
  }
  const allowed = new Set(fields);
  if (Object.keys(payload).some((key) => !allowed.has(key))) throw serviceError('ACCOUNT_PAYLOAD_INVALID');
  return payload;
}

function accountId(payload) {
  const id = String(plainPayload(payload, ['id']).id ?? '').trim().toLowerCase();
  if (!UUID_PATTERN.test(id)) throw serviceError('ACCOUNT_ID_INVALID');
  return id;
}

function addPayload(payload) {
  const input = plainPayload(payload, ['platform', 'alias']);
  const platform = String(input.platform ?? '').trim().toLowerCase();
  if (!PLATFORMS.has(platform)) throw serviceError('ACCOUNT_PLATFORM_INVALID');
  const alias = String(input.alias ?? '').trim();
  const length = [...alias].length;
  if (length > 40 || (platform === 'linke' && length === 0)) {
    throw serviceError(length === 0 ? 'ACCOUNT_ALIAS_REQUIRED' : 'ACCOUNT_ALIAS_INVALID');
  }
  return { platform, alias };
}

function aliasPayload(payload) {
  const input = plainPayload(payload, ['id', 'alias']);
  const id = String(input.id ?? '').trim().toLowerCase();
  if (!UUID_PATTERN.test(id)) throw serviceError('ACCOUNT_ID_INVALID');
  return { id, alias: String(input.alias ?? '').trim() };
}

function abortError() {
  return serviceError('LOGIN_CANCELLED');
}

function wait(ms, signal) {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(done, ms);
    function done() {
      signal.removeEventListener('abort', cancelled);
      resolve();
    }
    function cancelled() {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancelled);
      reject(abortError());
    }
    signal.addEventListener('abort', cancelled, { once: true });
  });
}

function identityFrom(validation) {
  const source = validation?.loginIdentity ?? validation?.login_info ?? validation?.identity;
  const loginIdentity = source?.user_id
    ? source
    : (source?.userId ? { ...source, user_id: String(source.userId) } : source);
  return {
    rootAccountId: validation?.rootAccountId ?? validation?.root_account_id,
    loginIdentity,
  };
}

function laikeIdentityKey(validation) {
  const { rootAccountId, loginIdentity } = identityFrom(validation);
  const root = String(rootAccountId ?? '').trim();
  const user = String(loginIdentity?.user_id ?? '').trim();
  return root && user ? JSON.stringify([root, user]) : '';
}

function laikeSessionKey(state, expectedRoot) {
  const root = state?.origins?.find((item) => item?.origin === 'https://life.douyin.com')
    ?.localStorage?.find((item) => item?.name === 'root_life_account_id')?.value;
  if (parseRootLifeAccountId(root) !== String(expectedRoot)) return '';
  const sessions = (state?.cookies || []).filter(cookie => cookie.name === 'sessionid_ls' && cookie.value)
    .map(cookie => JSON.stringify([cookie.domain, cookie.path, cookie.value])).sort();
  return sessions.length ? JSON.stringify(sessions) : '';
}

function isAuthenticated(result) {
  return result?.authenticated === true;
}

function viewOf(account, transient) {
  const storedStatus = account.status === 'reauth_required' ? 'login_required' : account.status;
  const status = transient || (PUBLIC_STATUSES.has(storedStatus) ? storedStatus : 'error');
  return {
    id: account.id,
    platform: account.platform,
    alias: account.alias,
    displayName: account.alias || (account.platform === 'linke' ? '林客账号' : '来客账号'),
    status,
    active: account.active === true,
    created_at: account.created_at || null,
    updated_at: account.updated_at || null,
    last_login_at: account.last_login_at || null,
    last_used_at: account.last_used_at || null,
    login_required_at: account.login_required_at || null,
    removed_at: account.removed_at || null,
  };
}

export class AccountService {
  constructor({
    store,
    accountsRoot,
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
    beginAccountProfileRemoval,
    rollbackAccountProfileRemoval,
    finalizeAccountProfileRemoval,
    emitProgress = () => {},
    pollIntervalMs = 1_000,
    waitImpl = wait,
  } = {}) {
    const required = {
      getPlatform, accountProfileDir, startAccountEdge, startRestoreEdge, leaveEdgeRunning,
      closeOwnedEdge, isAccountEdgeRunning, validatePlatformSession, captureAuthState,
      restoreAuthState, beginProfileRestore, commitProfileRestore, rollbackProfileRestore,
      finalizeProfileRestore, discardProfileRestore, beginAccountProfileRemoval,
      rollbackAccountProfileRemoval, finalizeAccountProfileRemoval,
    };
    if (!store || !accountsRoot || Object.values(required).some((item) => typeof item !== 'function')) {
      throw new Error('账号服务依赖不完整');
    }
    Object.assign(this, required, { store, accountsRoot, emitProgress, pollIntervalMs, waitImpl });
    this.sessions = new Map();
    this.liveSessions = new Set();
    this.stoppedSessions = new WeakSet();
    this.transient = new Map();
    this.tail = Promise.resolve();
    this.loginAbort = null;
    this.shuttingDown = false;
  }

  exclusive(operation) {
    const previous = this.tail;
    let release;
    this.tail = new Promise((resolve) => { release = resolve; });
    return previous.then(operation).finally(release);
  }

  progress(accountIdValue, phase, message) {
    this.emitProgress({ accountId: accountIdValue, phase, message });
  }

  setTransient(id, status) {
    if (status) this.transient.set(id, status);
    else this.transient.delete(id);
  }

  async list() {
    return (await this.store.list()).map((account) => viewOf(account, this.transient.get(account.id)));
  }

  async requireAccount(id) {
    const account = await this.store.get(id);
    if (!account) throw serviceError('ACCOUNT_NOT_FOUND');
    return account;
  }

  edgeOptions(account) {
    return {
      accountsRoot: this.accountsRoot,
      accountId: account.id,
      platform: account.platform,
      targetUrl: this.getPlatform(account.platform).url,
    };
  }

  async startCanonical(account) {
    try {
      const session = await this.startAccountEdge(this.edgeOptions(account));
      this.sessions.set(account.id, session);
      this.liveSessions.add(session);
      return session;
    } catch (error) {
      throw serviceError('EDGE_START_FAILED', undefined, error);
    }
  }

  async validate(account, session, options) {
    const validation = await this.validatePlatformSession(account.platform, session, options);
    if (account.platform === 'laike' && validation.reason === 'validation_unavailable') {
      throw serviceError('SESSION_NOT_CONFIRMED');
    }
    return validation;
  }

  async waitForLogin(account, session, signal) {
    while (!signal.aborted) {
      try {
        const validation = await this.validate(account, session);
        if (isAuthenticated(validation)) return validation;
      } catch {
        // A page transition can briefly invalidate the read-only probe; keep waiting for a positive proof.
      }
      this.progress(account.id, 'waiting_login', '请在 Edge 中完成登录');
      await this.waitImpl(this.pollIntervalMs, signal);
    }
    throw abortError();
  }

  async captureCandidate(account, session, validation) {
    this.progress(account.id, 'validating', '正在核对登录身份');
    if (account.platform !== 'laike') {
      const confirmed = await this.validate(account, session);
      if (!isAuthenticated(confirmed)) throw serviceError('SESSION_NOT_CONFIRMED');
      const identity = identityFrom(confirmed);
      await this.store.validateLogin(account.id, identity);
      if (validation.identityHash && validation.identityHash !== confirmed.identityHash) {
        throw serviceError('SESSION_CHANGED_DURING_CAPTURE');
      }
      const snapshot = await this.captureAuthState(account.platform, session);
      if (confirmed.identityHash) {
        const previous = await this.store.readSnapshot(account.id);
        const afterCapture = await this.validate(account, session);
        if ((previous?.identityHash && previous.identityHash !== confirmed.identityHash) ||
            afterCapture.identityHash !== confirmed.identityHash) throw serviceError('SESSION_CHANGED_DURING_CAPTURE');
        snapshot.identityHash = confirmed.identityHash;
      }
      return { snapshot, ...identity };
    }
    const expectedIdentity = laikeIdentityKey(validation);
    let confirmed = validation;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) confirmed = await this.validate(account, session);
      if (!isAuthenticated(confirmed)) throw serviceError('SESSION_NOT_CONFIRMED');
      if (!expectedIdentity || expectedIdentity !== laikeIdentityKey(confirmed)) {
        throw serviceError('SESSION_CHANGED_DURING_CAPTURE');
      }
      const identity = identityFrom(confirmed);
      await this.store.validateLogin(account.id, identity);
      const current = await this.captureAuthState(account.platform, session);
      const key = laikeSessionKey(confirmed.snapshot, identity.rootAccountId);
      if (key && key === laikeSessionKey(current, identity.rootAccountId)) {
        return { snapshot: confirmed.snapshot, ...identity };
      }
    }
    throw serviceError('SESSION_CAPTURE_UNSTABLE');
  }

  async commitCandidate(account, candidate) {
    this.progress(account.id, 'saving', '正在加密保存登录态');
    return this.store.commitLogin(account.id, candidate);
  }

  async detach(session) {
    if (!session || this.stoppedSessions.has(session)) return;
    await this.leaveEdgeRunning(session);
    this.stoppedSessions.add(session);
    this.liveSessions.delete(session);
  }

  async closeOwned(account, session) {
    if (!session || this.stoppedSessions.has(session)) return true;
    if (session.owned !== true) {
      await this.detach(session);
      if (account) this.sessions.delete(account.id);
      return false;
    }
    const closed = await this.closeOwnedEdge(session);
    if (closed !== true) return false;
    this.stoppedSessions.add(session);
    this.liveSessions.delete(session);
    if (account) this.sessions.delete(account.id);
    return true;
  }

  async profileRunning({ path, accountId: id }) {
    for (const session of this.liveSessions) {
      if (!this.stoppedSessions.has(session) && session.profileDir === path) return true;
    }
    const canonical = this.accountProfileDir(this.accountsRoot, id);
    if (path !== canonical) return false;
    return this.isAccountEdgeRunning({ accountsRoot: this.accountsRoot, accountId: id });
  }

  async stopForProfileChange(account, session) {
    if (!session) return;
    if (!await this.closeOwned(account, session)) throw serviceError('EDGE_OWNERSHIP_UNKNOWN');
  }

  async persistPrevious(previous) {
    if (!previous) return;
    const session = this.sessions.get(previous.id);
    if (!session) return;
    try {
      const validation = await this.validate(previous, session);
      if (isAuthenticated(validation)) {
        const candidate = await this.captureCandidate(previous, session, validation);
        await this.commitCandidate(previous, candidate);
      }
    } catch {
      this.progress(previous.id, 'warning', '上一账号快照未更新，已保留旧快照');
    }
    if (!await this.closeOwned(previous, session)) {
      this.progress(previous.id, 'warning', '旧 Edge 不属于本次应用启动，已保持运行，请手动关闭');
    }
  }

  async activate(account, session) {
    const previous = (await this.store.list()).find((item) => item.active && item.id !== account.id) || null;
    await this.store.setActive(account.id);
    this.sessions.set(account.id, session);
    await this.persistPrevious(previous);
    return this.requireAccount(account.id);
  }

  async runNewLogin(account) {
    const controller = new AbortController();
    this.loginAbort = controller;
    this.setTransient(account.id, 'checking');
    this.progress(account.id, 'launching', '正在打开独立 Edge 登录环境');
    let session;
    try {
      session = await this.startCanonical(account);
      const validation = await this.waitForLogin(account, session, controller.signal);
      const candidate = await this.captureCandidate(account, session, validation);
      await this.commitCandidate(account, candidate);
      const active = await this.activate(account, session);
      this.setTransient(account.id, null);
      this.progress(account.id, 'ready', '登录已验证');
      return viewOf(active);
    } catch (error) {
      if (session) {
        const release = this.shuttingDown ? this.detach(session) : this.closeOwned(account, session);
        await release.catch(() => {});
      }
      this.setTransient(account.id, error?.code === 'LOGIN_CANCELLED' ? null : 'error');
      this.progress(account.id, 'error', error?.code === 'LOGIN_CANCELLED' ? '已取消登录' : '登录未能完成');
      throw error;
    } finally {
      if (this.loginAbort === controller) this.loginAbort = null;
    }
  }

  async add(payload) {
    const input = addPayload(payload);
    return this.exclusive(async () => {
      if (this.shuttingDown) throw serviceError('APP_SHUTTING_DOWN');
      const account = await this.store.create(input);
      return this.runNewLogin(account);
    });
  }

  async commitRestore(account, restore, expectedState) {
    const committed = await this.commitProfileRestore(restore, {
      validate: async ({ path }) => path === restore.temporaryDir && Boolean(expectedState),
      isProfileRunning: (input) => this.profileRunning(input),
    });
    let canonical;
    try {
      canonical = await this.startCanonical(account);
      await this.restoreAuthState(account.platform, canonical, expectedState);
      const validation = await this.validate(account, canonical, { expectedState });
      if (!isAuthenticated(validation)) throw serviceError('PROFILE_RECOVERY_FAILED');
      const candidate = await this.captureCandidate(account, canonical, validation);
      await this.commitCandidate(account, candidate);
      try { await this.finalizeProfileRestore(committed); }
      catch { this.progress(account.id, 'warning', '旧 Profile 备份清理失败，数据仍保留'); }
      return canonical;
    } catch (error) {
      if (canonical) await this.closeOwned(account, canonical).catch(() => {});
      try {
        const rolledBack = await this.rollbackProfileRestore(committed, {
          isProfileRunning: (input) => this.profileRunning(input),
        });
        try { await this.finalizeProfileRestore(rolledBack); }
        catch { this.progress(account.id, 'warning', '失败的恢复 Profile 清理失败，数据仍保留'); }
      } catch (rollbackError) {
        throw serviceError('PROFILE_RECOVERY_FAILED', undefined, rollbackError);
      }
      if (error?.code === 'SESSION_NOT_CONFIRMED') throw error;
      throw serviceError('PROFILE_RECOVERY_FAILED', undefined, error);
    }
  }

  async runTemporaryLogin(account, { snapshot = null, waitForInteractive = false } = {}) {
    const restore = await this.beginProfileRestore({ accountsRoot: this.accountsRoot, accountId: account.id });
    const controller = new AbortController();
    if (waitForInteractive) this.loginAbort = controller;
    let temporary;
    let committed = false;
    try {
      temporary = await this.startRestoreEdge({
        restore,
        platform: account.platform,
        targetUrl: this.getPlatform(account.platform).url,
      });
      this.liveSessions.add(temporary);
      if (snapshot) await this.restoreAuthState(account.platform, temporary, snapshot);
      const validation = waitForInteractive
        ? await this.waitForLogin(account, temporary, controller.signal)
        : await this.validate(account, temporary, { expectedState: snapshot });
      if (!isAuthenticated(validation)) throw serviceError('PROFILE_RECOVERY_FAILED');
      const candidate = await this.captureCandidate(account, temporary, validation);
      if (!await this.closeOwned(null, temporary)) throw serviceError('EDGE_OWNERSHIP_UNKNOWN');
      temporary = null;
      const current = this.sessions.get(account.id);
      if (current) await this.stopForProfileChange(account, current);
      const canonical = await this.commitRestore(account, restore, candidate.snapshot);
      committed = true;
      return canonical;
    } finally {
      if (waitForInteractive && this.loginAbort === controller) this.loginAbort = null;
      if (temporary) {
        const release = this.shuttingDown ? this.detach(temporary) : this.closeOwned(null, temporary);
        await release.catch(() => {});
      }
      if (!committed && !this.shuttingDown) {
        await this.discardProfileRestore(restore, {
          isProfileRunning: (input) => this.profileRunning(input),
        }).catch(() => {});
      }
    }
  }

  async relogin(payload) {
    const id = accountId(payload);
    return this.exclusive(async () => {
      if (this.shuttingDown) throw serviceError('APP_SHUTTING_DOWN');
      const account = await this.requireAccount(id);
      if (account.status === 'error') throw serviceError('ACCOUNT_REMOVAL_PENDING');
      this.setTransient(id, 'checking');
      this.progress(id, 'launching', '正在打开全新的重新登录环境');
      try {
        const session = await this.runTemporaryLogin(account, { waitForInteractive: true });
        const active = await this.activate(account, session);
        this.setTransient(id, null);
        this.progress(id, 'ready', '重新登录已验证');
        return viewOf(active);
      } catch (error) {
        this.setTransient(id, error?.code === 'LOGIN_CANCELLED' ? null : 'error');
        this.progress(id, 'error', error?.code === 'LOGIN_CANCELLED' ? '已取消登录' : '重新登录失败，旧登录态已保留');
        throw error;
      }
    });
  }

  async switch(payload) {
    const id = accountId(payload);
    return this.exclusive(async () => {
      if (this.shuttingDown) throw serviceError('APP_SHUTTING_DOWN');
      const account = await this.requireAccount(id);
      if (account.status !== 'ready') throw serviceError('LOGIN_REQUIRED');
      this.setTransient(id, 'checking');
      this.progress(id, 'switching', '正在验证目标账号');
      let session;
      try {
        session = this.sessions.get(id);
        if (session) {
          try {
            await session.focus();
          } catch (error) {
            if (!session.cdp.closed) throw error;
            await this.detach(session);
            this.sessions.delete(id);
            session = null;
          }
        }
        session ||= await this.startCanonical(account);
      } catch (error) {
        this.setTransient(id, 'error');
        this.progress(id, 'error', '目标 Edge 启动失败，活动账号未改变');
        throw error;
      }
      try {
        const validation = await this.validate(account, session, { waitForPage: true });
        if (isAuthenticated(validation)) {
          const candidate = await this.captureCandidate(account, session, validation);
          await this.commitCandidate(account, candidate);
        } else {
          const snapshot = await this.store.readSnapshot(id);
          if (!snapshot) throw serviceError('LOGIN_REQUIRED');
          await this.stopForProfileChange(account, session);
          this.progress(id, 'restoring', '正在全新 Profile 中恢复加密快照');
          session = await this.runTemporaryLogin(account, { snapshot });
        }
        const active = await this.activate(account, session);
        this.setTransient(id, null);
        this.progress(id, 'ready', '已切换并验证目标账号');
        return viewOf(active);
      } catch (error) {
        if (error?.code === 'LOGIN_REQUIRED' || error?.code === 'PROFILE_RECOVERY_FAILED') {
          await this.store.markLoginRequired(id).catch(() => {});
        }
        this.setTransient(id, 'error');
        this.progress(id, 'error', publicAccountError(error).message);
        throw error;
      }
    });
  }

  async updateAlias(payload) {
    const { id, alias } = aliasPayload(payload);
    const account = await this.requireAccount(id);
    const length = [...alias].length;
    if (length > 40 || (account.platform === 'linke' && length === 0)) {
      throw serviceError(length === 0 ? 'ACCOUNT_ALIAS_REQUIRED' : 'ACCOUNT_ALIAS_INVALID');
    }
    return viewOf(await this.store.setAlias(id, alias));
  }

  async removeSession(payload) {
    const id = accountId(payload);
    return this.exclusive(async () => {
      const account = await this.requireAccount(id);
      this.setTransient(id, 'checking');
      this.progress(id, 'cleaning', '正在安全移除登录态');
      let removal;
      try {
        const session = this.sessions.get(id);
        if (session && !await this.closeOwned(account, session)) throw serviceError('EDGE_OWNERSHIP_UNKNOWN');
        const removed = await this.store.removeSession(id, {
          stage: async () => {
            removal = await this.beginAccountProfileRemoval({
              accountsRoot: this.accountsRoot,
              accountId: id,
              isProfileRunning: (input) => this.profileRunning(input),
            });
            return removal;
          },
          finalize: (staged) => this.finalizeAccountProfileRemoval(staged),
        });
        this.setTransient(id, null);
        this.progress(id, 'removed', '登录态已移除，账号卡片已保留');
        return viewOf(removed);
      } catch (error) {
        if (removal) await this.rollbackAccountProfileRemoval(removal).catch(() => {});
        this.setTransient(id, 'error');
        this.progress(id, 'error', '清理失败，原登录数据已保留');
        throw serviceError('CLEANUP_FAILED', undefined, error);
      }
    });
  }

  async cancelLogin() {
    if (!this.loginAbort) return { cancelled: false };
    this.loginAbort.abort();
    return { cancelled: true };
  }

  async shutdown() {
    this.shuttingDown = true;
    this.loginAbort?.abort();
    await this.exclusive(async () => {
      const sessions = [...this.sessions.values()];
      this.sessions.clear();
      await Promise.allSettled(sessions.map((session) => this.detach(session)));
    });
  }
}
