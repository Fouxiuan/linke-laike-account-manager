import { createHash, randomUUID } from 'node:crypto';

export const ACCOUNT_INDEX_VERSION = 1;
export const ACCOUNT_SNAPSHOT_VERSION = 1;
export const ACCOUNT_INDEX_KEY = 'account-index';

const PLATFORMS = new Set(['linke', 'laike']);
const ACCOUNT_STATUSES = new Set(['ready', 'checking', 'login_required', 'removed', 'removing', 'error']);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function storeError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function requiredPlatform(value) {
  const platform = String(value ?? '').trim().toLowerCase();
  if (!PLATFORMS.has(platform)) throw storeError('ACCOUNT_PLATFORM_INVALID', '账号平台无效');
  return platform;
}

function requiredAccountId(value) {
  const id = String(value ?? '').trim();
  if (!UUID_PATTERN.test(id)) throw storeError('ACCOUNT_ID_INVALID', '账号 ID 无效');
  return id.toLowerCase();
}

function normalizeAlias(platform, value) {
  const alias = String(value ?? '').trim();
  const length = [...alias].length;
  if (length > 40) throw storeError('ACCOUNT_ALIAS_INVALID', '账号别名不能超过 40 个字符');
  if (platform === 'linke' && length === 0) {
    throw storeError('ACCOUNT_ALIAS_REQUIRED', '林客账号别名不能为空');
  }
  return alias;
}

function comparableAlias(alias) {
  return alias.normalize('NFKC').toLocaleLowerCase('en-US');
}

function timestamp(now) {
  const value = now();
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error('当前时间无效');
  return date.toISOString();
}

function optionalTimestamp(value) {
  if (value == null || value === '') return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error('账号时间无效');
  return date.toISOString();
}

function normalizeStoredAccount(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('账号记录无效');
  const platform = requiredPlatform(value.platform);
  const status = String(value.status ?? '');
  if (!ACCOUNT_STATUSES.has(status)) throw new Error('账号状态无效');
  const fingerprint = value.fingerprint == null ? null : String(value.fingerprint).toLowerCase();
  if (fingerprint != null && !/^[a-f0-9]{64}$/.test(fingerprint)) throw new Error('账号指纹无效');
  if (platform === 'linke' && fingerprint != null) throw new Error('林客账号不应包含来客指纹');
  if (platform === 'laike' && status === 'ready' && fingerprint == null) throw new Error('来客账号缺少身份指纹');
  return {
    id: requiredAccountId(value.id),
    platform,
    alias: normalizeAlias(platform, value.alias),
    fingerprint,
    status,
    created_at: optionalTimestamp(value.created_at),
    updated_at: optionalTimestamp(value.updated_at),
    last_login_at: optionalTimestamp(value.last_login_at),
    last_used_at: optionalTimestamp(value.last_used_at),
    login_required_at: optionalTimestamp(value.login_required_at),
    removed_at: optionalTimestamp(value.removed_at),
  };
}

function emptyIndex() {
  return { version: ACCOUNT_INDEX_VERSION, active_account_id: null, accounts: [] };
}

function normalizeIndex(value) {
  if (value == null) return emptyIndex();
  try {
    if (typeof value !== 'object' || Array.isArray(value)
      || value.version !== ACCOUNT_INDEX_VERSION || !Array.isArray(value.accounts)) throw new Error('账号索引结构无效');
    const accounts = value.accounts.map(normalizeStoredAccount);
    const ids = new Set();
    const linkeAliases = new Set();
    const laikeFingerprints = new Set();
    for (const account of accounts) {
      if (ids.has(account.id)) throw new Error('账号 ID 重复');
      ids.add(account.id);
      if (account.platform === 'linke') {
        const alias = comparableAlias(account.alias);
        if (linkeAliases.has(alias)) throw new Error('林客账号别名重复');
        linkeAliases.add(alias);
      } else if (account.fingerprint) {
        if (laikeFingerprints.has(account.fingerprint)) throw new Error('来客身份指纹重复');
        laikeFingerprints.add(account.fingerprint);
      }
    }
    const activeAccountId = value.active_account_id == null ? null : requiredAccountId(value.active_account_id);
    const active = activeAccountId ? accounts.find(({ id }) => id === activeAccountId) : null;
    if (activeAccountId && (!active || active.status !== 'ready')) throw new Error('当前账号无效');
    return { version: ACCOUNT_INDEX_VERSION, active_account_id: activeAccountId, accounts };
  } catch {
    throw storeError('ACCOUNT_INDEX_INVALID', '账号索引无效，已保留原数据');
  }
}

