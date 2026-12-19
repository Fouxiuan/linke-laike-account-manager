import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { assertAccountId } from './profile-ops.mjs';

const scripts = fileURLToPath(new URL('./weekly/', import.meta.url));
export class WeeklyError extends Error {}

export function period(start, end) {
  for (const value of [start, end]) {
    if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value) ||
        !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) {
      throw new WeeklyError('统计日期无效');
    }
  }
  if (start > end) throw new WeeklyError('结束日早于起始日');
  return `${start}至${end}`;
}

export function baseId(input) {
  const value = String(input || '').trim();
  if (/^[A-Za-z0-9]{20,60}$/.test(value)) return value;
  try {
    const url = new URL(value);
    const match = url.pathname.match(/^\/base\/([A-Za-z0-9]{20,60})\/?$/);
    if (url.protocol === 'https:' && /\.(?:feishu\.cn|larksuite\.com)$/.test(url.hostname) && match) return match[1];
  } catch {}
  throw new WeeklyError('请输入飞书多维表格的 Base 链接');
}

export function worker(job, rpc, timeout, signal) {
  const proc = spawn(process.env.WEEKLY_PYTHON || 'python', ['-u', join(scripts, 'worker.py')], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, PYTHONPATH: [join(scripts, '../..', '.local', 'weekly-python'), process.env.PYTHONPATH]
      .filter(Boolean).join(delimiter),
      PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1', ANONYMIZED_TELEMETRY: 'false', BROWSER_USE_SETUP_LOGGING: 'false' },
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new WeeklyError('周报步骤超时，请核对本次记录后恢复')), timeout);
    let done = false;
    const abort = () => finish(new WeeklyError('已停止自动导出，可在当前账号页面继续操作'));
    function finish(error, value) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      proc.kill();
      if (error) reject(error); else resolve(value);
    }
    proc.stdin.on('error', () => {});
    proc.once('error', () => finish(new WeeklyError('无法启动 Python，请检查周报依赖')));
    proc.once('close', () => finish(new WeeklyError('周报进程已退出，请检查 Python 和项目依赖')));
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    createInterface({ input: proc.stdout }).on('line', async line => {
      if (done) return;
      try {
        const msg = JSON.parse(line);
        if (msg.kind === 'result') return finish(null, msg.value);
        if (msg.kind === 'failure') return finish(new WeeklyError(msg.message));
        if (!rpc) throw new WeeklyError('周报返回了无效请求');
        const value = await rpc(msg);
        if (!done) proc.stdin.write(JSON.stringify({ value }) + '\n');
      } catch (error) { finish(error); }
    });
    proc.stdin.write(JSON.stringify(job) + '\n');
  });
}

export async function onAccountPage(contents, msg) {
  if (contents.isDestroyed() || new URL(contents.getURL()).origin !== 'https://www.life-partner.cn') {
    throw new WeeklyError('报表脚本已离开所选林客页面');
  }
  if (msg.kind === 'pointer' && Number.isSafeInteger(msg.point?.x) && Number.isSafeInteger(msg.point?.y)) {
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
      await contents.debugger.sendCommand('Input.dispatchMouseEvent', {
        type, x: msg.point.x, y: msg.point.y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1,
      });
    }
    return true;
  }
  if (msg.kind !== 'evaluate' || typeof msg.expression !== 'string') throw new WeeklyError('脚本请求不受支持');
  return contents.debugger.sendCommand('Runtime.evaluate', {
    expression: msg.expression, returnByValue: true, awaitPromise: true, timeout: 12_000,
  });
}

