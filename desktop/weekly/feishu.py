import json
import os
import re
import shutil
import subprocess
import tempfile
import unicodedata
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from workbook import EXTENDED_FIELDS, FIELDS, ID, SUMMARY_FIELDS, TEXT_FIELDS, cell


MASTER_TABLE = "门店信息及运营进度"
STORE_NUMBER = "编号"
MASTER_NAME = "门店名字"
CLAIM_ID = "服务商认领id（商家id）"
ROSTER_FIELDS = (STORE_NUMBER, MASTER_NAME)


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


def roster_master(base, *, required=True, blocks=None):
    if blocks is None:
        blocks = base.call("base-block-list")["blocks"]
    tables = [block["id"] for block in blocks
              if block["type"] == "table" and block["name"] == MASTER_TABLE]
    if not tables and not required:
        return None
    if len(tables) != 1:
        raise ValueError(f"无法唯一定位「{MASTER_TABLE}」")
    return tables[0]


def weekly_fields():
    return [{"name": name, "type": kind} for name, kind in (
        (STORE_NUMBER, "text"), (MASTER_NAME, "text"), (ID, "text"),
        *((name, "text" if name in TEXT_FIELDS else "number") for name in sorted(FIELDS - {ID})),
        ("统计区间", "text"), ("数据来源", "text"), ("采集日期", "datetime"),
    )]


def read_roster(base, table):
    schema = {field["name"]: field for field in base.call("field-list", "--table-id", table)["fields"]}
    if set(ROSTER_FIELDS) - schema.keys():
        raise ValueError("门店主表缺少「编号」或「门店名字」")
    records = {}
    fields = [*ROSTER_FIELDS, *([CLAIM_ID] if CLAIM_ID in schema else [])]
    for _, row in base.records(table, fields):
        number = row.get(STORE_NUMBER)
        if not isinstance(number, str) or not number.strip() or number in records:
            raise ValueError("门店主表编号缺失、重复或不是精确文本")
        records[number] = row
    if not records:
        raise ValueError("门店主表为空")
    return records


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
        if any(item["name"] == title for item in tables):
            raise ValueError("同名周表不在周数据目录，请先核对并移入")
        master = roster_master(base, blocks=blocks)
        roster = read_roster(base, master)
        journal.update(master=master, seed={number: row.get(MASTER_NAME) for number, row in roster.items()})
        journal["copy_pending"] = True
        checkpoint()
        created = base.call("table-create", "--name", title, "--fields", json.dumps(weekly_fields(), ensure_ascii=False))
        table = created.get("table_id") or created.get("table", {}).get("id")
        if not table:
            raise ValueError("未取得新周表 ID，请核对建表结果")
        journal.update(table=table, created=True)
        checkpoint()
    base.call("base-block-move", "--block-id", table, "--parent-id", folder)
    return table


def sync(base, ready, job, journal, checkpoint, collection_days=None, required=None, unresolved=None):
    start, end = map(date.fromisoformat, [job["start"], job["end"]])
    table = target_table(base, start, end, journal, checkpoint)
    schema = {field["name"]: field for field in base.call("field-list", "--table-id", table)["fields"]}
    if any(field in schema for field in ROSTER_FIELDS):
        matched, roster_size = sync_roster(base, table, schema, ready, job, journal, checkpoint,
                                           collection_days or {}, unresolved or {})
        return {"status": "verified", "table": table, "verifiedRows": len(matched),
                "requiredVerifiedRows": len(matched & (required or set())), "rosterRows": roster_size,
                "unmatchedRows": roster_size - len(matched), "skippedSources": len(ready) - len(matched)}
    if roster_master(base, required=False):
        raise ValueError("当期已有旧格式周表，本次未写入；请先核对旧表并准备名册格式周表")
    if ready:
        sync_rows(base, table, ready, job, journal, checkpoint, collection_days)
    return {"status": "verified", "table": table, "verifiedRows": len(ready)}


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


