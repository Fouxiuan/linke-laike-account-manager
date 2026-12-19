import { app, safeStorage } from 'electron';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';

const src = name=>import(pathToFileURL(resolve('desktop',name+'.mjs')));
const here=fileURLToPath(new URL('.',import.meta.url));
const project='林客来客多账号管理';
const home=join(app.getPath('appData'),project);
const [action='inventory', label, requested]=process.argv.slice(2);
const regional=requested==='regions';
const kind=regional?'product':requested;
const py=(file,args=[],data=null)=>{
  const p=spawnSync(process.env.WEEKLY_PYTHON||'python',['-B','-X','utf8',join(here,file),...args],{
    env:{...process.env,PYTHONUTF8:'1',PYTHONPATH:resolve('.local/weekly-python')},
    input:JSON.stringify(data),encoding:'utf8',windowsHide:true,timeout:2400000,
    stdio:['pipe',data?'inherit':'pipe','inherit']});
  if(p.status!==0)throw Error(file+' 未完成，请核对回执');
  return data?null:JSON.parse(p.stdout);
};
const config=py('friday.py');
const sha=f=>createHash('sha256').update(readFileSync(f)).digest('hex');
const day=()=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date());
const scratch=resolve('.local','friday-electron');
mkdirSync(scratch,{recursive:true});
app.setName(project);
app.disableHardwareAcceleration();
app.setPath('userData',scratch);
app.commandLine.appendSwitch('log-level','3');
async function main(){
  const [{AccountService},{AccountStore},{EncryptedFileStore},edge,platform,profiles,{baseId}]=
    await Promise.all(['account-service','account-store','secure-store','edge-cdp','platforms','profile-ops','weekly'].map(src));
  assert(safeStorage.isEncryptionAvailable(),'未能使用 Windows 加密存储');
  const storage=new EncryptedFileStore({directory:join(home,'secure'),safeStorage});
  const store=new AccountStore({secureStore:storage});
  const accountsRoot=join(home,'accounts');
  const accounts=new AccountService({...edge,...platform,...profiles,store,accountsRoot});
  const cards=(await accounts.list()).filter(x=>['linke','laike'].includes(x.platform));
  const linke=['粤时代','菁娱','东呈'];
  const find=(provider,name)=>{
    const matches=cards.filter(x=>x.platform===provider&&x.displayName===(provider==='linke'?name+'林客账号':name));
    assert(matches.length===1 && matches[0].status==='ready','账号不唯一或未就绪 '+name);
    return matches[0];
  };
  const last=await storage.read('weekly-last');
  if(action==='inventory'){
    for(const c of cards)console.log(c.platform,c.displayName,c.status,Boolean(await store.readSnapshot(c.id))?'已存登录态':'未存登录态');
    console.log('周报目标已配置',Boolean(last?.base),'仅本地检查，尚未验证在线状态');
    return;
  }
  const laike=cards.filter(x=>x.platform==='laike').map(x=>x.displayName).sort();
  const roster={linke,laike,ids:cards.map(c=>[c.platform,c.displayName,c.id]).sort()};
  assert(laike.length>0 && laike.length===new Set(laike).size);
  if(action==='check'||action==='sync'){
    const base=baseId(last?.base);
    if(action==='sync')assert(day()===config.snapshot,'自动同步仅在本次周五运行');
    py('tables.py',[action==='check'?'check':label],{base,roster,config});
    return;
  }
  assert(action==='export'&&day()===config.snapshot,'仅周五采集当期快照');
  const saved=JSON.parse(readFileSync(join(config.directory,'accounts.json'),'utf8'));
  assert.deepEqual(saved,roster,'账号清单变化，请重新核对');
  const provider=['detail','cooperation','goods'].includes(kind)?'linke':'laike';
  if(regional)assert(label==='汇通百达');
  assert((provider==='linke'&&linke.includes(label))||(laike.includes(label)&&['aigc','product'].includes(kind)));
  assert(label===basename(label)&&!/[:\\\/<>|?*"\u0000-\u001f]/.test(label)&&!/[. ]$/.test(label));
  const account=find(provider,label);
  const directory=join(config.directory,provider,label,kind);
  const receipt=join(directory,'receipt.json'), marker=join(directory,regional?'regions-started.json':'started.json');
  if(existsSync(receipt)){
    const old=JSON.parse(readFileSync(receipt,'utf8'));
    assert(old.id===account.id&&old.kind===kind&&old.snapshotDay===config.snapshot&&old.hash===sha(old.file));
    console.log(label,kind,'原件已校验，跳过重复导出',old.count);return;
  }
  assert(regional||!existsSync(marker),'该项已启动但无完整回执，先核实导出记录，不得重复提交');
  if(kind==='goods'){
    const items=JSON.parse(readFileSync(join(config.directory,'pending-'+label+'.json'),'utf8'));
    if(!items.length){console.log(label,'无需补采');return}
  }
  const auth=await store.readSnapshot(account.id);
  assert(auth,'未保存该账号登录态');
  const restore=await profiles.beginProfileRestore({accountsRoot,accountId:account.id});
  let session;
  try{
    session=await edge.startRestoreEdge({restore,platform:provider,targetUrl:platform.getPlatform(provider).url});
    assert(session.profileDir===restore.temporaryDir,'未取得专用浏览器');
    await platform.restoreAuthState(provider,session,auth);
    const verify=async()=>{
      const p=await accounts.validate(account,session,{expectedState:auth,waitForPage:true});
      assert(p.authenticated,'登录失效');
      if(provider==='linke')assert(p.identityHash&&p.identityHash===auth.identityHash,'林客账号不符');
      else {assert(p.rootAccountId,'来客主体不明');await store.validateLogin(account.id,{rootAccountId:p.rootAccountId,loginIdentity:p.loginIdentity})}
      return p.rootAccountId;
    };
    const rootId=await verify();
    mkdirSync(directory,{recursive:true});
    const stamp={id:account.id,rootId,label,kind,snapshotDay:config.snapshot,start:config.start,end:config.end};
    if(regional&&existsSync(marker)){
      const prev=JSON.parse(readFileSync(marker,'utf8'));
      for(const k in stamp)assert.equal(prev[k],stamp[k]);
    }else writeFileSync(marker,JSON.stringify({...stamp,started:new Date().toISOString()}),{flag:'wx'});
    let result;
    if(regional){
      result=await (await import('./regions.mjs')).regions(session,directory,rootId,label,config);
    }else if(provider==='laike'){
      const {collectAigc,collectProducts}=await import('./laike.mjs');
      const path=kind==='aigc'?'/p/life_creation/aigc':'/p/goods-list';
      await session.cdp.send('Page.navigate',{url:'https://life.douyin.com'+path},session.sessionId);
      await delay(3000);
      result=kind==='aigc'?await collectAigc(session,directory,rootId,label,config):await collectProducts(session,directory,rootId,label);
    }else if(kind==='goods'){
      result=await (await import('./goods.mjs')).collect(session,label,verify,directory,config);
    }else{
      const {worker}=await src('weekly');
      result=await (await import('./linke.mjs')).collect(worker,session,account,kind,directory,config,verify);
    }
    assert(day()===config.snapshot&&await verify()===rootId,'日期或登录身份发生变化');
    assert(result.file&&resolve(result.file)===join(directory,basename(result.file)));
    writeFileSync(receipt,JSON.stringify({...result,...stamp,hash:sha(result.file)}),{flag:'wx'});
    console.log(label,kind,'已下载',result.count);
  }finally{
    if(session?.owned){
      assert(await edge.closeOwnedEdge(session),'独立 Edge 退出未确认');
      console.log('本次独立 Edge 已退出');
      await profiles.discardProfileRestore(restore,{isProfileRunning:input=>accounts.profileRunning(input)});
    }
    else if(session?.reusedBrowser&&session.profileDir===restore.temporaryDir){
      await session.cdp.send('Browser.close');edge.leaveEdgeRunning(session);
    }else if(session)edge.leaveEdgeRunning(session);
  }
}
async function start(){
  const {os_crypt}=JSON.parse(readFileSync(join(home,'Local State'),'utf8'));
  assert(os_crypt);
  writeFileSync(join(scratch,'Local State'),JSON.stringify({os_crypt}));
  await app.whenReady();
  await main();
}
if(!app.requestSingleInstanceLock())app.exit(2);
else start().then(()=>app.quit()).catch(e=>{console.error(String(e.message).replace(/[A-Za-z0-9]{23,}/g,'[已隐藏]').slice(0,280));app.exit(1)});
