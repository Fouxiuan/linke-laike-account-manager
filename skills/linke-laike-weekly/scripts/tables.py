"""只读预检、当期表追加、林客按商家 ID 补空、周汇总发布。"""
import json, sys, re, hashlib
from collections import Counter, defaultdict
from decimal import Decimal
from pathlib import Path
from uuid import uuid4
from friday import ROOT, LINK, CN, now, period

if not __debug__:
    raise RuntimeError('请使用未启用优化模式的 Python')
sys.path.insert(0,str(ROOT/'desktop/weekly'))
from feishu import Base, CLAIM_ID, MASTER_TABLE, MASTER_NAME, normalize_name, save, weekly_fields, collection_time
from workbook import FIELDS, ID, SUMMARY_FIELDS, cell, read_original, merge_exports
from cooperation import join_cooperation, sheet_rows, missing
from publication import create_rows, update_rows, publish, log_table, current_record, publication_policy, verify_summary

REF={'aigc':'11月aigc','product':'1120商品数据'}
NAMES={'aigc':'门店名称','product':MASTER_NAME,'detail':MASTER_NAME}
COLUMNS={'aigc':'门店名称 稿件条数 其中视频 已上线 曝光量 总成交金额(元) 总成交订单 AIGC来源 门店ID 服务商 运营状态 运营 是否在跟踪表 门店等级 所属大区'.split(),
         'product':'门店名字 商家ID 服务商 原表上品情况 已上架归属商品数 匹配方式 采集日期 统计范围 核对说明 上品数量 上品数量数据日期'.split()}
SNAP='合作快照日期'
SERVICE=set('商家名称 poi三级类目名称 行业 商户ID 经营类型 合作层级 近30天支付GMV 近30天核销GMV 省-市-区 所属经营单元 具体地址 合作类型 累计合作天数 计划合作天数 服务开始时间 服务结束时间 合作ID 费用状态 收费方式 续约状态 续约单状态 最新评分 最新评语 跟进人（UID/部门）多个跟进人,拼接 最近一条跟进记录'.split())
load=lambda path:json.loads(path.read_text(encoding='utf-8-sig'))
sha=lambda path:hashlib.sha256(path.read_bytes()).hexdigest()
def fields(b,t):
    res=b.call('field-list','--table-id',t)
    rows=res['fields']
    assert not res.get('has_more') and len({x['name'] for x in rows})==len(rows)>0
    return {x['name']:x for x in rows}

def rows(b,t,cols):
    data={}
    for i in range(0,len(cols),35):
        part=list(b.records(t,cols[i:i+35]))
        assert len(part)==len(dict(part)) and (not i or data.keys()==dict(part).keys())
        for rid,row in part:data.setdefault(rid,{}).update(row)
    return data

def index(data):
    result={r['编号']:(rid,r) for rid,r in data.items()}
    assert len(result)==len(data) and all(isinstance(n,str) and n.strip() for n in result),'编号为空或重复'
    return result

def scope(b,c):
    info=b.call('base-get')
    assert (info.get('base') or info.get('app') or info)['name']=='门店抖音代运营进度跟踪总表','Base 不符'
    blocks=b.call('base-block-list')['blocks']
    def one(title,kind='table'):
        hits=[x for x in blocks if x['name']==title and x['type']==kind]
        assert len(hits)==1,'无法唯一定位 '+title
        return hits[0]['id']
    master=one(MASTER_TABLE)
    cols=['编号',MASTER_NAME,CLAIM_ID,'门店id','服务商','上品情况','运营状态','门店等级','所属大区',c['operator']]
    defs=fields(b,master)
    assert not set(cols)-defs.keys(),('总表缺列',set(cols)-defs.keys())
    targets={'master':master,'summary':one('周数据最新汇总'),'周数据':one('周数据','folder'),'商品数据':one('商品数据','folder')}
    specs={}
    for k,title in REF.items():
        ref=one(title)
        targets[k]=ref
        schema=fields(b,ref)
        expected=COLUMNS[k]
        assert set(expected)==set(schema),('参考字段有变化，先核对',title,set(expected)^set(schema))
        specs[k]=[{'name':'编号','type':'text'}]+[{key:schema[n][key] for key in ('name','type','style') if key in schema[n]} for n in expected]
    specs['product'].insert(2,dict(name='服务商2',type='text'))
    master_rows=rows(b,master,cols)
    assert len(master_rows)==next(x['records_count'] for x in blocks if x['id']==master)>0
    index(master_rows)
    return dict(tables=targets,schemas=specs,master=list(master_rows.values()))

