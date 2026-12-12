import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

import {
  PLATFORMS,
  assertAllowedPlatformUrl,
  captureAuthState,
  normalizeAuthState,
  parseRootLifeAccountId,
  restoreAuthState,
  validatePlatformSession,
} from '../desktop/platforms.mjs';

function storage(origin, entries = []) {
  return { origin, href: `${origin}/fixture`, localStorage: entries };
}

function sessionHarness({ cookies = [], pageStorage = null, proof = null, pageReady = () => true } = {}) {
  const calls = [];
  const identityExpressions = [];
  const session = {
    sessionId: 'fixture-session',
    cdp: {
      async send(method, params, sessionId) {
        calls.push({ method, params, sessionId });
        if (method === 'Network.getCookies') return { cookies: structuredClone(cookies) };
        return {};
      },
    },
    async evaluate(expression) {
      if (expression.includes('document.readyState')) return pageReady();
      if (expression.includes('Object.entries(localStorage)')) return structuredClone(pageStorage);
      identityExpressions.push(expression);
      return typeof proof === 'function' ? proof(expression) : structuredClone(proof);
    },
  };
  return { session, calls, identityExpressions };
}

function executeIdentity(expression, { page, response, onRequest = () => {} }) {
  return runInNewContext(expression, {
    URL,
    location: page,
    fetch: async (url, options) => {
      onRequest(String(url), options);
      return {
        ok: response.httpOk,
        status: response.status,
        json: async () => structuredClone(response.body),
      };
    },
  });
}

test('平台入口固定且 URL 白名单拒绝伪造域名', () => {
  assert.equal(PLATFORMS.linke.url, 'https://www.life-partner.cn/vmok/');
  assert.equal(PLATFORMS.laike.url, 'https://life.douyin.com/');
  assert.equal(assertAllowedPlatformUrl('linke', 'https://www.life-partner.cn/vmok/'), PLATFORMS.linke.url);
  assert.throws(() => assertAllowedPlatformUrl('linke', 'https://life-partner.cn.evil.test/vmok/'), {
    code: 'PLATFORM_URL_NOT_ALLOWED',
  });
  assert.throws(() => assertAllowedPlatformUrl('laike', 'http://life.douyin.com/'), {
    code: 'PLATFORM_URL_NOT_ALLOWED',
  });
});

test('恢复等待平台文档就绪，填入存储后重新打开后台入口', async () => {
  let probes = 0;
  const { session, calls } = sessionHarness({ pageReady: () => ++probes > 1 });
  const send = session.cdp.send.bind(session.cdp);
  session.cdp.send = async (...args) => {
    if (args[0] === 'DOMStorage.setDOMStorageItem' && probes < 2) {
      throw Object.assign(new Error('Frame not found for the given storage id'), { code: 'CDP_COMMAND_FAILED' });
    }
    return send(...args);
  };
  await restoreAuthState('laike', session, {
    cookies: [], origins: [storage(PLATFORMS.laike.origin, [{ name: 'root_life_account_id', value: '12345678' }])],
  });
  const methods = calls.map(({ method }) => method);
  assert.ok(methods.lastIndexOf('Page.navigate') > methods.indexOf('DOMStorage.setDOMStorageItem'));
  assert.deepEqual(calls.filter(({ method }) => method === 'Page.navigate').map(({ params }) => params.url),
    [PLATFORMS.laike.url, PLATFORMS.laike.url]);
});

test('captureAuthState 只捕获平台白名单 Cookie 和 localStorage', async () => {
  const { session } = sessionHarness({
    cookies: [
      { name: 'session', value: 'secret', domain: '.life-partner.cn', path: '/', secure: true, httpOnly: true },
      { name: 'foreign', value: 'must-drop', domain: '.evil.test', path: '/' },
    ],
    pageStorage: storage(PLATFORMS.linke.origin, [
      { name: 'theme', value: 'dark' },
      { name: '__lp_user_id', value: 'must-not-persist' },
    ]),
  });
  const state = await captureAuthState('linke', session);
  assert.deepEqual(state.cookies.map(({ name }) => name), ['session']);
  assert.deepEqual(state.origins, [{
    origin: PLATFORMS.linke.origin,
    localStorage: [{ name: 'theme', value: 'dark' }],
  }]);
  assert.doesNotMatch(JSON.stringify(state), /must-not-persist|evil\.test/);
});

