import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { EncryptedFileStore } from '../desktop/secure-store.mjs';

function fakeSafeStorage(available = true) {
  return {
    isEncryptionAvailable: () => available,
    encryptString(value) {
      return Buffer.from(`encrypted:${Buffer.from(value).toString('base64')}`);
    },
    decryptString(value) {
      const encoded = Buffer.from(value).toString();
      if (!encoded.startsWith('encrypted:')) throw new Error('bad ciphertext');
      return Buffer.from(encoded.slice('encrypted:'.length), 'base64').toString();
    },
  };
}

async function temporaryStore(t, safeStorage = fakeSafeStorage(), options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'account-secure-store-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, store: new EncryptedFileStore({ directory, safeStorage, ...options }) };
}

test('fails closed when Electron safeStorage encryption is unavailable', async (t) => {
  const { directory, store } = await temporaryStore(t, fakeSafeStorage(false));
  await assert.rejects(() => store.write('session', { cookie: 'secret' }), { code: 'SECURE_STORAGE_UNAVAILABLE' });
  await assert.rejects(() => store.read('session'), { code: 'SECURE_STORAGE_UNAVAILABLE' });
  await assert.rejects(() => store.remove('session'), { code: 'SECURE_STORAGE_UNAVAILABLE' });
  assert.deepEqual(await readdir(directory), []);
});

test('encrypts values and recovers a corrupt primary file from the last good backup', async (t) => {
  const { directory, store } = await temporaryStore(t);
  await store.write('session', { version: 1, cookie: 'first-secret' });
  await store.write('session', { version: 2, cookie: 'second-secret' });

  const target = store.pathFor('session');
  const encrypted = await readFile(target, 'utf8');
  assert.equal(encrypted.includes('first-secret'), false);
  assert.equal(encrypted.includes('second-secret'), false);

  await writeFile(target, 'truncated');
  assert.deepEqual(await store.read('session'), { version: 1, cookie: 'first-secret' });
  assert.deepEqual(await store.read('session'), { version: 1, cookie: 'first-secret' });
  assert.equal((await readdir(directory)).some((name) => name.endsWith('.tmp')), false);
});

test('reports corruption when both primary and backup are unreadable, then removes both files', async (t) => {
  const { store } = await temporaryStore(t);
  await store.write('session', { version: 1 });
  await store.write('session', { version: 2 });
  const target = store.pathFor('session');
  await Promise.all([
    writeFile(target, 'broken-primary'),
    writeFile(`${target}.bak`, 'broken-backup'),
  ]);

  await assert.rejects(() => store.read('session'), { code: 'SECURE_STORE_CORRUPT' });
  await store.remove('session');
  assert.equal(await store.read('session'), null);
});

test('remove restores the latest ciphertext when staged deletion fails partway', async (t) => {
  let rejectFirstPrimaryDelete = true;
  const removeFile = async (path, options) => {
    if (rejectFirstPrimaryDelete && !path.includes('.bak.') && path.endsWith('.deleting')) {
      rejectFirstPrimaryDelete = false;
      const error = new Error('simulated delete failure');
      error.code = 'EPERM';
      throw error;
    }
    return rm(path, options);
  };
  const { store } = await temporaryStore(t, fakeSafeStorage(), { removeFile });
  await store.write('session', { version: 1 });
  await store.write('session', { version: 2 });

  await assert.rejects(() => store.remove('session'), { code: 'SECURE_STORE_REMOVE_FAILED' });
  assert.deepEqual(await store.read('session'), { version: 2 });
  await store.remove('session');
  assert.equal(await store.read('session'), null);
});

for (const [name, leaveCrashState] of [
  ['after primary rename', async ({ target }) => rename(target, `${target}.deleting`)],
  ['after backup rename', async ({ target, backup }) => {
    await rename(target, `${target}.deleting`);
    await rename(backup, `${backup}.deleting`);
  }],
  ['after backup delete', async ({ target, backup }) => {
    await rename(target, `${target}.deleting`);
    await rename(backup, `${backup}.deleting`);
    await rm(`${backup}.deleting`);
  }],
  ['after primary delete', async ({ target, backup }) => {
    await rename(target, `${target}.deleting`);
    await rename(backup, `${backup}.deleting`);
    await rm(`${backup}.deleting`);
    await rm(`${target}.deleting`);
  }],
]) {
  test(`remove resumes a crash ${name} and leaves no ciphertext`, async (t) => {
    const { directory, store } = await temporaryStore(t);
    await store.write('session', { version: 1 });
    await store.write('session', { version: 2 });
    const target = store.pathFor('session');
    const backup = `${target}.bak`;

    await leaveCrashState({ target, backup });
    await store.remove('session');

    assert.equal(await store.read('session'), null);
    assert.deepEqual(await readdir(directory), []);
  });
}

test('remove cleans discoverable stale stages without overwriting a newer primary', async (t) => {
  const { directory, store } = await temporaryStore(t);
  await store.write('session', { version: 1 });
  await store.write('session', { version: 2 });
  const target = store.pathFor('session');
  const backup = `${target}.bak`;
  await Promise.all([
    writeFile(`${target}.deleting`, await readFile(backup)),
    writeFile(`${backup}.deleting`, await readFile(backup)),
  ]);

  await store.remove('session');

  assert.equal(await store.read('session'), null);
  assert.deepEqual(await readdir(directory), []);
});