export async function downloadAccount(browser, account, job, directory, received, signal) {
  const verifyLogin = async action => {
    try { return await action(); }
    catch { throw Object.assign(new WeeklyError('内置账号身份未能验证，请检查登录状态'), { code: 'WEEKLY_LOGIN_UNAVAILABLE' }); }
  };
  const contents = await verifyLogin(() => browser.open(account.id));
  const isolated = contents.session;
  const listingRequests = new Set();
  const merchantRequests = new Set();
  let countsReady = false;
  let listing = null;
  let generation = 0;
  const observe = async (_event, method, params) => {
    if (!job.cooperation && method === 'Network.responseReceived') {
      const url = new URL(params.response.url);
      if (/(?:^|\.)life-partner\.cn$/.test(url.hostname) && url.pathname === '/data/life_partner/center/merchant/v3/list_panel' &&
          params.response.status === 200) merchantRequests.add(params.requestId);
      if (url.protocol === 'https:' && /(?:^|\.)life-partner\.cn$/.test(url.hostname) &&
          url.pathname === '/data/life_partner/download/center/v3/list_panel' && params.response.status === 200) {
        listingRequests.add(params.requestId);
      }
    }
    if (method === 'Network.loadingFinished' && merchantRequests.delete(params.requestId)) countsReady = true;
    if (method !== 'Network.loadingFinished' || !listingRequests.delete(params.requestId)) return;
    const serial = generation;
    try {
      const {body, base64Encoded} = await contents.debugger.sendCommand('Network.getResponseBody', {requestId: params.requestId});
      const response = JSON.parse(base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body);
      if (serial === generation && response.code === 0 && Array.isArray(response.data)) {
        listing = response.data.filter(row => typeof row.file_name === 'string')
          .map(row => ({ name: row.file_name.replace(/\.xlsx$/i, ''), url: row.file_url }));
      }
    } catch {}
  };
  contents.debugger.on('message', observe);
  let arm, item, resolveDownload, completed = false;
  const saved = new Promise(resolve => { resolveDownload = resolve; });
  const handle = (event, download, source) => {
    const name = download.getFilename();
    const exactLink = arm?.link && download.getURLChain().includes(arm.link);
    if (item || !arm || source !== contents || (!exactLink && name !== arm.name)) {
      event.preventDefault();
      if (arm && !item && source === contents) resolveDownload(null);
      return;
    }
    item = download;
    const file = join(directory, arm.name);
    item.setSavePath(file);
    item.once('done', (_event, state) => {
      completed = true;
      if (state === 'completed') received({ file, count: arm.count });
      resolveDownload(state === 'completed' ? file : null);
    });
  };
  isolated.on('will-download', handle);
  browser.downloadPopup = (source, url) => {
    if (source !== contents || !arm) return false;
    const target = new URL(url);
    const fromRecord = arm.link && url === arm.link;
    const platformBlob = target.protocol === 'blob:' && target.origin === 'https://www.life-partner.cn';
    if (platformBlob || (target.protocol === 'https:' && (fromRecord ||
        /(?:^|\.)(?:life-partner\.cn|bytedance\.net|bytecdn\.cn|byteimg\.com|volces\.com)$/.test(target.hostname)))) {
      contents.downloadURL(url);
    }
    return true;
  };
  try {
    if (!job.checkPeriod) await mkdir(directory, { recursive: true });
    return await worker({ mode: 'export', account: account.id, start: job.start, end: job.end, knownFile: job.knownFile,
      checkPeriod: job.checkPeriod, cooperation: job.cooperation }, async msg => {
      if (msg.kind === 'resetCount') { merchantRequests.clear(); countsReady = false; return true; }
      if (msg.kind === 'countsReady') return countsReady;
      if (msg.kind === 'resetRecords') { generation++; listingRequests.clear(); listing = null; return true; }
      if (msg.kind === 'records') return listing?.map(row => row.name) ?? null;
      if (msg.kind === 'verify') { await verifyLogin(() => browser.verify()); return true; }
      if (job.cooperation && msg.kind === 'cooperationStage') return true;
      if (job.cooperation && msg.kind === 'markCooperationExport') {
        await writeFile(join(directory, '服务中合作导出待核验.json'),
          JSON.stringify({ account: account.id, date: today(), startedAt: new Date().toISOString() }), { flag: 'wx' });
        return true;
      }
      if (job.cooperation && msg.kind === 'reload') { contents.reload(); return true; }
      if (job.cooperation && msg.kind === 'escapeCooperationRecords') {
        for (const type of ['keyDown', 'keyUp']) await contents.debugger.sendCommand('Input.dispatchKeyEvent', {
          type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27,
        });
        return true;
      }
      if (msg.kind === 'arm') {
        const name = msg.filename.endsWith('.xlsx') ? msg.filename : `${msg.filename}.xlsx`;
        const pattern = job.cooperation ? /^服务中合作明细\d{8}\.xlsx$/u : /^商家列表[\d_ -]+\.xlsx$/u;
        if (!pattern.test(name) || !Number.isSafeInteger(msg.count) || msg.count < 0) {
          throw new WeeklyError('导出文件名或商家数异常');
        }
        const matching = job.cooperation ? null : listing?.filter(row => row.name === name.slice(0, -5));
        const link = matching?.length === 1 && matching[0].url;
        const fromListing = typeof link === 'string' && link.startsWith('https://');
        arm = { name, count: msg.count, link: fromListing ? link : msg.link };
        if (fromListing) {
          contents.downloadURL(link);
          return true;
        }
        return false;
      }
      if (msg.kind === 'download') {
        let timer;
        let file;
        try {
          file = await Promise.race([saved, new Promise(resolve => { timer = setTimeout(() => resolve(null), 90_000); })]);
        } finally { clearTimeout(timer); }
        if (!file) throw new WeeklyError(`下载未完成或文件名不符，请核对 ${arm.name}`);
        await verifyLogin(() => browser.verify());
        return file;
      }
      return onAccountPage(contents, msg);
    }, 360_000, signal);
  } finally {
    contents.debugger.off('message', observe);
    browser.downloadPopup = null;
    isolated.off('will-download', handle);
    if (item && !completed) item.cancel();
    resolveDownload(null);
    if (!signal?.aborted) browser.close();
  }
}

