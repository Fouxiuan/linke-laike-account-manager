import re
from collections import defaultdict
from decimal import Decimal, InvalidOperation
from hashlib import sha256
from io import BytesIO
from pathlib import Path
from openpyxl import load_workbook


ID = "商家ID"
SUMMARY_FIELDS = {
    "商家经营分": "门店经营分", "支付GMV": "支付GMV", "核销GMV": "核销GMV", "退款GMV": "退款GMV",
    "直播支付GMV": "直播支付GMV", "视频直接支付GMV": "视频直接支付GMV", "服务商预估佣金": "服务商预估佣金",
    "是否动销": "是否动销", "直播核销GMV": "直播核销GMV", "视频核销GMV": "视频核销GMV",
    "扫码动销门店数": "扫码动销门店数", "视频种草支付GMV": "视频种草支付GMV", "视频总支付GMV": "视频总支付GMV",
    "是否参与超值券": "是否参与超值券", "是否配置获客卡专享价": "是否配置获客卡专享价", "核销券数": "核销券数",
}

FIELDS = {
    ID, "商家名称", "商家经营分", "支付GMV", "核销GMV", "退款GMV", "视频直接支付GMV",
    "直播支付GMV", "总预估佣金", "服务商预估佣金", "行业", "合作模式", "达人总预估佣金",
    "类目", "归属城市", "商家分层", "跟进人", "跟进人ID", "是否动销", "支付券数", "核销券数", "退款券数",
    "商家补贴", "扫码核销GMV", "视频核销GMV", "直播核销GMV", "是否参与超值券", "视频退款GMV",
    "扫码动销门店数", "直播退款GMV", "平台补贴", "视频总支付GMV", "超值券支付GMV",
    "获客卡专享价支付GMV", "扫码门店数", "是否配置获客卡专享价", "视频种草支付GMV",
    "达人预估佣金（视频种草成交）", "扫码支付GMV",
}

EXTENDED_FIELDS = {"新增内容数", "新增商品数", "是否上团", "是否开通出单宝",
                   "直播场次数", "直播看播量", "视频投稿数", "视频播放量"}
FIELDS |= EXTENDED_FIELDS
TEXT_FIELDS = {ID, "商家名称", "行业", "合作模式", "类目", "归属城市", "商家分层", "跟进人", "跟进人ID"} | {
    name for name in FIELDS if name.startswith("是否")
}


def read_original(original, *, summary=False):
    data = Path(original["file"]).read_bytes()
    if sha256(data).hexdigest() != original["hash"]:
        raise ValueError("导出原件已变更")
    return read_export(BytesIO(data), original["count"], summary=summary)


def read_export(path, expected, *, summary=False, verify_metrics=False):
    if type(expected) is not int or expected < 0:
        raise ValueError("页面商家数无效")
    book = load_workbook(path, read_only=True, data_only=False)
    try:
        if len(book.worksheets) != 1:
            raise ValueError("工作表数量不唯一")
        sheet = book.worksheets[0]
        sheet.reset_dimensions()
        source = iter(sheet.values)
        header = [str(value or "").strip() for value in next(source, ())]
        if len(header) != len(set(header)) or not {ID, "商家名称"}.issubset(header):
            raise ValueError("商家表头缺失或重复")
        missing = SUMMARY_FIELDS.keys() - set(header) if summary else set()
        if missing:
            raise ValueError("汇总指标列缺失：" + "、".join(sorted(missing)))
        records = {}
        for number, values in enumerate(source, 2):
            if all(value is None for value in values):
                continue
            row = {name: value for name, value in zip(header, values) if name in FIELDS}
            merchant = row[ID]
            if not isinstance(merchant, str) or not re.fullmatch(r"[0-9]{1,32}", merchant):
                raise ValueError(f"第 {number} 行商家 ID 缺失或并非精确文本")
            if merchant in records:
                raise ValueError(f"第 {number} 行商家 ID 重复")
            if any(isinstance(value, str) and value.startswith("=") for value in row.values()):
                raise ValueError(f"第 {number} 行含公式，无法确认原值")
            if summary or verify_metrics:
                for name in SUMMARY_FIELDS.keys() & row.keys():
                    value = row[name]
                    if value is None or (isinstance(value, str) and value.strip() in ("", "-")):
                        continue
                    if name.startswith("是否"):
                        valid = isinstance(value, (str, bool, int)) and not str(value).startswith("#")
                    else:
                        try:
                            amount = Decimal(str(value).strip().replace(",", ""))
                            valid = amount.is_finite() and Decimal(str(float(amount))) == amount
                        except InvalidOperation:
                            valid = False
                    if not valid:
                        raise ValueError(f"第 {number} 行 {name} 指标无法解析")
            records[merchant] = row
        if len(records) != expected:
            raise ValueError(f"页面 {expected} 家，原件 {len(records)} 行")
        return records
    finally:
        book.close()


def merge_exports(exports, choices):
    grouped = defaultdict(dict)
    for account, records in exports.items():
        for merchant, record in records.items():
            grouped[merchant][account] = record
    ready, conflicts = {}, []
    for merchant, sources in grouped.items():
        first = next(iter(sources.values()))
        keys = set().union(*sources.values())
        differing = sorted(key for key in keys if any(row.get(key) != first.get(key) for row in sources.values()))
        if differing and choices.get(merchant) not in sources:
            conflicts.append({"merchant": merchant, "fields": differing, "sources": {
                account: {key: row.get(key) for key in differing} for account, row in sources.items()
            }})
        else:
            ready[merchant] = sources.get(choices.get(merchant), first)
    return ready, conflicts


def cell(value, field):
    if value is None or value == "":
        return None
    kind = field["type"]
    if kind == "text":
        return str(value)
    if kind == "number":
        amount = Decimal(str(value).replace(",", ""))
        if not amount.is_finite() or Decimal(str(float(amount))) != amount:
            raise ValueError(f"{field['name']} 无法精确写入数字列")
        return float(amount)
    if kind == "select":
        if str(value) not in {option["name"] for option in field.get("options", [])}:
            raise ValueError(f"{field['name']} 缺少对应选项")
        return [str(value)]
    raise ValueError(f"{field['name']} 字段类型不支持写入")