def source(d,roster,c,label,kind):
    platform='linke' if kind in ('detail','cooperation','goods') else 'laike'
    folder=d/platform/label/kind
    meta=load(folder/'receipt.json')
    path=Path(meta['file'])
    assert path.resolve().parent==folder.resolve() and sha(path)==meta['hash']
    assert (meta['label'],meta['kind'],meta['snapshotDay'],meta['start'],meta['end'])==(label,kind,c['snapshot'],c['start'],c['end'])
    assert [platform,label+'林客账号' if platform=='linke' else label,meta['id']] in roster['ids']
    if kind=='detail':
        result=read_original(meta,summary=True)
        assert result and all(set(row)==FIELDS for row in result.values())
        return meta,None,result
    if kind=='goods' and meta['count']==0:
        assert load(path)=={'ids':meta['ids'],'day':c['end'],'verifiedCount':0}
        return meta,None,[]
    if kind=='product' and meta.get('source')=='来客已上架分页':
        data=load(path)
        header=list(data[0])
    else:
        header,data=sheet_rows(path)
    count=meta['count']
    if count=='1w+':
        pending=load(folder/'product-pending.json')
        count=int(re.fullmatch(r'共\s*([\d,]+)\s*条记录',pending['total'][0])[1].replace(',',''))
    assert count==len(data)>0,(label,kind,'行数未通过',count,len(data))
    return meta,header,data

def preflight(b,roster,c):
    assert roster['linke']==list(LINK) and len(roster['laike'])>0
    s=scope(b,c)
    log=log_table(b)
    current=current_record(b,log)
    found={x['name'] for x in b.call('base-block-list')['blocks'] if x['type']=='table'}
    print('北京时间',c['start'],c['end'],c['snapshot'],'总表行数',len(s['master']),'运营列',c['operator'])
    print('参考字段',[(k,len(v)) for k,v in s['schemas'].items()],'同期已有表',[c[k] for k in NAMES if c[k] in found])
    print('最新汇总',[(v.get('统计区间'),v.get('发布状态')) for v in current.values()])
    return s

def check_job():
    data=json.load(sys.stdin)
    b,c,roster=Base(data['base']),data['config'],data['roster']
    assert c==period(now())
    command=sys.argv[1]
    current=preflight(b,roster,c)
    if command=='check':return
    run(command,b,c,roster,current)

def text(x):
    if isinstance(x,list):return '、'.join(text(y) for y in x)
    if isinstance(x,dict):return x['name']
    return str(x) if x!=None else ''
def number(x):
    val=Decimal(str(x).strip().replace(',',''))
    assert val.is_finite()
    return val
def integer(x):
    n=number(x)
    assert n==int(n) and n>=0
    return int(n)
def match(master,field,names):
    ids=defaultdict(list)
    ro=defaultdict(list)
    src=defaultdict(set)
    for r in master:
        key=r['编号']
        if r[field]:ids[r[field]].append(key)
        if r[MASTER_NAME]:ro[normalize_name(r[MASTER_NAME])].append(key)
    for k,vs in names.items():
        for v in vs:
            if v:src[normalize_name(v)].add(k)
    byid={v[0]:(k,'ID') for k,v in ids.items() if len(v)==1 and k in names}
    for key,candidates in src.items():
        if not key or len(candidates)!=1 or len(ro[key])!=1:continue
        k=next(iter(candidates))
        n=ro[key][0]
        if k in ids or n in byid:continue
        if any(row[field] for row in master if row['编号']==n):continue
        if len({normalize_name(v) for v in names[k] if v})!=1:continue
        byid[n]=(k,'唯一名称')
    assert len({k for k,_ in byid.values()})==len(byid)
    return byid

