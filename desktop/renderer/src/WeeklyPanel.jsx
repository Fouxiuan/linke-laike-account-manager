import { useEffect, useState } from 'react';
import { Alert, Button, Checkbox, Input, Modal, Popconfirm, Select, Space } from 'antd';
import WeeklySummaryPreview from './WeeklySummaryPreview.jsx';

const api = window.accounts;
const rosterStatus = {
  reported: '已核验原件',
  omitted: '缺报 · 本批漏选',
  'login-unavailable': '缺报 · 登录不可用',
  'raw-invalid': '缺报 · 原件未通过核验',
  'zero-unconfirmed': '缺报 · 页面和原件均为零家，待人工确认',
};
const weekDetailStatus = {
  verified: '应报明细已回读核验',
  recoverable: '应报明细待恢复',
  'blocked-conflicts': '应报明细有跨账号冲突待处理',
  'not-synced': '应报明细尚未完成回读核验',
};

export default function WeeklyPanel({ open, onClose, accounts, refresh, onTakeOver }) {
  const [ids, setIds] = useState([]);
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [base, setBase] = useState('');
  const [root, setRoot] = useState('');
  const [job, setJob] = useState(null);
  const [history, setHistory] = useState([]);
  const [publications, setPublications] = useState([]);
  const [choices, setChoices] = useState({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [roster, setRoster] = useState(null);
  const [rosterIds, setRosterIds] = useState([]);
  const [weekIds, setWeekIds] = useState([]);
  const [rosterBusy, setRosterBusy] = useState(false);
  const selectedChoices = (job?.result?.conflicts || []).filter(row => row.evidence && choices[row.merchant]?.evidence === row.evidence);
  useEffect(() => {
    if (open) api.lastReport().then(last => {
      setJob(last);
      setRoster(null);
      if (last) { setRoot(last.root); if (last.base) setBase(last.base); }
    }).catch(error => setError(error.message));
    if (open) api.reportHistory().then(setHistory).catch(error => setError(error.message));
    if (open) api.reportPublications().then(setPublications).catch(error => setError(error.message));
  }, [open]);
  async function loadRoster() {
    const next = await api.reportRoster({ base, ...(start && end ? { start, end } : {}) });
    setRoster(next);
    setRosterIds(next.configured?.accounts.map(member => member.id) || []);
    setWeekIds(next.snapshot?.accounts.map(member => member.id) || []);
  }
  async function updateRoster(action) {
    setRosterBusy(true); setError('');
    try { await action(); }
    catch (error) { setError(error.message); }
    finally { setRosterBusy(false); }
  }
  async function publish(action) {
    setRosterBusy(true); setError('');
    try {
      await action();
      if (job) setJob(await api.reportBatch({ id: job.id }));
    } catch (error) { setError(error.message); }
    finally {
      await api.reportPublications().then(setPublications).catch(error => setError(error.message));
      setRosterBusy(false);
    }
  }
  async function run(resume, confirmedMissing = false, excelOnly = false) {
    setBusy(true); setError('');
    try {
      const result = resume ? await api.resumeReport({ id: job.id, confirmedMissing,
        choices: Object.fromEntries(selectedChoices.map(({ merchant }) => [merchant, choices[merchant].account])),
        choiceEvidence: Object.fromEntries(selectedChoices.map(({ merchant, evidence }) => [merchant, evidence])),
      }) : await api.report({ ids, start, end, base, excelOnly });
      setJob(result); setChoices({});
      if (result.takenOver) onTakeOver(result.takenOver);
      setHistory(await api.reportHistory());
      if (roster) await loadRoster();
      await refresh();
    } catch (error) {
      setError(error.message);
      setJob(await api.lastReport());
    } finally {
      await api.reportPublications().then(setPublications).catch(error => setError(error.message));
      setBusy(false);
    }
  }
  const label = id => job?.accounts.find(account => account.id === id)?.displayName ||
    job?.roster?.accounts.find(account => account.id === id)?.displayName ||
    accounts.find(account => account.id === id)?.displayName || id;
  const completion = job?.completion;
  const publication = publications.find(item => item.scope.base === job?.base);
  const canSupplement = completion?.missingAccounts.filter(member => accounts.some(card =>
    card.id === member.id && card.platform === 'linke' && card.status === 'ready'));
  const rosterOptions = members => [...new Map([
    ...(members || []), ...accounts.filter(card => card.platform === 'linke'),
  ].map(({ id, displayName }) => [id, { value: id, label: displayName }])).values()];
  if (busy) return <div role="status" className="weekly-running">
    {error || '正在处理商家周报'}
    <Button onClick={async () => {
      try { if (!await api.takeOver()) setError('正在同步飞书，请等待本批回执'); }
      catch (error) { setError(error.message); }
    }}>停止导出并接管页面</Button>
  </div>;
  return <Modal title="林客商家周报" open={open} onCancel={onClose} closable={!busy} maskClosable={!busy} keyboard={!busy} footer={null} width={760}>
    <Space orientation="vertical" size="middle" style={{ width: '100%' }}>
      <Checkbox.Group disabled={busy} options={accounts.filter(card => card.platform === 'linke' && card.status === 'ready')
        .map(card => ({ value: card.id, label: card.displayName }))} value={ids} onChange={setIds} />
      <Space><label>起始日 <input type="date" value={start} disabled={rosterBusy}
        onChange={event => { setStart(event.target.value); setRoster(null); }} /></label>
        <label>结束日 <input type="date" min={start} value={end} disabled={rosterBusy}
          onChange={event => { setEnd(event.target.value); setRoster(null); }} /></label></Space>
      <Input aria-label="飞书周数据 Base 链接" placeholder="飞书周数据 Base 链接" value={base} disabled={rosterBusy}
        onChange={event => { setBase(event.target.value); setRoster(null); }} />
      <Button disabled={!base} loading={rosterBusy} onClick={() => updateRoster(loadRoster)}>查看及配置 Base 应报名单</Button>
      {roster && <section>
        <Space wrap>
          <Select aria-label="Base 应报账号" mode="multiple" style={{ minWidth: 240 }} disabled={rosterBusy}
            options={rosterOptions(roster.configured?.accounts)} value={rosterIds} onChange={setRosterIds} />
          <Button disabled={rosterBusy} onClick={() => updateRoster(async () => {
            await api.configureReportRoster({ base: roster.base, ids: rosterIds });
            await loadRoster();
          })}>保存 Base 应报名单</Button>
        </Space>
        {roster.configured?.effectiveStart && <p>这版配置自 {roster.configured.effectiveStart} 开始的统计周生效。</p>}
        <p>{roster.start} 至 {roster.end} · {roster.snapshot ?
          `已冻结 ${roster.snapshot.accounts.map(member => member.displayName).join('、') || '空名单'}` : '尚无冻结名单'}</p>
        {roster.snapshot && roster.start === roster.window.start && roster.end === roster.window.end &&
          <Space wrap>
            <Select aria-label="本周应报账号" mode="multiple" style={{ minWidth: 240 }} disabled={rosterBusy}
              options={rosterOptions(roster.snapshot.accounts)} value={weekIds} onChange={setWeekIds} />
            <Popconfirm title="确认调整本周应报名单并重新核验原件？" onConfirm={() => updateRoster(async () => {
              await api.reviseReportRoster({ base: roster.base, start: roster.start, end: roster.end,
                ids: weekIds, version: roster.snapshot.version, confirmed: true });
              await loadRoster();
              if (job) setJob(await api.reportBatch({ id: job.id }));
            })}>
              <Button disabled={rosterBusy}>调整本周应报名单</Button>
            </Popconfirm>
          </Space>}
      </section>}
      <Space><Button disabled={busy} onClick={async () => { try { setRoot(await api.directory() || ''); } catch (error) { setError(error.message); } }}>选择数据目录</Button>{root}</Space>
      <Space wrap>
        <Button type="primary" loading={busy} disabled={rosterBusy || !ids.length || !root || !start || !end || end < start}
          onClick={() => run(false, false, true)}>仅导出合并 Excel</Button>
        <Button loading={busy} disabled={rosterBusy || !ids.length || !root || !base || !start || !end || end < start}
          onClick={() => run(false)}>导出全部商家并同步飞书</Button>
      </Space>
      {error && <Alert type="error" message={error} />}
      {publications.map(({ publicationId, scope, status, missing }) => <Alert key={publicationId}
        type={status === '已发布' ? 'success' : 'warning'}
        message={`最新汇总（本机记录） · ${scope.start} 至 ${scope.end} · ${status}`}
        description={<>
          Base {scope.base}{status !== '已发布' && ' · 整期暂不可用，恢复将沿用原确认结果'}
          {missing && <details><summary>{missing.message}</summary>
            <ul>{missing.labels.map((label, index) => <li key={index}>{label}</li>)}</ul>
          </details>}
        </>}
        action={status !== '已发布' && <Space orientation="vertical">
          <Button disabled={rosterBusy} onClick={() =>
            publish(() => api.resumeReportSummary({ base: scope.base, publicationId }))}>恢复原发布</Button>
          {missing && <Popconfirm title="已在飞书核实上次请求已结束、缺失项未写入？"
            description="将再次读取飞书，仅补传仍缺失的项目。若上次写入仍在处理，可能造成重复。"
            onConfirm={() => publish(() => api.resumeReportSummary({ base: scope.base, publicationId, confirmedMissing: missing.token }))}>
            <Button disabled={rosterBusy}>已核对，补传缺项</Button>
          </Popconfirm>}
        </Space>} />)}
      {history.length > 1 && <Select aria-label="历史运行批次" value={job?.id} disabled={rosterBusy} onChange={async id => {
        try { setJob(await api.reportBatch({ id })); setChoices({}); } catch (error) { setError(error.message); }
      }} options={history.map(item => ({ value: item.id, label: `${item.start} 至 ${item.end} · ${item.id.slice(0, 8)}` }))} />}
      {job?.excelOnly ? <section><h3>{job.start} 至 {job.end} Excel 导出结果</h3>
        {job.accounts.map(account => {
          const entry = job.files.find(file => file.id === account.id);
          return <p key={account.id}>{account.displayName} {entry?.combined ?
            `${entry.combined.rows} 行，匹配合作 ${entry.combined.matched} 家。 ${entry.combined.file}` :
            entry?.error || '尚无合并原件'}</p>;
        })}
      </section> : job && <section><h3>{job.start} 至 {job.end} 运行结果</h3>
        <p>当前发布窗口（北京时间）{job.publicationWindow.start} 至 {job.publicationWindow.end}
          {' · '}{job.publicationWindow.eligible ? '本批符合发布期次' : '本批仅同步明细'}</p>
        {job.summary?.action === 'blocked' && <Alert type="warning" message={job.summary.message} />}
        {job.summary?.action === 'same' && <Alert type="warning" message="同周汇总有变化，请预览全部差异并确认重发" />}
        {job.summary?.action === 'unchanged' && <Alert type="success" message="本期汇总内容一致，已跳过写入" />}
        {open && (!publication || publication.status === '已发布') &&
          job.publicationWindow.eligible && completion?.complete && completion.detailSync.status === 'verified' &&
          <WeeklySummaryPreview key={JSON.stringify([job.id, publication?.publicationId, completion.rosterVersion,
            completion.originals.map(original => original.originalToken), completion.choices])}
            id={job.id} disabled={rosterBusy} onPublish={payload => publish(() => api.publishReportSummary(payload))} />}
        {completion && <fieldset><legend>本期跨批应报核验</legend>
          <p>已收齐 {completion.originals.length} / {job.roster.accounts.length} 个应报账号
            {completion.complete && ` · ${weekDetailStatus[completion.detailSync.status]}`}</p>
          {!!completion.missingAccounts.length && <p>缺报账号 {completion.missingAccounts.map(member => member.displayName).join('、')}</p>}
          {!!canSupplement.length && <Button disabled={rosterBusy} onClick={() => {
            setIds(canSupplement.map(member => member.id));
            setBase(job.base);
            setStart(job.start);
            setEnd(job.end);
            setRoster(null);
          }}>选中可补采的缺报账号</Button>}
        </fieldset>}
        {job.roster && <fieldset><legend>本批应报核验</legend>
          {!job.roster.accounts.length && <p>该统计周冻结的应报名单为空。</p>}
          {job.roster.accounts.map(member => <p key={member.id}>
            {member.displayName} · {rosterStatus[member.status]} {member.reason}
            {member.status === 'zero-unconfirmed' &&
              <Popconfirm title={`确认 ${member.displayName} 的这份原件与页面均为零家？`}
                onConfirm={() => updateRoster(async () => setJob(await api.confirmReportZero({
                  id: job.id, account: member.id, version: job.roster.version, originalToken: member.originalToken,
                })))}>
                <Button disabled={rosterBusy}>确认零家原件</Button>
              </Popconfirm>}
          </p>)}
        </fieldset>}
        {job.accounts.map(account => {
          const file = job.files.find(item => item.id === account.id);
          const temporary = job.roster && !job.roster.accounts.some(member => member.id === account.id);
          return <p key={account.id}>{account.displayName}{temporary && ' · 临时账号，仅参与明细'}
            {' · '}{file?.count != null ? `${file.count} 家` : '尚无已核验原件'}
            {' '}{file?.error || job.result?.invalidFiles?.[account.id]} {file?.file}</p>;
        })}
        {job.result && <p>合并 {job.result.unique} 家，待处理冲突 {job.result.conflicts.length} 家，飞书新增 {job.result.added} 行，更新 {job.result.updated} 行。</p>}
        {job.result?.detailSync?.rosterRows != null && <p>周表名册 {job.result.detailSync.rosterRows} 行，已核验匹配 {job.result.detailSync.verifiedRows} 行，本次未匹配 {job.result.detailSync.unmatchedRows} 行，未写入的合并商家 {job.result.detailSync.skippedSources} 家。</p>}
        <p>明细同步 · {job.result?.detailSync?.status === 'verified' ? '已回读核验' :
          job.result?.detailSync?.status === 'recoverable' ? '待恢复' : '尚未回读核验'}</p>
        {job.result?.error && <Alert type="error" message={job.result.error} />}
        {job.result?.choiceError && <Alert type="warning" message={job.result.choiceError} />}
        {job.result?.conflicts.map(row => <fieldset key={row.evidence}>
          <legend>商家 {row.merchant} · {row.scope === 'required' ? '应报来源冲突' : '本批明细冲突'}</legend>
          {Object.entries(row.sources).map(([id, fields]) => <p key={id}>{label(id)} · {Object.entries(fields).map(([field, value]) => `${field} ${value ?? '空'}`).join('，')}</p>)}
          <Select aria-label={`选择商家 ${row.merchant} 的来源`} placeholder="选择采用的账号" style={{ minWidth: 180 }} disabled={rosterBusy}
            options={Object.keys(row.sources).map(id => ({ value: id, label: label(id) }))}
            value={choices[row.merchant]?.evidence === row.evidence ? choices[row.merchant]?.account : undefined}
            onChange={account => setChoices(previous => ({ ...previous, [row.merchant]: { account, evidence: row.evidence } }))} />
        </fieldset>)}
        <Button disabled={rosterBusy || (!job.files.some(file => file.hash) && !completion?.originals.length)}
          onClick={() => run(true)}>{selectedChoices.length ? '确认选源并同步明细' :
            job.publicationWindow.eligible && completion?.complete && completion.detailSync.status !== 'recoverable' ?
              '重新同步明细并核验发布资格' : '恢复明细同步'}</Button>
        {job.result?.error?.startsWith('上次新增回执不确定') &&
          <Popconfirm title="已在飞书确认上一批写入结束？应用将重新读取目标表，补传仍缺少的商家。" onConfirm={() => run(true, true)}>
            <Button disabled={rosterBusy}>已核对飞书，补传缺行</Button>
          </Popconfirm>}
      </section>}
    </Space>
  </Modal>;
}
