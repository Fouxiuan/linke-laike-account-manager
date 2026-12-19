import re
from collections import Counter, defaultdict

from feishu import CLAIM_ID, MASTER_NAME, ROSTER_FIELDS, normalize_name, roster_master, same_cell
from workbook import SUMMARY_FIELDS, cell, merge_exports, read_original


STORE_ID = "门店ID"
SUMMARY_NAME = "门店名称"
PERIOD = "统计区间"
STATUS = "门店数据状态"
METRICS = tuple(SUMMARY_FIELDS.values())
MANAGED = [SUMMARY_NAME, STORE_ID, PERIOD, STATUS, *METRICS]


def name_key(value):
    return normalize_name(value) if isinstance(value, str) else ""


def names_index(rows, field):
    names = defaultdict(list)
    for record, fields in rows.items():
        name = name_key(fields.get(field))
        if name:
            names[name].append(record)
    return names


def trusted_ids(rows, name_field, table, blockers):
    ids = defaultdict(list)
    for record, fields in rows.items():
        value = fields.get(STORE_ID)
        if value is None or value == "":
            continue
        if not isinstance(value, str) or not re.fullmatch(r"[0-9]{1,32}", value):
            blockers.append({"code": "invalid-id", "message": f"{table} {record} 的门店ID不是精确文本商家 ID",
                             "records": [record]})
            continue
        ids[value].append(record)
    for merchant, records in ids.items():
        if len(records) > 1:
            names = "、".join(str(rows[record].get(name_field) or record) for record in records)
            blockers.append({"code": "duplicate-id", "message": f"{table}重复门店ID {merchant}：{names}",
                             "records": records, "merchants": [merchant]})
    return {merchant: records[0] for merchant, records in ids.items() if len(records) == 1}


def field_schema(base, table):
    return {field["name"]: field for field in base.call("field-list", "--table-id", table)["fields"]}


def summary_targets(base, detail_table):
    tables = [block for block in base.call("base-block-list")["blocks"] if block["type"] == "table"]
    summaries = [block["id"] for block in tables if block["name"] == "周数据最新汇总"]
    if len(summaries) != 1:
        raise ValueError("无法唯一定位「周数据最新汇总」")
    summary_table = summaries[0]
    detail_fields = field_schema(base, detail_table)
    if set(ROSTER_FIELDS) <= detail_fields.keys():
        return roster_master(base), summary_table
    operator = detail_fields.get("运营", {})
    master_table = operator.get("from")
    if (operator.get("type") != "lookup" or master_table in (summary_table, detail_table)
            or master_table not in {block["id"] for block in tables}):
        raise ValueError("无法从已核验明细的运营引用定位门店主表")
    return master_table, summary_table


