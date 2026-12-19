import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const origin = 'https://life.douyin.com';

async function waitFor(check, message, attempts = 95) {
  for (let step = 0; step < attempts; step++) {
    const result = await check();
    if (result !== null && result !== undefined && result !== false) return result;
    await delay(500);
  }
  throw new Error(message);
}

const pageFunctions = () => {
  const visible = element => {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && getComputedStyle(element).visibility !== 'hidden';
  };
  const text = element => element.innerText?.trim() ?? '';
  const clickable = (label, root = document, selector = 'button,a,span,div,[role=tab]') => {
    const matches = element => visible(element) && text(element) === label;
    const items = [...root.querySelectorAll(selector)].filter(element => matches(element) &&
      ![...element.children].some(matches));
    const targets = [...new Set(items.map(item => item.closest('button,a,[role=tab]') || item))];
    if (targets.length !== 1 || targets[0].disabled || targets[0].getAttribute('aria-disabled') === 'true') return false;
    targets[0].click();
    return true;
  };
  return { visible, text, clickable };
};

function evaluate(session, callback, args = null, sessionId = session.sessionId) {
  const expression = "location.origin==='https://life.douyin.com' && (" + callback.toString() + ')(' + JSON.stringify(args) + ',(' + pageFunctions.toString() + ')())';
  return session.cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId)
    .then(result => {
      if (result.exceptionDetails) throw new Error('来客页面操作失败：' + (result.exceptionDetails.text || '无法读取页面'));
      return result.result.value;
    });
}

async function clickPoint(session, point) {
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await session.cdp.send('Input.dispatchMouseEvent', {
      type, ...point, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1,
    }, session.sessionId);
  }
}

async function download(session, directory, match, activate) {
  const files = new Map();
  const unsubscribe = session.cdp.on(event => {
    if (event.method === 'Browser.downloadWillBegin' && match(event.params.suggestedFilename)) {
      files.set(event.params.guid, { name: event.params.suggestedFilename });
    }
    if (event.method === 'Browser.downloadProgress' && files.has(event.params.guid)) {
      files.get(event.params.guid).state = event.params.state;
    }
  });
  try {
    await session.cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: directory, eventsEnabled: true });
    if (!await activate()) throw new Error('未找到唯一下载按钮');
    return await waitFor(() => {
      if (files.size > 1) throw new Error('下载出现多个候选文件');
      const [entry] = files.values();
      if (entry?.state === 'canceled') throw new Error('平台文件下载被取消');
      if (!entry || entry.state !== 'completed') return null;
      const file = join(directory, entry.name);
      return existsSync(file) && file;
    }, '未收到对应来客原件的下载回执', 310);
  } finally {
    unsubscribe();
    await session.cdp.send('Browser.setDownloadBehavior', { behavior: 'default' }).catch(() => {});
  }
}

