import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { app, BrowserWindow, safeStorage } from 'electron';
import { AccountView } from '../account-view.mjs';
import { AccountService } from '../account-service.mjs';
import { AccountStore } from '../account-store.mjs';
import { EncryptedFileStore } from '../secure-store.mjs';
import { captureAuthState, validatePlatformSession } from '../platforms.mjs';
import { downloadAccount, period } from '../weekly.mjs';

const root = join(app.getPath('appData'), '林客来客多账号管理');
app.setPath('userData', root);
app.disableHardwareAcceleration();

async function check() {
  const store = new AccountStore({ secureStore: new EncryptedFileStore({ directory: join(root, 'secure'), safeStorage }) });
  const ready = (await store.list()).filter(card => card.platform === 'linke' && card.status === 'ready');
  const checkPeriod = process.argv.includes('--check-period');
  const cards = checkPeriod ? ready : ready.slice(0, 2);
  assert.ok(cards.length >= (checkPeriod ? 1 : 2), '缺少可验证的林客卡片');
  const window = new BrowserWindow({ show: false, width: 1420, height: 920 });
  const snapshots = new Map();
  const browser = new AccountView(window, {
    requireAccount: id => store.get(id),
    validate: (card, connection) => validatePlatformSession(card.platform, connection),
    captureCandidate: AccountService.prototype.captureCandidate,
    captureAuthState,
    progress() {},
    commitCandidate: (card, candidate) => snapshots.set(card.id, candidate.snapshot),
    store: {
      validateLogin: (...args) => store.validateLogin(...args),
      readSnapshot: id => snapshots.get(id) || store.readSnapshot(id),
      setActive() {},
    },
  });
  window.showInactive();
  try {
    if (checkPeriod) {
      window.setSize(1180, 780);
      const [start, end] = process.argv.slice(-2);
      period(start, end);
      for (const card of cards) {
        const result = await downloadAccount(browser, card, {start, end, checkPeriod: true});
        assert.ok(Number.isSafeInteger(result.count) && result.count >= 0);
        console.log(card.alias || '林客账号', result.start, result.end, result.count);
      }
      return;
    }
    if (process.argv.includes('--download')) {
      const account = cards[process.argv.includes('--second') ? 1 : 0];
      const [start, end] = process.argv.slice(-2);
      const directory = join(process.cwd(), '.local', '验收原件', '林客', account.id, period(start, end), randomUUID());
      const knownFile = process.argv.includes('--file') ? process.argv[process.argv.indexOf('--file') + 1] : undefined;
      const result = await downloadAccount(browser, account, { start, end, knownFile }, directory, () => {});
      console.log('原件', JSON.stringify(result));
      return;
    }
    const sessions = [];
    for (const card of cards) {
      const contents = await browser.open(card.id);
      assert.equal((await browser.verify()).authenticated, true);
      assert.equal(await contents.executeJavaScript('window.accounts === undefined && window.opener === null'), true);
      sessions.push(contents.session);
    }
    assert.notEqual(sessions[0], sessions[1]);
    assert.notEqual(sessions[0], window.webContents.session);
    const contents = await browser.open(cards[0].id);
    assert.equal(contents.session, sessions[0]);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(downloadAccount(browser, cards[0], {start:'2026-11-20', end:'2026-11-26'},
      app.getPath('temp'), () => {}, controller.signal), /接管当前页面|当前账号页面/);
    assert.equal(browser.view.webContents.isDestroyed(), false);
    assert.equal((await browser.verify()).authenticated, true);
    console.log('两卡在线核验、会话隔离、重开和停止自动化后接管通过');
  } finally {
    browser.close();
    window.destroy();
  }
}

app.whenReady().then(check).then(() => app.quit()).catch(error => {
  console.log('核验停止', error.code || error.message);
  app.exit(1);
});
