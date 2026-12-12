import assert from 'node:assert/strict';
import { lstat, mkdtemp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';

import {
  accountDirectory,
  accountProfileDir,
  assertSafeAccountProfilePath,
  assertSafeRestoreProfilePath,
  beginAccountProfileRemoval,
  beginProfileRestore,
  commitProfileRestore,
  deleteAccountProfile,
  discardProfileRestore,
  finalizeAccountProfileRemoval,
  finalizeProfileRestore,
  rollbackAccountProfileRemoval,
  rollbackProfileRestore,
} from '../desktop/profile-ops.mjs';

const ACCOUNT_ID = '00000000-0000-4000-8000-000000000001';
const OP_1 = '00000000-0000-4000-8000-000000000011';
const OP_2 = '00000000-0000-4000-8000-000000000012';
const OP_3 = '00000000-0000-4000-8000-000000000013';

function tempRoot() {
  return mkdtemp(join(tmpdir(), 'profile-ops-test-'));
}

async function pathExists(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

async function seedProfile(root, content = 'old-state') {
  const profile = accountProfileDir(root, ACCOUNT_ID);
  await mkdir(profile, { recursive: true });
  await writeFile(join(profile, 'state.txt'), content);
  return profile;
}

const stopped = async () => false;

test('账号与 Profile 路径拒绝非 UUID 和越界输入', async () => {
  const root = await tempRoot();
  assert.equal(accountDirectory(root, ACCOUNT_ID), join(root, ACCOUNT_ID));
  assert.equal(accountProfileDir(root, ACCOUNT_ID), join(root, ACCOUNT_ID, 'edge-profile'));
  assert.throws(() => accountProfileDir(root, '../escape'), { code: 'INVALID_ACCOUNT_ID' });
  assert.throws(() => accountProfileDir(root, `${ACCOUNT_ID}/extra`), { code: 'INVALID_ACCOUNT_ID' });
});

test('安全检查覆盖从根目录到 canonical 与恢复候选的每个路径组件', async () => {
  const root = await tempRoot();
  await seedProfile(root);
  const accountDir = accountDirectory(root, ACCOUNT_ID);
  const fakeReparse = async (path) => {
    if (path === accountDir) {
      return { isDirectory: () => true, isSymbolicLink: () => true, isReparsePoint: () => true };
    }
    return lstat(path);
  };
  await assert.rejects(assertSafeAccountProfilePath({ accountsRoot: root, accountId: ACCOUNT_ID }, {
    lstatImpl: fakeReparse,
  }), { code: 'PROFILE_REPARSE_POINT' });

  const restore = await beginProfileRestore({ accountsRoot: root, accountId: ACCOUNT_ID }, {
    randomUUIDImpl: () => OP_1,
  });
  await assert.rejects(assertSafeRestoreProfilePath(restore, { lstatImpl: fakeReparse }), {
    code: 'PROFILE_REPARSE_POINT',
  });
});

test('beginProfileRestore 在 mkdir 前拒绝已有祖先重解析点', async () => {
  const root = await tempRoot();
  let mkdirCalls = 0;
  await assert.rejects(beginProfileRestore({ accountsRoot: root, accountId: ACCOUNT_ID }, {
    randomUUIDImpl: () => OP_1,
    lstatImpl: async (path) => {
      if (path === root) {
        return { isDirectory: () => true, isSymbolicLink: () => true, isReparsePoint: () => true };
      }
      return lstat(path);
    },
    mkdirImpl: async () => { mkdirCalls += 1; },
  }), { code: 'PROFILE_REPARSE_POINT' });
  assert.equal(mkdirCalls, 0);
});

test('恢复候选始终是空白临时 Profile，不复制正式登录态', async () => {
  const root = await tempRoot();
  const profile = await seedProfile(root);
  const restore = await beginProfileRestore({ accountsRoot: root, accountId: ACCOUNT_ID }, {
    randomUUIDImpl: () => OP_1,
  });
  assert.equal(restore.hadProfile, true);
  assert.deepEqual(await readdir(restore.temporaryDir), []);
  assert.equal(await readFile(join(profile, 'state.txt'), 'utf8'), 'old-state');
});

test('提交先备份正式 Profile，回滚后可安全清理候选', async () => {
  const root = await tempRoot();
  const profile = await seedProfile(root);
  const restore = await beginProfileRestore({ accountsRoot: root, accountId: ACCOUNT_ID }, {
    randomUUIDImpl: () => OP_1,
  });
  await writeFile(join(restore.temporaryDir, 'state.txt'), 'candidate-state');
  const committed = await commitProfileRestore(restore, {
    validate: async ({ path }) => path === restore.temporaryDir,
    isProfileRunning: stopped,
  });
  assert.equal(await readFile(join(profile, 'state.txt'), 'utf8'), 'candidate-state');
  assert.equal(await readFile(join(committed.backupDir, 'state.txt'), 'utf8'), 'old-state');

  const rolledBack = await rollbackProfileRestore(committed, { isProfileRunning: stopped });
  assert.equal(await readFile(join(profile, 'state.txt'), 'utf8'), 'old-state');
  assert.equal(await readFile(join(rolledBack.failedDir, 'state.txt'), 'utf8'), 'candidate-state');
  const finalized = await finalizeProfileRestore(rolledBack);
  assert.equal(finalized.finalized, true);
  assert.equal(await pathExists(rolledBack.failedDir), false);
});

test('候选验证失败不会修改正式 Profile', async () => {
  const root = await tempRoot();
  const profile = await seedProfile(root);
  const restore = await beginProfileRestore({ accountsRoot: root, accountId: ACCOUNT_ID }, {
    randomUUIDImpl: () => OP_1,
  });
  await writeFile(join(restore.temporaryDir, 'state.txt'), 'wrong-account');
  await assert.rejects(commitProfileRestore(restore, {
    validate: async () => false,
    isProfileRunning: stopped,
  }), { code: 'PROFILE_VALIDATION_FAILED' });
  assert.equal(await readFile(join(profile, 'state.txt'), 'utf8'), 'old-state');
  assert.equal(await readFile(join(restore.temporaryDir, 'state.txt'), 'utf8'), 'wrong-account');
});

test('候选 rename 失败会把正式备份放回原位', async () => {
  const root = await tempRoot();
  const profile = await seedProfile(root);
  const restore = await beginProfileRestore({ accountsRoot: root, accountId: ACCOUNT_ID }, {
    randomUUIDImpl: () => OP_1,
  });
  await writeFile(join(restore.temporaryDir, 'state.txt'), 'candidate-state');
  const { rename } = await import('node:fs/promises');
  await assert.rejects(commitProfileRestore(restore, {
    validate: async () => true,
    isProfileRunning: stopped,
    renameImpl: async (source, destination) => {
      if (source === restore.temporaryDir) {
        const error = new Error('injected rename failure');
        error.code = 'EACCES';
        throw error;
      }
      return rename(source, destination);
    },
  }), { code: 'PROFILE_COMMIT_FAILED' });
  assert.equal(await readFile(join(profile, 'state.txt'), 'utf8'), 'old-state');
  assert.equal(await pathExists(restore.backupDir), false);
  assert.equal(await readFile(join(restore.temporaryDir, 'state.txt'), 'utf8'), 'candidate-state');
});

test('成功提交后 finalize 清理旧备份，失败则报告保留路径', async () => {
  const root = await tempRoot();
  await seedProfile(root);
  const restore = await beginProfileRestore({ accountsRoot: root, accountId: ACCOUNT_ID }, {
    randomUUIDImpl: () => OP_1,
  });
  await writeFile(join(restore.temporaryDir, 'state.txt'), 'candidate-state');
  const committed = await commitProfileRestore(restore, {
    validate: async () => true,
    isProfileRunning: stopped,
  });
  await assert.rejects(finalizeProfileRestore(committed, {
    rmImpl: async () => {
      const error = new Error('injected cleanup failure');
      error.code = 'EACCES';
      throw error;
    },
  }), (error) => error.code === 'PROFILE_CLEANUP_FAILED'
    && error.preservedPath === committed.backupDir);
  assert.equal(await pathExists(committed.backupDir), true);
  const finalized = await finalizeProfileRestore(committed);
  assert.equal(finalized.removed.includes(committed.backupDir), true);
});

test('取消恢复会清理候选；清理失败则恢复候选目录', async () => {
  const root = await tempRoot();
  const first = await beginProfileRestore({ accountsRoot: root, accountId: ACCOUNT_ID }, {
    randomUUIDImpl: () => OP_1,
  });
  await writeFile(join(first.temporaryDir, 'state.txt'), 'candidate-state');
  const discarded = await discardProfileRestore(first, { isProfileRunning: stopped });
  assert.equal(discarded.discarded, true);
  assert.equal(await pathExists(first.temporaryDir), false);

  const second = await beginProfileRestore({ accountsRoot: root, accountId: ACCOUNT_ID }, {
    randomUUIDImpl: () => OP_2,
  });
  await writeFile(join(second.temporaryDir, 'state.txt'), 'preserve-me');
  await assert.rejects(discardProfileRestore(second, {
    isProfileRunning: stopped,
    rmImpl: async () => {
      const error = new Error('injected cleanup failure');
      error.code = 'EACCES';
      throw error;
    },
  }), { code: 'PROFILE_CLEANUP_FAILED' });
  assert.equal(await readFile(join(second.temporaryDir, 'state.txt'), 'utf8'), 'preserve-me');
  assert.equal(await pathExists(second.failedDir), false);
});

test('账号删除支持 begin / rollback / finalize 两阶段事务', async () => {
  const root = await tempRoot();
  const profile = await seedProfile(root);
  const first = await beginAccountProfileRemoval({
    accountsRoot: root, accountId: ACCOUNT_ID, isProfileRunning: stopped,
  }, { randomUUIDImpl: () => OP_1 });
  assert.equal(first.exists, true);
  assert.equal(await pathExists(first.accountDir), false);
  assert.equal(await pathExists(first.tombstone), true);
  const rolledBack = await rollbackAccountProfileRemoval(first);
  assert.equal(rolledBack.rolledBack, true);
  assert.equal(await readFile(join(profile, 'state.txt'), 'utf8'), 'old-state');

  const second = await beginAccountProfileRemoval({
    accountsRoot: root, accountId: ACCOUNT_ID, isProfileRunning: stopped,
  }, { randomUUIDImpl: () => OP_2 });
  const finalized = await finalizeAccountProfileRemoval(second);
  assert.equal(finalized.deleted, true);
  assert.equal(await pathExists(second.accountDir), false);
  assert.equal(await pathExists(second.tombstone), false);
});

test('进程在 stage 后崩溃时，新 begin 会发现确定性墓碑并续清', async () => {
  const root = await tempRoot();
  await seedProfile(root);
  const staged = await beginAccountProfileRemoval({
    accountsRoot: root, accountId: ACCOUNT_ID, isProfileRunning: stopped,
  }, { randomUUIDImpl: () => OP_1 });
  assert.equal(staged.tombstone, join(root, `.deleted-${ACCOUNT_ID}`));
  assert.equal(staged.resumed, false);

  // Simulate a new process: it has no in-memory handle and generates a different operation UUID.
  const resumed = await beginAccountProfileRemoval({
    accountsRoot: root, accountId: ACCOUNT_ID, isProfileRunning: stopped,
  }, { randomUUIDImpl: () => OP_2 });
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.tombstone, staged.tombstone);
  assert.equal((await finalizeAccountProfileRemoval(resumed)).deleted, true);
  assert.equal(await pathExists(resumed.tombstone), false);
});

test('多个删除墓碑保持歧义并全部保留', async () => {
  const root = await tempRoot();
  await seedProfile(root);
  const staged = await beginAccountProfileRemoval({
    accountsRoot: root, accountId: ACCOUNT_ID, isProfileRunning: stopped,
  }, { randomUUIDImpl: () => OP_1 });
  const legacy = join(root, `.deleted-${ACCOUNT_ID}-${OP_2}`);
  await mkdir(legacy);
  await writeFile(join(legacy, 'legacy.txt'), 'preserve');
  await assert.rejects(beginAccountProfileRemoval({
    accountsRoot: root, accountId: ACCOUNT_ID, isProfileRunning: stopped,
  }, { randomUUIDImpl: () => OP_3 }), (error) => error.code === 'PROFILE_REMOVAL_AMBIGUOUS'
    && error.preservedPaths.length === 3);
  assert.equal(await pathExists(staged.tombstone), true);
  assert.equal(await pathExists(legacy), true);
});

test('便捷删除在 rm 失败时先恢复 canonical 账号目录', async () => {
  const root = await tempRoot();
  const profile = await seedProfile(root);
  await assert.rejects(deleteAccountProfile({
    accountsRoot: root, accountId: ACCOUNT_ID, isProfileRunning: stopped,
  }, {
    randomUUIDImpl: () => OP_1,
    rmImpl: async () => {
      const error = new Error('injected delete failure');
      error.code = 'EACCES';
      throw error;
    },
  }), { code: 'PROFILE_DELETE_FAILED' });
  assert.equal(await readFile(join(profile, 'state.txt'), 'utf8'), 'old-state');
  assert.equal(await pathExists(join(root, `.deleted-${ACCOUNT_ID}`)), false);
});

test('占用中的 Profile 不会被移动或删除', async () => {
  const root = await tempRoot();
  const profile = await seedProfile(root);
  await assert.rejects(beginAccountProfileRemoval({
    accountsRoot: root,
    accountId: ACCOUNT_ID,
    isProfileRunning: async ({ path, accountId }) => path === profile && accountId === ACCOUNT_ID,
  }, { randomUUIDImpl: () => OP_1 }), { code: 'PROFILE_IN_USE' });
  assert.equal(await readFile(join(profile, 'state.txt'), 'utf8'), 'old-state');
});

test('递归边界发现重解析点时拒绝 staged 删除', async () => {
  const root = await tempRoot();
  const profile = await seedProfile(root);
  const marker = join(profile, 'marker.txt');
  await writeFile(marker, 'marker');
  const realLstat = lstat;
  await assert.rejects(beginAccountProfileRemoval({
    accountsRoot: root, accountId: ACCOUNT_ID, isProfileRunning: stopped,
  }, {
    randomUUIDImpl: () => OP_3,
    lstatImpl: async (path) => {
      if (path === marker) {
        return {
          isSymbolicLink: () => true,
          isReparsePoint: () => true,
          isDirectory: () => false,
        };
      }
      return realLstat(path);
    },
  }), { code: 'PROFILE_REPARSE_POINT' });
  assert.equal(await readFile(join(profile, 'state.txt'), 'utf8'), 'old-state');
});
