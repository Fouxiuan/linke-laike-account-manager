import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path';

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function profileError(code, message, cause) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.code = code;
  return error;
}

export function assertAccountId(value) {
  const accountId = String(value ?? '').trim().toLowerCase();
  if (!UUID_PATTERN.test(accountId)) throw profileError('INVALID_ACCOUNT_ID', '账号 ID 必须是有效 UUID');
  return accountId;
}

function assertOperationId(value) {
  const operationId = String(value ?? '').trim().toLowerCase();
  if (!UUID_PATTERN.test(operationId)) throw profileError('INVALID_RESTORE_ID', '恢复操作 ID 无效');
  return operationId;
}

export function assertAccountsRoot(value) {
  const source = String(value ?? '').trim();
  if (!source || !isAbsolute(source)) throw profileError('INVALID_ACCOUNTS_ROOT', '账号目录必须是绝对路径');
  const root = resolve(source);
  if (root === parse(root).root) throw profileError('INVALID_ACCOUNTS_ROOT', '账号目录不能是磁盘根目录');
  return root;
}

function assertInside(parent, target) {
  const child = relative(parent, target);
  if (!child || child === '..' || child.startsWith(`..${sep}`) || isAbsolute(child)) {
    throw profileError('PROFILE_PATH_OUTSIDE_ROOT', 'Profile 路径越出账号目录');
  }
  return target;
}

export function accountDirectory(accountsRoot, accountId) {
  const root = assertAccountsRoot(accountsRoot);
  return assertInside(root, resolve(root, assertAccountId(accountId)));
}

export function accountProfileDir(accountsRoot, accountId) {
  const directory = accountDirectory(accountsRoot, accountId);
  return assertInside(assertAccountsRoot(accountsRoot), resolve(directory, 'edge-profile'));
}