test('restoreAuthState 拒绝跨域状态且只清理固定平台域', async () => {
  const invalid = sessionHarness();
  await assert.rejects(restoreAuthState('linke', invalid.session, {
    platform: 'linke',
    cookies: [{ name: 'x', value: 'x', domain: '.evil.test', path: '/' }],
    origins: [],
  }), { code: 'COOKIE_DOMAIN_NOT_ALLOWED' });
  assert.equal(invalid.calls.length, 0);

  const valid = sessionHarness({
    cookies: [
      { name: 'old', value: 'old', domain: '.life-partner.cn', path: '/', secure: true },
      { name: 'foreign', value: 'keep', domain: '.evil.test', path: '/' },
    ],
  });
  const result = await restoreAuthState('linke', valid.session, {
    platform: 'linke',
    cookies: [{ name: 'new', value: 'new', domain: '.life-partner.cn', path: '/', secure: true }],
    origins: [{
      origin: PLATFORMS.linke.origin,
      localStorage: [
        { name: 'theme', value: 'light' },
        { name: '__lp_user_id', value: 'drop-me' },
      ],
    }],
  });
  assert.equal(result.cookieCount, 1);
  const deletes = valid.calls.filter(({ method }) => method === 'Network.deleteCookies');
  assert.deepEqual(deletes.map(({ params }) => params.domain), ['.life-partner.cn']);
  assert.equal(valid.calls.some(({ method, params }) => method === 'Storage.clearDataForOrigin'
    && params.origin === PLATFORMS.linke.origin), true);
  const storageSets = valid.calls.filter(({ method }) => method === 'DOMStorage.setDOMStorageItem');
  assert.deepEqual(storageSets.map(({ params }) => params.key), ['theme']);
});

test('来客身份接口只在 Cookie 和 root 都存在后调用，并携带固定上下文', async () => {
  const missingCookie = sessionHarness({
    pageStorage: storage(PLATFORMS.laike.origin, [{ name: 'root_life_account_id', value: '12345678' }]),
    proof: { ok: true, userId: 'sub-1' },
  });
  const noCookie = await validatePlatformSession('laike', missingCookie.session);
  assert.equal(noCookie.status, 'login_required');
  assert.equal(noCookie.reason, 'missing_session_cookie');
  assert.equal(missingCookie.identityExpressions.length, 0);

  const missingRoot = sessionHarness({
    cookies: [{ name: 'sessionid_ls', value: 'session', domain: '.life.douyin.com', path: '/', secure: true }],
    pageStorage: storage(PLATFORMS.laike.origin),
    proof: { ok: true, userId: 'sub-1' },
  });
  const noRoot = await validatePlatformSession('laike', missingRoot.session);
  assert.equal(noRoot.status, 'login_required');
  assert.equal(noRoot.reason, 'missing_root_life_account_id');
  assert.equal(missingRoot.identityExpressions.length, 0);

  let requested;
  const ready = sessionHarness({
    cookies: [{ name: 'sessionid_ls', value: 'rotated-session', domain: '.douyin.com', path: '/', secure: true }],
    pageStorage: storage(PLATFORMS.laike.origin, [{ name: 'root_life_account_id', value: '{"id":"12345678"}' }]),
    proof: (expression) => executeIdentity(expression, {
      page: { origin: PLATFORMS.laike.origin, pathname: '/' },
      // A valid source response may omit status_code; the documented fallback treats it as zero.
      response: {
        httpOk: true,
        status: 200,
        body: { data: { user_id: 'sub-1', name: '测试', role_name: '商家', role_type: 1 } },
      },
      onRequest: (url, options) => { requested = { url, options }; },
    }),
  });
  const expectedState = normalizeAuthState('laike', {
    platform: 'laike',
    cookies: [{ name: 'sessionid_ls', value: 'old-session', domain: '.life.douyin.com', path: '/', secure: true }],
    origins: [{ origin: PLATFORMS.laike.origin, localStorage: [{ name: 'root_life_account_id', value: '12345678' }] }],
  });
  const validated = await validatePlatformSession('laike', ready.session, { expectedState });
  assert.equal(validated.status, 'ready');
  assert.equal(validated.authenticated, true);
  assert.equal(validated.rootAccountId, '12345678');
  assert.deepEqual(validated.loginIdentity, {
    user_id: 'sub-1', name: '测试', role_name: '商家', role_type: 1,
  });
  assert.equal(ready.identityExpressions.length, 1);
  const expression = ready.identityExpressions[0];
  assert.match(expression, /root_life_account_id/);
  assert.match(expression, /life_biz_view_id/);
  assert.match(expression, /life_account_biz_ids/);
  assert.match(expression, /'ac-tag': 'smb_l'/);
  assert.match(expression, /credentials: 'include'/);
  assert.match(expression, /BaseResp\?\.StatusCode \?\? 0/);
  const requestedUrl = new URL(requested.url);
  assert.equal(requestedUrl.origin + requestedUrl.pathname, PLATFORMS.laike.identityUrl);
  assert.equal(requestedUrl.searchParams.get('root_life_account_id'), '12345678');
  assert.equal(requestedUrl.searchParams.get('life_biz_view_id'), '22');
  assert.equal(requestedUrl.searchParams.get('life_account_biz_ids'), '');
  assert.equal(requested.options.headers['ac-tag'], 'smb_l');
});