function publicAccount(account, activeAccountId) {
  return {
    id: account.id,
    platform: account.platform,
    alias: account.alias,
    status: account.status === 'removing' ? 'error' : account.status,
    active: account.id === activeAccountId,
    created_at: account.created_at,
    updated_at: account.updated_at,
    last_login_at: account.last_login_at,
    last_used_at: account.last_used_at,
    login_required_at: account.login_required_at,
    removed_at: account.removed_at,
  };
}

function cloneSnapshot(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw storeError('ACCOUNT_SNAPSHOT_INVALID', '账号登录态无效');
  }
  try {
    return structuredClone(value);
  } catch {
    throw storeError('ACCOUNT_SNAPSHOT_INVALID', '账号登录态无效');
  }
}

function normalizeLoginIdentity(value) {
  const source = value?.data && typeof value.data === 'object' ? value.data : value;
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw storeError('LAIKE_IDENTITY_INVALID', '来客登录子账号身份无效');
  }
  const userId = String(source.user_id ?? '').trim();
  if (!userId || userId.length > 128) throw storeError('LAIKE_IDENTITY_INVALID', '来客登录子账号身份无效');
  return { user_id: userId };
}

export function laikeIdentityFingerprint(rootAccountId, loginIdentity) {
  const root = String(rootAccountId ?? '').trim();
  if (!/^\d{1,32}$/.test(root)) throw storeError('LAIKE_IDENTITY_INVALID', '来客根账号身份无效');
  const identity = normalizeLoginIdentity(loginIdentity);
  return createHash('sha256').update(JSON.stringify([root, identity.user_id])).digest('hex');
}

export function accountSnapshotKey(accountId) {
  return `account-snapshot:${requiredAccountId(accountId)}`;
}

function validateLoginCandidate(index, account, { rootAccountId, loginIdentity } = {}) {
  if (account.platform === 'linke') return { fingerprint: null, identity: null };
  const normalizedIdentity = normalizeLoginIdentity(loginIdentity);
  const fingerprint = laikeIdentityFingerprint(rootAccountId, normalizedIdentity);
  if (account.fingerprint && account.fingerprint !== fingerprint) {
    throw storeError('LAIKE_IDENTITY_MISMATCH', '登录的来客子账号与该账号卡不匹配');
  }
  if (index.accounts.some((candidate) => candidate.id !== account.id
    && candidate.platform === 'laike' && candidate.fingerprint === fingerprint)) {
    throw storeError('LAIKE_ACCOUNT_DUPLICATE', '该来客登录账号已存在');
  }
  return {
    fingerprint,
    identity: {
      root_account_id: String(rootAccountId).trim(),
      user_id: normalizedIdentity.user_id,
    },
  };
}

function normalizeSnapshotDocument(value, account) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || value.version !== ACCOUNT_SNAPSHOT_VERSION
    || requiredAccountId(value.account_id) !== account.id
    || requiredPlatform(value.platform) !== account.platform) {
    throw storeError('ACCOUNT_SNAPSHOT_INVALID', '账号登录态无效，已保留原数据');
  }
  return {
    version: ACCOUNT_SNAPSHOT_VERSION,
    account_id: account.id,
    platform: account.platform,
    identity: value.identity && typeof value.identity === 'object' ? structuredClone(value.identity) : null,
    saved_at: optionalTimestamp(value.saved_at),
    payload: cloneSnapshot(value.payload),
  };
}

export class AccountStore {
  constructor({ secureStore, now = () => new Date(), idFactory = randomUUID } = {}) {
    if (!secureStore?.read || !secureStore?.write || !secureStore?.remove) throw new Error('缺少安全存储');
    if (typeof idFactory !== 'function') throw new Error('缺少账号 ID 生成器');
    this.secureStore = secureStore;
    this.now = now;
    this.idFactory = idFactory;
    this.queue = Promise.resolve();
  }

  mutate(operation) {
    const result = this.queue.then(operation);
    this.queue = result.catch(() => {});
    return result;
  }

  async readIndex() {
    return normalizeIndex(await this.secureStore.read(ACCOUNT_INDEX_KEY));
  }

  async writeIndex(index) {
    const normalized = normalizeIndex(index);
    await this.secureStore.write(ACCOUNT_INDEX_KEY, normalized);
    return normalized;
  }

