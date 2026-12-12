import { useState } from 'react';
import { Alert, Button, Popconfirm } from 'antd';

const storeLabel = ({ name, storeId }) => storeId ? `${name}（${storeId}）` : name;
const valueLabel = value => value == null || value === '' ? '空' : String(value);

export default function WeeklySummaryPreview({ id, disabled, onPublish }) {
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  async function load() {
    setPreview(null);
    setError('');
    setLoading(true);
    try { setPreview(await window.accounts.previewReportSummary({ id })); }
    catch (failure) { setError(failure.message); }
    finally { setLoading(false); }
  }

  return <fieldset>
    <legend>最新汇总</legend>
    <Button onClick={load} loading={loading} disabled={disabled}>预览汇总变更</Button>
    {error && <Alert type="error" message={error} />}
    {preview && <>
      <p>{preview.scope.start} 至 {preview.scope.end} · Base {preview.scope.base}</p>
      <p>主表 {preview.counts.managed} 家 · 匹配 {preview.counts.matched} 家</p>
      {preview.blockers.length > 0 ? <>
        <Alert type="error" message="汇总发布条件未通过" />
        <ul>{preview.blockers.map(({ message, merchants, records }, index) => <li key={index}>
          {message}
          {merchants?.length > 0 && ` · 商家 ID ${merchants.join('、')}`}
          {records?.length > 0 && ` · 记录 ${records.join('、')}`}
        </li>)}</ul>
      </> : <>
        <SummaryChanges counts={preview.counts} changes={preview.changes} />
        <Popconfirm title={`确认首次覆盖 ${preview.scope.start} 至 ${preview.scope.end} 的汇总？`}
          description={`影响 ${preview.counts.affected} 家，清空 ${preview.counts.clearedMetrics} 项指标。`}
          onConfirm={() => {
            setPreview(null);
            return onPublish({ id, confirmation: preview.confirmation });
          }}>
          <Button type="primary" disabled={disabled || !preview.confirmation}>确认覆盖并发布</Button>
        </Popconfirm>
      </>}
    </>}
  </fieldset>;
}

function SummaryChanges({ counts, changes }) {
  const cleared = new Map();
  for (const row of changes) {
    for (const field of row.clearedMetrics) cleared.set(field, (cleared.get(field) || 0) + 1);
  }
  return <>
    <p>影响 {counts.affected} 家 · 拟新增 {counts.added} 家 · 本周无记录 {counts.noRecord} 家 · 不在范围 {counts.outOfScope} 家</p>
    <p>拟清空指标 {counts.clearedMetrics} 项
      {cleared.size > 0 && `（${Array.from(cleared, ([field, count]) => `${field} ${count} 项`).join('、')}）`}</p>
    {changes.length > 0 && <>
      <details><summary>查看受影响门店</summary>
        <ul>{changes.map(row => <li key={row.recordId ?? storeLabel(row)}>
          {storeLabel(row)} · {row.status}
          {row.clearedMetrics.length > 0 && ` · 清空 ${row.clearedMetrics.join('、')}`}
        </li>)}</ul>
      </details>
      <details open><summary>变更样例（最多 5 家）</summary>
        <ul>{changes.slice(0, 5).map(row => <li key={row.recordId ?? storeLabel(row)}>
          {storeLabel(row)}{row.recordId == null && ' · 拟新增'} · {row.status}
          <ul>{Object.entries(row.fields).map(([field, { before, after }]) => <li key={field}>
            {field}：{valueLabel(before)} → {valueLabel(after)}
          </li>)}</ul>
        </li>)}</ul>
      </details>
    </>}
  </>;
}
