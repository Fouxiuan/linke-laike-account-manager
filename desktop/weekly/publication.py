import json
from contextlib import suppress
from datetime import date, timedelta
from hashlib import sha256
from uuid import uuid4

from feishu import same_cell
from summary import MANAGED, PERIOD, STATUS, STORE_ID, SUMMARY_NAME, field_schema, preview_summary, summary_targets


LOG = "周数据发布记录"
LOG_FIELDS = ["发布ID", PERIOD, "发布状态"]


def canonical(value):
    return json.dumps(value, sort_keys=True, allow_nan=False)


def snapshot(inputs, preview):
    expected = [{"recordId": row["recordId"], "fields": {key: row["fields"].get(key) for key in MANAGED}}
                for row in preview["expectedRows"]]
    patch = preview["patch"]
    return dict(inputs=inputs, scope=preview["scope"], masterRows=preview["masterRows"],
                managedSchema=preview["managedSchema"],
                expectedRows=sorted(expected, key=canonical), changes=sorted(preview["changes"], key=canonical),
                patch=dict(creates=sorted(patch["creates"], key=canonical), updates=patch["updates"]))


def log_table(base):
    tables = [block["id"] for block in base.call("base-block-list")["blocks"]
              if block["type"] == "table" and block["name"] == LOG]
    if len(tables) > 1:
        raise ValueError("无法唯一定位周数据发布记录")
    return tables[0] if tables else None


def current_record(base, log):
    if not log:
        return {}
    schema = field_schema(base, log)
    if any(schema.get(name, {}).get("type") != "text" for name in LOG_FIELDS):
        raise ValueError("周数据发布记录字段异常")
    records = list(base.records(log, LOG_FIELDS))
    if len(records) > 1 or (records and (not isinstance(records[0][0], str) or not records[0][0].strip())):
        raise ValueError("无法唯一定位周数据发布记录，请检查其他客户端")
    return dict(records)


def publication_policy(records, inputs, previous):
    if not records:
        if previous:
            raise ValueError("已发布记录缺失，请核对飞书")
        return "first"
    current = next(iter(records.values()))
    period, status = current.get(PERIOD), current.get("发布状态")
    if status != "已发布":
        raise ValueError(f"该 Base {period} {status}，请先恢复原发布")
    try:
        start, end = map(date.fromisoformat, period.split("至"))
    except (AttributeError, ValueError):
        raise ValueError("已发布统计区间异常，请核对飞书") from None
    if (not isinstance(current.get("发布ID"), str) or not current["发布ID"].strip()
            or start.weekday() != 4 or end - start != timedelta(days=6) or period != f"{start}至{end}"
            or str(end) > inputs["end"] or (previous and str(end) < previous["scope"]["end"])):
        raise ValueError("已发布记录或统计区间异常，请核对飞书")
    return "next" if str(end) < inputs["end"] else "same"


def create_rows(base, table, rows):
    result = base.call("record-batch-create", "--table-id", table, body={"create_records": rows})
    ids = result.get("record_id_list")
    if (not isinstance(ids, list) or len(ids) != len(rows) or any(not isinstance(key, str) or not key for key in ids)
            or len(set(ids)) != len(ids) or result.get("ignored_fields")):
        raise ValueError("新增回执不确定，请核对飞书")


def update_rows(base, table, rows):
    result = base.call("record-batch-update", "--table-id", table, body={"update_records": rows})
    if result.get("ignored_fields"):
        raise ValueError("飞书忽略了部分更新字段，请核对飞书")


def remaining(base, state):
    fields = state.get("managedSchema", {}).keys() if state.get("creatableFields") else MANAGED
    actual = {}
    names = list(fields)
    for offset in range(0, len(names), 40):
        part = dict(base.records(state["scope"]["summaryTable"], names[offset:offset + 40]))
        if offset and actual.keys() != part.keys():
            raise ValueError("分列回读期间汇总记录发生变化")
        for record, values in part.items():
            actual.setdefault(record, {}).update(values)
    expected = {row["recordId"]: row["fields"] for row in state["expectedRows"] if row["recordId"]}
    if expected.keys() - actual.keys():
        raise ValueError("汇总回读缺少原记录")
    creates = state["patch"]["creates"]
    submitted = state.get("submitted", 0)
    key_field = "门店名字" if state.get("creatableFields") and SUMMARY_NAME not in names else SUMMARY_NAME
    additions = {(row.get(STORE_ID), row[key_field]): index for index, row in enumerate(creates[:submitted])}
    allowed = dict(state["patch"]["updates"])
    for record in actual.keys() - expected.keys():
        row = actual[record]
        index = additions.pop((row.get(STORE_ID), row.get(key_field)), None)
        if index is None:
            raise ValueError("汇总回读出现未确认的记录")
        expected[record] = allowed[record] = creates[index]
    updates = {}
    for record, fields in expected.items():
        for key in names:
            if key not in actual[record]:
                raise ValueError(f"汇总回读缺少字段「{key}」")
            if not same_cell(key, actual[record][key], fields.get(key)):
                if key not in allowed.get(record, {}):
                    raise ValueError(f"汇总回读不一致：{record}「{key}」")
                updates.setdefault(record, {})[key] = allowed[record][key]
    return list(additions.values()), updates