const digest = async path => createHash('sha256').update(await readFile(path)).digest('hex');
async function originalMatches(file) {
  try { return (await stat(file.file)).isFile() && await digest(file.file) === file.hash; }
  catch { return false; }
}

const today = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date());

function publicationWindow() {
  const day = new Date(`${today()}T00:00:00Z`);
  const daysSinceFriday = (day.getUTCDay() + 2) % 7;
  day.setUTCDate(day.getUTCDate() - daysSinceFriday - 1);
  const end = day.toISOString().slice(0, 10);
  day.setUTCDate(day.getUTCDate() - 6);
  return { start: day.toISOString().slice(0, 10), end };
}

function completeWeek(start, end, window = publicationWindow()) {
  return end <= window.end && new Date(start).getUTCDay() === 5 &&
    Date.parse(end) - Date.parse(start) === 6 * 86_400_000;
}

const rosterKey = base => `weekly-roster:${base}`;
const snapshotKey = ({ base, start, end }) => `weekly-roster:${base}:${start}:${end}`;
const detailKey = job => `${snapshotKey(job)}:detail`;
const choiceKey = job => `${snapshotKey(job)}:choices`;
const publicationKey = base => `weekly-publication:${base}`;
const evidenceTokens = originals => originals.map(({ originalToken }) => originalToken);
const sameWeek = (left, right) => left.base === right.base && left.start === right.start && left.end === right.end;

function mergeInput(job, completion) {
  return { ...job, files: job.files.filter(item => item.hash && !item.error),
    originals: completion?.originals || [], rosterVersion: completion?.rosterVersion };
}

function originalEvidence(job, file) {
  if (!job.rosterVersion || !file?.hash || file.error || file.summaryError !== null ||
      !Number.isInteger(file.count) || file.count < 0 || !Number.isFinite(Date.parse(file.collectedAt))) return null;
  const { id, file: path, hash, count, collectedAt } = file;
  const originalToken = createHash('sha256').update(JSON.stringify(
    [job.base, job.start, job.end, job.id, id, path, hash, collectedAt],
  )).digest('hex');
  return { id, file: path, hash, count, collectedAt, batchId: job.id, originalToken };
}

function belongsToRoster(job, snapshot, original) {
  return job.rosterVersion === snapshot.version || snapshot.revalidatedOriginals?.includes(original.originalToken);
}

export class WeeklyReports {
  constructor(accounts, browser, storage, stateDir, {
    collect = downloadAccount, collectCooperation = downloadAccount, combineCooperation = worker,
  } = {}) {
    Object.assign(this, { accounts, browser, storage, stateDir, collect, collectCooperation, combineCooperation });
    this.busy = false;
  }

