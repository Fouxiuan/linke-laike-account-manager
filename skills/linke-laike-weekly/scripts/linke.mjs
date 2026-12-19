import {join,basename} from 'node:path';
import {existsSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import assert from 'node:assert/strict';

// Use the project's weekly worker with an isolated Edge session instead of a WebContents.
export async function collect(worker,{cdp,sessionId},account,kind,dir,dates,verify){
  const cooperation=kind==='cooperation';
  const send=(method,params={})=>cdp.send(method,params,sessionId);
  await send('Network.enable');
  await cdp.send('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:dir,eventsEnabled:true});
  let generation=0,listing,ready=false,arm,guid,progress;
  const requests=new Map();
  const off=cdp.on(async ({method,sessionId:s,params:p})=>{
    if(method==='Browser.downloadWillBegin'&&arm?.frame===p.frameId&&p.suggestedFilename===arm.name)guid=p.guid;
    if(method==='Browser.downloadProgress'&&guid===p.guid)progress=p.state;
    if(s!==sessionId||cooperation)return;
    if(method==='Network.responseReceived'&&p.response.status===200){
      const u=new URL(p.response.url);
      if(u.origin==='https://www.life-partner.cn'&&['/data/life_partner/center/merchant/v3/list_panel','/data/life_partner/download/center/v3/list_panel'].includes(u.pathname)){
        requests.set(p.requestId,{generation,merchant:u.pathname.includes('/merchant/')});
      }
    }
    if(method!=='Network.loadingFinished'||!requests.has(p.requestId))return;
    const req=requests.get(p.requestId);requests.delete(p.requestId);
    if(req.merchant){ready=true;return}
    try{
      const r=await send('Network.getResponseBody',{requestId:p.requestId});
      const obj=JSON.parse(r.base64Encoded?Buffer.from(r.body,'base64').toString():r.body);
      if(req.generation===generation&&obj.code===0&&Array.isArray(obj.data)){
        listing=obj.data.filter(v=>typeof v.file_name==='string').map(v=>({name:v.file_name.replace(/\.xlsx$/i,''),url:v.file_url}));
      }
    }catch{ /* The worker can also read the visible export records. */ }
  });
  async function rpc(m){
    switch(m.kind){
      case 'verify':await verify();return true;
      case 'cooperationStage':case 'markCooperationExport':return true;
      case 'reload':await send('Page.reload',{ignoreCache:true});return true;
      case 'escapeCooperationRecords':
        for(const type of ['keyDown','keyUp'])await send('Input.dispatchKeyEvent',{type,key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
        return true;
      case 'pointer':
        for(const type of ['mouseMoved','mousePressed','mouseReleased'])await send('Input.dispatchMouseEvent',{type,...m.point,button:type==='mouseMoved'?'none':'left',clickCount:1});
        return true;
      case 'evaluate':
        return send('Runtime.evaluate',{expression:"location.origin==='https://www.life-partner.cn' && ("+m.expression.trim().replace(/;$/,'')+")",returnByValue:true,awaitPromise:true,timeout:12000});
      case 'resetCount':ready=false;requests.clear();return true;
      case 'countsReady':return ready;
      case 'resetRecords':generation++;listing=null;return true;
      case 'records':return listing?.map(r=>r.name)??null;
      case 'arm':{
        const name=m.filename.endsWith('.xlsx')?m.filename:m.filename+'.xlsx';
        assert(name===basename(name)&&!existsSync(join(dir,name))&&m.count>0);
        assert(cooperation?name==='服务中合作明细'+dates.snapshot.replaceAll('-','')+'.xlsx':/^商家列表[\d_ -]+\.xlsx$/u.test(name));
        arm={frame:(await send('Page.getFrameTree')).frameTree.frame.id,name};
        const links=listing?.filter(v=>v.name===name.slice(0,-5));
        if(links?.length!==1||!links[0].url)return false;
        const url=new URL(links[0].url);
        assert(url.protocol==='https:'&&/(^|\.)(douyinstatic\.com|life-partner\.cn|bytecdn\.cn|bytedance\.net|volces\.com)$/.test(url.hostname));
        await send('Runtime.evaluate',{expression:"(()=>{const a=document.createElement('a');a.href="+JSON.stringify(url.href)+";a.download="+JSON.stringify(name)+";a.click()})()"});
        return true;
      }
      case 'download':
        for(let i=0;i<180;i++){
          assert(progress!=='canceled','下载被取消');
          if(progress==='completed'&&existsSync(join(dir,arm.name)))return join(dir,arm.name);
          await delay(500);
        }
        throw Error('未收到指定原件，核对导出记录');
      default:throw Error('未知周报请求 '+m.kind);
    }
  }
  try{
    return await worker({mode:'export',account:account.id,start:dates.start,end:dates.end,cooperation},rpc,360000);
  }finally{
    off();
    await cdp.send('Browser.setDownloadBehavior',{behavior:'default'}).catch(()=>{});
  }
}