async function exists(path, lstatImpl = lstat) {
  try {
    await lstatImpl(path);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

function isReparsePoint(stats) {
  return Boolean(stats?.isSymbolicLink?.() || stats?.isReparsePoint?.() || stats?.reparsePoint === true);
}

async function assertPlainPath(path, lstatImpl = lstat) {
  const stats = await lstatImpl(path);
  if (isReparsePoint(stats)) throw profileError('PROFILE_REPARSE_POINT', 'Profile 路径包含符号链接或重解析点');
  return stats;
}

async function assertPlainPathChain(path, { allowMissing = false, lstatImpl = lstat } = {}) {
  const target = resolve(path);
  const parsed = parse(target);
  let current = parsed.root;
  const parts = relative(parsed.root, target).split(sep).filter(Boolean);
  for (let index = -1; index < parts.length; index += 1) {
    if (index >= 0) current = join(current, parts[index]);
    let stats;
    try {
      stats = await assertPlainPath(current, lstatImpl);
    } catch (error) {
      if (allowMissing && error?.code === 'ENOENT') return { exists: false, path: target };
      throw error;
    }
    if ((index < parts.length - 1 || current === target) && !stats.isDirectory()) {
      throw profileError('PROFILE_NOT_DIRECTORY', 'Profile 路径组件不是目录');
    }
  }
  return { exists: true, path: target };
}

export async function assertSafeAccountProfilePath({ accountsRoot, accountId } = {}, options = {}) {
  const profileDir = accountProfileDir(accountsRoot, accountId);
  await assertPlainPathChain(profileDir, options);
  return profileDir;
}

export async function assertSafeRestoreProfilePath(restore, options = {}) {
  const paths = checkedRestore(restore);
  // A restore handle is only valid while its fresh candidate directory still exists.
  await assertPlainPathChain(paths.temporaryDir, { ...options, allowMissing: false });
  return paths.temporaryDir;
}

async function assertPlainTree(path, { lstatImpl = lstat, readdirImpl = readdir } = {}) {
  const stats = await assertPlainPath(path, lstatImpl);
  if (!stats.isDirectory()) throw profileError('PROFILE_NOT_DIRECTORY', 'Profile 路径不是目录');
  const entries = await readdirImpl(path, { withFileTypes: true });
  for (const entry of entries) {
    const child = join(path, entry.name);
    const childStats = await assertPlainPath(child, lstatImpl);
    if (childStats.isDirectory()) await assertPlainTree(child, { lstatImpl, readdirImpl });
  }
}

function restorePaths(accountsRoot, accountId, operationId) {
  const root = assertAccountsRoot(accountsRoot);
  const id = assertAccountId(accountId);
  const operation = assertOperationId(operationId);
  const directory = accountDirectory(root, id);
  return {
    accountsRoot: root,
    accountId: id,
    operationId: operation,
    accountDir: directory,
    profileDir: accountProfileDir(root, id),
    temporaryDir: assertInside(root, resolve(directory, `.restore-${operation}`)),
    backupDir: assertInside(root, resolve(directory, `.backup-${operation}`)),
    failedDir: assertInside(root, resolve(directory, `.failed-${operation}`)),
  };
}

function checkedRestore(value) {
  if (!value || typeof value !== 'object') throw profileError('INVALID_RESTORE', '恢复操作无效');
  const expected = restorePaths(value.accountsRoot, value.accountId, value.operationId);
  for (const key of ['accountDir', 'profileDir', 'temporaryDir', 'backupDir', 'failedDir']) {
    if (resolve(String(value[key] || '')) !== expected[key]) throw profileError('INVALID_RESTORE_PATH', '恢复目录校验失败');
  }
  return { ...expected, hadProfile: Boolean(value.hadProfile) };
}

export function temporaryRestoreProfileDir(restore) {
  return checkedRestore(restore).temporaryDir;
}

export async function beginProfileRestore({ accountsRoot, accountId } = {}, {
  randomUUIDImpl = randomUUID,
  mkdirImpl = mkdir,
  lstatImpl = lstat,
  readdirImpl = readdir,
} = {}) {
  const paths = restorePaths(accountsRoot, accountId, randomUUIDImpl());
  await assertPlainPathChain(paths.accountDir, { allowMissing: true, lstatImpl });
  await mkdirImpl(paths.accountsRoot, { recursive: true });
  await mkdirImpl(paths.accountDir, { recursive: true });
  await assertPlainPathChain(paths.accountDir, { lstatImpl });

  if (await exists(paths.temporaryDir, lstatImpl) || await exists(paths.backupDir, lstatImpl) || await exists(paths.failedDir, lstatImpl)) {
    throw profileError('RESTORE_PATH_EXISTS', '恢复操作目录已存在');
  }

  const hadProfile = await exists(paths.profileDir, lstatImpl);
  if (hadProfile) {
    await assertPlainTree(paths.profileDir, { lstatImpl, readdirImpl });
  }
  // ponytail: a fresh candidate cannot accidentally inherit the account it is meant to replace.
  await mkdirImpl(paths.temporaryDir);
  await assertPlainPathChain(paths.temporaryDir, { lstatImpl });
  await assertPlainTree(paths.temporaryDir, { lstatImpl, readdirImpl });
  return Object.freeze({ ...paths, hadProfile });
}

async function requireStopped(callback, path, accountId) {
  if (typeof callback !== 'function') throw profileError('PROFILE_STOP_CHECK_REQUIRED', '缺少 Profile 停止状态检查');
  if (await callback({ path, accountId })) throw profileError('PROFILE_IN_USE', 'Profile 仍被浏览器使用');
}

export async function commitProfileRestore(restore, {
  validate,
  isProfileRunning,
  renameImpl = rename,
  lstatImpl = lstat,
  readdirImpl = readdir,
} = {}) {
  const paths = checkedRestore(restore);
  if (typeof validate !== 'function') throw profileError('PROFILE_VALIDATION_REQUIRED', '恢复前必须验证临时 Profile');
  await assertPlainPathChain(paths.temporaryDir, { lstatImpl });
  await assertPlainTree(paths.temporaryDir, { lstatImpl, readdirImpl });
  if (await validate({ ...paths, path: paths.temporaryDir }) === false) {
    throw profileError('PROFILE_VALIDATION_FAILED', '临时 Profile 验证失败，正式数据未修改');
  }
  const currentExists = await exists(paths.profileDir, lstatImpl);
  if (currentExists !== paths.hadProfile) throw profileError('PROFILE_CHANGED', '正式 Profile 在恢复期间发生变化');
  if (currentExists) {
    await assertPlainPathChain(paths.profileDir, { lstatImpl });
    await assertPlainTree(paths.profileDir, { lstatImpl, readdirImpl });
  }
  await requireStopped(isProfileRunning, paths.temporaryDir, paths.accountId);
  await requireStopped(isProfileRunning, paths.profileDir, paths.accountId);
  if (await exists(paths.backupDir, lstatImpl) || await exists(paths.failedDir, lstatImpl)) {
    throw profileError('RESTORE_PATH_EXISTS', '恢复备份目录已存在');
  }

  if (paths.hadProfile) await renameImpl(paths.profileDir, paths.backupDir);
  try {
    await renameImpl(paths.temporaryDir, paths.profileDir);
  } catch (error) {
    if (paths.hadProfile) {
      try {
        await renameImpl(paths.backupDir, paths.profileDir);
      } catch (rollbackError) {
        const aggregate = new AggregateError([error, rollbackError], 'Profile 替换和回滚均失败，数据已保留在恢复目录中');
        aggregate.code = 'PROFILE_ROLLBACK_FAILED';
        aggregate.restore = paths;
        throw aggregate;
      }
    }
    throw profileError('PROFILE_COMMIT_FAILED', 'Profile 替换失败，正式数据已回滚', error);
  }
  return Object.freeze({ ...paths, hadProfile: paths.hadProfile, committed: true });
}

export async function rollbackProfileRestore(committedRestore, {
  isProfileRunning,
  renameImpl = rename,
  lstatImpl = lstat,
  readdirImpl = readdir,
} = {}) {
  const paths = checkedRestore(committedRestore);
  if (committedRestore?.committed !== true) throw profileError('RESTORE_NOT_COMMITTED', '恢复操作尚未提交');
  await assertPlainPathChain(paths.profileDir, { lstatImpl });
  await assertPlainTree(paths.profileDir, { lstatImpl, readdirImpl });
  await requireStopped(isProfileRunning, paths.profileDir, paths.accountId);
  if (await exists(paths.failedDir, lstatImpl)) throw profileError('RESTORE_PATH_EXISTS', '失败数据保留目录已存在');

  await renameImpl(paths.profileDir, paths.failedDir);
  if (!paths.hadProfile) return Object.freeze({ ...paths, rolledBack: true });
  try {
    await assertPlainPathChain(paths.backupDir, { lstatImpl });
    await assertPlainTree(paths.backupDir, { lstatImpl, readdirImpl });
    await renameImpl(paths.backupDir, paths.profileDir);
  } catch (error) {
    try {
      await renameImpl(paths.failedDir, paths.profileDir);
    } catch (candidateRollbackError) {
      const aggregate = new AggregateError([error, candidateRollbackError], 'Profile 回滚失败，原数据和候选数据均已保留');
      aggregate.code = 'PROFILE_ROLLBACK_FAILED';
      aggregate.restore = paths;
      throw aggregate;
    }
    throw profileError('PROFILE_ROLLBACK_FAILED', '无法恢复 Profile 备份，候选 Profile 已放回正式目录', error);
  }
  return Object.freeze({ ...paths, rolledBack: true });
}

export async function finalizeProfileRestore(completedRestore, {
  lstatImpl = lstat,
  readdirImpl = readdir,
  rmImpl = rm,
} = {}) {
  const paths = checkedRestore(completedRestore);
  if (completedRestore?.committed !== true && completedRestore?.rolledBack !== true) {
    throw profileError('RESTORE_NOT_COMPLETED', '恢复操作尚未完成');
  }
  const removed = [];
  for (const path of [paths.backupDir, paths.failedDir]) {
    if (!await exists(path, lstatImpl)) continue;
    await assertPlainPathChain(path, { lstatImpl });
    await assertPlainTree(path, { lstatImpl, readdirImpl });
    try {
      await rmImpl(path, { recursive: true, force: false });
      removed.push(path);
    } catch (error) {
      const wrapped = profileError('PROFILE_CLEANUP_FAILED', 'Profile 备份清理失败，数据仍保留', error);
      wrapped.preservedPath = path;
      throw wrapped;
    }
  }
  return { finalized: true, removed };
}

export async function discardProfileRestore(restore, {
  isProfileRunning,
  lstatImpl = lstat,
  readdirImpl = readdir,
  renameImpl = rename,
  rmImpl = rm,
} = {}) {
  const paths = checkedRestore(restore);
  if (!await exists(paths.temporaryDir, lstatImpl)) return { discarded: false };
  await assertPlainPathChain(paths.temporaryDir, { lstatImpl });
  await assertPlainTree(paths.temporaryDir, { lstatImpl, readdirImpl });
  await requireStopped(isProfileRunning, paths.temporaryDir, paths.accountId);
  if (await exists(paths.failedDir, lstatImpl)) throw profileError('RESTORE_PATH_EXISTS', '失败数据保留目录已存在');
  await renameImpl(paths.temporaryDir, paths.failedDir);
  try {
    await rmImpl(paths.failedDir, { recursive: true, force: false });
    return { discarded: true };
  } catch (error) {
    try {
      await renameImpl(paths.failedDir, paths.temporaryDir);
    } catch (rollbackError) {
      const aggregate = new AggregateError([error, rollbackError], '临时 Profile 清理和回滚均失败，数据仍保留');
      aggregate.code = 'PROFILE_CLEANUP_ROLLBACK_FAILED';
      aggregate.preservedPath = paths.failedDir;
      throw aggregate;
    }
    throw profileError('PROFILE_CLEANUP_FAILED', '临时 Profile 清理失败，已恢复到原位置', error);
  }
}

function removalPaths(accountsRoot, accountId, operationId) {
  const root = assertAccountsRoot(accountsRoot);
  const id = assertAccountId(accountId);
  const operation = assertOperationId(operationId);
  return {
    accountsRoot: root,
    accountId: id,
    operationId: operation,
    accountDir: accountDirectory(root, id),
    profileDir: accountProfileDir(root, id),
    // ponytail: one deterministic tombstone lets a new process resume an interrupted deletion.
    tombstone: assertInside(root, resolve(root, `.deleted-${id}`)),
  };
}

function isRemovalTombstoneName(name, accountId) {
  const prefix = `.deleted-${accountId}`;
  return name === prefix || (name.startsWith(`${prefix}-`) && UUID_PATTERN.test(name.slice(prefix.length + 1)));
}

async function findRemovalTombstones(paths, { lstatImpl = lstat, readdirImpl = readdir } = {}) {
  if (!await exists(paths.accountsRoot, lstatImpl)) return [];
  await assertPlainPathChain(paths.accountsRoot, { lstatImpl });
  const entries = await readdirImpl(paths.accountsRoot, { withFileTypes: true });
  return entries
    .filter((entry) => isRemovalTombstoneName(entry.name, paths.accountId))
    .map((entry) => assertInside(paths.accountsRoot, resolve(paths.accountsRoot, entry.name)));
}

function checkedRemoval(value) {
  if (!value || typeof value !== 'object' || value.staged !== true) throw profileError('INVALID_REMOVAL', 'Profile 删除事务无效');
  const expected = removalPaths(value.accountsRoot, value.accountId, value.operationId);
  for (const key of ['accountDir', 'profileDir', 'tombstone']) {
    if (resolve(String(value[key] || '')) !== expected[key]) throw profileError('INVALID_REMOVAL_PATH', 'Profile 删除目录校验失败');
  }
  return { ...expected, exists: Boolean(value.exists), staged: true };
}

export async function beginAccountProfileRemoval({ accountsRoot, accountId, isProfileRunning } = {}, {
  randomUUIDImpl = randomUUID,
  lstatImpl = lstat,
  readdirImpl = readdir,
  renameImpl = rename,
} = {}) {
  const paths = removalPaths(accountsRoot, accountId, randomUUIDImpl());
  const accountExists = await exists(paths.accountDir, lstatImpl);
  const tombstones = await findRemovalTombstones(paths, { lstatImpl, readdirImpl });
  if (tombstones.length > 1 || (accountExists && tombstones.length)) {
    const error = profileError('PROFILE_REMOVAL_AMBIGUOUS', '账号目录与删除事务目录状态不唯一，已保留全部数据');
    error.preservedPaths = [paths.accountDir, ...tombstones];
    throw error;
  }
  if (tombstones.length === 1) {
    const existing = tombstones[0];
    await assertPlainPathChain(existing, { lstatImpl });
    await assertPlainTree(existing, { lstatImpl, readdirImpl });
    if (existing !== paths.tombstone) await renameImpl(existing, paths.tombstone);
    return Object.freeze({ ...paths, exists: true, staged: true, resumed: true });
  }
  if (!accountExists) return Object.freeze({ ...paths, exists: false, staged: true, resumed: false });
  await assertPlainPathChain(paths.accountDir, { lstatImpl });
  await assertPlainTree(paths.accountDir, { lstatImpl, readdirImpl });
  await requireStopped(isProfileRunning, paths.profileDir, paths.accountId);
  await renameImpl(paths.accountDir, paths.tombstone);
  return Object.freeze({ ...paths, exists: true, staged: true, resumed: false });
}

export async function rollbackAccountProfileRemoval(removal, {
  lstatImpl = lstat,
  readdirImpl = readdir,
  renameImpl = rename,
} = {}) {
  const paths = checkedRemoval(removal);
  if (!paths.exists) return { rolledBack: false, missing: true };
  if (!await exists(paths.tombstone, lstatImpl)) throw profileError('REMOVAL_TOMBSTONE_MISSING', 'Profile 删除保留目录不存在');
  if (await exists(paths.accountDir, lstatImpl)) throw profileError('PROFILE_PATH_EXISTS', '账号 Profile 目录已被重新创建');
  await assertPlainPathChain(paths.tombstone, { lstatImpl });
  await assertPlainTree(paths.tombstone, { lstatImpl, readdirImpl });
  await renameImpl(paths.tombstone, paths.accountDir);
  return { rolledBack: true };
}

export async function finalizeAccountProfileRemoval(removal, {
  lstatImpl = lstat,
  readdirImpl = readdir,
  rmImpl = rm,
} = {}) {
  const paths = checkedRemoval(removal);
  if (!paths.exists) return { deleted: false, accountId: paths.accountId };
  await assertPlainPathChain(paths.tombstone, { lstatImpl });
  await assertPlainTree(paths.tombstone, { lstatImpl, readdirImpl });
  try {
    await rmImpl(paths.tombstone, { recursive: true, force: false });
    return { deleted: true, accountId: paths.accountId };
  } catch (error) {
    const wrapped = profileError('PROFILE_DELETE_FAILED', 'Profile 最终删除失败，数据仍保留在删除事务目录', error);
    wrapped.preservedPath = paths.tombstone;
    throw wrapped;
  }
}

export async function deleteAccountProfile({ accountsRoot, accountId, isProfileRunning } = {}, {
  randomUUIDImpl = randomUUID,
  lstatImpl = lstat,
  readdirImpl = readdir,
  renameImpl = rename,
  rmImpl = rm,
} = {}) {
  const removal = await beginAccountProfileRemoval({ accountsRoot, accountId, isProfileRunning }, {
    randomUUIDImpl, lstatImpl, readdirImpl, renameImpl,
  });
  try {
    return await finalizeAccountProfileRemoval(removal, { lstatImpl, readdirImpl, rmImpl });
  } catch (error) {
    try {
      await rollbackAccountProfileRemoval(removal, { lstatImpl, readdirImpl, renameImpl });
    } catch (rollbackError) {
      const aggregate = new AggregateError([error, rollbackError], 'Profile 删除和回滚均失败，剩余数据已保留');
      aggregate.code = 'PROFILE_DELETE_ROLLBACK_FAILED';
      aggregate.preservedPath = removal.tombstone;
      throw aggregate;
    }
    throw profileError('PROFILE_DELETE_FAILED', 'Profile 删除失败，账号目录已恢复', error);
  }
}
