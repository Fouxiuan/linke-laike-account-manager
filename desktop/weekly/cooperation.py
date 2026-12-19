import re
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
from hashlib import sha256
from io import BytesIO
from pathlib import Path

from openpyxl import Workbook, load_workbook
from openpyxl.utils import get_column_letter

from workbook import FIELDS, ID, read_original


def sheet_rows(source):
    book = load_workbook(source, read_only=True)
    try:
        if len(book.worksheets) != 1:
            raise ValueError("导出原件工作表数量不符")
        sheet = book.active
        sheet.reset_dimensions()
        values = iter(sheet.values)
        header = next(values, ())
        if not all(isinstance(name, str) and name for name in header) or len(header) != len(set(header)):
            raise ValueError("原件字段缺失或重名")
        rows = []
        for row in values:
            if not any(value is not None for value in row):
                continue
            if len(row) > len(header) and any(value is not None for value in row[len(header):]):
                raise ValueError("原件存在无表头的数据列")
            rows.append(dict(zip(header, row + (None,) * (len(header) - len(row)))))
        return header, rows
    finally:
        book.close()


def missing(value):
    return value is None or isinstance(value, str) and value.strip() in {"", "-"}


def normalized_value(field, value):
    if missing(value):
        return None if value == "" else value
    if field in ("服务开始时间", "服务结束时间") and isinstance(value, str):
        try:
            return date.fromisoformat(value)
        except ValueError:
            return value
    if field in ("近30天支付GMV", "近30天核销GMV", "累计合作天数", "计划合作天数", "最新评分") and isinstance(value, str):
        try:
            amount = Decimal(value.replace(",", ""))
            if amount.is_finite() and len(amount.as_tuple().digits) <= 15 and -307 <= amount.adjusted() <= 307:
                return int(amount) if amount == amount.to_integral_value() else float(amount)
        except InvalidOperation:
            pass
    return value


def join_cooperation(merchant_fields, merchants, service_fields, services):
    if set(merchant_fields) != FIELDS or not {"商户ID", "合作ID"} <= set(service_fields):
        raise ValueError("全指标商家明细或服务中合作的关键字段不齐")
    groups = {}
    contracts = set()
    for row in services:
        merchant, contract = row.get("商户ID"), row.get("合作ID")
        if not isinstance(merchant, str) or not re.fullmatch(r"[0-9]{1,32}", merchant):
            raise ValueError("合作原件的商户 ID 无法精确确认")
        if contract is not None and (not isinstance(contract, str) or
                                     not re.fullmatch(r"[0-9]{1,32}", contract) or contract in contracts):
            raise ValueError("合作原件的合作 ID 无法精确确认或发生重复")
        if contract is not None:
            contracts.add(contract)
        groups.setdefault(merchant, []).append(row)
    aliases = {field: field for field in service_fields if field in merchant_fields}
    aliases["商户ID"] = ID
    pairs = [(merchants[key], row) for key in merchants.keys() & groups.keys() for row in groups[key]]
    if pairs and "合作类型" in service_fields and all(
        missing(merchant["合作模式"]) or missing(service["合作类型"]) or merchant["合作模式"] == service["合作类型"]
        for merchant, service in pairs
    ):
        aliases["合作类型"] = "合作模式"
    extra = [field for field in service_fields if field not in aliases]
    headers = [ID, "商家名称", *extra, *(field for field in merchant_fields if field not in (ID, "商家名称"))]
    rows = []
    for merchant in dict.fromkeys([*merchants, *groups]):
        detail = merchants.get(merchant, {})
        for service in groups.get(merchant, [{}]):
            combined = {**detail, **{field: service.get(field) for field in extra}}
            for source, target in aliases.items():
                if missing(combined.get(target)) and not missing(service.get(source)):
                    combined[target] = service[source]
            rows.append([normalized_value(field, combined.get(field)) for field in headers])
    return headers, rows, {
        "merchantCount": len(merchants), "cooperationCount": len(services),
        "matched": len(merchants.keys() & groups.keys()), "merchantOnly": len(merchants.keys() - groups.keys()),
        "cooperationOnly": len(groups.keys() - merchants.keys()), "rows": len(rows), "columns": len(headers),
    }


def export_combined(job):
    merchants = read_original(job["merchant"])
    merchant_fields, _ = sheet_rows(job["merchant"]["file"])
    if job["cooperation"]["count"] == 0 and job["cooperation"]["file"] is None:
        service_fields, services = ("商户ID", "合作ID"), []
    else:
        raw = Path(job["cooperation"]["file"]).read_bytes()
        if sha256(raw).hexdigest() != job["cooperation"]["hash"]:
            raise ValueError("服务中合作原件已变更")
        service_fields, services = sheet_rows(BytesIO(raw))
    if len(services) != job["cooperation"]["count"]:
        raise ValueError("服务中合作原件行数与页面合作数不一致")
    headers, rows, counts = join_cooperation(merchant_fields, merchants, service_fields, services)
    directory = Path(job["directory"])
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / "商家明细与服务中合作合并.xlsx"
    book = Workbook()
    try:
        sheet = book.active
        sheet.title = "合并明细"
        sheet.append([f"商家明细统计期 {job['start']} 至 {job['end']}"])
        sheet.append([f"服务中合作快照 {job['cooperation']['date']}"])
        sheet.append(headers)
        for row in rows:
            sheet.append(row)
            for item in sheet[sheet.max_row]:
                if isinstance(item.value, str):
                    item.data_type = "s"
        sheet.freeze_panes = "C4"
        sheet.auto_filter.ref = f"A3:{get_column_letter(len(headers))}{len(rows) + 3}"
        for offset, field in enumerate(headers, 1):
            sheet.column_dimensions[get_column_letter(offset)].width = 48 if field == "商家名称" else max(20, len(field) * 2 + 4)
        with path.open("xb") as stream:
            book.save(stream)
    finally:
        book.close()
    check = load_workbook(path, read_only=True)
    try:
        actual = list(check.active.values)[2:]
        expected = [tuple(headers), *(tuple(datetime.combine(value, datetime.min.time()) if type(value) is date else value
                                           for value in row) for row in rows)]
        if actual != expected:
            raise ValueError("合并 Excel 回读与合并结果不一致")
    finally:
        check.close()
    return {"file": str(path), **counts}