  async locked(action) {
    if (this.busy) throw new WeeklyError('已有周报正在运行');
    this.busy = true;
    try { return await this.accounts.exclusive(action); }
    finally { this.busy = false; }
  }

  async latest(batchId) {
    const job = await this.storage.read(batchId ? `weekly-batch:${assertAccountId(batchId)}` : 'weekly-last');
    if (!job) return null;
    if (job.excelOnly) return job;
    const { files, start, end, id, accounts, root, base } = job;
    const window = publicationWindow();
    const eligible = start === window.start && end === window.end;
    const snapshot = await this.storage.read(snapshotKey(job));
    const roster = await this.batchRoster(job, snapshot);
    const completion = await this.weekCompletion(job, snapshot, roster);
    const inputs = mergeInput(job, completion);
    let result = job.result;
    if (completion) completion.choices = {};
    if (inputs.originals.length > 1 || inputs.files.length > 1) {
      const merged = await worker({ ...inputs, mode: 'merge' }, null, 120_000).catch(() => null);
      if (merged && !Object.keys(merged.invalidOriginals).length) {
        const { choices, conflicts } = await this.conflictChoices(job, completion, merged.conflicts);
        if (completion) completion.choices = choices;
        result = { added: 0, updated: 0, ...result, unique: merged.unique, conflicts };
      } else {
        if (completion) completion.detailSync = { status: 'recoverable' };
        if (result) result = { ...result, conflicts: [], choiceError: '无法重新核验冲突，请恢复明细同步' };
      }
    } else if (result?.conflicts?.length) {
      result = { ...result, conflicts: [] };
    }
    return { files, start, end, id, accounts, result, root, base, roster, completion,
      publicationWindow: { ...window, eligible } };
  }

  summaryInput(job) {
    if (!job?.publicationWindow.eligible) throw new WeeklyError('仅最近结束的完整统计周可预览汇总');
    const { completion } = job;
    if (!completion?.complete || completion.detailSync.status !== 'verified' || !completion.detailSync.table) {
      throw new WeeklyError('请先收齐应报原件并完成明细回读核验');
    }
    const { base, start, end, rosterVersion, originals, detailSync, choices } = completion;
    return { base, start, end, rosterVersion, originals, detailSync, detailTable: detailSync.table, choices };
  }

  async previewSummary({ id }) {
    return this.locked(async () => {
      const inputs = this.summaryInput(await this.latest(assertAccountId(id)));
      const previous = await this.publicationStatus(inputs);
      if (previous && previous.status !== '已发布') throw new WeeklyError('请先恢复未完成的发布');
      return worker({ mode: 'preview-summary', base: inputs.base, inputs, previous }, null, 1_800_000);
    });
  }

  async publicationStatus({ base }) {
    const state = await this.storage.read(publicationKey(baseId(base)));
    if (!state) return null;
    const { publicationId, scope, status, missing } = state;
    return { publicationId, scope, status: status === '更新中' && !this.busy ? '待恢复' : status,
      missing: missing && { message: missing.message, token: missing.token, labels: missing.labels } };
  }

  async publications() {
    const bases = new Set((await this.history()).map(item => item.base).filter(Boolean));
    const states = await Promise.all([...bases].map(base => this.publicationStatus({ base })));
    return states.filter(Boolean);
  }

  async publishSummary({ id, confirmation }) {
    return this.locked(async () => {
      if (!confirmation || typeof confirmation !== 'string') throw new WeeklyError('请先确认汇总预览');
      const batch = await this.latest(assertAccountId(id));
      if (!batch) throw new WeeklyError('批次已改变，请刷新');
      const previous = await this.publicationStatus(batch);
      if (previous && previous.status !== '已发布') throw new WeeklyError('请先恢复未完成的发布');
      return this.writeSummary({ mode: 'publish-summary', base: batch.base, inputs: this.summaryInput(batch),
        previous, confirmation, publicationId: randomUUID() });
    });
  }

  async autoPublish(batch) {
    if (!batch.publicationWindow.eligible || !batch.completion?.complete ||
        batch.completion.detailSync.status !== 'verified') return;
    const previous = await this.publicationStatus(batch);
    if (previous && previous.status !== '已发布') return;
    return this.writeSummary({ mode: 'publish-summary', base: batch.base, inputs: this.summaryInput(batch),
      previous, automatic: true, publicationId: randomUUID() });
  }