  async list(platform = null) {
    await this.queue;
    const selectedPlatform = platform == null
      ? null
      : requiredPlatform(typeof platform === 'object' ? platform.platform : platform);
    const index = await this.readIndex();
    return index.accounts
      .filter((account) => !selectedPlatform || account.platform === selectedPlatform)
      .sort((left, right) => (
        Number(right.id === index.active_account_id) - Number(left.id === index.active_account_id)
        || (Date.parse(right.last_used_at || '') || 0) - (Date.parse(left.last_used_at || '') || 0)
        || (Date.parse(right.created_at || '') || 0) - (Date.parse(left.created_at || '') || 0)
      ))
      .map((account) => publicAccount(account, index.active_account_id));
  }

  async get(accountId) {
    await this.queue;
    const id = requiredAccountId(accountId);
    const index = await this.readIndex();
    const account = index.accounts.find((candidate) => candidate.id === id);
    return account ? publicAccount(account, index.active_account_id) : null;
  }

  async readSnapshotDocument(account) {
    const stored = await this.secureStore.read(accountSnapshotKey(account.id));
    return stored == null ? null : normalizeSnapshotDocument(stored, account);
  }

  async readSnapshot(accountId) {
    await this.queue;
    const id = requiredAccountId(accountId);
    const index = await this.readIndex();
    const account = index.accounts.find((candidate) => candidate.id === id);
    if (!account) throw storeError('ACCOUNT_NOT_FOUND', '账号不存在');
    if (account.status === 'removing') throw storeError('ACCOUNT_REMOVAL_PENDING', '账号登录态正在清理');
    const document = await this.readSnapshotDocument(account);
    return document ? structuredClone(document.payload) : null;
  }

  async validateLogin(accountId, identity = {}) {
    await this.queue;
    const id = requiredAccountId(accountId);
    const index = await this.readIndex();
    const account = index.accounts.find((candidate) => candidate.id === id);
    if (!account) throw storeError('ACCOUNT_NOT_FOUND', '账号不存在');
    if (account.status === 'removing') throw storeError('ACCOUNT_REMOVAL_PENDING', '账号登录态正在清理');
    validateLoginCandidate(index, account, identity);
    return publicAccount(account, index.active_account_id);
  }

  assertUniqueLinkeAlias(index, alias, exceptId = null) {
    const comparable = comparableAlias(alias);
    if (index.accounts.some((account) => account.platform === 'linke'
      && account.id !== exceptId && comparableAlias(account.alias) === comparable)) {
      throw storeError('ACCOUNT_ALIAS_DUPLICATE', '林客账号别名已存在');
    }
  }

  async create({ platform: rawPlatform, alias: rawAlias } = {}) {
    return this.mutate(async () => {
      const platform = requiredPlatform(rawPlatform);
      const alias = normalizeAlias(platform, rawAlias);
      const index = await this.readIndex();
      if (platform === 'linke') this.assertUniqueLinkeAlias(index, alias);
      const id = requiredAccountId(this.idFactory());
      if (index.accounts.some((account) => account.id === id)) throw storeError('ACCOUNT_ID_COLLISION', '账号 ID 生成冲突，请重试');
      const changedAt = timestamp(this.now);
      const account = {
        id,
        platform,
        alias,
        fingerprint: null,
        status: 'login_required',
        created_at: changedAt,
        updated_at: changedAt,
        last_login_at: null,
        last_used_at: null,
        login_required_at: changedAt,
        removed_at: null,
      };
      index.accounts.push(account);
      const saved = await this.writeIndex(index);
      return publicAccount(account, saved.active_account_id);
    });
  }

  async commitLogin(accountId, { snapshot, rootAccountId, loginIdentity } = {}) {
    return this.mutate(async () => {
      const id = requiredAccountId(accountId);
      const payload = cloneSnapshot(snapshot);
      const index = await this.readIndex();
      const account = index.accounts.find((candidate) => candidate.id === id);
      if (!account) throw storeError('ACCOUNT_NOT_FOUND', '账号不存在');
      if (account.status === 'removing') throw storeError('ACCOUNT_REMOVAL_PENDING', '账号登录态正在清理');

      // Repeat the read-only preflight against the fresh index to prevent TOCTOU overwrites.
      const { fingerprint, identity } = validateLoginCandidate(index, account, { rootAccountId, loginIdentity });

      const changedAt = timestamp(this.now);
      const key = accountSnapshotKey(id);
      const previousSnapshot = await this.secureStore.read(key);
      const document = {
        version: ACCOUNT_SNAPSHOT_VERSION,
        account_id: id,
        platform: account.platform,
        identity,
        saved_at: changedAt,
        payload,
      };
      await this.secureStore.write(key, document);
      const previousAccount = { ...account };
      account.fingerprint = fingerprint || account.fingerprint;
      account.status = 'ready';
      account.updated_at = changedAt;
      account.last_login_at = changedAt;
      account.login_required_at = null;
      account.removed_at = null;
      try {
        const saved = await this.writeIndex(index);
        return publicAccount(account, saved.active_account_id);
      } catch (error) {
        Object.assign(account, previousAccount);
        try {
          if (previousSnapshot == null) await this.secureStore.remove(key);
          else await this.secureStore.write(key, previousSnapshot);
        } catch {
          throw storeError('ACCOUNT_COMMIT_ROLLBACK_FAILED', '账号登录态提交失败且无法恢复，请停止使用并检查安全存储');
        }
        throw error;
      }
    });
  }

