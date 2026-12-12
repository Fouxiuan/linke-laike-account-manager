import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const MAX_COOKIES = 512;
const MAX_STORAGE_ITEMS = 512;
const MAX_STORAGE_BYTES = 8 * 1024 * 1024;

function freezePlatform(value) {
  for (const key of ['urlHosts', 'cookieDomains', 'cookieUrls', 'storageOrigins', 'storageKeys', 'excludedStorageKeys', 'anonymousPaths']) {
    if (Array.isArray(value[key])) Object.freeze(value[key]);
  }
  return Object.freeze(value);
}

export const PLATFORMS = Object.freeze({
  linke: freezePlatform({
    id: 'linke',
    label: '林客',
    url: 'https://www.life-partner.cn/vmok/',
    origin: 'https://www.life-partner.cn',
    urlHosts: ['life-partner.cn'],
    cookieDomains: ['life-partner.cn'],
    cookieUrls: ['https://www.life-partner.cn/'],
    storageOrigins: ['https://www.life-partner.cn'],
    storageKeys: null,
    excludedStorageKeys: ['__lp_user_id'],
    identityUrl: 'https://www.life-partner.cn/passport/account/info/v2/',
    anonymousPaths: ['/', '/m', '/login', '/partner/pc/login', '/ticket-check-point-detail'],
  }),
  laike: freezePlatform({
    id: 'laike',
    label: '来客',
    url: 'https://life.douyin.com/',
    origin: 'https://life.douyin.com',
    urlHosts: ['life.douyin.com'],
    cookieDomains: ['life.douyin.com', 'douyin.com'],
    cookieUrls: ['https://life.douyin.com/'],
    storageOrigins: ['https://life.douyin.com'],
    storageKeys: ['root_life_account_id'],
    excludedStorageKeys: [],
    identityUrl: 'https://life.douyin.com/life/gate/v1/user/login_info/',
    anonymousPaths: ['/p/login', '/login'],
  }),
});

function platformError(code, message, cause) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.code = code;
  return error;
}

export function getPlatform(value) {
  const id = String(value ?? '').trim().toLowerCase();
  const platform = PLATFORMS[id];
  if (!platform) throw platformError('INVALID_PLATFORM', '平台必须是 linke 或 laike');
  return platform;
}