  async resumeSummary({ base: input, publicationId, confirmedMissing }) {
    return this.locked(async () => {
      const base = baseId(input);
      const state = await this.storage.read(publicationKey(base));
      if (!state || state.publicationId !== publicationId || state.status === '已发布' || state.scope.base !== base) {
        throw new WeeklyError('待恢复的发布已改变，请刷新');
      }
      const recovered = await this.writeSummary({ mode: 'resume-summary', base, state, confirmedMissing });
      const window = { base, ...publicationWindow() };
      if (recovered.scope.end < window.end) {
        const [batch] = await this.weekBatches(window);
        if (batch) await this.autoPublish(await this.latest(batch.id));
      }
      return recovered;
    });
  }

  async writeSummary(job) {
    const key = publicationKey(job.base);
    const result = await worker(job, async msg => {
      if (msg.kind === 'begin') {
        const window = publicationWindow();
        if (job.inputs.start !== window.start || job.inputs.end !== window.end) {
          throw new WeeklyError('发布窗口已改变，请重新预览最近结束的完整统计周');
        }
      } else if (msg.kind !== 'checkpoint') throw new WeeklyError('周报返回了无效请求');
      await this.storage.write(key, msg.state);
      return true;
    }, 1_800_000);
    if (result.action) return result;
    await this.storage.write(key, result);
    return this.publicationStatus(job);
  }

  async rosterAccounts(ids, previous = []) {
    if (!Array.isArray(ids)) throw new WeeklyError('请选择应报林客账号');
    const cards = await this.accounts.list();
    return [...new Set(ids.map(assertAccountId))].map(id => {
      const card = cards.find(item => item.id === id) || previous.find(item => item.id === id);
      if (!card || (card.platform && card.platform !== 'linke')) throw new WeeklyError('应报名单只能包含林客账号');
      return { id, displayName: card.displayName };
    });
  }

  async getRoster({ base: input, start, end }) {
    return this.locked(async () => {
      const base = baseId(input);
      const window = publicationWindow();
      if (start == null && end == null) ({ start, end } = window);
      period(start, end);
      const revisions = await this.storage.read(rosterKey(base)) || [];
      const snapshot = await this.storage.read(snapshotKey({ base, start, end })) || null;
      return { base, start, end, window, configured: revisions.at(-1) || null, snapshot };
    });
  }

  async configureRoster({ base: input, ids }) {
    return this.locked(async () => {
      const base = baseId(input);
      const revisions = await this.storage.read(rosterKey(base)) || [];
      const accounts = await this.rosterAccounts(ids, revisions.at(-1)?.accounts);
      const { end } = publicationWindow();
      const effectiveStart = revisions.length ? new Date(Date.parse(end) + 86_400_000).toISOString().slice(0, 10) : null;
      const revision = { version: randomUUID(), effectiveStart, accounts };
      await this.storage.write(rosterKey(base), [...revisions.filter(item => item.effectiveStart !== effectiveStart), revision]);
      return revision;
    });
  }

  async freezeRoster(job) {
    const key = snapshotKey(job);
    const existing = await this.storage.read(key);
    if (existing) return existing;
    const revisions = await this.storage.read(rosterKey(job.base)) || [];
    const configured = revisions.findLast(item => item.effectiveStart === null || item.effectiveStart <= job.start);
    const snapshot = { version: randomUUID(), configuredVersion: configured?.version ?? null,
      frozenAt: new Date().toISOString(), accounts: configured?.accounts || [] };
    await this.storage.write(key, snapshot);
    return snapshot;
  }

