import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const MAIN = new URL('../desktop/main.mjs', import.meta.url);
const PRELOAD = new URL('../desktop/preload.cjs', import.meta.url);
const COMMANDS = [
  'accounts:add',
  'accounts:cancel-login',
  'accounts:list',
  'accounts:relogin',
  'accounts:remove-session',
  'accounts:switch',
  'accounts:update-alias',
];

function matches(source, pattern) {
  return [...source.matchAll(pattern)].map((match) => match[1]);
}

test('主进程保持安全 BrowserWindow 配置和精确 IPC 白名单', async () => {
  const source = await readFile(MAIN, 'utf8');
  assert.match(source, /contextIsolation:\s*true/);
  assert.match(source, /sandbox:\s*true/);
  assert.match(source, /nodeIntegration:\s*false/);
  assert.match(source, /spellcheck:\s*false/);
  assert.match(source, /setWindowOpenHandler\(\(\) => \(\{ action: 'deny' \}\)\)/);
  assert.deepEqual(matches(source, /expose\('(accounts:[^']+)'/g).sort(), COMMANDS);
});

test('preload 只调用公开账号命令并只订阅脱敏进度频道', async () => {
  const source = await readFile(PRELOAD, 'utf8');
  const direct = matches(source, /ipcRenderer\.invoke\('(accounts:[^']+)'/g);
  const wrapped = matches(source, /:\s*invoke\('(accounts:[^']+)'\)/g);
  assert.deepEqual([...new Set([...direct, ...wrapped])].sort(), COMMANDS);
  assert.deepEqual(matches(source, /ipcRenderer\.on\('(accounts:[^']+)'/g), ['accounts:progress']);
  assert.doesNotMatch(source, /(?:node:)?(?:fs|path|child_process)|cookie|authorization|token/i);
});
