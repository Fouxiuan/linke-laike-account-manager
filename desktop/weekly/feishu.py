import json
import os
import re
import shutil
import subprocess
import tempfile
import unicodedata
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from workbook import ID, cell


def save(path, data):
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    os.replace(temporary, path)


class Base:
    def __init__(self, token):
        self.token = token

    def call(self, command, *args, body=None):
        binary = shutil.which("lark-cli.exe") or shutil.which("lark-cli")
        if binary and Path(binary).suffix.lower() not in {".cmd", ".bat", ".ps1"}:
            executable = [binary]
        else:
            script = Path(os.environ["APPDATA"], "npm/node_modules/@larksuite/cli/scripts/run.js")
            if not script.is_file():
                raise ValueError("未找到已登录的飞书 CLI")
            executable = [shutil.which("node.exe") or "node", str(script)]
        with tempfile.TemporaryDirectory() as directory:
            flags = [*args]
            if body is not None:
                Path(directory, "request.json").write_text(json.dumps(body, ensure_ascii=False), encoding="utf-8")
                flags += ["--json", "@request.json"]
            result = subprocess.run([*executable, "base", "+" + command, "--as", "user",
                                     "--base-token", self.token, "--format", "json", *flags], cwd=directory, capture_output=True,
                                    timeout=150, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        try:
            response = json.loads((result.stdout or result.stderr).decode("utf-8-sig"))
        except (UnicodeError, ValueError):
            raise ValueError(f"飞书 {command} 未返回有效回执，请核对权限和网络") from None
        if result.returncode or response.get("ok") is not True:
            failure = response.get("error", {})
            raise ValueError(f"飞书 {command} 失败：{failure.get('message', '请核对权限及配置')}")
        return response["data"]

    def records(self, table, fields):
        offset = 0
        flags = [item for field in fields for item in ("--field-id", field)]
        while True:
            page = self.call("record-list", "--table-id", table, "--offset", str(offset), "--limit", "200", *flags)
            for record, values in zip(page["record_id_list"], page["data"], strict=True):
                yield record, dict(zip(page["fields"], values, strict=True))
            if page.get("has_more") is False:
                break
            if page.get("has_more") is not True or not page["data"]:
                raise ValueError("飞书分页不完整")
            offset += len(page["data"])


def week_name(start, end):
    return f"{start:%m%d}-{end:%m%d}周数据"


def target_table(base, start, end, journal, checkpoint):
    blocks = base.call("base-block-list")["blocks"]
    folders = [item["id"] for item in blocks if item["name"] == "周数据" and item["type"] == "folder"]
    if len(folders) != 1:
        raise ValueError("无法唯一定位周数据目录")
    folder = folders[0]
    tables = [item for item in blocks if item["type"] == "table"]
    title = week_name(start, end)
    found = [item for item in tables if item["name"] == title and item.get("parent_id") == folder]
    if len(found) > 1:
        raise ValueError("目录中存在重名周表")
    table = journal.get("table")
    if found and table and found[0]["id"] != table:
        raise ValueError("目标周表发生变化")
    if found:
        return found[0]["id"]
    if not table:
        if journal.get("copy_pending"):
            raise ValueError("建表回执不确定，请在飞书核对新表并移入周数据目录")
        days_since_friday = (start.weekday() - 4) % 7
        for days in (1, days_since_friday + 1):
            previous_end = start - timedelta(days=days)
            previous_start = previous_end - timedelta(days=6)
            previous = [item for item in tables if item["name"] == week_name(previous_start, previous_end)
                        and item.get("parent_id") == folder]
            if previous:
                break
        if len(previous) != 1:
            raise ValueError("未找到唯一的紧邻上一期周表")
        periods = {row.get("统计区间") for _, row in base.records(previous[0]["id"], ["统计区间"])}
        if periods != {f"{previous_start}至{previous_end}"}:
            raise ValueError("上一期周表的完整年份或区间不符")
        journal["copy_pending"] = True
        checkpoint()
        copied = base.call("table-copy", "--table-id", previous[0]["id"], "--name", title, "--range", "schema")
        table = copied.get("table_id") or copied.get("table", {}).get("id")
        if not table:
            raise ValueError("未取得新周表 ID，请核对复制结果")
        journal.update(table=table, created=True)
        checkpoint()
    base.call("base-block-move", "--block-id", table, "--parent-id", folder)
    return table


def sync(base, ready, job, journal, checkpoint):
    start, end = map(date.fromisoformat, [job["start"], job["end"]])
    table = target_table(base, start, end, journal, checkpoint)
    sync_rows(base, table, ready, job, journal, checkpoint)
    return {"status": "verified", "table": table, "verifiedRows": len(ready)}


SUMMARY_FIELDS = {
    "商家经营分": "门店经营分", "支付GMV": "支付GMV", "核销GMV": "核销GMV", "退款GMV": "退款GMV",
    "直播支付GMV": "直播支付GMV", "视频直接支付GMV": "视频直接支付GMV", "服务商预估佣金": "服务商预估佣金",
    "是否动销": "是否动销", "直播核销GMV": "直播核销GMV", "视频核销GMV": "视频核销GMV",
    "扫码动销门店数": "扫码动销门店数", "视频种草支付GMV": "视频种草支付GMV", "视频总支付GMV": "视频总支付GMV",
    "是否参与超值券": "是否参与超值券", "是否配置获客卡专享价": "是否配置获客卡专享价", "核销券数": "核销券数",
}


def normalize_name(name):
    return "".join(char for char in unicodedata.normalize("NFKC", name).casefold().replace("麗", "丽")
                   if not char.isspace() and unicodedata.category(char)[0] not in {"P", "S", "Z", "C"})


BEIJING = timezone(timedelta(hours=8))


def collection_time(value):
    try:
        if isinstance(value, str):
            parsed = datetime.fromisoformat(value)
            return parsed if parsed.tzinfo else parsed.replace(tzinfo=BEIJING)
        if type(value) in (int, float):
            return datetime.fromtimestamp(value / 1000, tz=timezone.utc)
    except (ValueError, OverflowError, OSError):
        pass
    return None


def same_cell(field, actual, intended):
    if field == "采集日期":
        expected_time = collection_time(intended)
        return expected_time is not None and collection_time(actual) == expected_time
    return not isinstance(actual, bool) and actual == intended


def sync_rows(base, table, ready, job, journal, checkpoint):
    end = date.fromisoformat(job["end"])
    period = f"{job['start']}至{end}"
    schema = {field["name"]: field for field in base.call("field-list", "--table-id", table)["fields"]}
    inputs = set().union(*(row.keys() for row in ready.values()))
    required = inputs | {ID, "统计区间", "数据来源", "采集日期", "省区", "服务商", "运营"}
    if required - schema.keys() or schema[ID]["type"] != "text":
        raise ValueError("目标周表缺少必要字段或商家 ID 并非文本")
    if any(schema[key]["type"] != expected for key, expected in (
        ("统计区间", "text"), ("数据来源", "text"), ("采集日期", "datetime")
    )):
        raise ValueError("统计区间、数据来源或采集日期的字段类型发生变化")
    if any(schema[name]["type"] != "lookup" for name in ("运营", "省区", "服务商")):
        raise ValueError("周表查找引用类型异常")
    projection = sorted((inputs | {ID, "统计区间", "数据来源", "采集日期"}))

    def read_rows():
        rows = {}
        for record, fields in base.records(table, projection):
            if fields.get("统计区间") != period or not fields.get(ID) or fields[ID] in rows:
                raise ValueError("目标表年份、区间、商家主键或唯一性异常")
            rows[fields[ID]] = (record, fields)
        return rows

    existing = read_rows()
    if not existing and not journal.get("created"):
        raise ValueError("已有空周表无法核对年份，请先在表中确认完整统计区间")
    operator = schema["运营"]
    month = f"{end.month}月运营"
    master = base.call("field-list", "--table-id", operator["from"])["fields"]
    selected = next((field["name"] for field in master if field["id"] == operator["select"]), operator["select"])
    if selected != month:
        if not re.fullmatch(r"(?:[1-9]|1[0-2])月运营", selected):
            raise ValueError("运营引用与既有月份格式不符")
        if month not in {field["name"] for field in master}:
            raise ValueError(f"门店主表缺少{month}")
        writable = {key: operator[key] for key in ("type", "name", "from", "where", "aggregate", "description")
                    if operator.get(key) is not None}
        base.call("field-update", "--table-id", table, "--field-id", operator["id"], "--yes", "--i-have-read-guide",
                  body={**writable, "select": month})
    creates, updates, expected = [], {}, {}
    for merchant, row in ready.items():
        record, old = existing.get(merchant, (None, {}))
        source = old.get("数据来源") or ""
        if not isinstance(source, str):
            raise ValueError("数据来源字段类型异常")
        values = {key: cell(value, schema[key]) for key, value in row.items() if value not in (None, "")}
        values.update({"统计区间": period, "数据来源": source if "林客" in source.split("+") else "+".join(filter(None, [source, "林客"]))})
        timestamp = collection_time(old.get("采集日期"))
        values["采集日期"] = (old["采集日期"] if timestamp and timestamp.astimezone(BEIJING).date().isoformat() == job["collected"]
                            else job["collected"] + "T00:00:00+08:00")
        expected[merchant] = values
        if record:
            delta = {key: value for key, value in values.items() if not same_cell(key, old.get(key), value)}
            if delta:
                updates[record] = delta
        else:
            creates.append(values)
    pending = set(journal.get("pending", []))
    missing = pending - existing.keys()
    if missing and not job.get("confirmedMissing"):
        raise ValueError("上次新增回执不确定，飞书尚未查齐该批商家，请核对后重试")
    journal["added"] = journal.get("added", 0) + len(pending & existing.keys())
    journal["pending"] = []
    if pending:
        checkpoint()
    for offset in range(0, len(creates), 200):
        batch = creates[offset:offset + 200]
        journal["pending"].extend(row[ID] for row in batch)
        checkpoint()
        ack = base.call("record-batch-create", "--table-id", table, body={"create_records": batch})
        ids = ack.get("record_id_list")
        if (not isinstance(ids, list) or len(ids) != len(batch)
                or any(not isinstance(record, str) or not record for record in ids)
                or len(set(ids)) != len(ids) or ack.get("ignored_fields")):
            raise ValueError("新增回执数量或字段异常，请先核对周表")
    keys = list(updates)
    for offset in range(0, len(keys), 200):
        batch = {key: updates[key] for key in keys[offset:offset + 200]}
        ack = base.call("record-batch-update", "--table-id", table, body={"update_records": batch})
        if ack.get("ignored_fields"):
            raise ValueError("飞书忽略了部分更新字段，请核对周表")
        journal["updated"] = journal.get("updated", 0) + len(batch)
        checkpoint()
    actual = read_rows() if creates or updates else existing
    for merchant, intended in expected.items():
        if merchant not in actual:
            raise ValueError(f"周表回读缺少商家 {merchant}")
        fields = actual[merchant][1]
        for key, value in intended.items():
            if not same_cell(key, fields.get(key), value):
                raise ValueError(f"周表回读不一致：商家 {merchant}「{key}」")
    if journal["pending"]:
        journal["added"] += len(journal["pending"])
        journal["pending"] = []
        checkpoint()
    return {"added": len(creates), "updated": len(updates)}
