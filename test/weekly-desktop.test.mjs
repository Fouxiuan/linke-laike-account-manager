import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import test from 'node:test';
import { WeeklyError, WeeklyReports, worker } from '../desktop/weekly.mjs';

const pythonOverride = process.env.WEEKLY_TEST_PYTHON;
if (pythonOverride !== undefined && !isAbsolute(pythonOverride)) {
  throw new Error('WEEKLY_TEST_PYTHON must be an absolute path to Python.');
}
const pythonEnv = { ...process.env,
  PYTHONPATH: [join(import.meta.dirname, '../.local/weekly-python'), process.env.PYTHONPATH].filter(Boolean).join(delimiter) };
let python;
try {
  python = execFileSync(pythonOverride ?? 'python', ['-B', '-X', 'utf8', '-c',
    'import sys, openpyxl; print(sys.executable)'], { env: pythonEnv, encoding: 'utf8', windowsHide: true }).trim();
  assert.ok(isAbsolute(python), 'Python must resolve to an absolute executable path.');
} catch (error) {
  throw new Error('Weekly tests require Python and openpyxl. See README.md for installation and WEEKLY_TEST_PYTHON.',
    { cause: error });
}

test('Python 周报 unittest 通过', () => {
  execFileSync(python, ['-B', '-X', 'utf8', join(import.meta.dirname, 'weekly_data_test.py')],
    { env: pythonEnv, windowsHide: true, stdio: 'inherit' });
});

