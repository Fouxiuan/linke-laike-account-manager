import { useEffect, useState } from 'react';
import { Alert, Button, Checkbox, Input, Modal, Popconfirm, Select, Space } from 'antd';

const api = window.accounts;
export default function WeeklyPanel({ open, onClose, accounts, refresh, onTakeOver }) {
  const [ids, setIds] = useState([]);
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [base, setBase] = useState('');
  const [root, setRoot] = useState('');
  const [job, setJob] = useState(null);
  const [history, setHistory] = useState([]);
  const [choices, setChoices] = useState({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) api.lastReport().then(last => {
      setJob(last);
      if (last) { setRoot(last.root); setBase(last.base); }
    }).catch(error => setError(error.message));
    if (open) api.reportHistory().then(setHistory).catch(error => setError(error.message));
  }, [open]);
  async function run(resume, confirmedMissing = false) {
    setBusy(true); setError('');
    try {
      const result = resume ? await api.resumeReport({ id: job.id, choices, confirmedMissing }) : await api.report({ ids, start, end, base });
      setJob(result); setChoices({});
      if (result.takenOver) onTakeOver(result.takenOver);
      setHistory(await api.reportHistory());
      await refresh();
    } catch (error) {
      setError(error.message);
      setJob(await api.lastReport());
    } finally { setBusy(false); }
  }
  const label = id => job?.accounts.find(account => account.id === id)?.displayName || id;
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
      <Space><label>起始日 <input type="date" value={start} onChange={event => setStart(event.target.value)} /></label>
        <label>结束日 <input type="date" min={start} value={end} onChange={event => setEnd(event.target.value)} /></label></Space>
      <Input aria-label="飞书周数据 Base 链接" placeholder="飞书周数据 Base 链接" value={base} onChange={event => setBase(event.target.value)} />
      <Space><Button disabled={busy} onClick={async () => { try { setRoot(await api.directory() || ''); } catch (error) { setError(error.message); } }}>选择数据目录</Button>{root}</Space>
      <Button type="primary" loading={busy} disabled={!ids.length || !root || !base || !start || !end || end < start}
        onClick={() => run(false)}>导出全部商家并同步飞书</Button>
      {error && <Alert type="error" message={error} />}
      {history.length > 1 && <Select aria-label="历史运行批次" value={job?.id} disabled={busy} onChange={async id => {
        try { setJob(await api.reportBatch({ id })); setChoices({}); } catch (error) { setError(error.message); }
      }} options={history.map(item => ({ value: item.id, label: `${item.start} 至 ${item.end} · ${item.id.slice(0, 8)}` }))} />}
      {job && <section><h3>{job.start} 至 {job.end} 运行结果</h3>
        <p>当前发布窗口（北京时间）{job.publicationWindow.start} 至 {job.publicationWindow.end}
          {' · '}{job.publicationWindow.eligible ? '本批符合发布期次' : '本批仅同步明细'}</p>
        {job.accounts.map(account => {
          const file = job.files.find(item => item.id === account.id);
          return <p key={account.id}>{account.displayName} · {file?.count != null ? `${file.count} 家` : '尚无已核验原件'} {file?.error} {file?.file}</p>;
        })}
        {job.result && <p>合并 {job.result.unique} 家，待处理冲突 {job.result.conflicts.length} 家，飞书新增 {job.result.added} 行，更新 {job.result.updated} 行。</p>}
        <p>明细同步 · {job.result?.detailSync?.status === 'verified' ? '已回读核验' :
          job.result?.detailSync?.status === 'recoverable' ? '待恢复' : '尚未回读核验'}</p>
        {job.result?.error && <Alert type="error" message={job.result.error} />}
        {job.result?.conflicts.map(row => <fieldset key={row.merchant}><legend>商家 {row.merchant}</legend>
          {Object.entries(row.sources).map(([id, fields]) => <p key={id}>{label(id)} · {Object.entries(fields).map(([field, value]) => `${field} ${value ?? '空'}`).join('，')}</p>)}
          <Select aria-label={`选择商家 ${row.merchant} 的来源`} placeholder="选择采用的账号" style={{ minWidth: 180 }}
            options={Object.keys(row.sources).map(id => ({ value: id, label: label(id) }))} value={choices[row.merchant]}
            onChange={id => setChoices(previous => ({ ...previous, [row.merchant]: id }))} /></fieldset>)}
        <Button disabled={busy || !job.files.some(file => file.hash)} onClick={() => run(true)}>从本批原件恢复同步</Button>
        {job.result?.error?.startsWith('上次新增回执不确定') &&
          <Popconfirm title="已在飞书确认上一批写入结束？应用将重新读取目标表，补传仍缺少的商家。" onConfirm={() => run(true, true)}>
            <Button disabled={busy}>已核对飞书，补传缺行</Button>
          </Popconfirm>}
      </section>}
    </Space>
  </Modal>;
}
