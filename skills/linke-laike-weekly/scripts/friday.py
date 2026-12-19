"""北京时间周五的批次范围。默认仅打印计划，不接触业务系统。"""
from datetime import datetime, date, timedelta, timezone
from pathlib import Path
import argparse
import json
import sys

CN = timezone(timedelta(hours=8))
ROOT = Path.cwd()
LINK = {'粤时代':'粤时代', '菁娱':'菁娱', '东呈':'明睿'}
def period(day):
    friday = day - timedelta(days=(day.weekday()-4)%7)
    start, end = friday-timedelta(days=7), friday-timedelta(days=1)
    name = f'{start:%m%d}-{end:%m%d}'
    return dict(start=str(start), end=str(end), snapshot=str(friday),
                detail=name+'周数据', aigc=name+'AIGC', product=f'{friday:%m%d}商品数据',
                operator=f'{end.month}月运营', directory=str(ROOT/'.local'/'friday'/str(friday)))

def now():
    return datetime.now(CN).date()

if __name__ == '__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--as-of', type=date.fromisoformat, default=now())
    result=period(parser.parse_args().as_of)
    print(json.dumps(result,ensure_ascii=False,indent=2))