  async reviseRoster({ base: input, start, end, ids, version, confirmed }) {
    return this.locked(async () => {
      if (confirmed !== true) throw new WeeklyError('请确认调整本周应报名单');
      const base = baseId(input);
      const window = publicationWindow();
      if (start !== window.start || end !== window.end) throw new WeeklyError('只能调整本周已结束的统计周名单');
      const key = snapshotKey({ base, start, end });
      const snapshot = await this.storage.read(key);
      if (!snapshot || snapshot.version !== version) throw new WeeklyError('应报名单已改变，请刷新');
      const accounts = await this.rosterAccounts(ids, snapshot.accounts);
      if (accounts.length === snapshot.accounts.length &&
          accounts.every(member => snapshot.accounts.some(item => item.id === member.id))) return snapshot;
      const revalidatedOriginals = [];
      for (const batch of await this.weekBatches({ base, start, end })) {
        for (const file of batch.files) {
          const original = originalEvidence(batch, file);
          if (original && accounts.some(member => member.id === file.id) && await originalMatches(file)) {
            revalidatedOriginals.push(original.originalToken);
          }
        }
      }
      const revised = { ...snapshot, accounts, version: randomUUID(), revisedAt: new Date().toISOString(),
        revalidatedOriginals };
      await this.storage.write(key, revised);
      return revised;
    });
  }

  async batchRoster(job, snapshot) {
    if (!snapshot) return null;
    const cards = await this.accounts.list();
    const accounts = await Promise.all(snapshot.accounts.map(async member => {
      const card = cards.find(item => item.id === member.id);
      const file = job.files.find(item => item.id === member.id);
      const selected = job.accounts.some(item => item.id === member.id);
      const original = originalEvidence(job, file);
      if (original) {
        if (!await originalMatches(file)) return { ...member, status: 'raw-invalid', reason: '导出原件已变更或无法读取' };
        if (!belongsToRoster(job, snapshot, original)) {
          return { ...member, status: 'raw-invalid', reason: '该原件未按冻结名单核验' };
        }
        if (file.count > 0) return { ...member, status: 'reported' };
        const { originalToken } = original;
        return { ...member, status: file.zeroConfirmation === originalToken ? 'reported' : 'zero-unconfirmed', originalToken };
      }
      if (file?.failure === 'login-unavailable' || (!file && card?.status !== 'ready')) {
        return { ...member, status: 'login-unavailable', reason: file?.error };
      }
      if (!selected) return { ...member, status: 'omitted' };
      return { ...member, status: 'raw-invalid', reason: file?.error || file?.summaryError || '没有已核验的原件' };
    }));
    const { revalidatedOriginals, ...roster } = snapshot;
    return { ...roster, accounts };
  }

  async weekBatches(scope) {
    const history = (await this.history()).filter(item => sameWeek(item, scope));
    const batches = await Promise.all(history.map(async ({ id }) => {
      try { return await this.storage.read(`weekly-batch:${id}`); }
      catch (error) {
        if (error.code !== 'SECURE_STORE_CORRUPT') throw error;
        return null;
      }
    }));
    return batches.filter((batch, index) => batch?.id === history[index].id && sameWeek(batch, scope));
  }

  async weekCompletion(job, snapshot, roster) {
    if (!snapshot) return null;
    const batches = await this.weekBatches(job);
    if (!batches.some(batch => batch.id === job.id)) batches.push(job);
    const originals = [];
    const missingAccounts = [];
    for (const member of roster.accounts) {
      const candidates = batches.flatMap(batch => {
        const file = batch.files.find(item => item.id === member.id);
        const original = originalEvidence(batch, file);
        return original && belongsToRoster(batch, snapshot, original) &&
          (original.count > 0 || file.zeroConfirmation === original.originalToken) ? [original] : [];
      }).sort((left, right) => Date.parse(right.collectedAt) - Date.parse(left.collectedAt));
      let selected;
      for (const original of candidates) {
        if (await originalMatches(original)) {
          selected = original;
          break;
        }
      }
      if (selected) originals.push(selected);
      else missingAccounts.push(member);
    }
    const complete = roster.accounts.length > 0 && missingAccounts.length === 0;
    const receipt = complete ? await this.storage.read(detailKey(job)) : null;
    const matches = receipt?.version === snapshot.version &&
      JSON.stringify(receipt.tokens) === JSON.stringify(evidenceTokens(originals));
    return { base: job.base, start: job.start, end: job.end, rosterVersion: snapshot.version,
      complete, originals, missingAccounts, detailSync: matches ? receipt.detailSync : { status: 'not-synced' } };
  }

