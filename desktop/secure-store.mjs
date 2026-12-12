import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

function safeKey(key) {
  return createHash('sha256').update(String(key)).digest('hex');
}

function corruptStoreError() {
  const error = new Error('安全存储数据损坏，已保留原文件');
  error.code = 'SECURE_STORE_CORRUPT';
  return error;
}

function decode(encrypted, safeStorage) {
  try {
    return JSON.parse(safeStorage.decryptString(encrypted));
  } catch {
    throw corruptStoreError();
  }
}

export class EncryptedFileStore {
  constructor({ directory, safeStorage, removeFile = rm } = {}) {
    if (!directory) throw new Error('缺少安全存储目录');
    if (typeof removeFile !== 'function') throw new Error('缺少安全删除实现');
    this.directory = directory;
    this.safeStorage = safeStorage;
    this.removeFile = removeFile;
  }

  assertAvailable() {
    if (!this.safeStorage?.isEncryptionAvailable?.()) {
      const error = new Error('Windows 安全存储不可用，已拒绝保存登录凭据');
      error.code = 'SECURE_STORAGE_UNAVAILABLE';
      throw error;
    }
  }

  pathFor(key) {
    return join(this.directory, `${safeKey(key)}.bin`);
  }

  async readEncrypted(path) {
    return decode(await readFile(path), this.safeStorage);
  }

  async repairFromBackup(target, encrypted) {
    const temporary = `${target}.${randomUUID()}.tmp`;
    await writeFile(temporary, encrypted, { flag: 'wx' });
    try {
      await rm(target, { force: true });
      await rename(temporary, target);
    } finally {
      await rm(temporary, { force: true }).catch(() => {});
    }
  }

  async read(key) {
    this.assertAvailable();
    const target = this.pathFor(key);
    let primaryError;
    try {
      return await this.readEncrypted(target);
    } catch (error) {
      primaryError = error;
      if (error.code !== 'ENOENT' && error.code !== 'SECURE_STORE_CORRUPT') throw error;
    }

    const backup = `${target}.bak`;
    let encrypted;
    try {
      encrypted = await readFile(backup);
      const value = decode(encrypted, this.safeStorage);
      await this.repairFromBackup(target, encrypted).catch(() => {});
      return value;
    } catch (error) {
      if (primaryError?.code === 'ENOENT' && error.code === 'ENOENT') return null;
      if (error.code === 'ENOENT' || error.code === 'SECURE_STORE_CORRUPT') throw corruptStoreError();
      throw error;
    }
  }

  async replace(target, encrypted) {
    const temporary = `${target}.${randomUUID()}.tmp`;
    const backup = `${target}.bak`;
    await writeFile(temporary, encrypted, { flag: 'wx' });
    let hasBackup = false;
    try {
      await rm(backup, { force: true });
      try {
        await rename(target, backup);
        hasBackup = true;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      try {
        await rename(temporary, target);
      } catch (error) {
        if (hasBackup) {
          await rm(target, { force: true }).catch(() => {});
          await rename(backup, target).catch(() => {});
        }
        throw error;
      }
    } finally {
      await rm(temporary, { force: true }).catch(() => {});
    }
  }

  async write(key, value) {
    this.assertAvailable();
    let serialized;
    try {
      serialized = JSON.stringify(value);
    } catch {
      throw new Error('安全存储内容无法序列化');
    }
    if (serialized === undefined) throw new Error('安全存储内容无法序列化');
    const encrypted = this.safeStorage.encryptString(serialized);
    if (!Buffer.isBuffer(encrypted) && !(encrypted instanceof Uint8Array)) {
      throw new Error('Windows 安全存储返回了无效密文');
    }
    await mkdir(this.directory, { recursive: true });
    await this.replace(this.pathFor(key), encrypted);
  }

  async normalizeDeleteStage(live, staged) {
    let stagedExists = false;
    let liveExists = false;
    try { await lstat(staged); stagedExists = true; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!stagedExists) return;
    try { await lstat(live); liveExists = true; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }

    // A missing live file means the previous process died after rename. Restore it
    // before retrying so a failed retry can still preserve the latest ciphertext.
    if (!liveExists) await rename(staged, live);
    else await this.removeFile(staged, { force: true });
  }

  async remove(key) {
    this.assertAvailable();
    const target = this.pathFor(key);
    const backup = `${target}.bak`;
    const stagedTarget = `${target}.deleting`;
    const stagedBackup = `${backup}.deleting`;
    const stage = async (source, destination) => {
      try {
        await rename(source, destination);
        return true;
      } catch (error) {
        if (error.code === 'ENOENT') return false;
        throw error;
      }
    };
    const restore = async (source, destination) => {
      try { await rename(source, destination); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    };

    let targetStaged = false;
    let backupStaged = false;
    try {
      await this.normalizeDeleteStage(target, stagedTarget);
      await this.normalizeDeleteStage(backup, stagedBackup);
      targetStaged = await stage(target, stagedTarget);
      try {
        backupStaged = await stage(backup, stagedBackup);
      } catch (error) {
        if (targetStaged) await restore(stagedTarget, target);
        throw error;
      }
      try {
        // Delete the older backup first. If this fails, the latest primary is still recoverable.
        if (backupStaged) await this.removeFile(stagedBackup, { force: true });
        if (targetStaged) await this.removeFile(stagedTarget, { force: true });
      } catch (error) {
        // Attempt every restoration even when one path cannot be restored. A backup
        // may already have been deleted, while the newest primary must still be put back.
        const restorations = [];
        if (targetStaged) restorations.push(restore(stagedTarget, target));
        if (backupStaged) restorations.push(restore(stagedBackup, backup));
        await Promise.allSettled(restorations);
        throw error;
      }
    } catch (error) {
      throw storeErrorForRemove(error);
    }
  }
}

function storeErrorForRemove(error) {
  const wrapped = new Error('安全存储删除失败，原登录态已尽力恢复');
  wrapped.code = 'SECURE_STORE_REMOVE_FAILED';
  wrapped.cause = error;
  return wrapped;
}