test('来客 login_info 失败时 Cookie 和 root 不能单独判成功', async () => {
  const { session } = sessionHarness({
    cookies: [{ name: 'sessionid_ls', value: 'session', domain: '.life.douyin.com', path: '/' }],
    pageStorage: storage(PLATFORMS.laike.origin, [{ name: 'root_life_account_id', value: '12345678' }]),
    proof: { ok: false, status: 200, userId: '0' },
  });
  const result = await validatePlatformSession('laike', session);
  assert.equal(result.status, 'login_required');
  assert.equal(result.reason, 'identity_not_verified');
});

test('林客脱敏 fixtures 严格以正向身份接口证据判定', async () => {
  const raw = await readFile(new URL('./fixtures/linke-session-cases.json', import.meta.url), 'utf8');
  assert.doesNotMatch(raw, /session_key/i);
  const fixtures = JSON.parse(raw);
  for (const [name, fixture] of Object.entries(fixtures)) {
    const { session, identityExpressions } = sessionHarness({
      cookies: fixture.cookies,
      pageStorage: storage(fixture.page.origin),
      proof: (expression) => executeIdentity(expression, fixture),
    });
    const result = await validatePlatformSession('linke', session);
    assert.equal(result.status, fixture.expectedStatus, name);
    assert.equal(identityExpressions.length, 1, name);
    assert.match(identityExpressions[0], /passport\/account\/info\/v2\//, name);
    assert.doesNotMatch(JSON.stringify(result), /fixture-user|must-not-be-used/, name);
  }
});

test('林客 Cookie 合法轮换不会推翻正向身份接口证据', async () => {
  const expectedState = normalizeAuthState('linke', {
    platform: 'linke',
    cookies: [{ name: 'session', value: 'before', domain: '.life-partner.cn', path: '/' }],
    origins: [],
  });
  const { session } = sessionHarness({
    cookies: [{ name: 'session', value: 'after', domain: '.life-partner.cn', path: '/' }],
    pageStorage: storage(PLATFORMS.linke.origin),
    proof: { ok: true, status: 200, hasUserId: true },
  });
  const result = await validatePlatformSession('linke', session, { expectedState });
  assert.equal(result.status, 'ready');
  assert.equal(result.authenticated, true);
});

test('root_life_account_id 只接受受限数字格式', () => {
  assert.equal(parseRootLifeAccountId('12345678'), '12345678');
  assert.equal(parseRootLifeAccountId('{"id":12345678}'), '12345678');
  assert.equal(parseRootLifeAccountId('{"id":"12345678"}'), '12345678');
  assert.equal(parseRootLifeAccountId('../../escape'), '');
});