def roster_matches(roster, ready, unresolved):
    names, claims, sources = defaultdict(list), defaultdict(list), defaultdict(set)
    for number, row in roster.items():
        name = row.get(MASTER_NAME)
        if isinstance(name, str) and normalize_name(name):
            names[normalize_name(name)].append(number)
        claim = row.get(CLAIM_ID)
        if isinstance(claim, str) and re.fullmatch(r"[0-9]{1,32}", claim):
            claims[claim].append(number)
    for merchant, candidates in unresolved.items():
        for name in candidates:
            if isinstance(name, str) and name:
                sources[normalize_name(name)].add(merchant)
    for merchant, row in ready.items():
        name = row.get("商家名称")
        if name:
            sources[normalize_name(name)].add(merchant)
    linked = {number for merchant, numbers in claims.items() if merchant in ready or merchant in unresolved
              for number in numbers}
    matches = {numbers[0]: merchant for merchant, numbers in claims.items()
               if merchant in ready and len(numbers) == 1}
    for name, numbers in names.items():
        if len(numbers) != 1 or numbers[0] in linked or len(sources[name]) != 1:
            continue
        merchant = next(iter(sources[name]))
        if merchant in ready and merchant not in claims:
            matches[numbers[0]] = merchant
    return matches


def sync_roster(base, table, schema, ready, job, journal, checkpoint, collection_days, unresolved):
    period = f"{job['start']}至{job['end']}"
    seed = journal.get("seed")
    master = roster_master(base)
    if journal.get("master", master) != master:
        raise ValueError("本期门店主表发生变化")
    roster = read_roster(base, master)
    expected_types = {field["name"]: field["type"] for field in weekly_fields()}
    if any(schema.get(name, {}).get("type") != kind for name, kind in expected_types.items()):
        raise ValueError("名册周表缺少必要字段或字段类型不符")

    def read_rows(columns):
        records = {}
        for offset in range(0, len(columns), 40):
            part = {}
            for record, row in base.records(table, columns[offset:offset + 40]):
                if record in part:
                    raise ValueError("分页读到重复周表记录")
                part[record] = row
            if offset and part.keys() != records.keys():
                raise ValueError("分批读取期间周表记录发生变化")
            for record, row in part.items():
                records.setdefault(record, {}).update(row)
        rows = {}
        for record, row in records.items():
            number = row.get(STORE_NUMBER)
            if not number or number in rows or row.get("统计区间") != period:
                raise ValueError("名册周表编号重复、缺失或统计区间异常")
            if seed is not None and (number not in seed or (row.get(MASTER_NAME) or None) != (seed[number] or None)):
                raise ValueError("名册周表的编号或门店名字与建表快照不符")
            rows[number] = (record, row)
        return rows

    identity_fields = [*ROSTER_FIELDS, "统计区间"]
    existing = read_rows(identity_fields)
    if not existing and seed is None:
        raise ValueError("已有空周表无法核对年份，请先在表中确认完整统计区间")
    pending = set(journal.get("pending", []))
    if pending - existing.keys() and not job.get("confirmedMissing"):
        raise ValueError("上次新增回执不确定，请先核对未入表的编号后重试")
    if pending:
        journal["added"] = journal.get("added", 0) + len(pending & existing.keys())
        journal["pending"] = []
        checkpoint()
    missing = sorted(seed.keys() - existing.keys()) if seed is not None else []
    for offset in range(0, len(missing), 200):
        batch = missing[offset:offset + 200]
        journal["pending"] = batch
        checkpoint()
        ack = base.call("record-batch-create", "--table-id", table, body={"create_records": [
            {STORE_NUMBER: number, MASTER_NAME: seed[number], "统计区间": period} for number in batch
        ]})
        ids = ack.get("record_id_list")
        if (not isinstance(ids, list) or len(ids) != len(batch)
                or any(not isinstance(record, str) or not record for record in ids)
                or len(set(ids)) != len(batch) or ack.get("ignored_fields")):
            raise ValueError("新增名册回执异常，请先核对周表")
        existing = read_rows(identity_fields)
        if not set(batch) <= existing.keys():
            raise ValueError("周表回读缺少名册编号")
        journal["added"] = journal.get("added", 0) + len(batch)
        journal["pending"] = []
        checkpoint()
    projection = list(expected_types)
    existing = read_rows(projection)

    matchable = dict(roster)
    occupied = defaultdict(set)
    for number, (_, old) in existing.items():
        master_row = roster.get(number, {})
        if old.get(ID):
            occupied[old[ID]].add(number)
        if old.get(MASTER_NAME) != master_row.get(MASTER_NAME):
            matchable[number] = {MASTER_NAME: old.get(MASTER_NAME), CLAIM_ID: old.get(ID)}
    matches = roster_matches(matchable, ready, unresolved)
    updates, expected = {}, {}
    for number, merchant in matches.items():
        if number not in existing or occupied[merchant] - {number}:
            continue
        record, old = existing[number]
        if old.get(ID) and old[ID] != merchant:
            continue
        values = {key: cell(value, schema[key]) for key, value in ready[merchant].items()
                  if value is not None and (not isinstance(value, str) or value.strip() not in ("", "-"))}
        collected = collection_days.get(merchant, job["collected"])
        values["采集日期"] = collected + "T00:00:00+08:00"
        source = old.get("数据来源") or ""
        values["数据来源"] = source if "林客" in source.split("+") else "+".join(filter(None, [source, "林客"]))
        expected[number] = values
        changes = {key: value for key, value in values.items() if not same_cell(key, old.get(key), value)}
        if changes:
            updates[record] = changes
    keys = list(updates)
    for offset in range(0, len(keys), 200):
        batch = {key: updates[key] for key in keys[offset:offset + 200]}
        ack = base.call("record-batch-update", "--table-id", table, body={"update_records": batch})
        if ack.get("ignored_fields"):
            raise ValueError("飞书忽略了部分周表字段")
        journal["updated"] = journal.get("updated", 0) + len(batch)
        checkpoint()
    actual = read_rows(projection) if updates else existing
    if actual.keys() != existing.keys():
        raise ValueError("周表回读名册范围发生变化")
    for number, (record, old) in existing.items():
        actual_id, current = actual[number]
        if actual_id != record or current.get(MASTER_NAME) != old.get(MASTER_NAME):
            raise ValueError("周表回读名册匹配异常")
        for key, value in expected.get(number, {}).items():
            if not same_cell(key, current.get(key), value):
                raise ValueError(f"周表回读不一致：编号 {number}「{key}」")
    return {matches[number] for number in expected}, len(actual)