  async setAlias(accountId, rawAlias) {
    return this.mutate(async () => {
      const id = requiredAccountId(accountId);
      const index = await this.readIndex();
      const account = index.accounts.find((candidate) => candidate.id === id);
      if (!account) throw storeError('ACCOUNT_NOT_FOUND', '账号不存在');
      const alias = normalizeAlias(account.platform, rawAlias);
      if (account.platform === 'linke') this.assertUniqueLinkeAlias(index, alias, id);
      account.alias = alias;
      account.updated_at = timestamp(this.now);
      const saved = await this.writeIndex(index);
      return publicAccount(account, saved.active_account_id);
    });
  }

  async setActive(accountId) {
    return this.mutate(async () => {
      const id = requiredAccountId(accountId);
      const index = await this.readIndex();
      const account = index.accounts.find((candidate) => candidate.id === id);
      if (!account) throw storeError('ACCOUNT_NOT_FOUND', '账号不存在');
      if (account.status !== 'ready') throw storeError('ACCOUNT_LOGIN_REQUIRED', '账号需要重新登录');
      if (!await this.readSnapshotDocument(account)) throw storeError('ACCOUNT_LOGIN_REQUIRED', '账号需要重新登录');
      const changedAt = timestamp(this.now);
      index.active_account_id = id;
      account.last_used_at = changedAt;
      account.updated_at = changedAt;
      const saved = await this.writeIndex(index);
      return publicAccount(account, saved.active_account_id);
    });
  }

  async markLoginRequired(accountId, _reason = null) {
    return this.mutate(async () => {
      const id = requiredAccountId(accountId);
      const index = await this.readIndex();
      const account = index.accounts.find((candidate) => candidate.id === id);
      if (!account) throw storeError('ACCOUNT_NOT_FOUND', '账号不存在');
      if (account.status === 'removing') throw storeError('ACCOUNT_REMOVAL_PENDING', '账号登录态正在清理');
      const changedAt = timestamp(this.now);
      account.status = 'login_required';
      account.updated_at = changedAt;
      account.login_required_at = changedAt;
      if (index.active_account_id === id) index.active_account_id = null;
      const saved = await this.writeIndex(index);
      return publicAccount(account, saved.active_account_id);
    });
  }

  async removeSession(accountId, { stage = null, finalize = null } = {}) {
    return this.mutate(async () => {
      if (stage != null && typeof stage !== 'function') {
        throw storeError('ACCOUNT_REMOVE_STAGER_INVALID', '账号会话清理回调无效');
      }
      if (finalize != null && typeof finalize !== 'function') {
        throw storeError('ACCOUNT_REMOVE_FINALIZER_INVALID', '账号会话清理回调无效');
      }
      const id = requiredAccountId(accountId);
      const index = await this.readIndex();
      const account = index.accounts.find((candidate) => candidate.id === id);
      if (!account) throw storeError('ACCOUNT_NOT_FOUND', '账号不存在');
      const snapshotKey = accountSnapshotKey(id);
      const changedAt = timestamp(this.now);
      // ponytail: `removing` is the durable fail-closed gate; retrying this method resumes cleanup.
      account.status = 'removing';
      account.updated_at = changedAt;
      account.login_required_at = changedAt;
      account.removed_at = null;
      if (index.active_account_id === id) index.active_account_id = null;
      await this.writeIndex(index);
      const staged = stage ? await stage() : undefined;
      await this.secureStore.remove(snapshotKey);
      if (finalize) await finalize(staged);
      account.status = 'removed';
      account.updated_at = timestamp(this.now);
      account.removed_at = account.updated_at;
      const saved = await this.writeIndex(index);
      return publicAccount(account, saved.active_account_id);
    });
  }
}