def laike_rows(d,c,roster,master,k):
    is_ai=k=='aigc'
    group='门店ID' if is_ai else '商品归属户'
    owner='门店名称' if is_ai else '归属户名称'
    names,sources,values=defaultdict(set),defaultdict(set),defaultdict(dict)
    seen,regional={},set()
    for label in roster['laike']:
        meta,_,items=source(d,roster,c,label,k)
        assert meta['rootId']
        if not is_ai:
            if meta.get('source')=='来客已上架分页':regional.add(label)
            assert meta['snapshot'].startswith(c['snapshot']) and meta['scope']=='团购-已上架；归属户'
            assert meta['rootId']==load(d/'laike'/label/'aigc'/'receipt.json')['rootId']
        else:assert meta['source']=='经营投稿' and meta['status']=='全部'
        for v in items:
            mid=v[group]
            key=v['稿件ID' if is_ai else '商品ID']
            assert isinstance(key,str) and key.strip() and re.fullmatch(r'\d{15,22}',mid)
            if is_ai:
                published=collection_time(str(v['发布时间']))
                assert published and c['start']<=published.astimezone(CN).date().isoformat()<=c['end']
                assert v['稿件状态'] in ('已上线','已下线') and v['体裁'] in ('视频','图文')
                sig=tuple(v[f] for f in [group,'发布时间','体裁','稿件状态','曝光量','总成交订单','总成交金额(元)'])
            else:
                assert v['商品状态']=='在线' and key.isdigit()
                sig=mid
            assert seen.setdefault(key,sig)==sig,'跨账号原件冲突'
            values[mid][key]=v
            names[mid].add(v[owner])
            sources[mid].add(label)
    matches=match(master,'门店id' if is_ai else CLAIM_ID,names)
    assert matches
    result={}
    for row in master:
        n=row['编号']
        r=result[n]={'编号':n,NAMES[k]:row[MASTER_NAME]}
        if not is_ai:r['服务商2']=text(row['服务商']) or None
        if n not in matches:continue
        mid,how=matches[n]
        vs=list(values[mid].values())
        r['服务商']=text(row['服务商'])
        if is_ai:
            money=sum(number(x['总成交金额(元)']) for x in vs)
            assert money==money.quantize(Decimal('0.01'))
            r.update({'门店ID':mid,'稿件条数':len(vs),'其中视频':sum(x['体裁']=='视频' for x in vs),
                '已上线':sum(x['稿件状态']=='已上线' for x in vs),'曝光量':sum(integer(x['曝光量']) for x in vs),
                '总成交订单':sum(integer(x['总成交订单']) for x in vs),'总成交金额(元)':float(money),
                'AIGC来源':'、'.join(sorted(sources[mid])),'是否在跟踪表':'是','运营':text(row[c['operator']])})
            for name in ['运营状态','门店等级','所属大区']:r[name]=text(row[name])
        else:
            stamp=c['snapshot']+'T00:00:00.000+08:00'
            r.update({'商家ID':mid,'已上架归属商品数':len(vs),'上品数量':len(vs),'统计范围':'团购-已上架；归属户；去重商品ID',
                      '原表上品情况':text(row['上品情况']),'匹配方式':'商家ID' if how=='ID' else '缺ID唯一精确归属户名称',
                      '采集日期':stamp,'上品数量数据日期':stamp})
            if regional & sources[mid]:r['核对说明']='、'.join(sorted(regional & sources[mid]))+'按地区分时统计，商品ID去重，未追补采集后的新增商品'
    print(k,'去重后',len(seen),'匹配门店',len(matches))
    return result

