import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert, App as AntApp, Button, Card, Empty, Form, Input, Modal, Popconfirm,
  Segmented, Space, Spin, Tag, Tooltip, Typography,
} from 'antd';
import {
  ArrowLeftRight, KeyRound, LogIn, Pencil, Plus, RefreshCw, XCircle,
} from 'lucide-react';
import WeeklyPanel from './WeeklyPanel.jsx';

const { Text, Title } = Typography;
const api = window.accounts;

const platforms = {
  linke: { label: '林客账号', loginName: '林客', aliasRequired: true },
  laike: { label: '来客账号', loginName: '来客', aliasRequired: false },
};
const statusText = {
  ready: ['success', '可访问'],
  checking: ['processing', '正在校验'],
  login_required: ['warning', '需要登录'],
  removed: ['default', '登录态已移除'],
  error: ['error', '操作失败'],
};
const workingPhases = new Set(['launching', 'waiting_login', 'validating', 'restoring', 'saving', 'switching']);
const cancellablePhases = new Set(['launching', 'waiting_login']);
const icon = (Icon) => <Icon aria-hidden="true" size={16} strokeWidth={2} />;

function accountName(account) {
  const alias = String(account.alias || account.remark || '').trim();
  return alias || (account.platform === 'linke' ? '未命名林客账号' : '来客账号');
}

function statusOf(account) {
  return account.status || 'login_required';
}

