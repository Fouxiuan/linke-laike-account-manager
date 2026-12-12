import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ACCOUNT_INDEX_KEY,
  ACCOUNT_INDEX_VERSION,
  ACCOUNT_SNAPSHOT_VERSION,
  AccountStore,
  accountSnapshotKey,
  laikeIdentityFingerprint,
} from '../desktop/account-store.mjs';

const IDS = [
  '00000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000002',
  '00000000-0000-4000-8000-000000000003',
  '00000000-0000-4000-8000-000000000004',
  '00000000-0000-4000-8000-000000000005',
];

class MemoryStore {
  constructor() {
    this.values = new Map();
    this.operations = [];
  }

  async read(key) {
    this.operations.push(['read', key]);
    return this.values.has(key) ? structuredClone(this.values.get(key)) : null;
  }

  async write(key, value) {
    this.operations.push(['write', key]);
    this.values.set(key, structuredClone(value));
  }

  async remove(key) {
    this.operations.push(['remove', key]);
    this.values.delete(key);
  }
}

function accountStore({ now = '2026-09-09T00:00:00.000Z' } = {}) {
  const secureStore = new MemoryStore();
  const ids = [...IDS];
  const store = new AccountStore({
    secureStore,
    now: () => new Date(now),
    idFactory: () => ids.shift(),
  });
  return { secureStore, store };
}

test('create generates internal UUID cards and enforces Linke aliases without activating them', async () => {
  const { secureStore, store } = accountStore();
  const linke = await store.create({ platform: 'linke', alias: '  前台账号  ' });
  const laike = await store.create({ platform: 'laike' });

  assert.equal(linke.id, IDS[0]);
  assert.equal(linke.alias, '前台账号');
  assert.equal(linke.status, 'login_required');
  assert.equal(linke.active, false);
  assert.equal(laike.alias, '');
  await assert.rejects(() => store.create({ platform: 'linke', alias: '前台账号' }), { code: 'ACCOUNT_ALIAS_DUPLICATE' });
  await assert.rejects(() => store.create({ platform: 'linke', alias: '  ' }), { code: 'ACCOUNT_ALIAS_REQUIRED' });
  await assert.rejects(() => store.create({ platform: 'linke', alias: 'x'.repeat(41) }), { code: 'ACCOUNT_ALIAS_INVALID' });

  const index = secureStore.values.get(ACCOUNT_INDEX_KEY);
  assert.equal(index.version, ACCOUNT_INDEX_VERSION);
  assert.equal(index.active_account_id, null);
  assert.equal(index.accounts.length, 2);
  assert.equal(secureStore.values.has(accountSnapshotKey(linke.id)), false);
});

test('Linke login commits a private versioned snapshot; activation is explicit and removeSession keeps the card', async () => {
  const { secureStore, store } = accountStore();
  const account = await store.create({ platform: 'linke', alias: '运营 A' });
  await assert.rejects(() => store.setActive(account.id), { code: 'ACCOUNT_LOGIN_REQUIRED' });

  const committed = await store.commitLogin(account.id, {
    snapshot: {
      profile: 'private/profile/path',
      browserPid: 1234,
      cdpEndpoint: 'ws://private',
      cookies: [{ name: 'session', value: 'secret-cookie' }],
    },
  });
  assert.equal(committed.status, 'ready');
  assert.equal(committed.active, false);
  const document = secureStore.values.get(accountSnapshotKey(account.id));
  assert.equal(document.version, ACCOUNT_SNAPSHOT_VERSION);
  assert.equal(document.platform, 'linke');
  assert.deepEqual(await store.readSnapshot(account.id), document.payload);

  const publicJson = JSON.stringify(await store.list());
  for (const secret of ['private/profile/path', '1234', 'ws://private', 'secret-cookie', 'fingerprint']) {
    assert.equal(publicJson.includes(secret), false);
  }

  assert.equal((await store.setActive(account.id)).active, true);
  const required = await store.markLoginRequired(account.id, 'expired-cookie');
  assert.equal(required.status, 'login_required');
  assert.equal(required.active, false);
  assert.deepEqual(await store.readSnapshot(account.id), document.payload);
  await assert.rejects(() => store.setActive(account.id), { code: 'ACCOUNT_LOGIN_REQUIRED' });

  await store.commitLogin(account.id, { snapshot: { profile: 'new-private-profile' } });
  await store.setActive(account.id);
  const removed = await store.removeSession(account.id);
  assert.equal(removed.status, 'removed');
  assert.equal(removed.active, false);
  assert.equal(removed.alias, '运营 A');
  assert.equal(await store.readSnapshot(account.id), null);
  assert.equal((await store.list()).length, 1);
});

