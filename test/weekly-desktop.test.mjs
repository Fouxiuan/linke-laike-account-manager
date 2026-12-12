import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { WeeklyError, WeeklyReports } from '../desktop/weekly.mjs';

const python = process.env.WEEKLY_TEST_PYTHON;
const base = 'SyntheticWeeklyBase12345';
const merchant = '1234567890123456789';
const account = '00000000-0000-4000-8000-000000000001';
const id = '00000000-0000-4000-8000-000000000002';
const failedAccount = '00000000-0000-4000-8000-000000000003';
const unavailableAccount = '00000000-0000-4000-8000-000000000004';
const invalidAccount = '00000000-0000-4000-8000-000000000005';
const otherBase = 'SyntheticWeeklyBase67890';
const start = '2026-12-04';
const end = '2026-12-10';
const collected = '2026-12-11';
const range = `${start}至${end}`;

const weekFields = [
  ...['商家ID', '商家名称', '统计区间', '数据来源'].map(name => ({ name, type: 'text' })),
  { name: '支付GMV', type: 'number' }, { name: '采集日期', type: 'datetime' },
  ...['省区', '服务商', '运营'].map(name => ({ name, id: name, type: 'lookup', from: 'master', select: 'dec' })),
];
const summaryFields = [
  '门店名称', '门店ID', '门店经营分', '支付GMV', '核销GMV', '退款GMV', '直播支付GMV', '视频直接支付GMV',
  '服务商预估佣金', '是否动销', '直播核销GMV', '视频核销GMV', '扫码动销门店数', '视频种草支付GMV',
  '视频总支付GMV', '是否参与超值券', '是否配置获客卡专享价', '核销券数',
].map(name => ({ name, type: name === '支付GMV' ? 'number' : 'text' }));
const rawMetrics = summaryFields.slice(2).map(({ name }) => name === '门店经营分' ? '商家经营分' : name);

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'weekly-desktop-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const appdata = join(root, 'appdata');
  const statePath = join(root, 'feishu.json');
  const cli = join(appdata, 'npm/node_modules/@larksuite/cli/scripts/run.js');
  await mkdir(dirname(cli), { recursive: true });
  await copyFile(new URL('./fixtures/weekly-feishu.js.txt', import.meta.url), cli);
  const nodeBin = dirname(process.execPath);
  for (const directory of [nodeBin, process.cwd()]) {
    for (const binary of ['lark-cli.exe', 'lark-cli']) assert.equal(existsSync(join(directory, binary)), false);
  }
  const env = { APPDATA: appdata, WEEKLY_TEST_FEISHU: statePath, WEEKLY_PYTHON: python,
    PATH: nodeBin };
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  function makeOriginal(name, headers, rows, count = rows.length) {
    const file = join(root, name);
    execFileSync(python, ['-B', '-X', 'utf8', '-c', `
import json
import sys
from openpyxl import Workbook
book = Workbook()
sheet = book.active
for row in json.loads(sys.argv[2]):
    sheet.append(row)
book.save(sys.argv[1])
`, file, JSON.stringify([headers, ...rows])], { windowsHide: true });
    return { file, count };
  }
  const { file } = makeOriginal('raw.xlsx', ['商家ID', '商家名称', '支付GMV'], [[merchant, '测试门店', 0]]);
  const originals = new Map();
  const hash = createHash('sha256').update(await readFile(file)).digest('hex');
  const records = new Map([[`weekly-batch:${id}`, {
    id, base, root, start, end, collected, choices: {},
    files: [{ id: account, file, count: 1, hash }], accounts: [{ id: account, displayName: '测试账号' }],
  }]]);
  const storage = {
    read: async key => structuredClone(records.get(key)),
    write: async (key, value) => records.set(key, structuredClone(value)),
  };
  const accounts = {
    exclusive: action => action(),
    list: async () => [
      { id: account, displayName: '测试账号', platform: 'linke', status: 'ready' },
      { id: failedAccount, displayName: '另一测试账号', platform: 'linke', status: 'ready' },
      { id: unavailableAccount, displayName: '掉线测试账号', platform: 'linke', status: 'needs-login' },
      { id: invalidAccount, displayName: '原件损坏测试账号', platform: 'linke', status: 'ready' },
    ],
  };
  const reports = new WeeklyReports(accounts, null, storage, join(root, 'checkpoints'), {
    collect: async (_browser, selected, _job, _directory, receive) => {
      const override = originals.get(selected.id);
      if (!override && selected.id === failedAccount) throw new WeeklyError('合成导出失败');
      const original = override || { file, count: 1 };
      receive(original);
      return original;
    },
  });
  const state = {
    blocks: [{ id: 'folder', name: '周数据', type: 'folder' },
      { id: 'existing', name: '1204-1210周数据', type: 'table', parent_id: 'folder' },
      { id: 'summary', name: '周数据最新汇总', type: 'table' }],
    fields: { existing: [...weekFields, ...rawMetrics.filter(name => name !== '支付GMV').map(name => ({ name, type: 'text' }))],
      master: [{ id: 'dec', name: '12月运营' }], summary: summaryFields },
    rows: { existing: { rec1: { 商家ID: merchant, 商家名称: '测试门店', 统计区间: range, 支付GMV: 52, 人工: '保留' } },
      master: { rec1: { 门店名字: '测试门店' } }, summary: { rec1: { 门店名称: '测试门店', 支付GMV: 99 } } },
    requests: [],
  };
  const setFeishu = value => writeFile(statePath, JSON.stringify(value));
  const getFeishu = async () => JSON.parse(await readFile(statePath, 'utf8'));
  const useTemplate = () => {
    state.blocks[1].name = '1127-1203周数据';
    state.rows.existing.rec1.统计区间 = '2026-11-27至2026-12-03';
    return state;
  };
  await setFeishu(state);
  return { reports, getFeishu, setFeishu, useTemplate, root, originals, makeOriginal };
}