export default function AccountManager() {
  const { message } = AntApp.useApp();
  const [accounts, setAccounts] = useState([]);
  const [platform, setPlatform] = useState('linke');
  const [loading, setLoading] = useState(true);
  const [progress, setProgress] = useState({});
  const [activeProgress, setActiveProgress] = useState(null);
  const [addOpen, setAddOpen] = useState(false);
  const [editing, setEditing] = useState(null);
  const [busy, setBusy] = useState(false);
  const [weekly, setWeekly] = useState(false);
  const [page, setPage] = useState('');
  const [form] = Form.useForm();

  const refresh = useCallback(async () => {
    try {
      const result = await api.list();
      setAccounts(Array.isArray(result) ? result : (result?.accounts || []));
    } catch (error) {
      message.error(error?.message || '账号列表加载失败');
    } finally {
      setLoading(false);
    }
  }, [message]);

  useEffect(() => {
    void refresh();
    return api.subscribeProgress((next) => {
      if (!next?.accountId) return;
      setActiveProgress(next);
      setProgress((current) => ({ ...current, [next.accountId]: next }));
      if (!workingPhases.has(next.phase)) void refresh();
    });
  }, [refresh]);

  const invoke = async (method, payload, success) => {
    setBusy(true);
    try {
      await api[method](payload);
      if (success) message.success(success);
      await refresh();
    } catch (error) {
      message.error(error?.message || '操作失败，请重试');
    } finally {
      setBusy(false);
    }
  };

  const submitAdd = async () => {
    const values = await form.validateFields();
    setAddOpen(false);
    form.resetFields();
    await invoke('add', { platform, alias: values.alias?.trim() || '' });
  };
  const submitAlias = async () => {
    const values = await form.validateFields();
    await invoke('updateAlias', { id: editing.id, alias: values.alias?.trim() || '' }, '备注已保存');
    setEditing(null);
    form.resetFields();
  };

  const shown = useMemo(() => accounts.filter((account) => account.platform === platform), [accounts, platform]);
  const hasActiveLogin = Object.values(progress).some((item) => cancellablePhases.has(item?.phase));

  return (
    <main className="app-shell">
      <header className="topbar">
        <div>
          <Title level={3}>林客来客多账号管理</Title>
          <Text type="secondary">{page || '每个账号使用独立登录环境'}</Text>
        </div>
        <Space>
          {page && <Button onClick={async () => { await api.closePage(); setPage(''); await refresh(); }}>返回账号管理</Button>}
          <Button disabled={busy || Boolean(page)} onClick={() => setWeekly(true)}>林客商家周报</Button>
          {hasActiveLogin && <Button icon={icon(XCircle)} onClick={() => invoke('cancelLogin')}>取消登录</Button>}
          <Button icon={icon(RefreshCw)} loading={loading} onClick={() => void refresh()}>刷新</Button>
          <Button type="primary" disabled={Boolean(page)} icon={icon(Plus)} onClick={() => { form.resetFields(); setAddOpen(true); }}>添加账号</Button>
        </Space>
      </header>

      <section className="workspace">
        <Segmented block value={platform} options={Object.entries(platforms).map(([value, item]) => ({ value, label: item.label }))} onChange={setPlatform} />
        {activeProgress?.message && <Alert type={activeProgress.phase === 'error' ? 'error' : 'info'} showIcon message={activeProgress.message} />}
        {loading ? <div className="loading"><Spin size="large" /></div> : shown.length === 0 ? (
          <Empty description={`还没有${platforms[platform].loginName}账号`}><Button type="primary" onClick={() => setAddOpen(true)}>添加账号</Button></Empty>
        ) : (
          <div className="account-grid">
            {shown.map((account) => {
              const status = workingPhases.has(progress[account.id]?.phase) ? 'checking' : statusOf(account);
              const [color, label] = statusText[status] || statusText.error;
              const isWorking = status === 'checking';
              return <Card key={account.id} className="account-card" title={accountName(account)} extra={<Space size={4}>{account.active && <Tag color="blue">当前账号</Tag>}<Tag color={color}>{label}</Tag></Space>}>
                <Text type="secondary">{platforms[platform].loginName}独立登录环境</Text>
                {progress[account.id]?.message && <div className="card-progress"><Text type="secondary">{progress[account.id].message}</Text></div>}
                <Space wrap className="card-actions">
                  <Tooltip title="在应用内打开该账号后台"><Button type="primary" icon={icon(ArrowLeftRight)} disabled={isWorking || busy} onClick={async () => {
                    setBusy(true);
                    try { await api.openPage({ id: account.id }); setPage(accountName(account)); await refresh(); }
                    catch (error) { message.error(error.message); }
                    finally { setBusy(false); }
                  }}>访问/切换</Button></Tooltip>
                  <Button icon={icon(LogIn)} disabled={isWorking} onClick={() => invoke('relogin', { id: account.id })}>重新登录</Button>
                  <Button icon={icon(Pencil)} onClick={() => { setEditing(account); form.setFieldsValue({ alias: account.alias || account.remark || '' }); }}>编辑备注</Button>
                  <Popconfirm title="仅清除这个账号的登录态，账号卡片会保留。" okText="移除" cancelText="取消" onConfirm={() => invoke('removeSession', { id: account.id })}>
                    <Button danger icon={icon(KeyRound)} disabled={isWorking}>移除登录态</Button>
                  </Popconfirm>
                </Space>
              </Card>;
            })}
          </div>
        )}
      </section>

      <WeeklyPanel open={weekly} onClose={() => setWeekly(false)} accounts={accounts} refresh={refresh}
        onTakeOver={name => { setPage(name); setWeekly(false); }} />
      <Modal title={`添加${platforms[platform].loginName}账号`} open={addOpen} confirmLoading={busy} onCancel={() => setAddOpen(false)} onOk={() => void submitAdd()} okText="打开登录窗口">
        <Form form={form} layout="vertical">
          <Form.Item label="备注" name="alias" rules={platforms[platform].aliasRequired ? [{ required: true, whitespace: true, message: '林客账号必须填写备注' }] : []}>
            <Input maxLength={40} showCount placeholder={platforms[platform].aliasRequired ? '例如：北京旗舰店' : '可选，便于区分账号'} autoFocus />
          </Form.Item>
        </Form>
      </Modal>
      <Modal title="编辑备注" open={Boolean(editing)} confirmLoading={busy} onCancel={() => setEditing(null)} onOk={() => void submitAlias()} okText="保存">
        <Form form={form} layout="vertical"><Form.Item label="备注" name="alias" rules={editing?.platform === 'linke' ? [{ required: true, whitespace: true, message: '林客账号必须填写备注' }] : []}><Input maxLength={40} showCount autoFocus /></Form.Item></Form>
      </Modal>
    </main>
  );
}