export async function collectAigc(session, directory, rootId, label, {start,end}) {
  await delay(3500);
  const datePoint = await waitFor(() => evaluate(session, (_, { visible }) => {
    if (location.pathname !== '/p/life_creation/aigc' || !document.body?.innerText.includes('经营投稿')) return null;
    const fields = [...document.querySelectorAll('input')].filter(node => visible(node) && node.placeholder === '开始时间 ~ 结束时间');
    if (fields.length !== 1) return null;
    fields[0].scrollIntoView({block:'center'});
    const rect = fields[0].getBoundingClientRect();
    return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
  }), '找不到经营投稿日期筛选');
  await delay(500);
  await session.cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:8,y:5,button:'none'},session.sessionId);
  await delay(500);
  const ready=await evaluate(session,()=>{const field=[...document.querySelectorAll('input')].find(n=>n.placeholder==='开始时间 ~ 结束时间'&&n.getClientRects().length);
    if(!field)return null;
    const r=field.getBoundingClientRect(),y=r.y+r.height/2;
    const x=[.5,.15,.75,.05,.94].map(v=>r.x+r.width*v).find(z=>field.parentElement.contains(document.elementFromPoint(z,y)))||r.x+r.width/2;
    const hit=document.elementFromPoint(x,y);
    return {x,y,inside:hit===field||field.parentElement.contains(hit),tag:hit?.tagName,cls:hit?.getAttribute('class'),ancestor:hit?.closest('div')?.className,overlay:[...document.querySelectorAll('[role=dialog],[class*=modal-content]')].filter(n=>n.getClientRects().length).map(n=>n.innerText.slice(0,90))};
  });

  if(ready?.inside) await clickPoint(session,{x:ready.x,y:ready.y});
  else if(ready&&!ready.overlay.length){
    await evaluate(session,()=>{const el=[...document.querySelectorAll('input')].find(n=>n.placeholder==='开始时间 ~ 结束时间'&&n.getClientRects().length); el.focus();el.click();});
  }else throw Error('日期组件被遮挡，暂停点击');
  await delay(600);
  if(!await evaluate(session,(_, {visible})=>[...document.querySelectorAll('.byted-date-view')].some(visible))){
    await evaluate(session,()=>{const el=[...document.querySelectorAll('input')].find(n=>n.placeholder==='开始时间 ~ 结束时间'&&n.getClientRects().length); el.focus(); el.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));el.click()});
    await delay(600);
  }
  for (const date of [start,end]) {
    await waitFor(() => evaluate(session, (date, { visible }) => {
      const [year,month,day]=date.split('-').map(Number);
      const panels = [...document.querySelectorAll('.byted-date-view')].filter(panel => visible(panel) &&
        panel.querySelector('.byted-date-nav-center')?.innerText.replace(/\s+/g, '') === year+'年'+month+'月');
      if (panels.length !== 1) return false;
      const days = [...panels[0].querySelectorAll('.byted-date-item.byted-date-grid-in:not(.byted-date-disabled)')]
        .filter(item => visible(item) && Number(item.innerText.trim()) === day);
      if (days.length !== 1) return false;
      days[0].click();
      return true;
    }, date), '无法选中日期 ' + date);
  }
  let prior, repeats = 0;
  const count = await waitFor(async () => {
    const result = await evaluate(session, ([start,end], { visible }) => {
      const inputs = [...document.querySelectorAll('input')].filter(visible);
      const period = inputs.find(node => node.placeholder === '开始时间 ~ 结束时间')?.value;
      const shop = inputs.find(node => node.placeholder === '全部门店');
      const selectors = inputs.filter(node => node.placeholder === '请选择').slice(0, 2);
      const count = document.body?.innerText.match(/生成总数\s*[:：]\s*([\d,]+)/);
      if ((period||'').split(/\s*[~～至]\s*/).join('/')!==start+'/'+end || !shop || shop.value ||
          selectors.length !== 2 || selectors.some(node => node.value !== '全部') || !count) return null;
      return Number(count[1].replaceAll(',', ''));
    },[start,end]);
    repeats = result !== null && result === prior ? repeats + 1 : 0;
    prior = result;
    return repeats >= 16 ? result : null;
  }, '无法核对全部门店、全部状态、全部分类和 当期日期');
  if(!count)throw Error('AIGC 为零，需核验');
  const file = await download(session, directory, name => /^[\p{L}\p{N}_-]+\.xlsx$/u.test(name), () =>
    evaluate(session, (_, { clickable }) => clickable('下载数据', document, 'button')));
  return { file, count, start,end, status: '全部', source: '经营投稿' };
}