  async confirmZero({ id, account, version, originalToken }) {
    return this.locked(async () => {
      const batchId = assertAccountId(id);
      const accountId = assertAccountId(account);
      const job = await this.storage.read(`weekly-batch:${batchId}`);
      if (!job || job.id !== batchId) throw new WeeklyError('批次已改变，请刷新');
      const roster = await this.batchRoster(job, await this.storage.read(snapshotKey(job)));
      if (!roster || roster.version !== version) throw new WeeklyError('应报名单已改变，请刷新');
      const member = roster.accounts.find(item => item.id === accountId);
      if (!member?.originalToken || member.originalToken !== originalToken) {
        throw new WeeklyError('零家原件未通过核验或已改变，请刷新');
      }
      job.files.find(item => item.id === accountId).zeroConfirmation = originalToken;
      if ((await this.storage.read('weekly-last'))?.id === batchId) await this.save(job);
      else await this.storage.write(`weekly-batch:${batchId}`, job);
      return this.latest(batchId);
    });
  }

  async history() {
    return await this.storage.read('weekly-history') || [];
  }

  takeOver() {
    if (!this.exportController) return false;
    this.exportController.abort();
    return true;
  }

  async save(job) {
    await this.storage.write(`weekly-batch:${job.id}`, job);
    await this.storage.write('weekly-last', job);
  }

  async run(input, root) {
    return this.locked(async () => {
      const { start, end } = input;
      const range = period(start, end);
      const excelOnly = input.excelOnly === true;
      const base = excelOnly ? '' : baseId(input.base);
      const ids = [...new Set(input.ids.map(assertAccountId))];
      const cards = await this.accounts.list();
      const accounts = ids.map(id => cards.find(card => card.id === id));
      if (!root || !accounts.length || accounts.some(card => card?.platform !== 'linke')) {
        throw new WeeklyError('请选择数据目录和可访问的林客账号');
      }
      const job = { id: randomUUID(), base, start, end, collected: today(), root, ...(excelOnly ? { excelOnly: true } : {}),
        accounts: accounts.map(({ id, displayName }) => ({ id, displayName })), files: [], choices: {} };
      if (!excelOnly && completeWeek(start, end)) job.rosterVersion = (await this.freezeRoster(job)).version;
      await this.save(job);
      const history = await this.history();
      await this.storage.write('weekly-history', [{ id: job.id, base, start, end, collected: job.collected }, ...history]);
      for (const account of accounts) {
        const directory = join(root, '林客', account.id, range, job.id);
        const entry = { id: account.id };
        job.files.push(entry);
        const controller = new AbortController();
        this.exportController = controller;
        try {
          if (account.status !== 'ready') {
            throw Object.assign(new WeeklyError('账号需要重新登录'), { code: 'WEEKLY_LOGIN_UNAVAILABLE' });
          }
          const result = await this.collect(this.browser, account, job, directory, raw => {
            Object.assign(entry, raw, { collectedAt: new Date().toISOString() });
          }, controller.signal);
          const inspected = await worker({ mode: 'inspect', ...result, strictSummary: Boolean(job.rosterVersion) }, null, 120_000);
          Object.assign(entry, result, inspected, { collectedAt: entry.collectedAt || new Date().toISOString() });
          {
            const cooperation = await this.collectCooperation(this.browser, account, { ...job, cooperation: true },
              directory, () => {}, controller.signal);
            entry.cooperation = { ...cooperation, date: today() };
            if (cooperation.file) entry.cooperation.hash = await digest(cooperation.file);
            entry.combined = await this.combineCooperation({ mode: 'combine-cooperation', start, end,
              merchant: entry, cooperation: entry.cooperation, directory }, null, 120_000, controller.signal);
          }
        } catch (error) {
          if (error.code === 'WEEKLY_LOGIN_UNAVAILABLE') entry.failure = 'login-unavailable';
          entry.error = error instanceof WeeklyError ? error.message : '导出或合并失败，请核对账号、页面和原件';
        } finally {
          this.exportController = null;
          await this.save(job);
        }
        if (controller.signal.aborted) return { ...await this.latest(), takenOver: account.displayName };
      }
      return excelOnly ? this.latest(job.id) : this.upload(job);
    });
  }

