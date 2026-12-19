import {readFileSync,existsSync,writeFileSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import assert from 'node:assert/strict';
import {join} from 'node:path';
function ui({op,keyword,id}){
 const fields=[...document.querySelectorAll('.byted-select-input-wrapper-prefix')].filter(n=>n.getClientRects().length&&n.innerText.trim()==='归属商家');
 if(location.origin!=='https://www.life-partner.cn'||fields.length!==1)return {error:'归属商家已切换'};
 const field=fields[0].closest('.byted-select-input-inner');
 const selected=field.innerText.split('\n').map(v=>v.trim()).filter(v=>v&&v!=='归属商家');
 const panels=[...document.querySelectorAll('.byted-select-popover-panel-search')].filter(e=>e.getClientRects().length);
 const panel=panels[0],q=panel?.querySelector('.byted-select-search-input input');
 const stats={n:selected.length,start:selected.slice(0,2),end:selected.slice(-2),tags:field.querySelectorAll('.byted-tag').length,
  count:field.closest('.byted-select').innerText.split('\n').filter(s=>/^\+?\d+$/.test(s)).slice(0,2),
  extra:[...document.querySelectorAll('.byted-message,.byted-notification')].map(x=>x.innerText.slice(0,80)).slice(-2)};
 if(op==='summary')return {...stats,selected,query:q?.value,open:panels.length};
 if(panels.length!==1||!q||Math.abs(q.getBoundingClientRect().left-field.getBoundingClientRect().left)>140)return {error:'搜索框未打开或位置已变',stats};
 if(op==='focus'){
   if(q.value!==keyword)return {error:'搜索条件已被更改',stats};
   q.focus();q.select();return {ok:document.activeElement===q};
 }
 if(q.value!==keyword)return {error:'搜索词不一致',stats};
 const opts=[...panel.querySelectorAll('.byted-select-option')];
 const list=opts.map(n=>{
    const m=n.innerText.trim().match(/^([\s\S]+?)\s*ID[：:]\s*(\d{15,22})\s*$/i);
    return {name:m?.[1].trim(),id:m?.[2],active:n.classList.contains('byted-select-option-selected')||!!n.querySelector('input:checked'),disabled:!!n.querySelector('input:disabled')||n.classList.contains('byted-select-option-disabled')};
 });
 if(op==='pick'){
   const i=list.findIndex(r=>r.id===id);
   if(i===-1||list.filter(r=>r.id===id).length!==1)return {error:'候选变化'};
   if(!list[i].active&&!list[i].disabled)opts[i].querySelector('.byted-select-option-inner-wrapper').click();
   return list[i];
 }
 return {list,none:panel.innerText.includes('暂无数据'),stats};
}
export async function collect({cdp,sessionId,targetId},label,verify,folder,config){
 const items=JSON.parse(readFileSync(join(config.directory,'pending-'+label+'.json'),'utf8'));
 const provider={'粤时代':'粤时代','东呈':'明睿','菁娱':'菁娱'}[label];
 const total=items.length;
 assert(total&&total===new Set(items.map(x=>x.id)).size&&items.every(x=>x.provider===provider&&/^\d{15,22}$/.test(x.id)));
 const stores=items;
 const read=async(fn,arg=null)=>{
  const result=await cdp.send('Runtime.evaluate',{expression:"location.origin==='https://www.life-partner.cn' && ("+fn.toString()+")("+JSON.stringify(arg)+")",returnByValue:true},sessionId);
  if(result.exceptionDetails)throw Error(result.exceptionDetails.exception.description.slice(0,130));
  return result.result.value;
 };
 const wait=async(fn,msg,limit=40)=>{
   for(let i=0;i<limit;i++){const r=await fn();if(r)return r;await delay(350)}
   throw Error(msg);
 };
 await cdp.send('Emulation.setFocusEmulationEnabled',{enabled:true},sessionId);
 const click=word=>read(word=>{
   const list=[...document.querySelectorAll('a,span,li,div,button')].filter(n=>n.getClientRects().length&&n.innerText.trim()===word&&![...n.children].some(c=>c.getClientRects().length&&c.innerText?.trim()===word));
   if(list.length===1){list[0].click();return true}
 },word);
 await wait(()=>click('商品数据'),'未找到商品数据');
 await wait(()=>read(()=>document.body.innerText.includes('归属商家')&&document.body.innerText.includes('导出明细')),'商品页未就绪',90);
 await delay(1400);
 for(const label of ['近1天','在线']){
   const checked=()=>read(l=>[...document.querySelectorAll('.byted-tag-checked')].some(x=>x.getClientRects().length&&x.innerText.trim()===l),label);
   if(!await checked())await wait(()=>click(label),'未找到'+label);
   await wait(checked,label+'未选中');
   await delay(900);
 }
 const selector=(op='summary',keyword='',id='')=>read(ui,{op,keyword,id});
 assert((await selector()).tags===0,'默认已有选择');
 assert(await read(()=>{
    const field=[...document.querySelectorAll('.byted-select-input-wrapper-prefix')].find(n=>n.getClientRects().length&&n.innerText.trim()==='归属商家').closest('.byted-select-input-inner');
    const input=field.querySelector('input');if(!input)return false;input.click();return true
 }),'归属商家未找到');
 await wait(async()=> (await selector()).open===1,'请检查下拉框');
 for(const [i,v] of items.entries()){
   let pick;
   for(const word of [v.label,v.id]){
     const current=(await selector()).query;
     assert((await selector('focus',current)).ok,'选择框已关闭');
     await cdp.send('Input.insertText',{text:word},sessionId);
     for(let attempt=0;attempt<18;attempt++){
       await delay(340);
       const opts=await selector('options',word);
       if(!opts.list?.some(z=>z.id===v.id))continue;
       pick=await selector('pick',word,v.id);
       assert(pick.name===v.label&&!pick.disabled&&!pick.active,'商家身份不符或不能选择');
       break;
     }
     if(pick)break;
   }
   assert(pick,'未找到商家ID，编号'+v.number);
   await wait(async()=>{const s=await selector();return s.tags===i+1&&s.selected.includes(v.label)},'勾选失败');
 }
 await read(()=>document.querySelector('.byted-select-input-wrapper-prefix')?.closest('body')?.click());
 await delay(600);
 await verify();
 const send=(method,params={})=>cdp.send(method,params,sessionId);
 await send('Emulation.setFocusEmulationEnabled',{enabled:true});
 const snapshot=()=>read(()=>{
   const all=sel=>[...document.querySelectorAll(sel)].filter(n=>n.getClientRects().length);
   const field=all('.byted-select-input-wrapper-prefix').find(e=>e.innerText.trim()==='归属商家')?.closest('.byted-select-input-inner');
   const selected=field?.innerText.split('\n').map(v=>v.trim()).filter(x=>x&&x!=='归属商家');
   const body=document.body.innerText;
   return {selected,tags:field?.querySelectorAll('.byted-tag').length,range:body.match(/统计时间[:：]\s*(\d{4}-\d\d-\d\d\s*[~～]\s*\d{4}-\d\d-\d\d)/)?.[1],count:body.match(/商品数量[：:]\s*[\d,]+[^\n]{0,25}/)?.[0],
   status:all('span,div,button,li').filter(n=>['在线','近1天','提交','导出明细','查看导出记录'].includes(n.innerText?.trim())).slice(0,14).map(e=>[e.innerText.trim(),e.tagName,e.className,e.parentElement.className].map(x=>x.slice(0,92))),
   dialog:all('[class*="drawer"],[class*="modal"]').filter(n=>n.innerText?.includes('下载状态')).slice(0,2).map(n=>[n.className,n.innerText.slice(0,175)]),
   records:all('a').filter(n=>n.innerText.trim()==='下载').map(n=>[n.closest('tr,.byted-table-row')?.innerText?.slice(0,110),n.hostname]).filter(([s])=>s).slice(0,4),
   head:all('.byted-table-row,tbody tr').slice(0,2).map(n=>n.innerText.slice(0,155))};
 });
 const state=await snapshot();
 const match=!!state.selected&&stores.map(x=>x.label).sort().join('|')===state.selected.slice().sort().join('|');
 console.log('门店',state.tags,match,state.range,state.count);
 assert(match&&state.tags===total&&state.range?.replace(/\s*[~～]\s*/,'/')===config.end+'/'+config.end);
 const pending=join(folder,'本次提交.json');
 let live=state,file;
 const btn=label=>read(label=>{
    const el=[...document.querySelectorAll(label==='提交'?'button[commoncomponentname="okee/SubmitButton"].byted-btn':'button.byted-btn')].filter(e=>e.getClientRects().length&&e.innerText.trim()===label&&!e.disabled);
    if(el.length!==1)return false;el[0].click();return true;
 },label);
 const close=()=>read(()=>{const list=[...document.querySelectorAll('.byted-drawer-dialog-show')].filter(d=>d.innerText.includes('导出记录')&&d.innerText.includes('下载链接'));if(list.length!==1)return false;const x=list[0].querySelector('.byted-drawer-close-icon');if(!x)return false;x.click();return true});
 const check=s=>s.tags===total&&s.selected.slice().sort().join('|')===state.selected.slice().sort().join('|')&&s.range===state.range&&['近1天','在线'].every(k=>s.status.some(([v,t,c])=>v===k&&c.includes('byted-tag-checked')));
 {
    assert(!existsSync(pending),'本次已经提交');
    if(!state.dialog.length){assert(await btn('查看导出记录'));await delay(2800)}
    const before=await read(()=>[...document.querySelectorAll('.byted-drawer-dialog-show .byted-table-row,.byted-drawer-dialog-show tbody tr')].map(e=>e.innerText?.match(/商品列表_[\d_]+/)?.[0]).filter(Boolean));

    assert(await close(),'未找到记录面板关闭按钮');
    await delay(750);
    assert(check(await snapshot()));
    await send('Network.enable');
    const reqs=new Map();
    cdp.on(e=>{
       if(e.sessionId!==sessionId)return;
       const p=e.params;
       if(e.method==='Network.requestWillBeSent'&&['XHR','Fetch'].includes(p.type)&&p.request.url.startsWith('https://www.life-partner.cn/data/')){
          const body=p.request.url+' '+(p.request.postData||'');
          reqs.set(p.requestId,{path:new URL(p.request.url).pathname,ids:stores.filter(x=>body.includes(x.id)).length});
       }
       if(e.method==='Network.responseReceived'&&reqs.has(p.requestId))reqs.get(p.requestId).status=p.response.status;
       if(e.method==='Network.loadingFinished'&&reqs.has(p.requestId))reqs.get(p.requestId).ok=true;
    });
    assert(await btn('提交'));
    for(let i=0;i<60;i++){await delay(400);if([...reqs.values()].some(x=>x.ok&&x.ids===total&&x.status===200))break;}
    await delay(850);
    live=await snapshot();
    console.log(label,'提交后',live.count);
    assert(check(live)&&live.count&&!live.dialog.length);
    assert([...reqs.values()].some(x=>x.ok&&x.ids===total&&x.status===200&&x.path.endsWith('/goods/v3/list_panel')),'未核实查询请求中的全部ID');
    if(/^商品数量[：:]\s*0\b/.test(live.count)){
       await delay(2000);
       const again=await snapshot();
       assert(check(again)&&again.count===live.count&&!again.head.some(x=>/ID[：:]\s*\d+/.test(x)),'零商品需复核');
       const ids=items.map(v=>v.id),file=join(folder,'empty.json');
       writeFileSync(file,JSON.stringify({ids,day:config.end,verifiedCount:0}),{flag:'wx'});
       return {file,count:0,head:[],ids,status:'在线',dataDay:config.end};
    }
    const note={count:live.count,before,time:Date.now(),head:live.head.map(h=>h.match(/ID：\s*(\d+)/)?.[1])};
    writeFileSync(pending,JSON.stringify(note),{flag:'wx'});
    reqs.clear();
    assert(await btn('导出明细'));
    await delay(1500);
    const prompt=await read(()=>[...document.querySelectorAll('.byted-modal,.byted-message,.byted-notification,[role=dialog]')].filter(n=>n.getClientRects().length).map(n=>n.innerText.slice(0,160)).slice(0,4));
    if(prompt.some(x=>x.includes('确认导出')))assert(await btn('确认导出'));
    await delay(1200);
    assert([...reqs.values()].some(x=>x.status===200&&x.ids===total&&x.path.endsWith('/v3/create_job')),'请检查本次导出回执');
 }
 {
    const note=JSON.parse(readFileSync(pending,'utf8'));
    for(let i=0;i<20;i++){
       live=await snapshot();
       assert(check(live));
       if(!live.dialog.length){assert(await btn('查看导出记录'));await delay(2200);live=await snapshot()}
       const fresh=live.records.map(([s])=>s.match(/^(商品列表_\d{4}_\d\d_\d\d_\d\d_\d\d_\d\d)\s/)?.[1]).filter(n=>n&&!note.before.includes(n)&&(Math.abs(new Date(n.slice(5).replace(/^(\d+)_(\d+)_(\d+)_(\d+)_(\d+)_(\d+)$/,'$1-$2-$3T$4:$5:$6+08:00')).getTime()-note.time)<120000));
       assert(fresh.length<=1,'存在多份新导出');
       if(fresh.length===1&&live.records.some(([s])=>s.startsWith(fresh[0]+'\t')&&s.includes('下载成功'))){file=fresh[0];break}
       if(i===0||i%5===4)console.log('等待本次商品文件');
       if(live.dialog.length&&i<19){assert(await close());await delay(9000)}
    }
    assert(file,'新任务未完成，勿重新导出');
    assert(live.count===note.count);
    console.log('本次任务',file);
 }
 const dst=join(folder,file+'.xlsx');
 {
   const state=live;
   assert(state.records.filter(([s])=>s.startsWith(file+'\t')&&s.includes('下载成功')).length===1);
   assert(!existsSync(dst),'原件已存在');
   const frameId=(await send('Page.getFrameTree')).frameTree.frame.id;
   let guid,progress;
   const off=cdp.on(({method,params:p})=>{
     if(method==='Browser.downloadWillBegin'&&p.frameId===frameId){
        if(p.suggestedFilename===file+'.xlsx')guid=p.guid;
        console.log('原件文件名核对',p.suggestedFilename===file+'.xlsx');
     }
     if(method==='Browser.downloadProgress'&&guid&&p.guid===guid)progress=p;
   });
   await cdp.send('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:folder,eventsEnabled:true});
   try {
     const clicked=await read(file=>{
       if(location.origin!=='https://www.life-partner.cn')return false;
       const a=[...document.querySelectorAll('.byted-drawer-dialog-show a')].filter(x=>x.getClientRects().length&&x.innerText.trim()==='下载'&&x.protocol==='https:'&&x.hostname.endsWith('.douyinstatic.com')&&x.closest('tr,.byted-table-row')?.innerText.startsWith(file+'\t'));
       if(a.length!==1)return false;
       a[0].click();return true;
     },file);
     assert(clicked,'未能唯一确认指定商品列表下载链接');
     for(let i=0;i<240;i++){
        if(progress?.state==='completed'&&existsSync(dst))break;
        if(progress?.state==='canceled')throw Error('下载取消');
        await delay(500);
     }
     assert(progress?.state==='completed'&&existsSync(dst),'未收到指定原件下载回执');
     console.log('下载完成',progress.receivedBytes,file+'.xlsx');
     return {file:dst,count:Number(state.count.match(/[\d,]+/)[0].replaceAll(',','')),head:state.head.map(h=>h.match(/ID：\s*(\d+)/)?.[1]).filter(Boolean),ids:items.map(x=>x.id),status:'在线',dataDay:config.end};
   } finally {off();await cdp.send('Browser.setDownloadBehavior',{behavior:'default'})}
 }
}
