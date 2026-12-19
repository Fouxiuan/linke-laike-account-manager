"""Run offline in the project root. No account, network or production files."""
from datetime import date
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase, main
from unittest.mock import patch
import tables as w


class FridayTest(TestCase):
    def test_calendar_and_matching(self):
        c=w.period(date(2027,1,1))
        self.assertEqual((c['start'],c['end'],c['operator'],c['product']),
                         ('2026-12-25','2026-12-31','12月运营','0101商品数据'))
        master=[{'编号':str(i),w.MASTER_NAME:name,w.CLAIM_ID:mid}
                for i,(name,mid) in enumerate([('同名','a'),('同名',None),('改名','b'),('唯一',None),('错ID','x')])]
        got=w.match(master,w.CLAIM_ID,{'a':['同名'],'b':['原名'],'c':['唯一'],'d':['错ID']})
        self.assertEqual(got,{'0':('a','ID'),'2':('b','ID'),'3':('c','唯一名称')})

    def test_pending_and_online_only(self):
        mid='1234567890123456789'
        m={'编号':'5',w.MASTER_NAME:'甲',w.CLAIM_ID:mid}
        products={'5':{'服务商2':'粤时代'}}
        exports={k:{mid:{'商家名称':'甲'}} for k in w.LINK}
        p=w.pending_lists([m],products,exports)
        self.assertEqual([len(x) for x in p.values()],[1,0,0])
        duplicate={**m,'编号':'6'}
        self.assertFalse(any(w.pending_lists([m,duplicate],{**products,'6':{'服务商2':'其他'}},exports).values()))
        products['5']['上品数量']=0
        self.assertFalse(any(w.pending_lists([m],products,exports).values()))
        c=w.period(date(2026,12,25))
        meta={'status':'在线','dataDay':c['end'],'ids':[mid],'head':[]}
        goods=[{'商品ID':k,'商品状态':v,'归属商家':'甲 ID：'+mid}
               for k,v in [('1','在线'),('1','在线'),('2','下线'),('3','--')]]
        with TemporaryDirectory() as tmp, patch.object(w,'source',return_value=(meta,[],goods)):
            d=Path(tmp)
            w.save(d/'pending-粤时代.json',p['粤时代'])
            self.assertEqual(w.supplement(d,c,{},p)['5']['上品数量'],1)

    def test_product_fill_requires_unchanged_empty_row(self):
        c=w.period(date(2026,12,25))
        cols=['编号','服务商2',*w.COLUMNS['product']]
        spec=[{'name':x,'type':'text'} for x in cols]
        plan={'1':{'编号':'1','门店名字':'甲','服务商2':'粤时代'}}
        changes={'1':{'商家ID':'101','服务商':'粤时代','上品数量':4}}
        class Product:
            table=None
            row=None
            concurrent=False
            updates=0
            def records(self,t,fields):
                if self.row:yield 'r',{k:self.row.get(k) for k in fields}
            def call(self,cmd,*args,body=None):
                if cmd=='base-block-list':return {'blocks':[self.table] if self.table else []}
                if cmd=='table-create':
                    assert not self.table
                    self.table=dict(name=c['product'],id='new',parent_id='folder',type='table')
                    return {'table_id':'new'}
                assert args[1]=='new'
                if cmd=='field-list':return {'fields':spec}
                if cmd=='record-batch-create':
                    self.row=dict(body['create_records'][0])
                    return {'record_id_list':['r']}
                if cmd=='record-get':
                    values=dict(self.row)
                    if self.concurrent:values['上品数量']=0
                    return dict(record_id_list=['r'],fields=cols,data=[[values.get(k) for k in cols]])
                assert cmd=='record-batch-update'
                self.updates+=1
                self.row.update(body['update_records']['r'])
                return {}
        b=Product()
        with TemporaryDirectory() as tmp:
            args=b,c,Path(tmp),{'tables':{'商品数据':'folder'}},'product',plan,spec
            w.persist(*args,write=True)
            with self.assertRaises(AssertionError):w.persist(*args,changes=changes)
            b.concurrent=True
            with self.assertRaises(AssertionError):w.persist(*args,changes=changes,allow_fill=True)
            self.assertEqual(b.updates,0)
            b.concurrent=False
            w.persist(*args,changes=changes,allow_fill=True)
            w.persist(*args,changes=changes,allow_fill=True)
            self.assertEqual(b.updates,1)

    def test_same_week_and_preservation(self):
        class Fake:
            def __init__(self):
                self.data={'log':{'one':{'发布ID':'previous','统计区间':'2026-12-11至2026-12-17','发布状态':'已发布'}},
                           'summary':{str(n):{'编号':str(n),'门店名字':str(n),'人工':'保留','支付GMV':999}
                                      for n in (1,2)}}
                self.writes=[]
            def call(self,cmd,*args,body=None):
                if cmd=='base-block-list':
                    return {'blocks':[dict(id=t,type='table',name=name) for t,name in
                            [('master',w.MASTER_TABLE),('summary','周数据最新汇总'),('log','周数据发布记录')]]}
                t=args[1]
                if cmd=='field-list':
                    names={'编号','门店名字','门店ID','人工','门店数据状态','统计区间',w.SNAP,
                           '视频投稿数','直播场次数',*w.SUMMARY_FIELDS.values(),*(w.SERVICE-w.FIELDS-{'商户ID'})}
                    if t=='detail':names={'编号','门店名字'}
                    if t=='log':names=set(self.data[t]['one'])
                    return {'fields':[dict(name=x,id=x,type='number' if x=='支付GMV' else 'text') for x in names]}
                assert cmd=='record-batch-update' and t in self.data
                for rid,values in body['update_records'].items():
                    assert '人工' not in values
                    self.writes.append(t)
                    self.data[t][rid].update(values)
                return {}
            def records(self,t,cols):
                for rid,row in self.data[t].items():yield rid,{k:row.get(k) for k in cols}

        base=Fake()
        c=w.period(date(2026,12,25))
        s={'tables':{'master':'master','summary':'summary'}}
        weekly={'1':{'门店名字':'1','编号':'1',w.ID:'101','支付GMV':0},'2':{'门店名字':'2','编号':'2'}}
        with TemporaryDirectory() as tmp, patch.object(w,'now',return_value=date(2026,12,25)):
            args=base,c,Path(tmp),s,'detail',weekly,{}
            with self.assertRaises(AssertionError):w.summary(*args,False)
            self.assertFalse(base.writes)
            w.summary(*args,True)
            result=base.data['summary']
            self.assertEqual(result['1']['支付GMV'],0)
            self.assertIsNone(result['2']['支付GMV'])
            self.assertEqual(result['2']['门店数据状态'],'本周无记录')
            self.assertEqual(result['2']['人工'],'保留')
            self.assertEqual(base.data['log']['one']['发布状态'],'已发布')
            base.writes.clear()
            w.summary(*args,False)
            entry=base.data['log']['one']
            original=entry['发布ID']
            entry['发布ID']='other'
            with self.assertRaises(AssertionError):w.summary(*args,False)
            entry['发布ID']=original
            for row in result.values():row['门店ID']='101'
            with self.assertRaises(AssertionError):w.summary(*args,False)
            for row in result.values():row['门店ID']=None
            weekly['1']['支付GMV']=20
            with self.assertRaises(AssertionError):w.summary(*args,True)
            self.assertFalse(base.writes)


if __name__=='__main__':main()