test('removeSession keeps a durable fail-closed gate when profile finalization fails', async () => {
  const { secureStore, store } = accountStore();
  const account = await store.create({ platform: 'linke', alias: '保留账号' });
  const originalSnapshot = { cookies: [{ name: 'session', value: 'keep-me' }] };
  await store.commitLogin(account.id, { snapshot: originalSnapshot });
  await store.setActive(account.id);

  let finalized = 0;
  const failure = new Error('profile staged deletion failed');
  await assert.rejects(() => store.removeSession(account.id, {
    finalize: async () => {
      finalized += 1;
      throw failure;
    },
  }), (error) => error === failure);

  assert.equal(finalized, 1);
  await assert.rejects(() => store.readSnapshot(account.id), { code: 'ACCOUNT_REMOVAL_PENDING' });
  const blocked = await store.get(account.id);
  assert.equal(blocked.status, 'error');
  assert.equal(blocked.active, false);
  const gatedIndex = secureStore.values.get(ACCOUNT_INDEX_KEY);
  assert.equal(gatedIndex.accounts[0].status, 'removing');
  assert.equal(gatedIndex.active_account_id, null);
  await assert.rejects(() => store.validateLogin(account.id), { code: 'ACCOUNT_REMOVAL_PENDING' });
  await assert.rejects(() => store.commitLogin(account.id, { snapshot: originalSnapshot }), { code: 'ACCOUNT_REMOVAL_PENDING' });

  const removed = await store.removeSession(account.id);
  assert.equal(removed.status, 'removed');
  assert.equal((await store.get(account.id)).status, 'removed');
});

test('removeSession persists its gate before staging and can resume after a stage failure', async () => {
  const { secureStore, store } = accountStore();
  const account = await store.create({ platform: 'linke', alias: '阶段故障' });
  const snapshot = { cookies: [{ value: 'still-encrypted' }] };
  await store.commitLogin(account.id, { snapshot });
  await store.setActive(account.id);

  let finalized = false;
  await assert.rejects(() => store.removeSession(account.id, {
    stage: async () => { throw new Error('stage failed'); },
    finalize: async () => { finalized = true; },
  }), /stage failed/);
  assert.equal(finalized, false);
  assert.equal(secureStore.values.get(ACCOUNT_INDEX_KEY).accounts[0].status, 'removing');
  assert.equal(secureStore.values.has(accountSnapshotKey(account.id)), true);
  assert.equal((await store.get(account.id)).status, 'error');

  const reopened = new AccountStore({ secureStore });
  assert.equal((await reopened.removeSession(account.id, {
    stage: async () => {},
  })).status, 'removed');
});

test('removeSession final index failure remains gated and a retry completes cleanup', async () => {
  const { secureStore, store } = accountStore();
  const account = await store.create({ platform: 'linke', alias: '最终写入故障' });
  await store.commitLogin(account.id, { snapshot: { cookies: [{ value: 'secret' }] } });
  const write = secureStore.write.bind(secureStore);
  let failRemovedWrite = true;
  secureStore.write = async (key, value) => {
    if (failRemovedWrite && key === ACCOUNT_INDEX_KEY
      && value.accounts.some((item) => item.id === account.id && item.status === 'removed')) {
      failRemovedWrite = false;
      throw new Error('final index write failed');
    }
    return write(key, value);
  };

  await assert.rejects(() => store.removeSession(account.id), /final index write failed/);
  assert.equal(secureStore.values.get(ACCOUNT_INDEX_KEY).accounts[0].status, 'removing');
  assert.equal(secureStore.values.has(accountSnapshotKey(account.id)), false);
  assert.equal((await store.get(account.id)).status, 'error');
  assert.equal((await store.removeSession(account.id)).status, 'removed');
});

test('removeSession snapshot deletion failure stays gated and never finalizes profile', async () => {
  const { secureStore, store } = accountStore();
  const account = await store.create({ platform: 'linke', alias: '快照删除故障' });
  await store.commitLogin(account.id, { snapshot: { cookies: [{ value: 'preserved' }] } });
  const remove = secureStore.remove.bind(secureStore);
  let failSnapshot = true;
  secureStore.remove = async (key) => {
    if (failSnapshot && key === accountSnapshotKey(account.id)) {
      failSnapshot = false;
      throw new Error('snapshot delete failed');
    }
    return remove(key);
  };
  let staged = 0;
  let finalized = 0;
  await assert.rejects(store.removeSession(account.id, {
    stage: async () => { staged += 1; },
    finalize: async () => { finalized += 1; },
  }), /snapshot delete failed/);
  assert.equal(staged, 1);
  assert.equal(finalized, 0);
  assert.equal(secureStore.values.has(accountSnapshotKey(account.id)), true);
  assert.equal(secureStore.values.get(ACCOUNT_INDEX_KEY).accounts[0].status, 'removing');
  assert.equal((await store.removeSession(account.id)).status, 'removed');
});

