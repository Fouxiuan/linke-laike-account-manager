import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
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

function worker(job, rpc, timeout, signal) {
  const proc = spawn(process.env.WEEKLY_PYTHON || 'python', ['-u', join(scripts, 'worker.py')], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, PYTHONPATH: join(scripts, '../..', '.local', 'weekly-python'),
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
  const contents = await browser.open(account.id);
  const isolated = contents.session;
  const listingRequests = new Set();
  const merchantRequests = new Set();
  let countsReady = false;
  let listing = null;
  let generation = 0;
  const observe = async (_event, method, params) => {
    if (method === 'Network.responseReceived') {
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
    return await worker({ mode: 'export', account: account.id, start: job.start, end: job.end, knownFile: job.knownFile, checkPeriod: job.checkPeriod }, async msg => {
      if (msg.kind === 'resetCount') { merchantRequests.clear(); countsReady = false; return true; }
      if (msg.kind === 'countsReady') return countsReady;
      if (msg.kind === 'resetRecords') { generation++; listingRequests.clear(); listing = null; return true; }
      if (msg.kind === 'records') return listing?.map(row => row.name) ?? null;
      if (msg.kind === 'verify') { await browser.verify(); return true; }
      if (msg.kind === 'arm') {
        const name = msg.filename.endsWith('.xlsx') ? msg.filename : `${msg.filename}.xlsx`;
        if (!/^商家列表[\d_ -]+\.xlsx$/u.test(name) || !Number.isSafeInteger(msg.count) || msg.count < 0) {
          throw new WeeklyError('导出文件名或商家数异常');
        }
        const matching = listing?.filter(row => row.name === name.slice(0, -5));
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
        await browser.verify();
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
const today = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date());

function publicationWindow() {
  const day = new Date(`${today()}T00:00:00Z`);
  const daysSinceFriday = (day.getUTCDay() + 2) % 7;
  day.setUTCDate(day.getUTCDate() - daysSinceFriday - 1);
  const end = day.toISOString().slice(0, 10);
  day.setUTCDate(day.getUTCDate() - 6);
  return { start: day.toISOString().slice(0, 10), end };
}

export class WeeklyReports {
  constructor(accounts, browser, storage, stateDir, { collect = downloadAccount } = {}) {
    Object.assign(this, { accounts, browser, storage, stateDir, collect });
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
    const { files, start, end, id, accounts, result, root, base } = job;
    const window = publicationWindow();
    const eligible = start === window.start && end === window.end;
    return { files, start, end, id, accounts, result, root, base, publicationWindow: { ...window, eligible } };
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
      const base = baseId(input.base);
      const ids = [...new Set(input.ids.map(assertAccountId))];
      const cards = await this.accounts.list();
      const accounts = ids.map(id => cards.find(card => card.id === id));
      if (!root || !accounts.length || accounts.some(card => card?.platform !== 'linke' || card.status !== 'ready')) {
        throw new WeeklyError('请选择数据目录和可访问的林客账号');
      }
      const job = { id: randomUUID(), base, start, end, collected: today(), root,
        accounts: accounts.map(({ id, displayName }) => ({ id, displayName })), files: [], choices: {} };
      await this.save(job);
      const history = await this.history();
      await this.storage.write('weekly-history', [{ id: job.id, start, end, collected: job.collected }, ...history]);
      for (const account of accounts) {
        const directory = join(root, '林客', account.id, range, job.id);
        const entry = { id: account.id };
        job.files.push(entry);
        const controller = new AbortController();
        this.exportController = controller;
        try {
          const result = await this.collect(this.browser, account, job, directory, raw => Object.assign(entry, raw), controller.signal);
          await worker({ mode: 'inspect', ...result }, null, 120_000);
          entry.hash = await digest(result.file);
        } catch (error) {
          entry.error = error instanceof WeeklyError ? error.message : '内置账号身份或页面未能验证，请检查登录状态';
        } finally {
          this.exportController = null;
          await this.save(job);
        }
        if (controller.signal.aborted) return { ...await this.latest(), takenOver: account.displayName };
      }
      return this.upload(job);
    });
  }

  async resume({ id, choices, confirmedMissing = false }) {
    return this.locked(async () => {
      const job = await this.storage.read(`weekly-batch:${assertAccountId(id)}`);
      if (!job || job.id !== id) throw new WeeklyError('批次已改变，请刷新');
      for (const [merchant, account] of Object.entries(choices || {})) {
        const conflict = job.result?.conflicts?.find(row => row.merchant === merchant);
        if (!conflict || !Object.hasOwn(conflict.sources, account)) throw new WeeklyError('冲突选择无效');
        job.choices[merchant] = account;
      }
      await this.save(job);
      return this.upload(job, confirmedMissing === true && job.result?.error?.startsWith('上次新增回执不确定'));
    });
  }

  async upload(job, confirmedMissing = false) {
    const files = job.files.filter(item => item.hash && !item.error);
    for (const item of files) {
      if (!(await stat(item.file)).isFile() || await digest(item.file) !== item.hash) throw new WeeklyError('导出原件已变更');
    }
    if (files.length) {
      const key = createHash('sha256').update(`${job.base}/${job.start}/${job.end}`).digest('hex');
      const journal = join(this.stateDir, `${key}.json`);
      await mkdir(dirname(journal), { recursive: true });
      job.result = { conflicts: [], unique: 0, added: 0, updated: 0, ...job.result,
        error: undefined, detailSync: { status: 'recoverable' } };
      await this.save(job);
      try {
        job.result = await worker({ ...job, files, journal, confirmedMissing, mode: 'sync' }, null, 1_800_000);
      } catch (error) {
        job.result.error = error.message;
      }
    }
    await this.save(job);
    return this.latest();
  }
}
