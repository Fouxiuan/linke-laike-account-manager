import {setTimeout as delay} from 'node:timers/promises';
import {join} from 'node:path';
import {writeFileSync,mkdirSync,existsSync,readFileSync} from 'node:fs';
async function batch(ctx,template,key){
 const {dir,read,label,root,verified}=ctx;
 const home=join(dir,'filtered');
 mkdirSync(home,{recursive:true});
 const file=join(home,key+'.json');
 if(existsSync(file)){
   const prev=JSON.parse(readFileSync(file,'utf8'));
   assert(prev.root===root&&prev.label===label&&prev.key===key);
   assert.deepEqual(prev.cities,JSON.parse(template.body.search_param.search_param_str).Selections.map(c=>c.ID));
   return prev.rows.length;
 }
 const request=async i=>read(async ({url,body,i})=>{
   const u=new URL(url);
   if(u.origin!==location.origin||u.pathname!=='/life/tobias/merge/products/list'||body.page.count!==50||location.pathname!=='/p/goods-list'||body.search_param.list_tab!=9||body.search_param.sub_filter_status!=5) return {err:'非已上架团购 '+location.pathname.slice(0,55)};
   body.page.cursor=String(i*50);
   const response=await fetch(u,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
   if(!response.ok)return {err:'HTTP '+response.status};
   const raw=await response.text();
   const js=JSON.parse(raw.replace(/("(?:product_id|owner_account_id|account_id)"\s*:\s*)(\d{15,})\b/g,'$1"$2"'));
   const data=js.data||js;
   if(data.status_code)return {err:String(data.status_code)+' '+String(data.status_msg).slice(0,60)};
   return {total:Number(data.total),cursor:data.cursor,rows:(data.product_detail_list||[]).map(x=>[x.product?.product_id,x.mini_manage_account_info?.account_id,x.mini_manage_account_info?.account_name,x.status])};
 },{...template,i});
 const page=async i=>{
   for(let attempt=1;attempt<=3;attempt++){
     try{
       const obj=await request(i);
       if(obj.err||!Number.isInteger(obj.total))throw Error(obj.err||'无总数');
       return obj;
     }catch(e){
       if(attempt>=3||/权限|频繁|登录|HTTP 4|非已上架/.test(e.message))throw e;
       await delay(attempt*3000);
     }
   }
 };
 const first=await page(0);
 if(first.err)throw Error(first.err);
 console.log('分组',key,first.total,first.rows.length);
 if(!Number.isSafeInteger(first.total)||first.total>=10000)return -1;
 const list=new Map();
 const counts=new Set();
 const editions=new Map();
 const accept=(p,i)=>{
  if(p.err)throw Error(p.err);
  if(p.rows.length>50||p.rows.some(([id,owner,name])=>typeof id!=='string'||!/^\d+$/.test(id)||typeof owner!=='string'||!/^\d{19}$/.test(owner)))throw Error('归属字段异常 '+key+' '+i);
  counts.add(p.total);
  if(!editions.has(p.total))editions.set(p.total,new Map());
  if(p.rows.length===Math.min(50,p.total-i*50))editions.get(p.total).set(i,p.rows);
  for(const row of p.rows){
   if(list.has(row[0])&&list.get(row[0])[1]!==row[1])throw Error('重复归属');
   list.set(row[0],row);
  }
 };
 accept(first,0);
 const start=new Date().toISOString();
 for(let i=1;i<Math.ceil(first.total/50);i+=2){
   await delay(210);
   const next=await Promise.all([i,i+1].filter(j=>j*50<first.total).map(page));
   next.forEach((p,ix)=>accept(p,i+ix));
 }
 // 只合并平台返回的总数相同、页码连续且逐项唯一的分页。
 if(counts.size>1||list.size!==first.total){
   for(let attempt=0;attempt<6;attempt++){
     const [n,byPage]=[...editions].sort((a,b)=>b[1].size-a[1].size)[0];
     const pages=Array.from({length:Math.ceil(n/50)},(_,i)=>i);
     const missing=pages.filter(i=>!byPage.has(i));
     if(!missing.length){
       const all=pages.flatMap(i=>byPage.get(i));
       if(new Set(all.map(x=>x[0])).size!==n)break;
       list.clear(); for(const r of all)list.set(r[0],r);
       counts.clear();counts.add(n);break;
     }
     for(const i of missing){await delay(300);accept(await page(i),i)}
   }
 }
 const out={key,start,end:new Date().toISOString(),label,root,scope:verified,counts:[...counts],cities:JSON.parse(template.body.search_param.search_param_str).Selections.map(c=>c.ID),rows:[...list.values()]};
 const ok=counts.size===1&&counts.has(list.size);
 console.log('核对',key,out.counts,out.rows.length,ok);
 writeFileSync(ok?file:file+'.partial',JSON.stringify(out));
 return ok?list.size:-2;
}

import assert from 'node:assert/strict';

// Only read the signed-in account's currently available, on-shelf group-buy list.
// Keep browser request URLs in memory. Split unstable regions by city; never delete export jobs.
export async function regions(session,dir,root,label,config){
 const {cdp,sessionId}=session;
 const send=(method,params)=>cdp.send(method,params,sessionId);
 const read=async(fn,args={})=>{
   const result=await send('Runtime.evaluate',{expression:"location.origin==='https://life.douyin.com' && ("+fn.toString()+")("+JSON.stringify(args)+")",returnByValue:true,awaitPromise:true});
   if(result.exceptionDetails)throw Error('地区筛选或商品分页失败');
   return result.result.value;
 };
 const wait=async fn=>{for(let i=0;i<80;i++){const x=await fn();if(x)return x;await delay(500)}throw Error('未核实已上架商品及地域范围')};
 let geo,template;
 const geoIds=new Set();
 const off=cdp.on(async({sessionId:s,method,params:p})=>{
   if(s!==sessionId)return;
   try{
     if(method==='Network.responseReceived'&&p.response.url.split('?')[0]==='https://life.douyin.com/life/account/v3/poi/cities/search')geoIds.add(p.requestId);
     if(method==='Network.loadingFinished'&&geoIds.delete(p.requestId)){
       const res=await send('Network.getResponseBody',{requestId:p.requestId});
       const payload=JSON.parse(res.base64Encoded?Buffer.from(res.body,'base64').toString():res.body);
       const g=payload.data??payload;
       if(g.provinces?.length&&(!geo||g.total_count>geo.total_count))geo=g;
     }
     if(method==='Network.requestWillBeSent'&&p.request.url.split('?')[0]==='https://life.douyin.com/life/tobias/merge/products/list'){
       const body=JSON.parse(p.request.postData);
       if(body.page.count===50&&body.search_param.list_tab==9&&body.search_param.sub_filter_status==5)template={url:p.request.url,body};
     }
   }catch{ /* Missing evidence fails the checks below. */ }
 });
 try{
   await send('Network.enable',{maxResourceBufferSize:30000000,maxTotalBufferSize:80000000});
   await send('Page.navigate',{url:'https://life.douyin.com/p/goods-list'});
   const verified=await wait(()=>read(()=>{
     const a=[...document.querySelectorAll('.byted-tab-bar-item-active')].map(x=>x.innerText.trim());
     if(a.includes('团购')&&a.some(x=>/^已上架\s*(?:[\d,]+|1w\+)$/.test(x))&&[...document.querySelectorAll('input')].some(x=>x.value==='全部门店'))return a;
   }));
   await wait(()=>read(()=>{const e=[...document.querySelectorAll('input')].find(x=>x.value==='10条/页'||x.value==='50条/页');if(!e)return false;if(e.value==='10条/页'){e.scrollIntoView({block:'center'});e.click()}return true}));
   const xy=await wait(()=>read(()=>{
     if([...document.querySelectorAll('input')].some(x=>x.value==='50条/页'))return {selected:true};
     const el=[...document.querySelectorAll('.byted-select-option')].find(x=>x.getClientRects().length&&x.innerText.trim()==='50条/页');
     if(!el)return null;
     const r=el.getBoundingClientRect();
     return {x:r.x+r.width/2,y:r.y+r.height/2};
   }));
   if(!xy.selected){
     await delay(500);
     assert(await read(({x,y})=>document.elementFromPoint(x,y)?.innerText?.trim()==='50条/页',xy));
     for(const type of ['mouseMoved','mousePressed','mouseReleased'])await send('Input.dispatchMouseEvent',{type,...xy,button:type==='mouseMoved'?'none':'left',clickCount:1});
   }
   await wait(()=>template);
   assert(await read(()=>{
     const el=[...document.querySelectorAll('input')].find(x=>x.value==='全部门店'&&x.getClientRects().length);
     if(!el)return false;
     el.scrollIntoView({block:'center'});el.click();return true;
   }));
   await wait(()=>geo?.provinces?.length);
   const groups=geo.provinces.map(p=>p.cities.map(c=>String(c.city_code)));
   assert(groups.flat().length>0&&new Set(groups.flat()).size===groups.flat().length);
   assert(geo.provinces.flatMap(p=>p.cities).reduce((a,c)=>a+Number(c.total_count),0)===Number(geo.total_count));
   const pick=await wait(()=>read(()=>{
     const e=[...document.querySelectorAll('span,label,div,li')].find(n=>n.getClientRects().length&&/^广东省?(\s*\(\d+\))?$/.test(n.innerText.trim())&&n.innerText.length<24);
     if(!e)return false;
     const clear=[...document.querySelectorAll('button,span,a,div')].filter(n=>n.getClientRects().length&&n.innerText?.trim()==='清除').at(-1);
     if(clear)clear.click();
     return true;
   }));
   await delay(700);
   assert(pick&&await read(()=>{
     let el=[...document.querySelectorAll('span,label,div,li')].filter(n=>n.getClientRects().length&&/^广东省?(\s*\(\d+\))?$/.test(n.innerText.trim())).at(-1);
     for(let i=0;el&&i<6;i++,el=el.parentElement){
       const box=el.querySelectorAll('input[type=checkbox]');
       if(box.length===1){if(!box[0].checked)box[0].click();return true}
     }
   }));
   await delay(1400);
   assert(await read(()=>{const b=[...document.querySelectorAll('button,span')].filter(n=>n.getClientRects().length&&n.innerText.trim()==='确认').at(-1);if(!b)return false;b.click();return true}));
   await delay(1200);
   template=null;
   await read(()=>[...document.querySelectorAll('button')].find(e=>e.getClientRects().length&&e.innerText.trim()==='查询')?.click());
   await wait(()=>template);
   const filter=JSON.parse(template.body.search_param.search_param_str);
   const gd=geo.provinces.findIndex(p=>p.province_name==='广东省');
   assert(gd>=0&&filter.Selections.length);
   assert.deepEqual(new Set(filter.Selections.map(x=>x.ID)),new Set(groups[gd]));
   assert(filter.Selections.every(x=>x.SelectionStatus===0&&!x.IncludePoiAccountIDs.length&&!x.ExcludePoiAccountIDs.length));
   const all=new Map(),done=new Set(),ctx={dir,read,label,root,verified};
   async function region(cities){
     assert(cities.every(v=>/^\d+$/.test(v))&&cities.length);
     const key='area-'+cities[0]+'-'+cities.length;
     const t=structuredClone(template);
     t.body.search_param.search_param_str=JSON.stringify({...filter,Selections:cities.map(ID=>({...filter.Selections[0],ID}))});
     const n=await batch(ctx,t,key);
     if(n<0&&cities.length>1){for(const id of cities)await region([id]);return}
     assert(n>=0,'单城市超限或分页不完整');
     const chunk=JSON.parse(readFileSync(join(dir,'filtered',key+'.json'),'utf8'));
     assert.deepEqual(chunk.counts,[n]);
     assert(chunk.rows.length===n&&new Set(chunk.rows.map(r=>r[0])).size===n);
     for(const [id,mid,name,status] of chunk.rows){
       if(status!==1)continue;
       if(all.has(id))assert.equal(all.get(id)['商品归属户'],mid);
       all.set(id,{'商品ID':id,'商品归属户':mid,'归属户名称':name,'商品状态':'在线'});
     }
     for(const id of cities)done.add(id);
   }
   for(const cities of groups)if(cities.length)await region(cities);
   assert.deepEqual(done,new Set(groups.flat()));
   assert(all.size>0);
   const file=join(dir,'online-products.json');
   writeFileSync(file,JSON.stringify([...all.values()]),{flag:'wx'});
   return {file,count:all.size,cities:done.size,scope:'团购-已上架；归属户',snapshot:config.snapshot,source:'来客已上架分页'};
 }finally{off()}
}