test('应报名单每个 Base 独立，已结束统计周首次采集后冻结，例行调整下周生效', { skip: !python }, async t => {
  const { reports, root, getFeishu } = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-18T03:00:00Z') });
  await reports.configureRoster({ base, ids: [account, failedAccount, unavailableAccount] });
  await reports.configureRoster({ base: otherBase, ids: [failedAccount] });
  const first = await reports.run({ base, start, end, ids: [account] }, root);
  assert.equal(first.publicationWindow.eligible, false);
  assert.deepEqual(first.roster.accounts.map(({ id, status }) => [id, status]), [
    [account, 'raw-invalid'], [failedAccount, 'omitted'], [unavailableAccount, 'login-unavailable'],
  ]);
  assert.deepEqual(first.result.detailSync, { status: 'verified', table: 'existing', verifiedRows: 1 });
  await reports.configureRoster({ base, ids: [failedAccount] });
  const sameWeek = await reports.run({ base, start, end, ids: [failedAccount] }, root);
  assert.equal(sameWeek.roster.version, first.roster.version);
  assert.equal(sameWeek.roster.accounts[1].status, 'raw-invalid');
  const isolated = await reports.run({ base: otherBase, start, end, ids: [failedAccount] }, root);
  assert.deepEqual(isolated.roster.accounts.map(({ id }) => id), [failedAccount]);
  assert.notEqual(isolated.roster.version, first.roster.version);
  const stillCurrent = await reports.run({ base, start: '2026-12-11', end: '2026-12-17', ids: [failedAccount] }, root);
  assert.deepEqual(stillCurrent.roster.accounts.map(({ id }) => id), [account, failedAccount, unavailableAccount]);
  t.mock.timers.setTime(Date.parse('2026-12-25T03:00:00Z'));
  const next = await reports.run({ base, start: '2026-12-18', end: '2026-12-24', ids: [failedAccount] }, root);
  assert.deepEqual(next.roster.accounts.map(({ id }) => id), [failedAccount]);
  const custom = await reports.run({ base, start: '2026-12-19', end: '2026-12-24', ids: [failedAccount] }, root);
  assert.equal(custom.roster, null);
  const feishu = await getFeishu();
  assert.equal(feishu.rows.existing.rec1.支付GMV, 0);
  assert.deepEqual(feishu.requests.filter(({ table }) => table === 'summary'), []);
});