def field_identity(field):
    return field.get("id"), field.get("type")


def summary_preflight(base, state, *, allow_missing=False, recover_field=False):
    scope = state["scope"]
    if summary_targets(base, scope["detailTable"]) != (scope["masterTable"], scope["summaryTable"]):
        raise ValueError("门店主表或汇总表已改变，请核对飞书")
    fields = base.call("field-list", "--table-id", scope["summaryTable"])["fields"]
    candidate = None
    creatable = state.get("creatableFields", {PERIOD: "text", STATUS: "text"})
    for name in state["managedSchema"]:
        expected = state["managedSchema"][name]
        matches = [field for field in fields if field["name"] == name]
        actual = matches[0] if len(matches) == 1 else None
        if (recover_field and allow_missing and expected is None and state.get("creatingField") == name
                and name in creatable and actual and actual.get("id") and actual.get("type") == creatable[name]):
            candidate = actual
            continue
        if expected is None and actual is None and allow_missing and name in creatable:
            if not matches:
                continue
        if not expected or not actual or not expected.get("id") or field_identity(actual) != field_identity(expected):
            raise ValueError(f"汇总字段「{name}」的 ID 或类型已改变，请核对飞书")
    return candidate


def verify_summary(base, state):
    summary_preflight(base, state)
    missing, updates = remaining(base, state)
    unsent = len(state["patch"]["creates"]) - state.get("submitted", 0)
    if missing or updates or unsent:
        raise ValueError(f"汇总回读不一致：缺少 {len(missing) + unsent} 行，{len(updates)} 行未写齐")


def write_summary(base, state, checkpoint):
    table = state["scope"]["summaryTable"]
    schema = state["managedSchema"]
    field = summary_preflight(base, state, allow_missing=True, recover_field=True)
    if field:
        schema[field["name"]] = field
        state.pop("creatingField")
        checkpoint()
    creatable = state.get("creatableFields", {PERIOD: "text", STATUS: "text"})
    for name, kind in creatable.items():
        if schema[name] is not None:
            continue
        pending = state.get("creatingField") == name
        state["creatingField"] = name
        checkpoint(f"汇总字段「{name}」", [name] if pending else [])
        base.call("field-create", "--table-id", table, body={"name": name, "type": kind})
        field = summary_preflight(base, state, allow_missing=True, recover_field=True)
        if not field or not field.get("id") or field.get("type") != kind:
            raise ValueError(f"汇总字段「{name}」创建回执不确定，请核对飞书")
        schema[name] = field
        state.pop("creatingField")
        checkpoint()
        summary_preflight(base, state, allow_missing=True)
    missing, changes = remaining(base, state)
    creates = state["patch"]["creates"]
    if missing:
        labels = [(creates[index].get(SUMMARY_NAME) or creates[index]["门店名字"])
                  + (f"（{creates[index][STORE_ID]}）" if creates[index].get(STORE_ID) else "")
                  for index in missing]
        checkpoint("汇总新增", missing, labels)
        for offset in range(0, len(missing), 200):
            create_rows(base, table, [creates[index] for index in missing[offset:offset + 200]])
    for offset in range(state.get("submitted", 0), len(creates), 200):
        batch = creates[offset:offset + 200]
        state["submitted"] = offset + len(batch)
        checkpoint()
        create_rows(base, table, batch)
    updates = list(changes.items())
    for offset in range(0, len(updates), 200):
        update_rows(base, table, dict(updates[offset:offset + 200]))
    verify_summary(base, state)


