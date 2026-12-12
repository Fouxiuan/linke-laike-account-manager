import { WebContentsView, session } from 'electron';
import { assertAccountId } from './profile-ops.mjs';
import { assertAllowedPlatformUrl, getPlatform, restoreAuthState } from './platforms.mjs';
import { CDP_COMMAND_TIMEOUT_MS } from './edge-cdp.mjs';

export async function bounded(operation, ms = CDP_COMMAND_TIMEOUT_MS) {
  let timer;
  try {
    return await Promise.race([operation, new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('页面响应超时'), { code: 'CDP_COMMAND_TIMEOUT' })), ms);
    })]);
  } finally { clearTimeout(timer); }
}

function partition(id) {
  return session.fromPartition(`persist:merchant-${assertAccountId(id)}`);
}

export class AccountView {
  constructor(window, accounts) {
    this.window = window;
    this.accounts = accounts;
    window.on('resize', () => this.layout());
    window.on('closed', () => this.close());
  }

  layout() {
    if (!this.view || this.window.isDestroyed()) return;
    const [width, height] = this.window.getContentSize();
    this.view.setBounds({ x: 0, y: 76, width, height: Math.max(0, height - 76) });
  }

  close() {
    if (!this.view) return;
    if (!this.window.isDestroyed()) this.window.contentView.removeChildView(this.view);
    this.view.webContents.close();
    this.view = null;
  }

  async clear(id) {
    if (this.account?.id === id) this.close();
    await partition(id).clearData();
  }

  async verify() {
    const proof = await this.accounts.validate(this.account, this.connection);
    if (!proof.authenticated || (this.account.platform === 'linke' &&
        (!proof.identityHash || (this.expectedHash && this.expectedHash !== proof.identityHash)))) {
      throw Object.assign(new Error('当前页面未能确认所选账号'), {code: 'SESSION_NOT_CONFIRMED'});
    }
    await this.accounts.store.validateLogin(this.account.id, proof);
    return proof;
  }

  async open(id) {
    const account = await this.accounts.requireAccount(assertAccountId(id));
    if (account.status !== 'ready') throw new Error('账号需要重新登录');
    const snapshot = await this.accounts.store.readSnapshot(id);
    if (!snapshot) throw new Error('账号缺少已验证的登录态');
    this.close();
    const isolated = partition(id);
    isolated.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    isolated.setPermissionCheckHandler(() => false);
    const view = new WebContentsView({ webPreferences: {
      session: isolated, sandbox: true, nodeIntegration: false, contextIsolation: true,
      webviewTag: false, devTools: false, backgroundThrottling: false,
    } });
    const contents = view.webContents;
    const allowed = url => {
      try { return Boolean(assertAllowedPlatformUrl(account.platform, url)); } catch { return false; }
    };
    for (const event of ['will-navigate', 'will-redirect']) {
      contents.on(event, (request, url) => { if (!allowed(url)) request.preventDefault(); });
    }
    contents.setWindowOpenHandler(({ url }) => {
      if (this.downloadPopup?.(contents, url)) return { action: 'deny' };
      if (allowed(url)) void contents.loadURL(url).catch(() => {});
      return { action: 'deny' };
    });
    this.view = view;
    this.account = account;
    this.expectedHash = snapshot.identityHash;
    try {
      view.setVisible(false);
      this.window.contentView.addChildView(view);
      this.layout();
      contents.debugger.attach('1.3');
      await bounded(contents.loadURL('about:blank'));
      this.connection = { cdp: { send: (method, params) => bounded(contents.debugger.sendCommand(method, params)) } };
      if (account.platform === 'laike' || this.expectedHash) {
        await bounded(contents.loadURL(getPlatform(account.platform).url));
      }
      let proof;
      if (account.platform === 'laike' || this.expectedHash) {
        try { proof = await this.verify(); } catch { /* Restore this card's verified snapshot. */ }
      }
      if (!proof) {
        await isolated.clearData();
        await restoreAuthState(account.platform, this.connection, snapshot);
        proof = await this.verify();
      }
      const candidate = await this.accounts.captureCandidate(account, this.connection, proof);
      await this.accounts.commitCandidate(account, candidate);
      this.expectedHash = candidate.snapshot.identityHash;
      await this.accounts.store.setActive(id);
      view.setVisible(true);
      this.layout();
      contents.focus();
      return contents;
    } catch (error) {
      this.close();
      throw error;
    }
  }
}