test('本周名单须确认并校验版本，名单外原件转为应报时按新名单核验', { skip: !python }, async t => {
  const { reports, root, getFeishu, originals, makeOriginal } = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-11T03:00:00Z') });
  originals.set(account, makeOriginal('complete.xlsx', ['商家ID', '商家名称', ...rawMetrics],
    [[merchant, '测试门店', '-', 0]]));
  await reports.configureRoster({ base, ids: [failedAccount] });
  const batch = await reports.run({ base, start, end, ids: [account] }, root);
  assert.deepEqual(batch.roster.accounts.map(({ id, status }) => [id, status]), [[failedAccount, 'omitted']]);
  assert.equal(batch.result.detailSync.status, 'verified');
  const change = { base, start, end, ids: [account], version: batch.roster.version };
  await assert.rejects(reports.reviseRoster(change), /确认/);
  await assert.rejects(reports.reviseRoster({ ...change, start: '2026-11-27', end: '2026-12-03', confirmed: true }), /本周/);
  await reports.reviseRoster({ ...change, confirmed: true });
  await assert.rejects(reports.reviseRoster({ ...change, confirmed: true }), /刷新/);
  const revised = await reports.latest(batch.id);
  assert.notEqual(revised.roster.version, batch.roster.version);
  assert.equal(revised.roster.frozenAt, batch.roster.frozenAt);
  assert.deepEqual(revised.roster.accounts.map(({ id, status }) => [id, status]), [[account, 'reported']]);
  assert.deepEqual((await reports.getRoster({ base })).configured.accounts.map(({ id }) => id), [failedAccount]);
  await writeFile(originals.get(account).file, 'changed');
  assert.equal((await reports.latest(batch.id)).roster.accounts[0].status, 'raw-invalid');
  assert.deepEqual((await getFeishu()).requests.filter(({ table }) => table === 'summary'), []);
});

test('双零须确认对应合格原件，重采或替换文件后旧确认失效', { skip: !python }, async t => {
  const { reports, root, getFeishu, originals, makeOriginal } = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-11T03:00:00Z') });
  const headers = ['商家ID', '商家名称', ...rawMetrics];
  const zero = makeOriginal('zero.xlsx', headers, []);
  originals.set(account, zero);
  await reports.configureRoster({ base, ids: [account] });
  const batch = await reports.run({ base, start, end, ids: [account] }, root);
  const { originalToken, status } = batch.roster.accounts[0];
  assert.equal(status, 'zero-unconfirmed');
  const confirmation = { id: batch.id, account, originalToken, version: batch.roster.version };
  await assert.rejects(reports.confirmZero({ ...confirmation, originalToken: 'another-original' }), /原件/);
  const confirmed = await reports.confirmZero(confirmation);
  assert.equal(confirmed.roster.accounts[0].status, 'reported');
  assert.equal((await reports.resume({ id: batch.id })).roster.accounts[0].status, 'reported');
  const replacement = await reports.run({ base, start, end, ids: [account] }, root);
  assert.equal(replacement.roster.accounts[0].status, 'zero-unconfirmed');
  await assert.rejects(reports.confirmZero({ ...confirmation, id: replacement.id }), /原件/);
  await copyFile(makeOriginal('different.xlsx', headers, [[merchant, '测试门店']]).file, zero.file);
  assert.equal((await reports.latest(batch.id)).roster.accounts[0].status, 'raw-invalid');
  await assert.rejects(reports.confirmZero({
    ...confirmation, id: replacement.id, originalToken: replacement.roster.accounts[0].originalToken,
  }), /原件/);
  assert.deepEqual((await getFeishu()).requests, []);
});