def preview_summary(base, job):
    """Return a read-only plan for the supplied completion evidence.

    Patch entries contain only intended writes. Expected rows overlay publication
    fields on the existing snapshot, retaining manual fields and record IDs.
    A new expected row has no Feishu record ID until creation. A blocked plan
    has no patch or expected rows.
    """
    detail_table = job["detailTable"]
    master_table, summary_table = summary_targets(base, detail_table)
    master_schema = field_schema(base, master_table)
    schema = field_schema(base, summary_table)
    if set((SUMMARY_NAME, STORE_ID, *METRICS)) - schema.keys():
        raise ValueError("汇总缺少必要的门店标识或指标字段")
    if any(schema[field]["type"] != "text" for field in (SUMMARY_NAME, STORE_ID)):
        raise ValueError("汇总门店名称及门店ID须为文本列")
    master_id = CLAIM_ID if CLAIM_ID in master_schema else STORE_ID
    masters = dict(base.records(master_table, [MASTER_NAME, *([master_id] if master_id in master_schema else [])]))
    if master_id == CLAIM_ID:
        masters = {record: {MASTER_NAME: row.get(MASTER_NAME), STORE_ID: row.get(CLAIM_ID)}
                   for record, row in masters.items() if name_key(row.get(MASTER_NAME))}
    existing = dict(base.records(summary_table, list(schema)))
    managed_schema = {field: schema.get(field) for field in MANAGED}
    for field in (PERIOD, STATUS):
        schema.setdefault(field, {"name": field, "type": "text"})

    scope = {key: job[key] for key in ("base", "start", "end", "rosterVersion", "detailTable")}
    scope.update(masterTable=master_table, summaryTable=summary_table)
    counts = dict(managed=len(masters), matched=0, noRecord=0, outOfScope=0, affected=0, clearedMetrics=0, added=0)
    blockers = []
    preview = dict(scope=scope, counts=counts, blockers=blockers, changes=[], patch=None, expectedRows=[])

    exports = {}
    for original in job["originals"]:
        try:
            exports[original["id"]] = read_original(original, summary=True)
        except (OSError, ValueError) as error:
            raise ValueError(f"应报原件 {original['id']} 无法重新核验：{error}") from None
    sources, conflicts = merge_exports(exports, job["choices"])
    for conflict in conflicts:
        merchant = conflict["merchant"]
        blockers.append({"code": "source-conflict", "message": f"商家 {merchant} 的应报来源待确认",
                         "merchants": [merchant]})

    master_ids = trusted_ids(masters, MASTER_NAME, "门店主表", blockers)
    summary_ids = trusted_ids(existing, SUMMARY_NAME, "汇总表", blockers)
    master_names = names_index(masters, MASTER_NAME)
    summary_names = names_index(existing, SUMMARY_NAME)
    source_names = names_index(sources, "商家名称")

    def issue(code, name, reason, master, summaries=(), merchants=()):
        blockers.append({"code": code, "message": f"{name}：{reason}",
                         "records": [master, *summaries], "merchants": list(merchants)})

    if blockers:
        return preview
    pairs = {master: summary_ids[merchant] for merchant, master in master_ids.items() if merchant in summary_ids}
    paired_by_id = set(pairs.values())
    for master, record in pairs.items():
        name = masters[master].get(MASTER_NAME)
        key = name_key(name)
        old_key = name_key(existing[record].get(SUMMARY_NAME))
        if key != old_key and (master_names[old_key] or summary_names[key]):
            issue("conflicting-name", name or master, "同一门店ID在主表与汇总的名称指向不同门店", master,
                  [record], [masters[master][STORE_ID]])
    for master, fields in masters.items():
        if master in pairs:
            continue
        name = fields.get(MASTER_NAME)
        key = name_key(name)
        merchant = fields.get(STORE_ID)
        candidates = summary_names[key]
        available = [record for record in candidates if record not in paired_by_id]
        if not key:
            issue("missing-name", name or master, "门店主表没有可用于核对的名称", master)
        elif available:
            if len(master_names[key]) != 1 or len(candidates) != 1:
                issue("ambiguous-name", name, "主表与汇总存在多个同名候选", master, candidates)
            else:
                record = available[0]
                old_id = existing[record].get(STORE_ID)
                if merchant and old_id and merchant != old_id:
                    issue("conflicting-id", name, "主表与汇总的门店ID不一致", master, [record], [merchant, old_id])
                else:
                    pairs[master] = record
        elif not merchant and (candidates or len(master_names[key]) != 1):
            issue("ambiguous-name", name, "缺少可信门店ID且主表或汇总存在同名候选", master, candidates)
        else:
            pairs[master] = None
    if blockers:
        return preview

    scope_ids = {master: masters[master].get(STORE_ID) or existing.get(record, {}).get(STORE_ID)
                 for master, record in pairs.items()}
    added_names = Counter(name_key(masters[master][MASTER_NAME]) for master, record in pairs.items() if record is None)
    known_names = defaultdict(set)
    for merchant, master in master_ids.items():
        known_names[merchant].add(name_key(masters[master].get(MASTER_NAME)))
    for merchant, record in summary_ids.items():
        known_names[merchant].add(name_key(existing[record].get(SUMMARY_NAME)))
    matches = {}
    for master, record in pairs.items():
        name = masters[master].get(MASTER_NAME)
        key = name_key(name)
        old_key = name_key(existing.get(record, {}).get(SUMMARY_NAME))
        merchant = scope_ids[master]
        candidates = source_names[key]
        if merchant in sources:
            source_key = name_key(sources[merchant].get("商家名称"))
            if record is not None and record not in paired_by_id and candidates != [merchant]:
                issue("ambiguous-name", name, "门店按名称对应时，汇总与来源无法唯一对应",
                      master, [record], list(dict.fromkeys([*candidates, merchant])))
            elif source_key and source_key not in (key, old_key) and (
                master_names[source_key] or summary_names[source_key]
            ):
                issue("conflicting-name", name or record, f"门店ID {merchant} 的来源名称指向其他门店",
                      master, summary_names[source_key], [merchant])
            else:
                matches[master] = merchant
        elif merchant and candidates:
            unexpected = [candidate for candidate in candidates if key not in known_names.get(candidate, ())]
            if unexpected:
                issue("conflicting-id", name, f"同名来源与门店ID {merchant} 不符", master,
                      [record] if record else [], unexpected)
        elif candidates:
            if (len(master_names[key]) != 1 or len(summary_names[key]) + added_names[key] != 1
                    or len(candidates) != 1 or candidates[0] in known_names):
                issue("ambiguous-name", name, "主表、汇总与来源无法唯一对应", master, summary_names[key], candidates)
            else:
                matches[master] = candidates[0]
    counts["matched"] = len(matches)
    if not matches:
        blockers.append({"code": "zero-match", "message": "本期来源与门店主表零匹配，无法发布"})
    if blockers:
        return preview

    preview["masterRows"] = masters
    preview["managedSchema"] = managed_schema
    managed = {record: master for master, record in pairs.items() if record is not None}
    added = [master for master, record in pairs.items() if record is None]
    counts.update(noRecord=len(masters) - len(matches), outOfScope=len(existing) - len(managed), added=len(added))
    creates, updates = [], {}
    for record, master in [*((record, managed.get(record)) for record in existing), *((None, master) for master in added)]:
        old = existing.get(record, {})
        merchant = matches.get(master)
        source = sources.get(merchant, {})
        intended = {}
        if record is None:
            intended[SUMMARY_NAME] = masters[master][MASTER_NAME]
            if scope_ids[master]:
                intended[STORE_ID] = scope_ids[master]
        for source_field, target in SUMMARY_FIELDS.items():
            value = source.get(source_field)
            intended[target] = None if isinstance(value, str) and value.strip() in ("", "-") else cell(value, schema[target])
        intended[PERIOD] = cell(f"{scope['start']}至{scope['end']}", schema[PERIOD])
        status = "本周有记录" if merchant else "本周无记录" if master is not None else "不在范围"
        intended[STATUS] = cell(status, schema[STATUS])
        delta = {field: value for field, value in intended.items() if not same_cell(field, old.get(field), value)}
        preview["expectedRows"].append({"recordId": record, "fields": {**old, **intended}})
        if record is None:
            creates.append(delta)
        elif delta:
            updates[record] = delta
        if delta:
            clear = [field for field in delta if field in METRICS and delta[field] is None and old.get(field) != ""]
            counts["clearedMetrics"] += len(clear)
            preview["changes"].append({"recordId": record, "name": old.get(SUMMARY_NAME) or (
                masters[master].get(MASTER_NAME) if master is not None else old.get(STORE_ID) or record
            ), "storeId": old.get(STORE_ID) or scope_ids.get(master), "status": status, "clearedMetrics": clear,
                "fields": {field: {"before": old.get(field), "after": value} for field, value in delta.items()}})
    counts["affected"] = len(preview["changes"])
    preview["patch"] = dict(creates=creates, updates=updates)
    return preview
