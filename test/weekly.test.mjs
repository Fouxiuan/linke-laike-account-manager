import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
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

test('新导出须补齐指标、保存并确认页面已选满', async () => {
  const script = await readFile(new URL('../desktop/weekly/page.js', import.meta.url), 'utf8');
  let saved = 1;
  let selected = 1;
  let open = false;
  let exported = 0;
  const element = (label, click = () => {}) => ({
    get innerText() { return label(); },
    children: [], getClientRects: () => [1], getBoundingClientRect: () => ({left: 0, right: 100, top: 0, bottom: 20}),
    closest: () => null, getAttribute: () => null, click,
  });
  const trigger = element(() => `自定义列表 ${saved}/3`, () => { open = true; });
  const title = element(() => '自定义列表');
  const confirm = element(() => '确定', () => { saved = selected; open = false; });
  const exportButton = element(() => '导出明细', () => { exported++; });
  const checkboxes = [true, false, false].map(checked => ({
    ...element(() => ''), checked, matches: selector => selector === 'input',
    click() { assert.equal(this.checked, false); this.checked = true; selected++; },
  }));
  const dialog = {
    get innerText() { return `已选 ${selected}/3 个指标`; },
    querySelectorAll: selector => selector.startsWith('input') ? checkboxes : [confirm],
  };
  title.parentElement = dialog;
  const document = {
    body: {},
    querySelectorAll: selector => selector.includes('drawer') ? [] :
      [trigger, exportButton, ...(open ? [title, confirm] : [])],
  };
  const act = runInNewContext(script, { document, innerWidth: 1200, innerHeight: 800, getComputedStyle: () => ({ visibility: 'visible' }) });

  assert.equal(act('exportDetails'), false);
  for (let attempt = 0; attempt < 4; attempt++) {
    assert.equal(act('ensureExportColumns'), false);
    if (attempt < 3) assert.equal(act('exportDetails'), false);
  }
  assert.equal(act('ensureExportColumns'), true);
  assert.equal(act('exportDetails'), true);
  assert.equal(exported, 1);
  assert.equal(open, false);
  saved = 2;
  assert.equal(act('exportDetails'), false);
});