test('原件行数或指标不合格时其余账号明细仍可写入并回读', { skip: !python }, async t => {
  const { reports, root, getFeishu, originals, makeOriginal } = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-11T03:00:00Z') });
  const headers = ['商家ID', '商家名称', ...rawMetrics];
  originals.set(account, makeOriginal('good.xlsx', headers, [[merchant, '测试门店', 80, 0]]));
  originals.set(failedAccount, makeOriginal('count-mismatch.xlsx', headers, [], 1));
  originals.set(invalidAccount, makeOriginal('invalid.xlsx', headers, [['987654321', '错误指标门店', null, '坏数据']]));
  const ids = [account, failedAccount, invalidAccount];
  await reports.configureRoster({ base, ids });
  const batch = await reports.run({ base, start, end, ids }, root);
  assert.equal(batch.roster.accounts[0].status, 'reported');
  assert.match(batch.roster.accounts[1].reason, /页面 1 家，原件 0 行/);
  assert.match(batch.roster.accounts[2].reason, /支付GMV 指标无法解析/);
  assert.deepEqual(batch.result.detailSync, { status: 'verified', table: 'existing', verifiedRows: 1 });
  const feishu = await getFeishu();
  assert.equal(feishu.rows.existing.rec1.支付GMV, 0);
  assert.deepEqual(Object.keys(feishu.rows.existing), ['rec1']);
  assert.deepEqual(feishu.requests.filter(({ table }) => table === 'summary'), []);
});

test('桌面恢复历史批次可更新明细，原最新汇总保持已发布值', { skip: !python }, async t => {
  const { reports, getFeishu, setFeishu, useTemplate } = await fixture(t);
  await setFeishu(useTemplate());
  const batch = await reports.resume({ id });
  const feishu = await getFeishu();
  assert.equal(batch.result.error, undefined);
  assert.deepEqual(batch.result.detailSync, { status: 'verified', table: 'new-week', verifiedRows: 1 });
  assert.equal(feishu.rows['new-week'].rec1.支付GMV, 0);
  assert.equal(feishu.rows.existing.rec1.支付GMV, 52);
  assert.equal(feishu.rows.summary.rec1.支付GMV, 99);
  assert.deepEqual(feishu.requests.filter(({ table }) => table === 'summary'), []);
});

test('桌面恢复以当下的北京时间周五零点切换发布窗口，包含跨年统计周', { skip: !python }, async t => {
  const { reports } = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-10T15:59:59.999Z') });
  assert.deepEqual((await reports.resume({ id })).publicationWindow,
    { start: '2026-11-27', end: '2026-12-03', eligible: false });
  t.mock.timers.setTime(Date.parse('2026-12-10T16:00:00Z'));
  assert.deepEqual((await reports.resume({ id })).publicationWindow,
    { start, end, eligible: true });
  t.mock.timers.setTime(Date.parse('2031-01-02T16:00:00Z'));
  assert.deepEqual((await reports.resume({ id })).publicationWindow,
    { start: '2030-12-27', end: '2031-01-02', eligible: false });
});

test('已有周表回执成功但回读指标不一致时显示待恢复，下一次可补齐', { skip: !python }, async t => {
  const { reports, getFeishu, setFeishu } = await fixture(t);
  const stale = await getFeishu();
  stale.ignoreGmv = true;
  await setFeishu(stale);
  const batch = await reports.resume({ id });
  const feishu = await getFeishu();
  assert.equal(batch.result.detailSync?.status, 'recoverable');
  assert.match(batch.result.error, /回读.*支付GMV/);
  assert.equal(feishu.rows.existing.rec1.支付GMV, 52);
  const write = feishu.requests.findIndex(({ command }) => command === 'record-batch-update');
  assert.ok(write >= 0 && feishu.requests.slice(write + 1).some(
    ({ command, table }) => command === 'record-list' && table === 'existing'));

  feishu.ignoreGmv = false;
  await setFeishu(feishu);
  const recovered = await reports.resume({ id });
  assert.deepEqual(recovered.result.detailSync, { status: 'verified', table: 'existing', verifiedRows: 1 });
  const updated = await getFeishu();
  assert.equal(updated.rows.existing.rec1.支付GMV, 0);
  assert.equal(updated.rows.existing.rec1.人工, '保留');
  assert.equal(updated.rows.summary.rec1.支付GMV, 99);
  assert.deepEqual(updated.requests.filter(({ table }) => table === 'summary'), []);
});