def sync_rows(base, table, ready, job, journal, checkpoint, collection_days=None):
    end = date.fromisoformat(job["end"])
    period = f"{job['start']}至{end}"
    schema = {field["name"]: field for field in base.call("field-list", "--table-id", table)["fields"]}
    inputs = set().union(*(row.keys() for row in ready.values()))
    required = inputs | {ID, "统计区间", "数据来源", "采集日期", "省区", "服务商", "运营"}
    if required - schema.keys() - EXTENDED_FIELDS or schema[ID]["type"] != "text":
        raise ValueError("目标周表缺少必要字段或商家 ID 并非文本")
    if any(schema[key]["type"] != expected for key, expected in (
        ("统计区间", "text"), ("数据来源", "text"), ("采集日期", "datetime")
    )):
        raise ValueError("统计区间、数据来源或采集日期的字段类型发生变化")
    if any(schema[name]["type"] != "lookup" for name in ("运营", "省区", "服务商")):
        raise ValueError("周表查找引用类型异常")
    projection = sorted((inputs | {ID, "统计区间", "数据来源", "采集日期"}) & schema.keys())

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
    collection_days = collection_days or {}
    for merchant, row in ready.items():
        record, old = existing.get(merchant, (None, {}))
        source = old.get("数据来源") or ""
        if not isinstance(source, str):
            raise ValueError("数据来源字段类型异常")
        values = {key: cell(value, schema[key]) for key, value in row.items()
                  if key in schema and value not in (None, "") and not (key in SUMMARY_FIELDS and isinstance(value, str)
                                                     and value.strip() in ("", "-"))}
        values.update({"统计区间": period, "数据来源": source if "林客" in source.split("+") else "+".join(filter(None, [source, "林客"]))})
        timestamp = collection_time(old.get("采集日期"))
        collected = collection_days.get(merchant, job["collected"])
        values["采集日期"] = (old["采集日期"] if timestamp and timestamp.astimezone(BEIJING).date().isoformat() == collected
                            else collected + "T00:00:00+08:00")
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