  async resume({ id, choices, choiceEvidence, confirmedMissing = false }) {
    return this.locked(async () => {
      const job = await this.storage.read(`weekly-batch:${assertAccountId(id)}`);
      if (!job || job.id !== id) throw new WeeklyError('批次已改变，请刷新');
      if (job.excelOnly) throw new WeeklyError('此批次仅导出 Excel，不能同步飞书');
      return this.upload(job, { choices, choiceEvidence,
        confirmedMissing: confirmedMissing === true && job.result?.error?.startsWith('上次新增回执不确定') });
    });
  }

  async conflictChoices(job, completion, candidates, submission) {
    const previous = completion ? await this.storage.read(choiceKey(job)) : null;
    const scoped = previous?.version === completion?.rosterVersion ? previous?.choices : null;
    const verified = {};
    const choices = {};
    const localChoices = { ...job.choices };
    const conflicts = [];
    const rejected = new Set(Object.keys(submission?.choices || {}));
    const shown = new Map(job.result?.conflicts?.map(conflict => [conflict.merchant, conflict.evidence]));
    for (const conflict of candidates) {
      const { merchant, evidence, scope, sources } = conflict;
      const required = scope === 'required';
      const stored = scoped?.[merchant];
      let account = required ? (stored?.evidence === evidence ? stored.account : undefined) : localChoices[merchant];
      if (rejected.has(merchant)) {
        const selected = submission.choices[merchant];
        const displayedEvidence = submission.choiceEvidence?.[merchant] ?? shown.get(merchant);
        if (typeof selected === 'string' && Object.hasOwn(sources, selected) && displayedEvidence === evidence) {
          rejected.delete(merchant);
          account = selected;
          if (!required) localChoices[merchant] = account;
        }
      }
      if (!Object.hasOwn(sources, account)) {
        conflicts.push(conflict);
      } else if (required) {
        verified[merchant] = { evidence, account };
        choices[merchant] = account;
      }
    }
    if (submission) {
      if (completion && (previous || Object.keys(verified).length)) {
        const next = { version: completion.rosterVersion, choices: verified };
        if (JSON.stringify(previous) !== JSON.stringify(next)) await this.storage.write(choiceKey(job), next);
      }
      if (JSON.stringify(job.choices) !== JSON.stringify(localChoices)) {
        job.choices = localChoices;
        await this.save(job);
      }
    }
    return { choices, localChoices, conflicts, rejected: [...rejected] };
  }

  async upload(job, submission = {}) {
    const snapshot = await this.storage.read(snapshotKey(job));
    const completion = await this.weekCompletion(job, snapshot, await this.batchRoster(job, snapshot));
    const inputs = mergeInput(job, completion);
    const { files, originals } = inputs;
    if (files.length || originals.length) {
      const key = createHash('sha256').update(`${job.base}/${job.start}/${job.end}`).digest('hex');
      const journal = join(this.stateDir, `${key}.json`);
      await mkdir(dirname(journal), { recursive: true });
      job.result = { conflicts: [], unique: 0, added: 0, updated: 0, ...job.result,
        error: undefined, choiceError: undefined, detailSync: { status: 'recoverable' } };
      await this.save(job);
      if (snapshot) await this.storage.write(detailKey(job), null);
      let detailSync = { status: 'recoverable' };
      try {
        const { requiredDetailSync, ...result } = await worker(
          { ...inputs, journal, confirmedMissing: submission.confirmedMissing, mode: 'sync' }, msg => {
            if (msg.kind !== 'choices') throw new WeeklyError('周报返回了无效请求');
            return this.conflictChoices(job, completion, msg.conflicts, submission);
          }, 1_800_000,
        );
        job.result = result;
        detailSync = requiredDetailSync;
      } catch (error) {
        job.result.error = error.message;
      }
      if (completion?.complete) {
        await this.storage.write(detailKey(job), {
          version: completion.rosterVersion, tokens: evidenceTokens(originals), detailSync,
        });
      }
    }
    await this.save(job);
    const batch = await this.latest();
    try { batch.summary = await this.autoPublish(batch); }
    catch (error) { batch.summary = { action: 'blocked', message: error.message }; }
    return batch;
  }
}