test('新周表回执成功但查不到新增行时保留恢复检查点，避免重复新增', { skip: !python }, async t => {
  const { reports, getFeishu, setFeishu, useTemplate } = await fixture(t);
  await setFeishu({ ...useTemplate(), hideCreated: true });
  const batch = await reports.resume({ id });
  assert.equal(batch.result.detailSync?.status, 'recoverable');
  assert.match(batch.result.error, /周表回读缺少商家/);

  const stillPending = await reports.resume({ id });
  assert.equal(stillPending.result.detailSync?.status, 'recoverable');
  assert.match(stillPending.result.error, /^上次新增回执不确定/);
  const feishu = await getFeishu();
  assert.equal(feishu.requests.filter(({ command }) => command === 'record-batch-create').length, 1);
  await setFeishu({ ...feishu, hideCreated: false });

  const recovered = await reports.resume({ id });
  assert.deepEqual(recovered.result.detailSync, { status: 'verified', table: 'new-week', verifiedRows: 1 });
  assert.equal(recovered.result.added, 1);
  const recoveredFeishu = await getFeishu();
  assert.equal(recoveredFeishu.requests.filter(({ command }) => command === 'record-batch-create').length, 1);
  assert.equal(recoveredFeishu.requests.filter(({ command }) => command === 'table-copy').length, 1);
});

test('新运行可为自选区间同步合格原件，另一个账号失败时仍保留明细', { skip: !python }, async t => {
  const { reports, root, getFeishu, setFeishu, useTemplate } = await fixture(t);
  await setFeishu(useTemplate());
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-11T03:00:00Z') });
  const batch = await reports.run({ ids: [account, failedAccount], start: '2026-12-05', end, base }, root);
  assert.deepEqual(batch.publicationWindow, { start, end, eligible: false });
  assert.equal(batch.files.find(item => item.id === failedAccount).error, '合成导出失败');
  assert.equal(batch.result.error, undefined);
  assert.deepEqual(batch.result.detailSync, { status: 'verified', table: 'new-week', verifiedRows: 1 });
  const feishu = await getFeishu();
  assert.equal(feishu.rows['new-week'].rec1.统计区间, '2026-12-05至2026-12-10');
  assert.equal(feishu.rows['new-week'].rec1.支付GMV, 0);
  assert.deepEqual(feishu.requests.filter(({ table }) => table === 'summary'), []);
});

test('新增提交后回执丢失，恢复时从实际周表确认已新增的商家', { skip: !python }, async t => {
  const { reports, getFeishu, setFeishu, useTemplate } = await fixture(t);
  await setFeishu({ ...useTemplate(), loseCreateAck: true });
  const batch = await reports.resume({ id });
  assert.equal(batch.result.detailSync?.status, 'recoverable');
  assert.match(batch.result.error, /未返回有效回执/);
  assert.deepEqual((await reports.latest(id)).result.detailSync, { status: 'recoverable' });

  const recovered = await reports.resume({ id });
  assert.deepEqual(recovered.result.detailSync, { status: 'verified', table: 'new-week', verifiedRows: 1 });
  assert.equal(recovered.result.added, 1);
  const feishu = await getFeishu();
  assert.equal(feishu.requests.filter(({ command }) => command === 'record-batch-create').length, 1);
  assert.equal(feishu.rows['new-week'].rec1.支付GMV, 0);
});