const base = 'SyntheticWeeklyBase12345';
const merchant = '1234567890123456789';
const account = '00000000-0000-4000-8000-000000000001';
const id = '00000000-0000-4000-8000-000000000002';
const failedAccount = '00000000-0000-4000-8000-000000000003';
const unavailableAccount = '00000000-0000-4000-8000-000000000004';
const invalidAccount = '00000000-0000-4000-8000-000000000005';
const temporaryAccount = '00000000-0000-4000-8000-000000000006';
const otherTemporaryAccount = '00000000-0000-4000-8000-000000000007';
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
].map(name => ({ id: `summary:${name}`, name, type: name === '支付GMV' ? 'number' : 'text' }));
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
`, file, JSON.stringify([headers, ...rows])], { env: { ...process.env, PYTHONPATH: pythonEnv.PYTHONPATH },
      windowsHide: true });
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
      { id: temporaryAccount, displayName: '临时测试账号', platform: 'linke', status: 'ready' },
      { id: otherTemporaryAccount, displayName: '另一临时测试账号', platform: 'linke', status: 'ready' },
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
    collectCooperation: async () => ({ count: 0, file: null }),
    combineCooperation: async () => ({ rows: 0 }),
  });
  const state = {
    blocks: [{ id: 'folder', name: '周数据', type: 'folder' },
      { id: 'existing', name: '1204-1210周数据', type: 'table', parent_id: 'folder' },
      { id: 'summary', name: '周数据最新汇总', type: 'table' }, { id: 'master', name: '门店主表', type: 'table' }],
    fields: { existing: [...weekFields, ...rawMetrics.filter(name => name !== '支付GMV').map(name => ({ name, type: 'text' }))],
      master: [{ id: 'dec', name: '12月运营' }], summary: summaryFields },
    rows: { existing: { rec1: { 商家ID: merchant, 商家名称: '测试门店', 统计区间: range, 支付GMV: 52, 人工: '保留' } },
      master: { rec1: { 门店名字: '测试门店' } }, summary: { rec1: { 门店名称: '测试门店', 支付GMV: 99 } } },
    requests: [],
  };
  const setFeishu = value => writeFile(statePath, JSON.stringify(value));
  const getFeishu = async () => JSON.parse(await readFile(statePath, 'utf8'));
  const addRoster = target => {
    target.blocks.find(block => block.id === 'master').name = '门店信息及运营进度';
    target.fields.master.push(...['编号', '门店名字', '服务商认领id（商家id）'].filter(
      name => !target.fields.master.some(field => field.name === name)).map(name => ({ name })));
    Object.values(target.rows.master).forEach((row, index) => { row.编号 = String(index + 1).padStart(3, '0'); });
    return target;
  };
  const useRoster = () => {
    state.blocks[1].name = '1127-1203周数据';
    state.rows.existing.rec1.统计区间 = '2026-11-27至2026-12-03';
    return addRoster(state);
  };
  await setFeishu(state);
  const restart = () => new WeeklyReports(accounts, null, storage, join(root, 'checkpoints'));
  return { reports, restart, getFeishu, setFeishu, useRoster, addRoster, root, originals, makeOriginal };
}

async function readyPublication(t) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-11T03:00:00Z') });
  const context = await fixture(t);
  const { reports, originals, makeOriginal, root, getFeishu, setFeishu } = context;
  originals.set(account, makeOriginal('publish.xlsx', ['商家ID', '商家名称', ...rawMetrics], [
    [merchant, '测试门店', '-', 0], ['22', '新增门店', 80, 23],
  ]));
  const state = await getFeishu();
  state.fields.summary.push({ name: '人工', type: 'text' }, { id: 'summary:统计区间', name: '统计区间', type: 'text' });
  state.rows.summary.rec1.人工 = '原值';
  state.rows.master.new = { 门店名字: '新增门店' };
  await setFeishu(state);
  await reports.configureRoster({ base, ids: [account] });
  const batch = await reports.run({ base, start, end, ids: [account] }, root);
  const { confirmation } = await reports.previewSummary({ id: batch.id });
  return { ...context, request: { id: batch.id, confirmation } };
}

test('仅导出合并 Excel 为每个账号采集两份原件，且不会执行飞书调用', async t => {
  const { reports, root, makeOriginal, getFeishu } = await fixture(t);
  const fields = ['商家ID', '商家名称', '行业', '合作模式', '类目', '归属城市', '商家分层', '跟进人', '商家经营分',
    '支付GMV', '核销GMV', '退款GMV', '视频直接支付GMV', '直播支付GMV', '总预估佣金', '服务商预估佣金',
    '新增商品数', '新增内容数', '是否开通出单宝', '扫码动销门店数', '扫码门店数', '扫码核销GMV', '扫码支付GMV',
    '获客卡专享价支付GMV', '超值券支付GMV', '是否配置获客卡专享价', '是否参与超值券',
    '达人预估佣金（视频种草成交）', '达人总预估佣金', '直播退款GMV', '直播核销GMV', '直播看播量', '直播场次数',
    '视频退款GMV', '视频核销GMV', '视频种草支付GMV', '视频总支付GMV', '视频播放量', '视频投稿数',
    '商家补贴', '平台补贴', '退款券数', '核销券数', '支付券数', '是否动销', '是否上团', '跟进人ID'];
  const detail = makeOriginal('excel-only.xlsx', fields, [fields.map(field => field === '商家ID' ? merchant : field === '商家名称' ? '测试门店' : null)]);
  const cooperation = makeOriginal('cooperation.xlsx', ['商户ID', '合作ID', '商家名称'], [[merchant, '002', '测试门店']]);
  const calls = [];
  reports.collect = async (_browser, card, job) => {
    calls.push([card.id, job.start, job.end, '商家明细']);
    return detail;
  };
  reports.collectCooperation = async (_browser, card, job) => {
    assert.equal(job.cooperation, true);
    calls.push([card.id, job.start, job.end, '服务中合作']);
    return cooperation;
  };
  reports.combineCooperation = worker;
  const batch = await reports.run({ ids: [account], start, end, excelOnly: true }, root);
  assert.deepEqual(calls, [[account, start, end, '商家明细'], [account, start, end, '服务中合作']]);
  assert.equal(batch.files[0].error, undefined);
  assert.equal(batch.files[0].combined.rows, 1);
  assert.ok(existsSync(batch.files[0].combined.file));
  await assert.rejects(reports.resume({ id: batch.id }), /仅导出 Excel/);
  assert.deepEqual((await getFeishu()).requests, []);
});

test('首次发布须确认预览，只更新原汇总的变更字段，回读后整期可用', async t => {
  const { reports, restart, request, getFeishu, setFeishu } = await readyPublication(t);
  await assert.rejects(reports.publishSummary({ id: request.id }), /确认/);
  const state = await getFeishu();
  assert.equal(state.rows.summary.rec1.支付GMV, 99);
  assert.ok(!state.blocks.some(block => block.name === '周数据发布记录'));
  state.rows.summary.rec1.人工 = '预览后人工修改';
  state.requests = [];
  await setFeishu(state);
  const result = await reports.publishSummary(request);
  assert.equal(result.status, '已发布');
  assert.deepEqual(await restart().publicationStatus({ base }), result);
  const { rows, requests } = await getFeishu();
  assert.deepEqual(rows.summary.rec1, { 门店名称: '测试门店', 支付GMV: 0, 人工: '预览后人工修改',
    统计区间: range, 门店数据状态: '本周有记录' });
  assert.equal(rows.summary.rec2.支付GMV, 23);
  assert.deepEqual(rows.publications.rec1, { 发布ID: result.publicationId, 统计区间: range, 发布状态: '已发布' });
  assert.deepEqual(requests.filter(item => item.command === 'field-create').map(item => item.body.name), ['门店数据状态']);
  const writes = requests.filter(item => !item.command.endsWith('-list'));
  assert.equal(writes[1].body.create_records[0].发布状态, '更新中');
  assert.ok(writes.filter(item => item.table === 'summary').every(item => !JSON.stringify(item.body).includes('人工')));
  assert.ok(requests.findLastIndex(item => item.table === 'summary' && item.command === 'record-list') >
    requests.findLastIndex(item => item.table === 'summary' && !item.command.endsWith('-list')));
  await assert.rejects(reports.publishSummary(request), /已发布/);
});

const nextWeek = { base, start: '2026-12-11', end: '2026-12-17', ids: [account] };
const nextRange = '2026-12-11至2026-12-17';
const publicationWrites = state => state.requests.filter(item =>
  ['summary', 'publications'].includes(item.table) && !item.command.endsWith('-list'));

test('新周明细回读后自动发布，沿用远端单行记录和原汇总表', async t => {
  const { reports, request, root, getFeishu, setFeishu, addRoster } = await readyPublication(t);
  const first = await reports.publishSummary(request);
  const state = await getFeishu();
  state.rows.publications = { remote: { ...state.rows.publications.rec1, 发布ID: 'other-client' } };
  await setFeishu({ ...addRoster(state), requests: [] });
  t.mock.timers.tick(7 * 86400000);
  const batch = await reports.run(nextWeek, root);
  assert.equal(batch.completion.detailSync.status, 'verified');
  const after = await getFeishu();
  assert.equal(after.rows.summary.rec1.统计区间, nextRange);
  const published = await reports.publicationStatus({ base });
  assert.equal(published.scope.summaryTable, first.scope.summaryTable);
  assert.notEqual(published.publicationId, first.publicationId);
  assert.deepEqual(after.rows.publications, {
    remote: { 发布ID: published.publicationId, 统计区间: nextRange, 发布状态: '已发布' },
  });
  const writes = publicationWrites(after);
  assert.equal(writes[0].body.update_records.remote.发布状态, '更新中');
  assert.equal(writes.at(-1).body.update_records.remote.发布状态, '已发布');
  const readback = table => after.requests.findLastIndex(item => item.table === table && item.command === 'record-list');
  assert.ok(readback('new-week') < after.requests.indexOf(writes[0]));
  assert.ok(readback('summary') > after.requests.indexOf(writes[1]));
  assert.ok(readback('summary') < after.requests.indexOf(writes.at(-1)));
});

test('新周缺报、冲突、明细回读失败及远端待恢复均不写汇总，预览与历史补采不触发自动发布', async t => {
  const { reports, request, root, getFeishu, setFeishu, originals, makeOriginal, addRoster } = await readyPublication(t);
  await reports.publishSummary(request);
  await reports.configureRoster({ base, ids: [account, failedAccount] });
  await setFeishu({ ...addRoster(await getFeishu()), requests: [] });
  t.mock.timers.tick(7 * 86400000);
  const partial = await reports.run(nextWeek, root);
  assert.equal(partial.completion.complete, false);
  originals.set(failedAccount, makeOriginal('conflict.xlsx', ['商家ID', '商家名称', ...rawMetrics],
    [[merchant, '测试门店', '-', 56]]));
  const conflict = await reports.run({ ...nextWeek, ids: [failedAccount] }, root);
  assert.equal(conflict.completion.detailSync.status, 'blocked-conflicts');
  await setFeishu({ ...await getFeishu(), ignoreGmv: true });
  const failed = await reports.resume({ id: conflict.id, choices: { [merchant]: failedAccount } });
  assert.equal(failed.completion.detailSync.status, 'recoverable');
  const state = await getFeishu();
  assert.deepEqual(publicationWrites(state), []);
  assert.equal(state.rows.publications.rec1.统计区间, range);
  state.rows.publications.rec1 = { 发布ID: 'other', 统计区间: range, 发布状态: '待恢复' };
  await setFeishu({ ...state, ignoreGmv: false });
  const blocked = await reports.resume({ id: conflict.id });
  assert.equal(blocked.completion.detailSync.status, 'verified');
  assert.match(blocked.summary.message, /待恢复/);
  const remote = await getFeishu();
  assert.deepEqual(publicationWrites(remote), []);
  remote.rows.publications.rec1.发布状态 = '已发布';
  await setFeishu(remote);
  await reports.latest();
  assert.equal((await reports.previewSummary(blocked)).action, 'next');
  await reports.resume(request);
  assert.deepEqual(publicationWrites(await getFeishu()), []);
  await reports.resume({ id: conflict.id });
  assert.equal((await getFeishu()).rows.summary.rec1.支付GMV, 56);
});

test('调整名单及确认零家后须重新同步，远端上期可自动接续，恢复时核对原记录 ID', async t => {
  const { reports, restart, request, root, getFeishu, setFeishu, originals, makeOriginal } = await readyPublication(t);
  const state = await getFeishu();
  const prior = { 发布ID: 'other', 统计区间: '2026-11-27至2026-12-03', 发布状态: '已发布' };
  state.blocks.push({ id: 'publications', name: '周数据发布记录', type: 'table' });
  state.fields.publications = Object.keys(prior).map(name => ({ name, type: 'text' }));
  state.rows.publications = { remote: prior };
  state.rows.summary.rec1.统计区间 = prior.统计区间;
  await setFeishu({ ...state, requests: [], loseTableAck: 'summary' });
  const { roster } = await reports.latest(request.id);
  await reports.reviseRoster({ base, start, end, ids: [account, failedAccount], version: roster.version, confirmed: true });
  originals.set(failedAccount, makeOriginal('zero.xlsx', ['商家ID', '商家名称', ...rawMetrics], []));
  const zero = await reports.run({ base, start, end, ids: [failedAccount] }, root);
  const confirmed = await reports.confirmZero({ id: zero.id, account: failedAccount, version: zero.roster.version,
    originalToken: zero.roster.accounts[1].originalToken });
  assert.equal(confirmed.completion.detailSync.status, 'not-synced');
  await assert.rejects(reports.previewSummary(zero), /回读核验/);
  assert.deepEqual(publicationWrites(await getFeishu()), []);
  const synced = await reports.resume({ id: zero.id });
  assert.equal(synced.completion.detailSync.status, 'verified');
  const pending = await getFeishu();
  assert.equal(pending.rows.publications.remote.发布状态, '待恢复');
  const client = restart();
  const resume = () => client.resumeSummary({ base, publicationId: pending.rows.publications.remote.发布ID });
  const replaced = structuredClone(pending);
  replaced.rows.publications = { replaced: pending.rows.publications.remote };
  await setFeishu({ ...replaced, requests: [] });
  await assert.rejects(resume(), /记录 ID/);
  assert.deepEqual(publicationWrites(await getFeishu()), []);
  await setFeishu({ ...pending, requests: [] });
  assert.equal((await resume()).status, '已发布');
  const after = await getFeishu();
  assert.equal(after.rows.publications.remote.统计区间, range);
  assert.equal(after.rows.summary.rec1.支付GMV, 0);
  assert.ok(publicationWrites(after).every(item => item.command !== 'record-batch-create'));
});

test('同周重跑相同内容跳过，全部差异须按原预览及当前发布记录确认', async t => {
  const { reports, request, root, originals, makeOriginal, getFeishu, setFeishu } = await readyPublication(t);
  const first = await reports.publishSummary(request);
  await setFeishu({ ...await getFeishu(), requests: [] });
  const repeated = await reports.resume(request);
  assert.equal(repeated.summary.action, 'unchanged');
  assert.equal((await reports.previewSummary(request)).confirmation, undefined);
  assert.deepEqual(publicationWrites(await getFeishu()), []);
  t.mock.timers.tick(1000);
  originals.set(account, makeOriginal('changed.xlsx', ['商家ID', '商家名称', ...rawMetrics], [
    [merchant, '测试门店', 90, 42], ['22', '新增门店', 80, 23],
  ]));
  const batch = await reports.run({ base, start, end, ids: [account] }, root);
  assert.equal(batch.summary.action, 'same');
  const state = await getFeishu();
  assert.deepEqual(publicationWrites(state), []);
  for (let index = 1; index <= 5; index++) state.rows.master[`add${index}`] = { 门店名字: `新增${index}` };
  await setFeishu({ ...state, requests: [] });
  const preview = await reports.previewSummary(batch);
  assert.equal(preview.changes.length, 6);
  assert.equal(preview.changes[0].name, '测试门店');
  assert.deepEqual(preview.changes[0].fields, {
    门店经营分: { before: null, after: '90' }, 支付GMV: { before: 0, after: 42 },
  });
  assert.deepEqual(preview.changes[5].fields.门店名称, { before: null, after: '新增5' });
  const confirm = () => reports.publishSummary({ id: batch.id, confirmation: preview.confirmation });
  state.fields.summary.find(field => field.name === '支付GMV').id = 'replacement';
  await setFeishu({ ...state, requests: [] });
  await assert.rejects(confirm(), /重新预览/);
  assert.ok((await getFeishu()).requests.every(item => item.command.endsWith('-list')));
  state.fields.summary.find(field => field.name === '支付GMV').id = 'summary:支付GMV';
  state.rows.publications.rec1.发布ID = 'other';
  await setFeishu({ ...state, requests: [] });
  await assert.rejects(confirm(), /重新预览/);
  assert.ok((await getFeishu()).requests.every(item => item.command.endsWith('-list')));
  state.rows.publications = { replaced: { ...state.rows.publications.rec1, 发布ID: first.publicationId } };
  await setFeishu({ ...state, requests: [] });
  await assert.rejects(confirm(), /重新预览/);
  assert.ok((await getFeishu()).requests.every(item => item.command.endsWith('-list')));
  const { confirmation } = await reports.previewSummary(batch);
  const done = await reports.publishSummary({ id: batch.id, confirmation });
  const after = await getFeishu();
  assert.equal(after.rows.publications.replaced.发布ID, done.publicationId);
  assert.equal(after.rows.publications.replaced.发布状态, '已发布');
  assert.equal(after.rows.summary.rec1.支付GMV, 42);
  assert.equal(after.rows.summary.rec1.人工, '原值');
  assert.equal(Object.keys(after.rows.summary).length, 7);
});

test('汇总回读不一致冻结整期，重启跨周后按锁定范围恢复', async t => {
  const { reports, restart, request, getFeishu, setFeishu, originals } = await readyPublication(t);
  await setFeishu({ ...await getFeishu(), ignoreGmv: true });
  await assert.rejects(reports.publishSummary(request), /回读不一致/);
  const state = await getFeishu();
  assert.equal(state.rows.publications.rec1.发布状态, '待恢复');
  const next = restart();
  const pending = await next.publicationStatus({ base });
  assert.equal(pending.status, '待恢复');
  assert.equal(pending.scope.start, start);
  assert.deepEqual(await next.publications(), [pending]);
  await assert.rejects(next.publishSummary(request), /先恢复/);
  state.ignoreGmv = false;
  state.rows.master.other = { 门店名字: '下周门店' };
  state.fields.summary.find(field => field.name === '人工').id = 'manual-replacement';
  state.rows.summary.rec1.人工 = '中途维护';
  state.requests = [];
  await setFeishu(state);
  await writeFile(originals.get(account).file, '替换原件');
  t.mock.timers.tick(7 * 86400000);
  const done = await next.resumeSummary({ base, publicationId: pending.publicationId });
  assert.equal(done.status, '已发布');
  assert.equal(done.publicationId, pending.publicationId);
  assert.deepEqual(await next.publications(), [done]);
  const after = await getFeishu();
  assert.equal(after.rows.publications.rec1.发布状态, '已发布');
  assert.equal(after.rows.summary.rec1.人工, '中途维护');
  assert.equal(after.rows.summary.rec1.统计区间, range);
  assert.equal(after.rows.summary.rec1.支付GMV, 0);
  assert.equal(Object.keys(after.rows.summary).length, 2);
  assert.deepEqual(after.requests.filter(item => item.table === 'summary' && !item.command.endsWith('-list'))
    .map(item => item.body), [{ update_records: { rec1: { 支付GMV: 0 } } }]);
});

test('恢复发布时发现汇总字段或目标表变化，保留待恢复且不写汇总', async t => {
  const { reports, restart, request, getFeishu, setFeishu } = await readyPublication(t);
  const initial = await getFeishu();
  initial.fields.summary = initial.fields.summary.filter(field => field.name !== '统计区间');
  await setFeishu({ ...initial, ignoreGmv: true });
  const { confirmation } = await reports.previewSummary(request);
  await assert.rejects(reports.publishSummary({ ...request, confirmation }), /回读不一致/);
  const client = restart();
  const { publicationId } = await client.publicationStatus({ base });
  const pending = await getFeishu();
  const changes = [
    ['重设指标类型', /汇总字段.*支付GMV/, state => {
      state.fields.summary.find(field => field.name === '支付GMV').type = 'text';
    }],
    ['同名重建指标', /汇总字段.*支付GMV/, state => {
      state.fields.summary.find(field => field.name === '支付GMV').id = 'replacement';
    }],
    ['删除新增的统计区间', /汇总字段.*统计区间/, state => {
      state.fields.summary = state.fields.summary.filter(field => field.name !== '统计区间');
    }],
    ['同名重建新增的门店数据状态', /汇总字段.*门店数据状态/, state => {
      state.fields.summary.find(field => field.name === '门店数据状态').id = 'replacement';
    }],
    ['更换运营引用的主表', /门店主表或汇总表已改变/, state => {
      state.blocks.push({ id: 'master2', name: '新门店主表', type: 'table' });
      state.fields.existing.find(field => field.name === '运营').from = 'master2';
    }],
    ['同名更换汇总表', /门店主表或汇总表已改变/, state => {
      state.blocks.find(block => block.id === 'summary').id = 'summary2';
    }],
  ];
  for (const [label, error, change] of changes) {
    await t.test(label, async () => {
      const state = structuredClone(pending);
      change(state);
      await setFeishu({ ...state, ignoreGmv: false, requests: [] });

      await assert.rejects(client.resumeSummary({ base, publicationId }), error);
      const after = await getFeishu();
      assert.equal((await client.publicationStatus({ base })).status, '待恢复');
      assert.equal(after.rows.publications.rec1.发布状态, '待恢复');
      assert.equal(after.rows.summary.rec1.支付GMV, 99);
      assert.deepEqual(after.requests.filter(item => ['summary', 'summary2'].includes(item.table)
        && !item.command.endsWith('-list')), []);
    });
  }
  await setFeishu({ ...pending, ignoreGmv: false, requests: [] });
  assert.equal((await client.resumeSummary({ base, publicationId })).status, '已发布');
  assert.equal((await getFeishu()).rows.summary.rec1.支付GMV, 0);
});

test('字段创建回执不确定时只恢复唯一正确字段，保留原发布', async t => {
  for (const [name, response] of [
    ['统计区间', 'field-list'],
    ['统计区间', 'field-create'],
    ['门店数据状态', 'field-list'],
    ['门店数据状态', 'field-create'],
  ]) {
    await t.test(`${name} ${response}`, async t => {
      const { reports, restart, request, getFeishu, setFeishu } = await readyPublication(t);
      const initial = await getFeishu();
      initial.fields.summary = initial.fields.summary.filter(field => field.name !== name);
      await setFeishu(initial);
      const { confirmation } = await reports.previewSummary(request);
      await setFeishu({ ...await getFeishu(), failAfterFieldCreate: { name, response }, requests: [] });
      await assert.rejects(reports.publishSummary({ ...request, confirmation }),
        response === 'field-list' ? /模拟字段列表失败/ : /field-create 未返回有效回执/);
      const client = restart();
      const { publicationId } = await client.publicationStatus({ base });
      const pending = await getFeishu();
      const created = { id: `created:${name}`, name, type: 'text' };
      assert.deepEqual(pending.fields.summary.filter(field => field.name === name), [created]);
      assert.deepEqual(pending.requests.filter(item => item.command === 'field-create').map(item => item.body.name), [name]);
      const absent = structuredClone(pending);
      absent.fields.summary = absent.fields.summary.filter(field => field.name !== name);
      await setFeishu({ ...absent, requests: [] });
      await assert.rejects(client.resumeSummary({ base, publicationId }), /回执不确定/);
      const { missing } = await client.publicationStatus({ base });
      assert.ok(missing?.token);
      assert.deepEqual(missing.labels, [name]);
      assert.ok(!(await getFeishu()).requests.some(item => item.command === 'field-create'));
      const fieldConflict = new RegExp(`汇总字段「${name}」的 ID 或类型已改变`);
      const conflicts = [
        [fieldConflict, state => { state.fields.summary.find(field => field.name === name).type = 'number'; }],
        [fieldConflict, state => { state.fields.summary.push({ ...created, id: 'other' }); }],
        [/汇总字段「支付GMV」/, state => { state.fields.summary.find(field => field.name === '支付GMV').id = 'other'; }],
        [/无法从已核验明细的运营引用定位门店主表/, state => {
          state.fields.existing.find(field => field.name === '运营').from = 'summary';
        }],
      ];
      if (name === '统计区间') {
        conflicts.push([/汇总字段「门店数据状态」/, state => {
          state.fields.summary.push({ id: 'other', name: '门店数据状态', type: 'text' });
        }]);
      }
      for (const [error, change] of conflicts) {
        const state = structuredClone(pending);
        change(state);
        await setFeishu({ ...state, requests: [] });
        await assert.rejects(client.resumeSummary({ base, publicationId }), error);
        const blocked = await getFeishu();
        assert.equal(blocked.rows.publications.rec1.发布状态, '待恢复');
        assert.ok(!blocked.requests.some(item => item.table === 'summary' && !item.command.endsWith('-list')));
      }
      await setFeishu(pending);
      const result = await client.resumeSummary({ base, publicationId });
      const after = await getFeishu();
      assert.equal(result.publicationId, publicationId);
      assert.equal(result.status, '已发布');
      assert.deepEqual(after.fields.summary.filter(field => field.name === name), [created]);
      assert.deepEqual(after.requests.filter(item => item.command === 'field-create').map(item => item.body.name),
        name === '统计区间' ? [name, '门店数据状态'] : [name]);
      assert.deepEqual(after.rows.publications.rec1, { 发布ID: publicationId, 统计区间: range, 发布状态: '已发布' });
      assert.equal(after.rows.summary.rec1.支付GMV, 0);
      assert.equal(after.rows.summary.rec2.支付GMV, 23);
      assert.equal(after.rows.summary.rec1.门店数据状态, '本周有记录');
    });
  }
});

test('汇总行写入后替换字段 ID，最终回读拒绝标记已发布', async t => {
  const { reports, request, getFeishu, setFeishu } = await readyPublication(t);
  await setFeishu({ ...await getFeishu(), replaceSummaryFieldOnUpdate: '支付GMV' });

  await assert.rejects(reports.publishSummary(request), /汇总字段.*支付GMV/);
  const after = await getFeishu();
  assert.equal((await reports.publicationStatus({ base })).status, '待恢复');
  assert.equal(after.rows.publications.rec1.发布状态, '待恢复');
  assert.equal(after.rows.summary.rec1.支付GMV, 0);
  assert.ok(!after.requests.some(item => item.body?.update_records?.rec1?.发布状态 === '已发布'));
});

test('跨周恢复先回读锁定结果，再自动发布同 Base 已完成明细核验的新周', async t => {
  const { reports, restart, request, root, originals, makeOriginal, getFeishu, setFeishu, addRoster } = await readyPublication(t);
  await setFeishu({ ...await getFeishu(), ignoreGmv: true });
  await assert.rejects(reports.publishSummary(request), /回读不一致/);
  const pending = await reports.publicationStatus({ base });
  await setFeishu({ ...addRoster(await getFeishu()), ignoreGmv: false, requests: [] });
  t.mock.timers.tick(7 * 86400000);
  originals.set(account, makeOriginal('next.xlsx', ['商家ID', '商家名称', ...rawMetrics], [[merchant, '测试门店', 95, 77]]));
  const batch = await reports.run(nextWeek, root);
  assert.equal(batch.completion.detailSync.status, 'verified');
  await assert.rejects(reports.previewSummary(batch), /先恢复/);
  assert.deepEqual(publicationWrites(await getFeishu()), []);
  const client = restart();
  await client.resumeSummary({ base, publicationId: pending.publicationId });
  const state = await getFeishu();
  assert.deepEqual(publicationWrites(state).map(item => item.body.update_records.rec1), [
    { 发布状态: '更新中' }, { 支付GMV: 0 }, { 发布状态: '已发布' },
    { 发布ID: state.rows.publications.rec1.发布ID, 统计区间: nextRange, 发布状态: '更新中' },
    { 门店经营分: '95', 支付GMV: 77, 统计区间: nextRange }, { 发布状态: '已发布' },
  ]);
  assert.equal((await client.publicationStatus({ base })).scope.end, nextWeek.end);
  assert.equal(state.rows.summary.rec2.门店数据状态, '本周无记录');
  assert.equal(state.rows.summary.rec2.支付GMV, null);
});

test('汇总新增丢回执且暂时不可见时拒绝重发，读到原行后可恢复', async t => {
  const { reports, restart, request, getFeishu, setFeishu } = await readyPublication(t);
  await setFeishu({ ...await getFeishu(), loseTableAck: 'summary', hideSummary: true });
  await assert.rejects(reports.publishSummary(request), /回执/);
  const next = restart();
  const { publicationId } = await next.publicationStatus({ base });
  await assert.rejects(next.resumeSummary({ base, publicationId }), /回执不确定/);
  const state = await getFeishu();
  assert.equal(state.rows.publications.rec1.发布状态, '待恢复');
  assert.equal(state.rows.summary.rec2.门店名称, '新增门店');
  assert.equal(state.requests.filter(item => item.command === 'record-batch-create' && item.table === 'summary').length, 1);
  await setFeishu({ ...state, hideSummary: false });
  assert.equal((await next.resumeSummary({ base, publicationId })).status, '已发布');
  assert.equal(Object.keys((await getFeishu()).rows.summary).length, 2);
});

test('建表、登记和汇总新增未落地时逐次确认缺失，复读后只补仍缺的行', async t => {
  const { reports, restart, request, getFeishu, setFeishu } = await readyPublication(t);
  const initial = await getFeishu();
  initial.rows.master.second = { 门店名字: '新增门店二' };
  await setFeishu({ ...initial, rejectCreate: 'log', requests: [] });
  const { confirmation } = await reports.previewSummary(request);
  await assert.rejects(reports.publishSummary({ id: request.id, confirmation }), /未写入/);
  const next = restart();
  const { publicationId } = await next.publicationStatus({ base });
  const resume = confirmedMissing => next.resumeSummary({ base, publicationId, confirmedMissing });
  for (const [kind, failNext] of [['发布记录表', 'publications'], ['发布记录新增', 'summary'], ['汇总新增', null]]) {
    const before = await getFeishu();
    await assert.rejects(resume(), /回执不确定/);
    const { missing } = await next.publicationStatus({ base });
    assert.ok(missing?.message.includes(kind));
    const state = await getFeishu();
    assert.equal(state.requests.filter(item => item.command.endsWith('-create')).length,
      before.requests.filter(item => item.command.endsWith('-create')).length);
    if (failNext) {
      await setFeishu({ ...state, rejectCreate: failNext });
      await assert.rejects(resume(missing.token), /未写入/);
    } else {
      state.rows.summary.rec2 = { 门店名称: '新增门店', 门店经营分: '80', 支付GMV: 23, 统计区间: range,
        门店数据状态: '本周有记录', 人工: '稍后可见' };
      await setFeishu({ ...state, requests: [] });
      assert.equal((await resume(missing.token)).status, '已发布');
    }
  }
  const after = await getFeishu();
  assert.equal(after.rows.summary.rec2.人工, '稍后可见');
  assert.deepEqual(after.requests.filter(item => item.command === 'record-batch-create')
    .flatMap(item => item.body.create_records.map(row => row.门店名称)), ['新增门店二']);
});

test('发布记录新增回执丢失时远端标记待恢复，已落地记录直接复用', async t => {
  const { reports, restart, request, getFeishu, setFeishu } = await readyPublication(t);
  await setFeishu({ ...await getFeishu(), loseTableAck: 'publications', requests: [] });
  await assert.rejects(reports.publishSummary(request), /回执/);
  const state = await getFeishu();
  assert.equal(state.rows.publications.rec1.发布状态, '待恢复');
  assert.equal(state.rows.summary.rec1.支付GMV, 99);
  const { publicationId } = await reports.publicationStatus({ base });
  assert.equal((await restart().resumeSummary({ base, publicationId })).status, '已发布');
  assert.equal((await getFeishu()).requests.filter(item =>
    item.table === 'publications' && item.command === 'record-batch-create').length, 1);
});

test('确认绑定指标旧值、门店范围和应报原件，跨周失效', async t => {
  const { reports, request, root, getFeishu, setFeishu } = await readyPublication(t);
  const state = await getFeishu();
  state.requests = [];
  state.rows.summary.rec1.支付GMV = 100;
  await setFeishu(state);
  await assert.rejects(reports.publishSummary(request), /重新预览/);
  assert.ok((await getFeishu()).requests.every(item => item.command.endsWith('-list')));
  state.rows.summary.rec1.支付GMV = 99;
  state.rows.master.rec1.门店名字 = '测试（门店）';
  await setFeishu(state);
  await assert.rejects(reports.publishSummary(request), /重新预览/);
  state.rows.master.rec1.门店名字 = '测试门店';
  state.rows.master = { new: state.rows.master.new, rec1: state.rows.master.rec1 };
  await setFeishu(state);
  assert.equal((await reports.previewSummary(request)).confirmation, request.confirmation);
  t.mock.timers.tick(1000);
  await reports.run({ base, start, end, ids: [account] }, root);
  await assert.rejects(reports.publishSummary(request), /重新预览/);
  const { confirmation } = await reports.previewSummary(request);
  t.mock.timers.setTime(Date.parse('2026-12-17T16:00:00Z'));
  await assert.rejects(reports.publishSummary({ id: request.id, confirmation }), /最近结束的完整统计周/);
  assert.equal(await reports.publicationStatus({ base }), null);
  const after = await getFeishu();
  assert.deepEqual(after.rows.summary, state.rows.summary);
  assert.ok(!after.blocks.some(item => item.name === '周数据发布记录'));
});

test('其他客户端已开始发布时，桌面预览显示在途期次且旧确认不可用', async t => {
  const { reports, request, getFeishu, setFeishu } = await readyPublication(t);
  const state = await getFeishu();
  const remote = { 发布ID: 'other', 统计区间: '2026-11-27至2026-12-03', 发布状态: '更新中' };
  state.blocks.push({ id: 'log', name: '周数据发布记录', type: 'table' });
  state.fields.log = Object.keys(remote).map(name => ({ name, type: 'text' }));
  state.rows.log = { rec1: remote };
  state.requests = [];
  await setFeishu(state);
  const preview = await reports.previewSummary(request);
  assert.equal(preview.confirmation, undefined);
  assert.match(preview.blockers[0].message, /2026-11-27至2026-12-03.*更新中/);
  await assert.rejects(reports.publishSummary(request), /更新中/);
  assert.equal(await reports.publicationStatus({ base }), null);
  assert.ok((await getFeishu()).requests.every(item => item.command.endsWith('-list')));
});

test('桌面汇总预览显示主表范围、清空与新值，并保留人工字段和真实零值', async t => {
  const { reports, root, getFeishu, setFeishu, originals, makeOriginal } = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-11T03:00:00Z') });
  originals.set(account, makeOriginal('preview.xlsx', ['商家ID', '商家名称', ...rawMetrics], [
    [merchant, '测试（门店）', '-', 0], ['22', '新增门店', 80, 23], ['33', '仅明细', 90, 10],
  ]));
  const state = await getFeishu();
  state.fields.summary.push({ name: '人工', type: 'text' });
  state.rows.master.new = { 门店名字: '新增门店' };
  state.rows.master.missing = { 门店名字: '本周缺店' };
  state.rows.summary.rec1 = { 门店名称: '测试门店', 门店ID: merchant, 门店经营分: '80', 支付GMV: 99, 人工: '已维护' };
  state.rows.summary.missing = { 门店名称: '本周缺店', 支付GMV: 12, 人工: '在管' };
  state.rows.summary.retired = { 门店名称: '退出门店', 门店ID: '44', 支付GMV: 6, 人工: '历史' };
  await setFeishu(state);
  await reports.configureRoster({ base, ids: [account] });
  const batch = await reports.run({ base, start, end, ids: [account] }, root);
  const before = await getFeishu();
  assert.equal(batch.completion.detailSync.status, 'verified');
  assert.equal(before.rows.existing.rec1.支付GMV, 0);
  assert.ok(Object.values(before.rows.existing).some(row => row.商家ID === '33'));

  const preview = await reports.previewSummary({ id: batch.id });
  assert.deepEqual(preview.scope, { base, start, end, rosterVersion: batch.roster.version,
    detailTable: 'existing', masterTable: 'master', summaryTable: 'summary' });
  assert.deepEqual(preview.blockers, []);
  assert.deepEqual(preview.counts, { managed: 3, matched: 2, noRecord: 1, outOfScope: 1,
    affected: 4, clearedMetrics: 3, added: 1 });
  assert.deepEqual(preview.patch.updates.rec1, {
    门店经营分: null, 支付GMV: 0, 统计区间: range, 门店数据状态: '本周有记录',
  });
  assert.equal(preview.patch.updates.missing.门店数据状态, '本周无记录');
  assert.equal(preview.patch.updates.retired.门店数据状态, '不在范围');
  assert.equal(preview.patch.creates[0].门店名称, '新增门店');
  assert.equal(preview.patch.creates[0].门店ID, undefined);
  assert.deepEqual(preview.changes.find(row => row.recordId === 'rec1').fields.门店经营分, { before: '80', after: null });
  assert.deepEqual(preview.expectedRows.map(({ recordId, fields }) => [recordId, fields.人工, fields.门店ID]), [
    ['rec1', '已维护', merchant], ['missing', '在管', null], ['retired', '历史', '44'], [null, undefined, undefined],
  ]);
  const after = await getFeishu();
  assert.deepEqual(after.rows, before.rows);
  assert.ok(after.requests.slice(before.requests.length).some(({ command, table }) => command === 'record-list' && table === 'summary'));
  assert.ok(after.requests.slice(before.requests.length).every(({ command }) => command.endsWith('-list')));
});

test('桌面预览可按可信ID区分同名门店，缺ID或身份矛盾时整期停发', async t => {
  const { reports, root, getFeishu, setFeishu, originals, makeOriginal } = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-11T03:00:00Z') });
  originals.set(account, makeOriginal('identity.xlsx', ['商家ID', '商家名称', ...rawMetrics], [
    [merchant, '同名门店', null, 11], ['22', '同名门店', null, 22], ['33', '其他门店', null, 33],
  ]));
  const state = await getFeishu();
  state.fields.master.push(...['门店名字', '门店ID'].map(name => ({ id: name, name, type: 'text' })));
  state.rows.master = {
    first: { 门店名字: '同名门店', 门店ID: merchant },
    second: { 门店名字: '同名门店', 门店ID: '22' },
    other: { 门店名字: '其他门店', 门店ID: '33' },
  };
  state.rows.summary = {
    first: { 门店名称: '同名门店', 门店ID: merchant },
    second: { 门店名称: '同名门店', 门店ID: '22' },
    other: { 门店名称: '其他门店', 门店ID: '33' },
  };
  await setFeishu(state);
  await reports.configureRoster({ base, ids: [account] });
  const batch = await reports.run({ base, start, end, ids: [account] }, root);
  const request = { id: batch.id };
  const distinct = await reports.previewSummary(request);
  assert.equal(distinct.counts.matched, 3);
  assert.equal(distinct.patch.updates.first.支付GMV, 11);
  assert.equal(distinct.patch.updates.second.支付GMV, 22);

  const contradictory = await getFeishu();
  contradictory.rows.summary.other.门店名称 = '同名门店';
  await setFeishu(contradictory);
  let blocked = await reports.previewSummary(request);
  assert.equal(blocked.patch, null);
  assert.ok(blocked.blockers.some(issue => issue.code === 'conflicting-name' && issue.records.includes('other')));

  const ambiguous = await getFeishu();
  ambiguous.rows.summary.other.门店名称 = '其他门店';
  delete ambiguous.rows.master.first;
  delete ambiguous.rows.summary.first;
  delete ambiguous.rows.master.second.门店ID;
  await setFeishu(ambiguous);
  blocked = await reports.previewSummary(request);
  assert.equal(blocked.patch, null);
  assert.ok(blocked.blockers.some(issue => issue.code === 'ambiguous-name' && issue.merchants.includes(merchant)));

  const duplicate = await getFeishu();
  duplicate.rows.summary.duplicate = { 门店名称: '重复行', 门店ID: '22' };
  await setFeishu(duplicate);
  blocked = await reports.previewSummary(request);
  assert.equal(blocked.patch, null);
  assert.ok(blocked.blockers.some(issue => issue.code === 'duplicate-id' && issue.records.includes('duplicate')));
  const after = await getFeishu();
  assert.deepEqual(after.rows.summary, duplicate.rows.summary);
  assert.ok(after.requests.filter(({ table }) => table === 'summary').every(({ command }) => command.endsWith('-list')));
});

test('桌面预览要求当期明细回读，零匹配停发，百家中匹配一家即可预览', async t => {
  const { reports, root, getFeishu, setFeishu, originals, makeOriginal } = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-11T03:00:00Z') });
  originals.set(account, makeOriginal('sparse.xlsx', ['商家ID', '商家名称', ...rawMetrics], [[merchant, '测试门店', null, 0]]));
  const state = await getFeishu();
  state.fields.master.push({ id: '门店名字', name: '门店名字', type: 'text' });
  state.rows.master = {};
  state.rows.summary = {};
  for (let index = 1; index <= 100; index++) {
    state.rows.master[`rec${index}`] = { 门店名字: `样例门店${index}` };
    state.rows.summary[`rec${index}`] = { 门店名称: `样例门店${index}`, 支付GMV: 99 };
  }
  state.ignoreGmv = true;
  await setFeishu(state);
  await reports.configureRoster({ base, ids: [account] });
  const batch = await reports.run({ base, start, end, ids: [account] }, root);
  const request = { id: batch.id };
  await assert.rejects(reports.previewSummary(request), /回读核验/);
  const recovered = await getFeishu();
  assert.ok(recovered.requests.every(({ table }) => table !== 'summary'));
  recovered.ignoreGmv = false;
  await setFeishu(recovered);
  assert.equal((await reports.resume(request)).completion.detailSync.status, 'verified');
  const blocked = await reports.previewSummary(request);
  assert.equal(blocked.counts.matched, 0);
  assert.equal(blocked.patch, null);
  assert.ok(blocked.blockers.some(issue => issue.code === 'zero-match'));

  const named = await getFeishu();
  named.rows.master.rec1.门店名字 = named.rows.summary.rec1.门店名称 = '测试门店';
  await setFeishu(named);
  const partial = await reports.previewSummary(request);
  assert.equal(partial.counts.matched, 1);
  assert.equal(partial.counts.noRecord, 99);
  assert.equal(partial.counts.clearedMetrics, 99);
  assert.equal(partial.patch.updates.rec1.支付GMV, 0);
  assert.equal(partial.patch.updates.rec100.支付GMV, null);
  assert.equal(partial.expectedRows.length, 100);
  t.mock.timers.setTime(Date.parse('2026-12-18T03:00:00Z'));
  await assert.rejects(reports.previewSummary(request), /最近结束的完整统计周/);
  const after = await getFeishu();
  assert.deepEqual(after.rows.summary, named.rows.summary);
  assert.ok(after.requests.filter(({ table }) => table === 'summary').every(({ command }) => command.endsWith('-list')));
});

test('桌面汇总预览按已核验的人工选源重算原件，忽略明细人工编辑', async t => {
  const { reports, root, getFeishu, setFeishu, originals, makeOriginal } = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-11T03:00:00Z') });
  const headers = ['商家ID', '商家名称', ...rawMetrics];
  originals.set(account, makeOriginal('preview-choice-a.xlsx', headers, [[merchant, '测试门店', 50, 10]]));
  originals.set(failedAccount, makeOriginal('preview-choice-b.xlsx', headers, [[merchant, '测试门店', 60, 20]]));
  const ids = [account, failedAccount];
  await reports.configureRoster({ base, ids });
  const batch = await reports.run({ base, start, end, ids }, root);
  const request = { id: batch.id };
  await assert.rejects(reports.previewSummary(request), /回读核验/);
  const confirmed = await reports.resume({ ...request, choices: { [merchant]: failedAccount },
    choiceEvidence: { [merchant]: batch.result.conflicts[0].evidence } });
  assert.equal(confirmed.completion.detailSync.status, 'verified');
  const before = await getFeishu();
  assert.equal(before.rows.existing.rec1.支付GMV, 20);
  before.rows.existing.rec1.支付GMV = 999;
  await setFeishu(before);

  const preview = await reports.previewSummary(request);
  assert.deepEqual(preview.blockers, []);
  assert.equal(preview.patch.updates.rec1.支付GMV, 20);
  assert.equal(preview.expectedRows[0].fields.门店经营分, '60');
  const after = await getFeishu();
  assert.deepEqual(after.rows, before.rows);
  assert.ok(after.requests.slice(before.requests.length).every(({ command }) => command.endsWith('-list')));
});

test('应报名单每个 Base 独立，已结束统计周首次采集后冻结，例行调整下周生效', async t => {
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

test('本周名单须确认并校验版本，名单外原件转为应报时按新名单核验', async t => {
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

test('双零须确认对应合格原件，重采或替换文件后旧确认失效', async t => {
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
  assert.equal(replacement.completion.originals[0].batchId, batch.id);
  await assert.rejects(reports.confirmZero({ ...confirmation, id: replacement.id }), /原件/);
  await copyFile(makeOriginal('different.xlsx', headers, [[merchant, '测试门店']]).file, zero.file);
  assert.equal((await reports.latest(batch.id)).roster.accounts[0].status, 'raw-invalid');
  await assert.rejects(reports.confirmZero({
    ...confirmation, id: replacement.id, originalToken: replacement.roster.accounts[0].originalToken,
  }), /原件/);
  assert.deepEqual((await getFeishu()).requests, []);
});

test('原件行数或指标不合格时其余账号明细仍可写入并回读', async t => {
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

test('桌面恢复历史批次可更新明细，原最新汇总保持已发布值', async t => {
  const { reports, getFeishu, setFeishu, useRoster } = await fixture(t);
  await setFeishu(useRoster());
  const batch = await reports.resume({ id });
  const feishu = await getFeishu();
  assert.equal(batch.result.error, undefined);
  assert.equal(batch.result.detailSync.status, 'verified');
  assert.equal(batch.result.detailSync.table, 'new-week');
  assert.equal(batch.result.detailSync.verifiedRows, 1);
  assert.equal(feishu.rows['new-week'].rec1.编号, '001');
  assert.equal(feishu.rows['new-week'].rec1.支付GMV, 0);
  assert.equal(feishu.rows.existing.rec1.支付GMV, 52);
  assert.equal(feishu.rows.summary.rec1.支付GMV, 99);
  assert.deepEqual(feishu.requests.filter(({ table }) => table === 'summary'), []);
});

test('三账号新周表先播种名册，再按唯一ID或店名写入全量指标', async t => {
  const { reports, root, originals, makeOriginal, getFeishu, setFeishu, useRoster } = await fixture(t);
  const state = useRoster();
  state.blocks.splice(1, 1);
  state.rows.master = {
    rec1: { 编号: '001', 门店名字: '主表改名门店', '服务商认领id（商家id）': merchant },
    rec2: { 编号: '002', 门店名字: '按名门店' },
    rec3: { 编号: '003', 门店名字: '同名门店' },
    rec4: { 编号: '004', 门店名字: '未采集' },
    rec5: { 编号: '005', 门店名字: null },
    rec6: { 编号: '006', 门店名字: '同名门店', '服务商认领id（商家id）': '44' },
  };
  await setFeishu(state);
  const extra = ['新增内容数', '新增商品数', '直播场次数', '直播看播量', '视频投稿数', '视频播放量', '是否上团', '是否开通出单宝'];
  const headers = ['商家ID', '商家名称', '支付GMV'];
  originals.set(account, makeOriginal('full.xlsx', [...headers, ...extra],
    [[merchant, '林客原名', 0, 3, 4, 5, 6, 7, 8, '是', '否']]));
  originals.set(failedAccount, makeOriginal('name.xlsx', headers, [['22', '按名门店', 20], ['33', '同名门店', 30]]));
  originals.set(temporaryAccount, makeOriginal('id.xlsx', headers, [['44', '同名门店', 40], ['55', '名册外', 50]]));
  const batch = await reports.run({ base, start, end, ids: [account, failedAccount, temporaryAccount] }, root);
  assert.equal(batch.result.error, undefined);
  const after = await getFeishu();
  assert.deepEqual(after.rows.master, state.rows.master);
  assert.equal(after.fields['new-week'].length, 52);
  const rows = Object.values(after.rows['new-week']);
  assert.equal(rows.length, 6);
  assert.deepEqual(rows.map(row => [row.编号, row.门店名字, row.支付GMV]), [
    ['001', '主表改名门店', 0], ['002', '按名门店', 20], ['003', '同名门店', undefined],
    ['004', '未采集', undefined], ['005', null, undefined], ['006', '同名门店', 40],
  ]);
  assert.deepEqual(extra.map(name => rows[0][name]), [3, 4, 5, 6, 7, 8, '是', '否']);
  assert.deepEqual([batch.result.detailSync.verifiedRows, batch.result.detailSync.unmatchedRows,
    batch.result.detailSync.skippedSources], [3, 3, 2]);
  const [seeding] = after.requests.filter(({ command }) => command === 'record-batch-create');
  assert.deepEqual(Object.keys(seeding.body.create_records[0]), ['编号', '门店名字', '统计区间']);
  assert.ok(!after.requests.some(({ table }) => table === 'summary'));
  await reports.resume({ id: batch.id });
  assert.deepEqual((await getFeishu()).rows['new-week'], after.rows['new-week']);
});

test('名册主表存在时不自动改写同名旧格式周表', async t => {
  const { reports, getFeishu, setFeishu, addRoster } = await fixture(t);
  const before = addRoster(await getFeishu());
  await setFeishu(before);
  const batch = await reports.resume({ id });
  assert.match(batch.result.error, /旧格式周表，本次未写入/);
  const after = await getFeishu();
  assert.deepEqual(after.rows, before.rows);
  assert.ok(after.requests.every(({ command }) => command.endsWith('-list')));
});

test('桌面恢复以当下的北京时间周五零点切换发布窗口，包含跨年统计周', async t => {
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

test('已有周表回执成功但回读指标不一致时显示待恢复，下一次可补齐', async t => {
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

test('新周表回执成功但查不到新增行时保留恢复检查点，避免重复新增', async t => {
  const { reports, getFeishu, setFeishu, useRoster } = await fixture(t);
  await setFeishu({ ...useRoster(), hideCreated: true });
  const batch = await reports.resume({ id });
  assert.equal(batch.result.detailSync?.status, 'recoverable');
  assert.match(batch.result.error, /周表回读缺少名册编号/);

  const stillPending = await reports.resume({ id });
  assert.equal(stillPending.result.detailSync?.status, 'recoverable');
  assert.match(stillPending.result.error, /^上次新增回执不确定/);
  const feishu = await getFeishu();
  assert.equal(feishu.requests.filter(({ command }) => command === 'record-batch-create').length, 1);
  await setFeishu({ ...feishu, hideCreated: false });

  const recovered = await reports.resume({ id });
  assert.equal(recovered.result.detailSync.status, 'verified');
  assert.equal(recovered.result.detailSync.table, 'new-week');
  assert.equal(recovered.result.detailSync.verifiedRows, 1);
  assert.equal(recovered.result.added, 1);
  const recoveredFeishu = await getFeishu();
  assert.equal(recoveredFeishu.requests.filter(({ command }) => command === 'record-batch-create').length, 1);
  assert.equal(recoveredFeishu.requests.filter(({ command }) => command === 'table-create').length, 1);
});

test('新运行可为自选区间同步合格原件，另一个账号失败时仍保留明细', async t => {
  const { reports, root, getFeishu, setFeishu, useRoster } = await fixture(t);
  await setFeishu(useRoster());
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-11T03:00:00Z') });
  const batch = await reports.run({ ids: [account, failedAccount], start: '2026-12-05', end, base }, root);
  assert.deepEqual(batch.publicationWindow, { start, end, eligible: false });
  assert.equal(batch.files.find(item => item.id === failedAccount).error, '合成导出失败');
  assert.equal(batch.result.error, undefined);
  assert.equal(batch.result.detailSync.status, 'verified');
  assert.equal(batch.result.detailSync.table, 'new-week');
  assert.equal(batch.result.detailSync.verifiedRows, 1);
  const feishu = await getFeishu();
  assert.equal(feishu.rows['new-week'].rec1.统计区间, '2026-12-05至2026-12-10');
  assert.equal(feishu.rows['new-week'].rec1.支付GMV, 0);
  assert.deepEqual(feishu.requests.filter(({ table }) => table === 'summary'), []);
});

test('新增提交后回执丢失，恢复时从实际周表确认已新增的商家', async t => {
  const { reports, getFeishu, setFeishu, useRoster } = await fixture(t);
  await setFeishu({ ...useRoster(), loseCreateAck: true });
  const batch = await reports.resume({ id });
  assert.equal(batch.result.detailSync?.status, 'recoverable');
  assert.match(batch.result.error, /未返回有效回执/);
  assert.deepEqual((await reports.latest(id)).result.detailSync, { status: 'recoverable' });

  const recovered = await reports.resume({ id });
  assert.equal(recovered.result.detailSync.status, 'verified');
  assert.equal(recovered.result.detailSync.table, 'new-week');
  assert.equal(recovered.result.detailSync.verifiedRows, 1);
  assert.equal(recovered.result.added, 1);
  const feishu = await getFeishu();
  assert.equal(feishu.requests.filter(({ command }) => command === 'record-batch-create').length, 1);
  assert.equal(feishu.rows['new-week'].rec1.支付GMV, 0);
});

test('只补采第三个应报账号，收齐后回读跨批明细并保护人工数据', async t => {
  const { reports, root, getFeishu, setFeishu, originals, makeOriginal } = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-11T03:00:00Z') });
  const headers = ['商家ID', '商家名称', ...rawMetrics];
  originals.set(account, makeOriginal('first.xlsx', headers, [[merchant, '测试门店', 1, 10]]));
  originals.set(failedAccount, makeOriginal('second.xlsx', headers, [['222', '第二家', 2, 20]]));
  originals.set(invalidAccount, makeOriginal('third.xlsx', headers, [['333', '第三家', 3, 30]]));
  originals.set(temporaryAccount, makeOriginal('temporary.xlsx', headers, [['444', '临时门店', 4, 40]]));
  await reports.configureRoster({ base, ids: [account, failedAccount, invalidAccount] });
  const before = await getFeishu();
  before.rows.existing.historical = { 商家ID: '999', 商家名称: '历史导入', 统计区间: range, 支付GMV: 199 };
  await setFeishu(before);

  const first = await reports.run({ base, start, end, ids: [account, failedAccount, temporaryAccount] }, root);
  assert.equal(first.result.detailSync.status, 'verified');
  assert.equal(first.completion.complete, false);
  assert.deepEqual(first.completion.missingAccounts.map(({ id }) => id), [invalidAccount]);
  let feishu = await getFeishu();
  feishu.rows.existing.rec1.支付GMV = 999;
  feishu.ignoreGmv = true;
  await setFeishu(feishu);
  const second = await reports.run({ base, start, end, ids: [invalidAccount] }, root);
  assert.equal(second.completion.complete, true);
  assert.deepEqual(second.completion.originals.map(({ id, batchId }) => [id, batchId]),
    [[account, first.id], [failedAccount, first.id], [invalidAccount, second.id]]);
  assert.equal(second.completion.detailSync.status, 'recoverable');
  assert.match(second.result.error, /回读.*支付GMV/);
  feishu = await getFeishu();
  assert.ok(Object.values(feishu.rows.existing).some(row => row.商家ID === '333' && row.支付GMV === 30));
  await setFeishu({ ...feishu, ignoreGmv: false });

  const recovered = await reports.resume({ id: second.id });
  assert.deepEqual(recovered.completion.detailSync, { status: 'verified', table: 'existing', verifiedRows: 3 });
  feishu = await getFeishu();
  assert.equal(feishu.rows.existing.rec1.支付GMV, 10);
  assert.equal(feishu.rows.existing.rec1.人工, '保留');
  assert.equal(feishu.rows.existing.historical.支付GMV, 199);
  assert.ok(Object.values(feishu.rows.existing).some(row => row.商家ID === '444' && row.支付GMV === 40));
  assert.equal(feishu.rows.summary.rec1.支付GMV, 99);
  assert.deepEqual(feishu.requests.filter(({ table }) => table === 'summary'), []);
  const update = feishu.requests.findLastIndex(({ command }) => command === 'record-batch-update');
  assert.ok(update >= 0 && feishu.requests.slice(update + 1).some(
    ({ command, table }) => command === 'record-list' && table === 'existing'));
});

test('恢复旧批仍选择同日较新原件，原件损坏时回退较早合格原件', async t => {
  const { reports, root, getFeishu, originals, makeOriginal } = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-11T03:00:00.010Z') });
  const headers = ['商家ID', '商家名称', ...rawMetrics];
  originals.set(account, makeOriginal('older.xlsx', headers, [[merchant, '测试门店', 1, 10]]));
  await reports.configureRoster({ base, ids: [account] });
  const older = await reports.run({ base, start, end, ids: [account] }, root);
  t.mock.timers.tick(10);
  const newerFile = makeOriginal('newer.xlsx', headers, [[merchant, '测试门店', 1, 20]]);
  originals.set(account, newerFile);
  const newer = await reports.run({ base, start, end, ids: [account] }, root);
  const recovered = await reports.resume({ id: older.id });
  assert.deepEqual(recovered.completion.originals.map(({ batchId, collectedAt }) => [batchId, collectedAt]),
    [[newer.id, '2026-12-11T03:00:00.020Z']]);
  assert.equal((await getFeishu()).rows.existing.rec1.支付GMV, 20);
  assert.equal(recovered.completion.detailSync.status, 'verified');

  await writeFile(newerFile.file, 'changed');
  const invalidated = await reports.latest(newer.id);
  assert.equal(invalidated.completion.originals[0].batchId, older.id);
  assert.equal(invalidated.completion.detailSync.status, 'not-synced');
  const fallback = await reports.resume({ id: newer.id });
  assert.equal(fallback.completion.originals[0].batchId, older.id);
  assert.equal(fallback.completion.detailSync.status, 'verified');
  const feishu = await getFeishu();
  assert.equal(feishu.rows.existing.rec1.支付GMV, 10);
  assert.deepEqual(feishu.requests.filter(({ table }) => table === 'summary'), []);
});

test('仅接纳同 Base 同区间原件，名单修订只接纳当时显式复核通过的旧原件', async t => {
  const { reports, root, getFeishu, originals, makeOriginal } = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-11T03:00:00Z') });
  const headers = ['商家ID', '商家名称', ...rawMetrics];
  originals.set(account, makeOriginal('kept.xlsx', headers, [[merchant, '测试门店', 1, 10]]));
  const restorable = makeOriginal('restorable.xlsx', headers, [['222', '第二家', 2, 20]]);
  const originalBytes = await readFile(restorable.file);
  originals.set(failedAccount, restorable);
  originals.set(invalidAccount, makeOriginal('zero-elsewhere.xlsx', headers, []));
  const ids = [account, failedAccount, invalidAccount];
  await reports.configureRoster({ base, ids });
  const first = await reports.run({ base, start, end, ids: [account, failedAccount] }, root);
  await reports.configureRoster({ base: otherBase, ids: [invalidAccount] });
  for (const scope of [{ base: otherBase, start, end }, { base, start: '2026-11-27', end: '2026-12-03' }]) {
    const elsewhere = await reports.run({ ...scope, ids: [invalidAccount] }, root);
    const confirmed = await reports.confirmZero({ id: elsewhere.id, account: invalidAccount,
      version: elsewhere.roster.version, originalToken: elsewhere.roster.accounts.find(item => item.id === invalidAccount).originalToken });
    assert.ok(confirmed.completion.originals.some(item => item.id === invalidAccount));
  }
  assert.deepEqual((await reports.latest(first.id)).completion.missingAccounts.map(({ id }) => id), [invalidAccount]);

  await writeFile(restorable.file, 'changed before revision');
  await reports.reviseRoster({ base, start, end, ids: [account, failedAccount], version: first.roster.version, confirmed: true });
  await writeFile(restorable.file, originalBytes);
  const revised = await reports.latest(first.id);
  assert.deepEqual(revised.completion.originals.map(({ id }) => id), [account]);
  assert.deepEqual(revised.completion.missingAccounts.map(({ id }) => id), [failedAccount]);
  const replacement = await reports.run({ base, start, end, ids: [failedAccount] }, root);
  assert.deepEqual(replacement.completion.originals.map(({ batchId }) => batchId), [first.id, replacement.id]);
  assert.equal(replacement.completion.detailSync.status, 'verified');
  assert.deepEqual((await getFeishu()).requests.filter(({ table }) => table === 'summary'), []);
});

test('跨批应报来源相同则去重，冲突选源后同步并回读应报明细', async t => {
  const { reports, root, getFeishu, originals, makeOriginal } = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-11T03:00:00Z') });
  const headers = ['商家ID', '商家名称', ...rawMetrics];
  originals.set(account, makeOriginal('conflict-first.xlsx', headers,
    [[merchant, '测试门店', 1, 10], ['333', '相同门店', 3, 40]]));
  originals.set(failedAccount, makeOriginal('conflict-second.xlsx', headers,
    [[merchant, '测试门店', 1, 20], ['222', '第二家', 2, 30], ['333', '相同门店', 3, 40]]));
  const ids = [account, failedAccount];
  await reports.configureRoster({ base, ids });
  const first = await reports.run({ base, start, end, ids: [account] }, root);
  t.mock.timers.tick(10);
  const supplement = await reports.run({ base, start, end, ids: [failedAccount] }, root);
  assert.equal(supplement.completion.detailSync.status, 'blocked-conflicts');
  assert.equal(supplement.result.detailSync.verifiedRows, 2);
  assert.deepEqual(supplement.result.conflicts.map(({ merchant, sources }) => ({ merchant, sources })), [{
    merchant, sources: { [account]: { 支付GMV: 10 }, [failedAccount]: { 支付GMV: 20 } },
  }]);
  let feishu = await getFeishu();
  assert.equal(feishu.rows.existing.rec1.支付GMV, 10);
  assert.ok(Object.values(feishu.rows.existing).some(row => row.商家ID === '222' && row.支付GMV === 30));

  const chosen = await reports.resume({ id: supplement.id, choices: { [merchant]: failedAccount } });
  assert.deepEqual(chosen.result.conflicts, []);
  assert.deepEqual(chosen.completion.choices, { [merchant]: failedAccount });
  assert.deepEqual(chosen.completion.detailSync, { status: 'verified', table: 'existing', verifiedRows: 3 });
  assert.deepEqual((await reports.latest(first.id)).completion.choices, { [merchant]: failedAccount });
  feishu = await getFeishu();
  assert.equal(feishu.rows.existing.rec1.支付GMV, 20);
  assert.equal(Object.values(feishu.rows.existing).filter(row => row.商家ID === '333').length, 1);
  const update = feishu.requests.findLastIndex(({ command }) => command === 'record-batch-update');
  assert.ok(update >= 0 && feishu.requests.slice(update + 1).some(
    ({ command, table }) => command === 'record-list' && table === 'existing'));
  assert.deepEqual(feishu.requests.filter(({ table }) => table === 'summary'), []);
});

test('恢复时拒绝过期选源，保留无关商家的确认，并重新核验新加入商家的来源', async t => {
  const { reports, root, getFeishu, originals, makeOriginal } = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-11T03:00:00Z') });
  const headers = ['商家ID', '商家名称', ...rawMetrics];
  const other = '222';
  const third = '333';
  originals.set(account, makeOriginal('scope-a.xlsx', headers,
    [[merchant, '测试门店', 1, 10], [other, '第二家', 2, 15], [third, '第三家', 3, 30]]));
  originals.set(failedAccount, makeOriginal('scope-b.xlsx', headers, [[merchant, '测试门店', 1, 20]]));
  originals.set(invalidAccount, makeOriginal('scope-c.xlsx', headers, [[other, '第二家', 2, 25]]));
  const ids = [account, failedAccount, invalidAccount];
  await reports.configureRoster({ base, ids });
  const batch = await reports.run({ base, start, end, ids }, root);
  const selection = { [merchant]: failedAccount, [other]: invalidAccount };
  const confirmed = await reports.resume({ id: batch.id, choices: selection });
  assert.deepEqual(confirmed.completion.choices, selection);
  const stale = batch.result.conflicts.find(row => row.merchant === merchant).evidence;

  t.mock.timers.tick(10);
  originals.set(failedAccount, makeOriginal('scope-b-replacement.xlsx', headers,
    [[merchant, '测试门店', 1, 21], [third, '第三家', 3, 31]]));
  const replacement = await reports.run({ base, start, end, ids: [failedAccount] }, root);
  assert.deepEqual(replacement.completion.choices, { [other]: invalidAccount });
  const thirdConflict = replacement.result.conflicts.find(row => row.merchant === third);
  const recovered = await reports.resume({ id: batch.id,
    choices: { [merchant]: account, [third]: failedAccount },
    choiceEvidence: { [merchant]: stale, [third]: thirdConflict.evidence },
  });
  assert.match(recovered.result.choiceError, new RegExp(merchant));
  assert.deepEqual(recovered.result.conflicts.map(row => row.merchant), [merchant]);
  assert.deepEqual(recovered.completion.choices, { [other]: invalidAccount, [third]: failedAccount });
  assert.equal(recovered.completion.detailSync.status, 'blocked-conflicts');
  let feishu = await getFeishu();
  assert.equal(feishu.rows.existing.rec1.支付GMV, 20);
  assert.ok(Object.values(feishu.rows.existing).some(row => row.商家ID === third && row.支付GMV === 31));

  t.mock.timers.tick(10);
  originals.set(failedAccount, makeOriginal('scope-b-joins.xlsx', headers,
    [[merchant, '测试门店', 1, 21], [other, '第二家', 2, 25], [third, '第三家', 3, 31]]));
  const joined = await reports.run({ base, start, end, ids: [failedAccount] }, root);
  assert.deepEqual(joined.completion.choices, {});
  const otherConflict = joined.result.conflicts.find(row => row.merchant === other);
  assert.deepEqual(Object.keys(otherConflict.sources), [account, failedAccount, invalidAccount]);
  assert.deepEqual(Object.values(otherConflict.sources).map(fields => fields.支付GMV), [15, 25, 25]);
  const reselected = await reports.resume({ id: joined.id, choices: { ...selection, [third]: failedAccount } });
  assert.equal(reselected.completion.detailSync.status, 'verified');
  feishu = await getFeishu();
  assert.equal(feishu.rows.existing.rec1.支付GMV, 21);
  assert.deepEqual(feishu.requests.filter(({ table }) => table === 'summary'), []);
});

test('应报选源只在同 Base、统计周及名单版本生效，本批明细选源可独立恢复', async t => {
  const { reports, root, getFeishu, originals, makeOriginal } = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-11T03:00:00Z') });
  const headers = ['商家ID', '商家名称', ...rawMetrics];
  const local = '444';
  const ids = [account, failedAccount];
  originals.set(account, makeOriginal('required-a.xlsx', headers, [[merchant, '测试门店', 1, 10]]));
  originals.set(failedAccount, makeOriginal('required-b.xlsx', headers, [[merchant, '测试门店', 1, 20]]));
  originals.set(invalidAccount, makeOriginal('detail-a.xlsx', headers, [[local, '临时门店', 1, 40]]));
  const chosenDetail = makeOriginal('detail-b.xlsx', headers, [[local, '临时门店', 1, 50]]);
  originals.set(temporaryAccount, chosenDetail);
  originals.set(otherTemporaryAccount, makeOriginal('detail-c.xlsx', headers,
    [[local, '临时门店', 1, 60], ['555', '无争议门店', 1, 70]]));
  await reports.configureRoster({ base, ids });
  const batch = await reports.run({ base, start, end, ids: [...ids, invalidAccount, temporaryAccount, otherTemporaryAccount] }, root);
  const both = await reports.resume({ id: batch.id, choices: { [merchant]: failedAccount, [local]: temporaryAccount } });
  assert.deepEqual(both.completion.choices, { [merchant]: failedAccount });
  assert.deepEqual(both.result.conflicts, []);
  assert.equal(both.completion.detailSync.verifiedRows, 1);
  const before = batch.result.conflicts.find(row => row.merchant === merchant);

  await reports.reviseRoster({ base, start, end, ids: [...ids, unavailableAccount], version: batch.roster.version, confirmed: true });
  const current = await reports.latest(batch.id);
  assert.deepEqual(current.completion.choices, {});
  assert.deepEqual(current.result.conflicts.map(({ merchant }) => merchant), [merchant]);
  assert.notEqual(current.result.conflicts[0].evidence, before.evidence);
  const restored = await reports.resume({ id: batch.id });
  assert.deepEqual(restored.result.conflicts.map(({ merchant }) => merchant), [merchant]);
  assert.equal(restored.result.detailSync.verifiedRows, 2);
  let feishu = await getFeishu();
  assert.ok(Object.values(feishu.rows.existing).some(row => row.商家ID === local && row.支付GMV === 50));

  await writeFile(chosenDetail.file, 'local original changed');
  const localChanged = await reports.resume({ id: batch.id });
  assert.deepEqual(localChanged.result.conflicts.map(({ merchant }) => merchant), [merchant, local]);
  assert.equal(localChanged.result.detailSync.verifiedRows, 1);
  assert.equal(localChanged.result.error, undefined);

  await reports.configureRoster({ base: otherBase, ids });
  for (const scope of [{ base: otherBase, start, end }, { base, start: '2026-11-27', end: '2026-12-03' }]) {
    const elsewhere = await reports.run({ ...scope, ids }, root);
    assert.deepEqual(elsewhere.completion.choices, {});
    assert.equal(elsewhere.result.conflicts[0].merchant, merchant);
    assert.notEqual(elsewhere.result.conflicts[0].evidence, before.evidence);
  }
  feishu = await getFeishu();
  assert.deepEqual(feishu.requests.filter(({ table }) => table === 'summary'), []);
});