def linke_rows(d,c,roster,master):
    exports,contracts,types={},defaultdict(list),{}
    numeric={'近30天支付GMV','近30天核销GMV','累计合作天数','计划合作天数'}
    for label in LINK:
        _,_,merchants=source(d,roster,c,label,'detail')
        exports[label]=merchants
        _,header,services=source(d,roster,c,label,'cooperation')
        assert set(header)==SERVICE,'合作原件字段有变化，请核实'
        joined,rows_,_=join_cooperation(sorted(FIELDS),merchants,header,services)
        extras={name:'number' if name in numeric else 'text' for name in set(joined)-FIELDS}
        assert extras
        types.update(extras)
        for rec in rows_:
            x=dict(zip(joined,rec,strict=True))
            if not missing(x.get('合作ID')) and x[ID] in merchants:contracts[x[ID]].append((label,x))
    metrics='支付GMV 核销GMV 退款GMV 支付券数 核销券数 退款券数 直播支付GMV 视频总支付GMV 服务商预估佣金'.split()
    choices={}
    for conflict in merge_exports(exports,{})[1]:
        mid=conflict['merchant']
        active=[a for a in conflict['sources'] if any(isinstance(exports[a][mid].get(f),(int,float)) and exports[a][mid][f]!=0 for f in metrics)]
        if '粤时代' in conflict['sources'] and normalize_name(exports['粤时代'][mid]['商家名称'])==normalize_name('麗枫酒店（呼和浩特南二环金桥恒大华府店）'):
            choices[mid]='粤时代'
        elif len(active)==1:choices[mid]=active[0]
    ready,conflicts=merge_exports(exports,choices)
    if conflicts:
        save(d/'conflicts.json',conflicts)
        raise ValueError(f'待核实跨账号冲突 {len(conflicts)} 家')
    matches=match(master,CLAIM_ID,{m:{r['商家名称']} for m,r in ready.items()})
    assert matches
    spec=weekly_fields()+[dict(name=n,type=types[n]) for n in sorted(types)]+[dict(name=SNAP,type='text')]
    defs={f['name']:f for f in spec}
    assert len(defs)==len(spec)
    result={}
    for store in master:
        n=store['编号']
        r=result[n]={'编号':n,MASTER_NAME:store[MASTER_NAME],'统计区间':c['start']+'至'+c['end']}
        if n not in matches:continue
        mid=matches[n][0]
        r.update({f:cell(v,defs[f]) for f,v in ready[mid].items() if not missing(v)})
        r.update({'采集日期':c['snapshot']+'T00:00:00.000+08:00','数据来源':'林客'})
        entries=contracts[mid]
        if len(entries)==1 and choices.get(mid,entries[0][0])==entries[0][0]:
            x=entries[0][1]
            r.update({f:cell(x[f],defs[f]) for f in types if not missing(x.get(f))})
            r[SNAP]=c['snapshot']
    print('周表匹配',len(matches),'合作补齐',sum(SNAP in r for r in result.values()))
    return spec,result,exports,types

def pending_lists(master,products,exports):
    used={r['商家ID'] for r in products.values() if r.get('商家ID')}
    occupied=Counter(r[CLAIM_ID] for r in master if r.get(CLAIM_ID))
    names=Counter(normalize_name(r[MASTER_NAME] or '') for r in master)
    result={}
    for label,provider in LINK.items():
        original=exports[label]
        byname=defaultdict(list)
        for mid,row in original.items():byname[normalize_name(row['商家名称'])].append(mid)
        candidates=[]
        for r in master:
            n,name=r['编号'],r[MASTER_NAME]
            x=products[n]
            if not name or x.get('服务商2')!=provider or x.get('商家ID') or x.get('上品数量') is not None:continue
            mid=r[CLAIM_ID]
            if mid and occupied[mid]!=1:continue
            if not mid:
                key=normalize_name(name)
                if not key or names[key]!=1:continue
                suffix=re.search(r'(\d{19})$',name)
                if suffix:key=normalize_name(name[:-19].strip('/').split('/')[-1])
                if len(byname[key])!=1:continue
                mid=byname[key][0]
                if mid in occupied or (suffix and mid!=suffix[1]):continue
            if mid in original and mid not in used:
                candidates.append(dict(number=n,name=name,id=mid,provider=provider,label=original[mid]['商家名称'],byID=bool(r[CLAIM_ID])))
        result[label]=candidates
    freq=Counter(x['id'] for group in result.values() for x in group)
    return {a:[x for x in group if freq[x['id']]==1] for a,group in result.items()}