test('Laike deduplicates root plus login_info user while allowing different subaccounts under one root', async () => {
  const { secureStore, store } = accountStore();
  const first = await store.create({ platform: 'laike', alias: '一店' });
  const second = await store.create({ platform: 'laike', alias: '二店' });
  const duplicate = await store.create({ platform: 'laike', alias: '重复卡' });

  await store.commitLogin(first.id, {
    snapshot: { cookies: [{ value: 'staff-a-secret' }] },
    rootAccountId: '1001',
    loginIdentity: { user_id: 'staff-a' },
  });
  const writesBeforePreflight = secureStore.operations.filter(([operation]) => operation === 'write').length;
  await assert.rejects(() => store.validateLogin(duplicate.id, {
    rootAccountId: '1001',
    loginIdentity: { user_id: 'staff-a' },
  }), { code: 'LAIKE_ACCOUNT_DUPLICATE' });
  assert.equal(secureStore.operations.filter(([operation]) => operation === 'write').length, writesBeforePreflight);
  await assert.rejects(() => store.commitLogin(duplicate.id, {
    snapshot: { cookies: [{ value: 'must-not-save' }] },
    rootAccountId: '1001',
    loginIdentity: { user_id: 'staff-a' },
  }), { code: 'LAIKE_ACCOUNT_DUPLICATE' });
  assert.equal(await store.readSnapshot(duplicate.id), null);
  assert.equal((await store.get(duplicate.id)).status, 'login_required');

  await store.commitLogin(second.id, {
    snapshot: { cookies: [{ value: 'staff-b-secret' }] },
    rootAccountId: '1001',
    loginIdentity: { user_id: 'staff-b' },
  });
  const index = secureStore.values.get(ACCOUNT_INDEX_KEY);
  const firstStored = index.accounts.find(({ id }) => id === first.id);
  const secondStored = index.accounts.find(({ id }) => id === second.id);
  assert.equal(firstStored.fingerprint, laikeIdentityFingerprint('1001', { user_id: 'staff-a' }));
  assert.equal(secondStored.fingerprint, laikeIdentityFingerprint('1001', { user_id: 'staff-b' }));
  assert.notEqual(firstStored.fingerprint, secondStored.fingerprint);

  const publicJson = JSON.stringify(await store.list('laike'));
  for (const secret of ['1001', 'staff-a', 'staff-b', 'staff-a-secret', 'staff-b-secret', firstStored.fingerprint]) {
    assert.equal(publicJson.includes(secret), false);
  }

  await store.setActive(first.id);
  await store.removeSession(first.id);
  const retained = secureStore.values.get(ACCOUNT_INDEX_KEY).accounts.find(({ id }) => id === first.id);
  assert.equal(retained.alias, '一店');
  assert.equal(retained.fingerprint, firstStored.fingerprint);
  assert.equal(retained.status, 'removed');
  assert.equal(secureStore.values.get(ACCOUNT_INDEX_KEY).active_account_id, null);
  await assert.rejects(() => store.commitLogin(duplicate.id, {
    snapshot: { cookies: [{ value: 'still-duplicate' }] },
    rootAccountId: '1001',
    loginIdentity: { user_id: 'staff-a' },
  }), { code: 'LAIKE_ACCOUNT_DUPLICATE' });
});

test('Laike relogin identity mismatch never overwrites the previous snapshot', async () => {
  const { secureStore, store } = accountStore();
  const account = await store.create({ platform: 'laike' });
  await store.commitLogin(account.id, {
    snapshot: { cookies: [{ value: 'original-session' }] },
    rootAccountId: '2002',
    loginIdentity: { user_id: 'staff-a' },
  });

  const writesBeforePreflight = secureStore.operations.filter(([operation]) => operation === 'write').length;
  await assert.rejects(() => store.validateLogin(account.id, {
    rootAccountId: '2002',
    loginIdentity: { user_id: 'staff-b' },
  }), { code: 'LAIKE_IDENTITY_MISMATCH' });
  await assert.rejects(() => store.validateLogin(IDS[4], {
    rootAccountId: '2002',
    loginIdentity: { user_id: 'staff-a' },
  }), { code: 'ACCOUNT_NOT_FOUND' });
  assert.equal(secureStore.operations.filter(([operation]) => operation === 'write').length, writesBeforePreflight);

  await assert.rejects(() => store.commitLogin(account.id, {
    snapshot: { cookies: [{ value: 'wrong-session' }] },
    rootAccountId: '2002',
    loginIdentity: { user_id: 'staff-b' },
  }), { code: 'LAIKE_IDENTITY_MISMATCH' });
  assert.deepEqual(await store.readSnapshot(account.id), { cookies: [{ value: 'original-session' }] });
  assert.equal((await store.get(account.id)).status, 'ready');
});

test('mutation queue preserves concurrent creates and a bad index version is never rewritten', async () => {
  const { secureStore, store } = accountStore();
  await Promise.all([
    store.create({ platform: 'linke', alias: '账号 A' }),
    store.create({ platform: 'linke', alias: '账号 B' }),
  ]);
  assert.equal((await store.list('linke')).length, 2);

  secureStore.values.set(ACCOUNT_INDEX_KEY, { version: 999, active_account_id: null, accounts: [] });
  const writesBefore = secureStore.operations.filter(([operation]) => operation === 'write').length;
  await assert.rejects(() => store.list(), { code: 'ACCOUNT_INDEX_INVALID' });
  const writesAfter = secureStore.operations.filter(([operation]) => operation === 'write').length;
  assert.equal(writesAfter, writesBefore);
  assert.equal(secureStore.values.get(ACCOUNT_INDEX_KEY).version, 999);
});