function hostMatches(hostname, suffixes) {
  const host = String(hostname || '').toLowerCase();
  return suffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

export function assertAllowedPlatformUrl(platformId, value) {
  const platform = getPlatform(platformId);
  let url;
  try { url = new URL(String(value || '')); } catch { throw platformError('INVALID_PLATFORM_URL', '平台地址无效'); }
  if (url.protocol !== 'https:' || !hostMatches(url.hostname, platform.urlHosts)) {
    throw platformError('PLATFORM_URL_NOT_ALLOWED', '平台地址不在允许域名内');
  }
  return url.href;
}

function cookieDomainAllowed(platform, domain) {
  const normalized = String(domain || '').trim().toLowerCase().replace(/^\./, '');
  return Boolean(normalized) && hostMatches(normalized, platform.cookieDomains);
}

function requiredString(value, label, maxLength) {
  const text = String(value ?? '');
  if (!text || text.length > maxLength || /[\0\r\n]/.test(text)) throw platformError('INVALID_AUTH_STATE', `${label}无效`);
  return text;
}

function boundedString(value, label, maxLength) {
  const text = String(value ?? '');
  if (text.length > maxLength || /[\0\r\n]/.test(text)) throw platformError('INVALID_AUTH_STATE', `${label}无效`);
  return text;
}

function normalizeCookie(platform, value) {
  if (!value || typeof value !== 'object') throw platformError('INVALID_AUTH_STATE', 'Cookie 结构无效');
  const name = requiredString(value.name, 'Cookie 名称', 256);
  const cookieValue = boundedString(value.value, 'Cookie 值', 64 * 1024);
  const domain = requiredString(value.domain, 'Cookie 域名', 512).toLowerCase();
  if (!cookieDomainAllowed(platform, domain)) throw platformError('COOKIE_DOMAIN_NOT_ALLOWED', 'Cookie 域名不在平台白名单内');
  const path = String(value.path || '/');
  if (!path.startsWith('/') || path.length > 2048 || /[\0\r\n]/.test(path)) throw platformError('INVALID_AUTH_STATE', 'Cookie 路径无效');
  const expires = Number(value.expires);
  const cookie = {
    name,
    value: cookieValue,
    domain,
    path,
    secure: Boolean(value.secure),
    httpOnly: Boolean(value.httpOnly),
  };
  if (Number.isFinite(expires) && expires > 0) cookie.expires = expires;
  if (['Strict', 'Lax', 'None'].includes(value.sameSite)) cookie.sameSite = value.sameSite;
  return cookie;
}

function normalizeCookies(platform, values) {
  if (!Array.isArray(values) || values.length > MAX_COOKIES) throw platformError('INVALID_AUTH_STATE', 'Cookie 数量无效');
  return values.map((value) => normalizeCookie(platform, value))
    .filter((cookie) => !cookie.expires || cookie.expires * 1000 > Date.now());
}

function storageKeyAllowed(platform, key) {
  if (platform.excludedStorageKeys.includes(key)) return false;
  return platform.storageKeys === null || platform.storageKeys.includes(key);
}

function normalizeOrigins(platform, values) {
  if (!Array.isArray(values) || values.length > platform.storageOrigins.length) {
    throw platformError('INVALID_AUTH_STATE', 'localStorage 来源无效');
  }
  let bytes = 0;
  return values.map((value) => {
    if (!value || typeof value !== 'object' || !platform.storageOrigins.includes(String(value.origin || ''))) {
      throw platformError('STORAGE_ORIGIN_NOT_ALLOWED', 'localStorage 来源不在平台白名单内');
    }
    if (!Array.isArray(value.localStorage) || value.localStorage.length > MAX_STORAGE_ITEMS) {
      throw platformError('INVALID_AUTH_STATE', 'localStorage 数量无效');
    }
    const localStorage = [];
    for (const item of value.localStorage) {
      const name = requiredString(item?.name, 'localStorage 键', 512);
      if (!storageKeyAllowed(platform, name)) continue;
      const storageValue = String(item?.value ?? '');
      bytes += Buffer.byteLength(name) + Buffer.byteLength(storageValue);
      if (storageValue.length > MAX_STORAGE_BYTES || bytes > MAX_STORAGE_BYTES) {
        throw platformError('AUTH_STATE_TOO_LARGE', 'localStorage 数据过大');
      }
      localStorage.push({ name, value: storageValue });
    }
    return { origin: value.origin, localStorage };
  });
}

export function cookieFingerprint(platformId, cookies) {
  const platform = getPlatform(platformId);
  const canonical = normalizeCookies(platform, cookies)
    .map(({ name, value, domain, path, secure, httpOnly, sameSite = '', expires = -1 }) => (
      [domain.replace(/^\./, ''), path, name, value, secure, httpOnly, sameSite, expires]
    ))
    .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export function normalizeAuthState(platformId, value) {
  const platform = getPlatform(platformId);
  if (!value || typeof value !== 'object' || (value.platform && value.platform !== platform.id)) {
    throw platformError('INVALID_AUTH_STATE', '登录态与平台不匹配');
  }
  const cookies = normalizeCookies(platform, value.cookies || []);
  const origins = normalizeOrigins(platform, value.origins || []);
  return {
    version: 1,
    platform: platform.id,
    cookies,
    origins,
    cookieFingerprint: cookieFingerprint(platform.id, cookies),
  };
}

function sender(session) {
  const cdp = session?.cdp || session;
  if (!cdp || typeof cdp.send !== 'function') throw platformError('INVALID_CDP_SESSION', 'CDP 会话无效');
  return { cdp, sessionId: session?.sessionId };
}

async function send(session, method, params = {}) {
  const { cdp, sessionId } = sender(session);
  return cdp.send(method, params, sessionId);
}

async function evaluate(session, expression) {
  if (typeof session?.evaluate === 'function') return session.evaluate(expression);
  const result = await send(session, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (result?.exceptionDetails) throw platformError('PAGE_EVALUATION_FAILED', '平台页面验证失败');
  return result?.result?.value;
}

const CAPTURE_STORAGE_EXPRESSION = `(() => ({
  origin: location.origin,
  href: location.href,
  localStorage: Object.entries(localStorage).map(([name, value]) => ({ name, value })),
}))()`;

export async function captureAuthState(platformId, session) {
  const platform = getPlatform(platformId);
  await Promise.all([
    send(session, 'Network.enable'),
    send(session, 'Runtime.enable'),
  ]);
  const [{ cookies = [] }, storage] = await Promise.all([
    send(session, 'Network.getCookies', { urls: platform.cookieUrls }),
    evaluate(session, CAPTURE_STORAGE_EXPRESSION).catch(() => null),
  ]);
  const filteredCookies = cookies.filter((cookie) => cookieDomainAllowed(platform, cookie?.domain));
  const origins = storage && platform.storageOrigins.includes(storage.origin)
    ? [{ origin: storage.origin, localStorage: Array.isArray(storage.localStorage) ? storage.localStorage : [] }]
    : [];
  return { ...normalizeAuthState(platform.id, { platform: platform.id, cookies: filteredCookies, origins }), capturedAt: new Date().toISOString() };
}

function cookieDeleteParams(cookie) {
  return { name: cookie.name, domain: cookie.domain, path: cookie.path };
}

function cookieSetParams(cookie) {
  return {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    ...(cookie.sameSite ? { sameSite: cookie.sameSite } : {}),
    ...(cookie.expires ? { expires: cookie.expires } : {}),
  };
}

async function waitForPlatformPage(platform, session) {
  const expression = `location.origin === ${JSON.stringify(platform.origin)} && document.readyState !== 'loading'`;
  const deadline = Date.now() + 15_000;
  do {
    try {
      if (await evaluate(session, expression) === true) return;
    } catch (error) {
      if (error?.code !== 'CDP_COMMAND_FAILED' && error?.code !== 'PAGE_EVALUATION_FAILED') throw error;
    }
    await delay(200);
  } while (Date.now() < deadline);
  throw platformError('PLATFORM_PAGE_UNAVAILABLE', '平台页面未能加载，请检查 Edge 中的页面后重试');
}

async function openPlatformPage(platform, session) {
  const navigation = await send(session, 'Page.navigate', { url: platform.url });
  if (navigation.errorText) throw platformError('PLATFORM_PAGE_UNAVAILABLE', '平台页面未能加载');
  await waitForPlatformPage(platform, session);
}

export async function restoreAuthState(platformId, session, state) {
  const platform = getPlatform(platformId);
  const normalized = normalizeAuthState(platform.id, state);
  await Promise.all([
    send(session, 'Network.enable'),
    send(session, 'DOMStorage.enable'),
  ]);
  const current = await send(session, 'Network.getCookies', { urls: platform.cookieUrls });
  for (const cookie of (current.cookies || []).filter((item) => cookieDomainAllowed(platform, item?.domain))) {
    const clean = normalizeCookie(platform, cookie);
    await send(session, 'Network.deleteCookies', cookieDeleteParams(clean));
  }
  if (normalized.cookies.length) {
    await send(session, 'Network.setCookies', { cookies: normalized.cookies.map(cookieSetParams) });
  }

  await openPlatformPage(platform, session);
  for (const origin of platform.storageOrigins) {
    await send(session, 'Storage.clearDataForOrigin', { origin, storageTypes: 'local_storage' });
    const stored = normalized.origins.find((item) => item.origin === origin);
    for (const item of stored?.localStorage || []) {
      await send(session, 'DOMStorage.setDOMStorageItem', {
        storageId: { securityOrigin: origin, isLocalStorage: true },
        key: item.name,
        value: item.value,
      });
    }
  }
  if (normalized.origins.some(({ localStorage }) => localStorage.length)) await openPlatformPage(platform, session);
  return {
    platform: platform.id,
    cookieCount: normalized.cookies.length,
    storageCount: normalized.origins.reduce((sum, origin) => sum + origin.localStorage.length, 0),
    cookieFingerprint: normalized.cookieFingerprint,
  };
}

function storageValue(state, origin, name) {
  return state.origins.find((item) => item.origin === origin)?.localStorage.find((item) => item.name === name)?.value || '';
}

export function parseRootLifeAccountId(value) {
  const source = String(value ?? '').trim();
  if (/^\d{8,32}$/.test(source)) return source;
  const quoted = source.match(/:\s*"(\d{8,32})"/);
  if (quoted) return quoted[1];
  const numeric = source.match(/:\s*(\d{8,32})(?:\s*[,}])/);
  return numeric?.[1] || '';
}

function loginRequired(platform, reason) {
  return { platform: platform.id, status: 'login_required', authenticated: false, reason };
}

function laikeIdentityExpression(rootAccountId) {
  return `(() => {
  const endpoint = new URL(${JSON.stringify(PLATFORMS.laike.identityUrl)});
  endpoint.searchParams.set('root_life_account_id', ${JSON.stringify(rootAccountId)});
  endpoint.searchParams.set('life_biz_view_id', '22');
  endpoint.searchParams.set('life_account_biz_ids', '');
  return (async () => {
    if (location.origin !== ${JSON.stringify(PLATFORMS.laike.origin)}) return { ok: false, reason: 'wrong_origin' };
    try {
      const response = await fetch(endpoint.href, {
        method: 'GET',
        credentials: 'include',
        headers: { accept: 'application/json, text/plain, */*', 'ac-tag': 'smb_l' },
      });
      const body = await response.json().catch(() => null);
      const data = body?.data && typeof body.data === 'object' ? body.data : body;
      const userId = String(data?.user_id ?? '').trim();
      return {
        ok: response.ok
          && Number(body?.status_code ?? body?.BaseResp?.StatusCode ?? 0) === 0
          && Boolean(userId)
          && userId !== '0',
        status: response.status,
        userId,
        name: String(data?.name ?? '').trim().slice(0, 120),
        roleName: String(data?.role_name ?? '').trim().slice(0, 120),
        roleType: Number.isFinite(Number(data?.role_type)) ? Number(data.role_type) : null,
      };
    } catch { return { ok: false, reason: 'request_failed' }; }
  })();
})()`;
}

const LINKE_IDENTITY_EXPRESSION = `(() => {
  const blocked = new Set(${JSON.stringify(PLATFORMS.linke.anonymousPaths)});
  return (async () => {
    if (location.origin !== ${JSON.stringify(PLATFORMS.linke.origin)}) return { ok: false, reason: 'wrong_origin' };
    const path = location.pathname.length > 1 ? location.pathname.replace(/\\/+$/, '') : '/';
    if (blocked.has(path)) return { ok: false, reason: 'anonymous_page' };
    try {
      const response = await fetch(${JSON.stringify(PLATFORMS.linke.identityUrl)}, {
        method: 'GET', credentials: 'include', headers: { accept: 'application/json, text/plain, */*' },
      });
      const body = await response.json().catch(() => null);
      const userId = typeof body?.data?.user_id_str === 'string' ? body.data.user_id_str.trim() : '';
      return {
        ok: response.ok && Boolean(userId) && String(body?.message || '').toLowerCase() !== 'error',
        status: response.status,
        hasUserId: Boolean(userId), userId,
      };
    } catch { return { ok: false, reason: 'request_failed' }; }
  })();
})()`;

async function validateLaike(session, expectedState) {
  const platform = PLATFORMS.laike;
  const current = await captureAuthState(platform.id, session);
  const sessionCookie = current.cookies.find((cookie) => cookie.name === 'sessionid_ls' && cookie.value);
  if (!sessionCookie?.value) return loginRequired(platform, 'missing_session_cookie');
  const rootAccountId = parseRootLifeAccountId(storageValue(current, platform.origin, 'root_life_account_id'));
  if (!rootAccountId) return loginRequired(platform, 'missing_root_life_account_id');

  // ponytail: a valid login may rotate its session cookie, so only positive server identity proves readiness.
  if (expectedState) normalizeAuthState(platform.id, expectedState);

  const proof = await evaluate(session, laikeIdentityExpression(rootAccountId)).catch(() => null);
  if (!proof || proof.reason || proof.status === 429 || proof.status >= 500) {
    return loginRequired(platform, 'validation_unavailable');
  }
  if (!proof.ok) return loginRequired(platform, 'identity_not_verified');
  const loginIdentity = {
    user_id: String(proof.userId),
    name: String(proof.name || ''),
    role_name: String(proof.roleName || ''),
    role_type: Number.isFinite(Number(proof.roleType)) ? Number(proof.roleType) : null,
  };
  return {
    platform: platform.id,
    status: 'ready',
    authenticated: true,
    snapshot: current,
    rootAccountId,
    root_account_id: rootAccountId,
    loginIdentity,
    identity: loginIdentity,
  };
}

async function validateLinke(session, expectedState) {
  const platform = PLATFORMS.linke;
  const current = await captureAuthState(platform.id, session);
  if (!current.cookies.length) return loginRequired(platform, 'missing_session_cookie');
  if (expectedState) normalizeAuthState(platform.id, expectedState);
  const proof = await evaluate(session, LINKE_IDENTITY_EXPRESSION).catch(() => null);
  if (!proof?.ok || proof.hasUserId !== true) return loginRequired(platform, 'identity_not_verified');
  return {
    platform: platform.id, status: 'ready', authenticated: true,
    identityHash: proof.userId ? createHash('sha256').update(proof.userId).digest('hex') : null,
  };
}

export async function validatePlatformSession(platformId, session, { expectedState, waitForPage = false } = {}) {
  const platform = getPlatform(platformId);
  if (waitForPage) await waitForPlatformPage(platform, session);
  try {
    return platform.id === 'laike'
      ? await validateLaike(session, expectedState)
      : await validateLinke(session, expectedState);
  } catch {
    return loginRequired(platform, 'validation_unavailable');
  }
}