def supplement(d,c,roster,lists):
    changes={}
    for label,stores in lists.items():
        if not stores:continue
        assert stores==load(d/f'pending-{label}.json')
        meta,_,items=source(d,roster,c,label,'goods')
        assert meta['status']=='在线' and meta['dataDay']==c['end']
        assert sorted(meta['ids'])==sorted(v['id'] for v in stores)
        if meta['head']:assert meta['head']==[str(x['商品ID']) for x in items[:len(meta['head'])]]
        counts=defaultdict(set)
        byid={v['id']:v for v in stores}
        for row in items:
            owners=row['归属商家']
            mids=set(re.findall(r'[:：]\s*(\d{15,22})(?!\d)',owners)) & byid.keys()
            assert mids and row['商品状态'] in ('在线','下线','--')
            pid=str(row['商品ID'])
            assert pid.isdigit()
            for mid in mids:
                assert byid[mid]['label'] in owners
                if row['商品状态']=='在线':counts[mid].add(pid)
        for mid,pids in counts.items():
            x=byid[mid]
            changes[x['number']]={'商家ID':mid,'服务商':x['provider'],'已上架归属商品数':len(pids),'上品数量':len(pids),
                '匹配方式':'商家ID' if x['byID'] else '已核实林客商家ID（总表缺ID）',
                '采集日期':c['snapshot']+'T00:00:00.000+08:00','上品数量数据日期':c['end']+'T00:00:00.000+08:00',
                '统计范围':'林客商品数据；在线；归属商家；店内按商品ID去重',
                '核对说明':label+'林客，'+c['end']+'在线商品，按归属商家ID补录'}
        print(label,'候选',len(stores),'在线匹配',len(counts),'留空',len(stores)-len(counts))
    return changes

def clean(r):
    return {k:v for k,v in r.items() if v is not None and v!=''}

def compare(actual,expected,cols):
    for k in cols:
        a,v=actual[k],expected.get(k)
        if k in ('采集日期','上品数量数据日期') and v:
            assert collection_time(a)==collection_time(v)!=None,('日期不符',expected.get('编号'),k)
        else:assert a==v or (a in (None,'') and v in (None,'')),('值不符',expected.get('编号'),k)

def persist(b,c,d,s,k,planned,spec,write=False,changes=None,allow_fill=False):
    # Only create a new dated table, or resume the exact table and plan this batch owns.
    title=c[k]
    parent=s['tables']['商品数据' if k=='product' else '周数据']
    marker=d/(k+'-table.json')
    digest=hashlib.sha256(json.dumps([planned,spec],sort_keys=True).encode()).hexdigest()
    def lookup():
        matches=[x for x in b.call('base-block-list')['blocks'] if x['name']==title]
        assert len(matches)<=1,'存在多张同名表'
        return matches[0] if matches else None
    old=lookup()
    if not marker.exists():
        assert not old and write,'已有同名表，未持有本批建表回执，请先核对'
        save(marker,dict(digest=digest))
        result=b.call('table-create','--name',title,'--fields',json.dumps(spec,ensure_ascii=False))
        tid=result.get('table_id') or result.get('table',{}).get('id')
        assert tid and tid not in s['tables'].values()
        save(marker,dict(digest=digest,id=tid))
        old=lookup()
    info=load(marker)
    assert old and info['digest']==digest and old['id']==info.get('id') and old['type']=='table'
    t=old['id']
    if old.get('parent_id')!=parent:
        assert write and not info.get('complete')
        b.call('base-block-move','--block-id',t,'--parent-id',parent)
        assert lookup()['parent_id']==parent
    schema=fields(b,t)
    assert all(schema[x['name']]['type']==x['type'] for x in spec)
    cols=[x['name'] for x in spec]
    def actual():
        return index(rows(b,t,cols))
    got=actual()
    assert got.keys()<=planned.keys()
    if info.get('pending'):
        assert set(info['pending'])<=got.keys(),'追加回执不明，停止重试'
    absent=[n for n in planned if n not in got]
    if absent:
        assert write and not info.get('complete')
        for offset in range(0,len(absent),200):
            group=absent[offset:offset+200]
            info['pending']=group
            save(marker,info)
            create_rows(b,t,[clean(planned[n]) for n in group])
        got=actual()
    assert got.keys()==planned.keys()
    patch={}
    for n,(rid,row) in got.items():
        base=planned[n]
        extra=(changes or {}).get(n,{})
        if extra and not row.get('商家ID'):
            assert k=='product' and extra['服务商']==row['服务商2'] and all(row[f] is None for f in COLUMNS[k][1:])
            compare(row,base,cols)
            patch[rid]=extra
        else:compare(row,{**base,**extra},cols)
    if patch:
        assert allow_fill,'仍有商品待补空，回读阶段不会写入'
        assert len(patch)==len({x['商家ID'] for x in patch.values()})
        ids=list(patch)
        for off in range(0,len(ids),100):
            group=ids[off:off+100]
            fresh=b.call('record-get','--table-id',t,*[p for f in cols for p in ('--field-id',f)],body={'record_id_list':group})
            assert set(fresh['record_id_list'])==set(group) and set(cols)<=set(fresh['fields'])
            for rid,vs in zip(fresh['record_id_list'],fresh['data'],strict=True):
                v=dict(zip(fresh['fields'],vs,strict=True))
                assert got[v['编号']][0]==rid
                compare(v,got[v['编号']][1],cols)
            update_rows(b,t,{rid:patch[rid] for rid in group})
        after=actual()
        assert after.keys()==got.keys()
        for n,(rid,x) in after.items():
            assert rid==got[n][0]
            compare(x,{**got[n][1],**patch.get(rid,{})},cols)
    if write:save(marker,dict(id=t,digest=digest,complete=True))
    print('回读一致',title,len(got),'本次补空',len(patch),flush=True)
    return t