export async function collectProducts(session, directory, rootId, label) {
  const mark = join(directory, 'product-pending.json');
  if (!existsSync(mark)) {
    const click = name => evaluate(session, (name, { clickable }) => clickable(name), name);
    await delay(4300);
    const productState=()=>evaluate(session,(_, {visible})=>({
      active:[...document.querySelectorAll('.byted-tab-bar-item-active')].filter(visible).map(e=>e.innerText.trim()),
      total:document.body.innerText.split('\n').filter(s=>/共\s*[\d,]+/.test(s)).slice(-2),
      scope:[...document.querySelectorAll('input')].filter(visible).map(e=>e.value).slice(0,6),
      counts:document.body.innerText.split('\n').filter(t=>/已上架|团购|导出数据|筛选|已下架|暂无数据/.test(t)).slice(0,14).map(s=>s.slice(0,48)),
      hints:[...document.querySelectorAll('[role=dialog],.venus-poptip_show')].filter(visible).map(e=>e.innerText.slice(0,100))
    }));
    const current=await productState();

    if(!current.active.includes('团购')) await waitFor(() => click('团购'), '未找到团购商品选项');
    const activeName = await waitFor(() => evaluate(session, (_, { visible }) => {
      const found = [...document.querySelectorAll('span,button,div,.byted-tab-bar-item-label')].filter(element => visible(element) &&
        /^已上架\s*(?:[\d,]+|1w\+)$/i.test(element.innerText.trim()) &&
        ![...element.children].some(child => child.innerText?.trim() === element.innerText.trim()));
      return found.length === 1 ? found[0].innerText.trim() : null;
    }), '无法核对已上架商品计数');
    if(!current.active.includes(activeName)) await waitFor(() => click(activeName), '未找到已上架选项');
    const count = await waitFor(() => evaluate(session, (_, { visible }) => {
      if (location.pathname !== '/p/goods-list') return null;
      const active=[...document.querySelectorAll('.byted-tab-bar-item-active')].filter(visible).map(e=>e.innerText.trim());
      const match = active.map(s=>s.match(/^已上架\s*([\d,]+|1w\+)$/i)).find(Boolean);
      const filters=[...document.querySelectorAll('input')].filter(visible).map(e=>e.value);
      const exportButton = [...document.querySelectorAll('button')].filter(button => visible(button) &&
        !button.disabled && button.innerText.trim() === '导出数据');
      return match && exportButton.length === 1 && filters.includes('全部门店') && active.includes('团购') ?
        (/w/i.test(match[1]) ? '1w+' : Number(match[1].replaceAll(',', ''))) : null;
    }), '未确认全部门店的已上架团购范围');
    if (!count) throw new Error('页面显示零商品，需先核实');
    if(count==='1w+')await delay(2300);
    const {total}=await productState();
    if(count==='1w+'&&!/^共\s*[\d,]+\s*条记录$/.test(total[0]))throw Error('未能核对已上架商品总数');
    writeFileSync(mark, JSON.stringify({ label, rootId, count, total, time: new Date().toISOString() }), { flag: 'wx' });
    {
      await waitFor(() => click('导出数据'), '商品导出按钮不可用');
      await delay(1600);
    }
  }
  const pending = JSON.parse(readFileSync(mark, 'utf8'));
  if (pending.label !== label || pending.rootId !== rootId) throw new Error('商品待确认回执的账号不符');
  const confirm = await evaluate(session, (_, { visible, clickable }) => {
    const dialogs = [...document.querySelectorAll('[role=dialog],[class*="modal-content"]')].filter(node =>
      visible(node) && node.innerText.includes('导出') &&
      [...node.querySelectorAll('button')].some(button => button.innerText.trim() === '确定'));
    const inner = dialogs.filter(node => !dialogs.some(other => other !== node && node.contains(other)));
    return inner.length === 1 && clickable('确定', inner[0], 'button');
  });
  if (confirm) await delay(700);
  let opened=false;
  const reportSession = await waitFor(async () => {
    const onReport = await evaluate(session, () => document.body?.innerText.includes('开始生成时间') &&
      document.body.innerText.includes('商品明细'));
    if (onReport) return session.sessionId;
    const { targetInfos } = await session.cdp.send('Target.getTargets');
    const same = targetInfos.filter(item => item.type === 'page' && item.url.startsWith(origin + '/') &&
      /export|download|report/i.test(new URL(item.url).pathname));
    if (same.length === 1) return (await session.cdp.send('Target.attachToTarget',
      { targetId: same[0].targetId, flatten: true })).sessionId;
    if(!opened) opened=await evaluate(session, (_, { clickable }) => clickable('查看导出记录', document, 'button'));
    if(opened) {
      const pages = targetInfos.filter(item=>item.type==='page'&&item.url.startsWith(origin+'/'));

      const others=pages.filter(p=>new URL(p.url).pathname!=='/p/goods-list');
      if(others.length===1) return (await session.cdp.send('Target.attachToTarget',{targetId:others[0].targetId,flatten:true})).sessionId;
    }
    return null;
  }, '无法打开商品导出记录', 30);
  const since = Math.floor(Date.parse(pending.time) / 1000) * 1000-2000;
  await waitFor(()=>evaluate(session,()=>document.body?.innerText.includes('开始生成时间') &&
      /暂无|共\s*\d+\s*条|商品明细_/.test(document.body.innerText),null,reportSession),'未收到记录',80);
  await delay(2500);
  const record = async perform => evaluate(session, ({ since, rootId, perform }, { visible, clickable }) => {
    if (location.origin !== 'https://life.douyin.com') return null;
    const links=[...document.querySelectorAll('body *')].filter(e=>e.textContent.trim()==='下载'&&visible(e)&&
      ![...e.children].some(c=>c.textContent.trim()==='下载'&&visible(c)));
    const candidates = links.map(link => {
      let row=link;
      while(row && !row.innerText?.includes('商品明细_'+rootId+'_')) row=row.parentElement;
      if(!row || (row.innerText.match(/商品明细_\d+_/g)||[]).length!==1)return {};
      const name = row.innerText.match(/商品明细_\d+_\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}/)?.[0];
      const time = row.innerText.match(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/)?.[0];
      return { row, link, name, time };
    }).filter(entry => entry.name?.startsWith('商品明细_' + rootId + '_') &&
      Date.parse(entry.time?.replace(' ', 'T') + '+08:00') >= since && Date.parse(entry.time.replace(' ', 'T') + '+08:00') < since+120000);
    if (candidates.length > 1) return { ambiguous: true };
    const match = candidates[0];
    if (!match?.row.innerText.includes('生成成功')) return null;
    if(perform) match.link.scrollIntoView({block:'center'});
    const r=match.link.getBoundingClientRect();
    return { name: match.name + '.xlsx', time: match.time, x:r.x+r.width/2, y:r.y+r.height/2, tag:match.link.tagName };
  }, { since, rootId, perform }, reportSession);
  let passes=0;
  const match = await waitFor(async() => {
    const found=await record(false).catch(()=>null);
    if(!found && ++passes%26===0) {
      await session.cdp.send('Page.reload',{},reportSession);
    }
    return found;
  }, '未找到本次来客账号的商品导出记录', 300);
  if (match.ambiguous) throw new Error('同期有多份导出，须人工核对');
  if (existsSync(join(directory, match.name))) throw new Error('同名商品原件已存在，待核对');
  const file = await download(session, directory, name => {
    return name===match.name;
  }, async () => {
    const selected = await record(true);
    if(!selected || selected.name!==match.name)return false;
    await delay(400);
    const xy=await record(true);
    if(!xy||xy.name!==match.name) return false;
    const hit=await evaluate(session,({x,y})=>document.elementFromPoint(x,y)?.innerText?.trim(),xy,reportSession);
    if(hit!=='下载')return false;
    await clickPoint({...session,sessionId:reportSession},{x:xy.x,y:xy.y});
    await delay(3500);
    return true;
  });
  return { file, report:match.name, count: pending.count, scope: '团购-已上架；归属户', snapshot: match.time };
}
