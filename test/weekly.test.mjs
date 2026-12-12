import assert from 'node:assert/strict';
import test from 'node:test';
import { baseId, onAccountPage, period } from '../desktop/weekly.mjs';

test('完整区间严格校验日期，Base 只接受明确目标', () => {
  assert.equal(period('2026-11-27', '2026-12-03'), '2026-11-27至2026-12-03');
  assert.throws(() => period('2026-02-30', '2026-03-01'));
  assert.throws(() => period('2026-12-03', '2026-11-27'));
  assert.equal(baseId('https://example.feishu.cn/base/abcdefghijklmnopqrst?x=1'), 'abcdefghijklmnopqrst');
  assert.throws(() => baseId('https://example.invalid/base/abcdefghijklmnopqrst'));
});

test('自动化只调用已绑定的林客页面，拒绝其他目标及浏览器级命令', async () => {
  const calls = [];
  const selected = {
    getURL: () => 'https://www.life-partner.cn/vmok/', isDestroyed: () => false,
    debugger: { sendCommand: async (method, params) => { calls.push([method, params]); return 1; } },
  };
  await onAccountPage(selected, {kind:'evaluate',expression:'document.title', targetId:'another-account'});
  assert.deepEqual(calls.map(([method]) => method), ['Runtime.evaluate']);
  await assert.rejects(onAccountPage(selected, {kind:'Target.getTargets'}));
  for (const url of ['file:///manager', 'https://life.douyin.com', 'http://127.0.0.1:5173']) {
    await assert.rejects(onAccountPage({...selected, getURL: () => url}, {kind:'evaluate',expression:'1'}));
  }
  assert.equal(calls.length, 1);
});