def summary(b,c,d,s,week,weekly,types,commit):
    log=log_table(b)
    previous=current_record(b,log)
    action=publication_policy(previous,c,None)
    assert action!='first','首次发布需确认，不自动覆盖'
    t=s['tables']['summary']
    defs=fields(b,t)
    actual=rows(b,t,list(defs))
    metrics={**SUMMARY_FIELDS,'视频投稿数':'视频投稿数','直播场次数':'直播场次数'}
    service=SERVICE-FIELDS-{'商户ID'}
    assert set(types)<=service
    managed={'编号',MASTER_NAME,'门店ID','统计区间','门店数据状态',SNAP,*metrics.values(),*service}
    assert managed<=defs.keys(),('汇总缺列',managed-defs.keys())
    assert all(defs[k]['type'] in ('text','number') for k in managed)
    fixed={'编号',MASTER_NAME,'门店ID'}
    manual=[name for name,v in defs.items() if name not in managed and v['type'] not in ('formula','lookup','created_at','updated_at','created_by','updated_by')]
    wanted,changes,adds=[],{},[]
    freq=Counter(x['编号'] for x in actual.values())
    store_ids=defaultdict(set)
    for x in actual.values():
        if x['门店ID']:store_ids[x['门店ID']].add(x['编号'])
    namecount=Counter(normalize_name(x[MASTER_NAME] or '') for x in weekly.values())
    stats=Counter()
    def build(n,old):
        src=weekly.get(n,{})
        if (store_ids.get(src.get(ID),set())-{n}) or (old and (
                freq[n]!=1 or normalize_name(old[MASTER_NAME] or '')!=normalize_name(src.get(MASTER_NAME) or '')
                or old['门店ID'] not in (None,'',src.get(ID)))):
            src={}
        status='本周有记录' if src.get(ID) else '本周无记录' if n in weekly else '不在范围'
        stats[status]+=1
        values={k:old.get(k) for k in fixed} if old else {'编号':n,MASTER_NAME:weekly[n][MASTER_NAME],'门店ID':src.get(ID)}
        values.update({'统计区间':c['start']+'至'+c['end'],'门店数据状态':status})
        values.update({target:cell(src.get(f),defs[target]) if not missing(src.get(f)) else None for f,target in metrics.items()})
        values.update({name:src.get(name) for name in [*service,SNAP]})
        return values
    for rid,x in actual.items():
        v=build(x['编号'],x)
        wanted.append({'recordId':rid,'fields':v})
        delta={k:y for k,y in v.items() if x[k]!=y}
        if delta:changes[rid]=delta
    for n in weekly.keys()-freq.keys():
        name=normalize_name(weekly[n].get(MASTER_NAME) or '')
        if not name:continue
        assert namecount[name]==1 or weekly[n].get(ID),'汇总新增同名门店缺商家ID'
        adds.append(clean(build(n,None)))
    assert stats['本周有记录']>0
    print('汇总预检',action,dict(stats),'更新',len(changes),'新增',len(adds),flush=True)
    if action=='same':
        saved=load(d/'published.json')
        assert saved['publicationId']==next(iter(previous.values()))['发布ID'],'发布 ID 已改变'
        assert saved['scope']['detailTable']==week and saved['scope']['summaryTable']==t
        assert not changes and not adds,'已发布周有变化，需用户确认后再重发'
        return
    assert commit,'汇总尚未发布，回读阶段不会写入'
    st=d/'publication.json'
    assert now().isoformat()==c['snapshot'] and not st.exists()
    state=dict(scope=dict(detailTable=week,masterTable=s['tables']['master'],summaryTable=t,start=c['start'],end=c['end']),
               inputs=dict(start=c['start'],end=c['end']),managedSchema={k:defs[k] for k in managed},
               creatableFields={k:defs[k]['type'] for k in managed-fixed},expectedRows=wanted,
               patch=dict(creates=adds,updates=changes),log=log,previous=previous,record=next(iter(previous)),
               publicationId=str(uuid4()),status='更新中')
    assert current_record(b,log)==previous and actual==rows(b,t,list(defs)),'发布前汇总发生变化'
    save(d/'summary-before.json',actual)
    save(st,state)
    result=publish(b,state,log,lambda kind,state:save(st,state))
    verify_summary(b,state)
    if manual:
        after=rows(b,t,manual)
        assert all(after[rid][k]==v[k] for rid,v in actual.items() for k in manual),'人工列有变动，请复核'
    save(d/'published.json',result)
    print('汇总回读通过',result['status'])