def publication(base, job, request):
    if job["mode"] == "resume-summary":
        return publish(base, job["state"], log_table(base), request, job.get("confirmedMissing"))
    preview_only = job["mode"] == "preview-summary"
    automatic = job.get("automatic")
    inputs = job["inputs"]
    log = log_table(base)
    previous = job.get("previous")
    try:
        records = current_record(base, log)
        action = publication_policy(records, inputs, previous)
    except ValueError as error:
        if not preview_only:
            raise
        preview = preview_summary(base, inputs)
        preview["blockers"].append({"code": "existing-publication", "message": str(error)})
        preview.update(patch=None, expectedRows=[], changes=[])
        return preview
    if automatic and action == "first":
        return dict(action=action)
    preview = preview_summary(base, inputs)
    if previous and previous["scope"]["summaryTable"] != preview["scope"]["summaryTable"]:
        raise ValueError("原汇总表已改变，请核对飞书")
    if preview["blockers"]:
        if preview_only:
            return preview
        raise ValueError(preview["blockers"][0]["message"] + "，请重新预览")
    if action == "same" and not preview["changes"]:
        action = "unchanged"
    if automatic and action != "next":
        return dict(action=action)
    if not automatic and action in ("unchanged", "next"):
        if preview_only:
            return {**preview, "action": action}
        raise ValueError("已发布内容或期次已改变，请重新预览")
    state = dict(snapshot(inputs, preview), log=log, previous=records)
    if not automatic:
        confirmation = sha256(canonical(state).encode()).hexdigest()
        if preview_only:
            return {**preview, "action": action, "confirmation": confirmation}
        if confirmation != job["confirmation"]:
            raise ValueError("原件、范围或变更已改变，请重新预览并确认")
    if log_table(base) != log or current_record(base, log) != records:
        raise ValueError("发布记录已改变，请重新预览")
    state.update(publicationId=job["publicationId"], status="更新中")
    if records:
        state["record"] = next(iter(records))
    request("begin", state=state)
    return publish(base, state, log, request)


def publish(base, state, log, request, confirmed=None):
    previous = state.pop("missing", None)

    def checkpoint(kind=None, missing=None, labels=None):
        if missing and not (previous and previous["token"] == confirmed and previous["kind"] == kind
                            and set(missing).issubset(previous["items"])):
            message = f"{kind}回执不确定，仍缺 {len(missing)} 项，请核对飞书"
            state["missing"] = dict(kind=kind, items=missing, labels=labels or missing, message=message, token=str(uuid4()))
            request("checkpoint", state=state)
            raise ValueError(message)
        request("checkpoint", state=state)

    inputs = state["inputs"]
    if state["log"] and state["log"] != log:
        raise ValueError("周数据发布记录表已改变，请核对飞书")
    if not log:
        missing = state.get("creatingLog")
        state["creatingLog"] = True
        checkpoint("发布记录表", [LOG] if missing else [])
        fields = [{"name": name, "type": "text"} for name in LOG_FIELDS]
        base.call("table-create", "--name", LOG, "--fields", json.dumps(fields, ensure_ascii=False))
        log = log_table(base)
        if not log:
            raise ValueError("发布记录表创建回执不确定")
    metadata = {"发布ID": state["publicationId"], PERIOD: f"{inputs['start']}至{inputs['end']}", "发布状态": "更新中"}
    try:
        records = current_record(base, log)
        if state.get("previous") and records == state["previous"]:
            update_rows(base, log, {state["record"]: metadata})
            records = dict(base.records(log, LOG_FIELDS))
        elif not records and not state.get("record"):
            missing = state.get("creatingRecord")
            state.update(log=log, creatingRecord=True)
            checkpoint("发布记录新增", [log] if missing else [], [state["publicationId"]])
            create_rows(base, log, [metadata])
            records = dict(base.records(log, LOG_FIELDS))
        if len(records) != 1:
            raise ValueError("发布记录不一致，请检查其他客户端")
        record, fields = next(iter(records.items()))
        if record != state.get("record", record):
            raise ValueError("发布记录 ID 已改变，请检查其他客户端")
        status = fields.get("发布状态")
        if fields != {**metadata, "发布状态": status} or status not in ("更新中", "待恢复", "已发布"):
            raise ValueError("发布记录不一致，请检查其他客户端")
        if status == "已发布":
            verify_summary(base, state)
        else:
            state["record"] = record
            state.pop("previous", None)
            checkpoint()
            if status == "待恢复":
                update_rows(base, log, {record: {"发布状态": "更新中"}})
                if dict(base.records(log, LOG_FIELDS)) != {record: metadata}:
                    raise ValueError("无法确认更新中状态")
            write_summary(base, state, checkpoint)
            if dict(base.records(log, LOG_FIELDS)) != {record: metadata}:
                raise ValueError("发布记录已改变，请检查其他客户端")
            update_rows(base, log, {record: {"发布状态": "已发布"}})
            if dict(base.records(log, LOG_FIELDS)) != {record: {**metadata, "发布状态": "已发布"}}:
                raise ValueError("已发布回执不确定")
    except Exception:
        with suppress(Exception):
            records = dict(base.records(log, LOG_FIELDS))
            owned = {record: {"发布状态": "待恢复"} for record, fields in records.items() if fields == metadata}
            if len(owned) == len(records) == 1 and (not state.get("record") or state["record"] in owned):
                update_rows(base, log, owned)
        raise
    return dict(publicationId=state["publicationId"], scope=state["scope"], status="已发布")