def run(cmd,b,c,roster,current):
    assert cmd in ('init','plan','create','fill','publish','verify')
    assert now().isoformat()==c['snapshot']
    d=Path(c['directory'])
    d.mkdir(exist_ok=True,parents=True)
    seed=d/'baseline.json'
    if cmd=='init' and not seed.exists():
        blocks=b.call('base-block-list')['blocks']
        assert not any(x['name'] in [c[k] for k in NAMES] for x in blocks),'同期已有表，不能重复采集或建表'
        assert publication_policy(current_record(b,log_table(b)),c,None)=='next','期次不符，先核查发布记录'
        save(seed,current)
        save(d/'accounts.json',roster)
    s=load(seed)
    assert load(d/'accounts.json')==roster and s==current,'名册、账号或参考字段变化，需复核'
    if cmd=='init':return
    master=s['master']
    spec,weekly,exports,types=linke_rows(d,c,roster,master)
    plans={'detail':weekly,**{k:laike_rows(d,c,roster,master,k) for k in REF}}
    lists=pending_lists(master,plans['product'],exports)
    for label,items in lists.items():
        print(label,'待补采',len(items))
        dest=d/f'pending-{label}.json'
        if dest.exists():assert items==load(dest)
        else:save(dest,items)
    if cmd=='plan':return
    changes=supplement(d,c,roster,lists) if cmd in ('fill','publish','verify') else {}
    tables={}
    for k in ('detail','aigc','product'):
        tables[k]=persist(b,c,d,s,k,plans[k],spec if k=='detail' else s['schemas'][k],cmd=='create',
                          changes if k=='product' else {},allow_fill=cmd=='fill')
    if cmd in ('fill','publish','verify'):
        if cmd=='fill':save(d/'verified.json',{'ids':tables,'supplement':len(changes)})
        if cmd in ('publish','verify'):
            summary(b,c,d,s,tables['detail'],weekly,types,cmd=='publish')

if __name__=='__main__':check_job()
