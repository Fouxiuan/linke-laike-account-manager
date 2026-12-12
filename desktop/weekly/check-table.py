import sys
from feishu import Base, sync_rows
from workbook import ID, merge_exports


def check(base, name):
    if not name.startswith("周报自动化验收-"):
        raise ValueError("必须指定独立验收表")
    tables = [row for row in base.call("base-block-list")["blocks"] if row["name"] == name and row["type"] == "table"]
    if len(tables) != 1:
        raise ValueError("验收表不唯一")
    table = tables[0]["id"]
    job = {"start": "2026-11-27", "end": "2026-12-03", "collected": "2026-12-02"}
    merchant = "9000000000000000001"
    second = "9000000000000000002"
    first = {ID: merchant, "商家名称": "周报验收样例甲", "支付GMV": 0}
    conflict = {ID: second, "商家名称": "周报验收样例乙", "支付GMV": 3.25}
    exports = {"甲": {merchant: first, second: conflict}, "乙": {second: {**conflict, "支付GMV": 4.75}}}
    ready, conflicts = merge_exports(exports, {})
    assert set(ready) == {merchant} and conflicts[0]["fields"] == ["支付GMV"]
    journal = {"created": True}
    run = lambda rows: sync_rows(base, table, rows, job, journal, lambda: None)
    print("first", run(ready), flush=True)
    rows = list(base.records(table, [ID, "统计区间", "支付GMV", "数据来源", "采集日期"]))
    assert rows and all(row[ID] in {merchant, second} for _, row in rows)
    record = next(key for key, row in rows if row[ID] == merchant)
    base.call("record-batch-update", "--table-id", table, body={"update_records": {
        record: {"跟进人": "人工验收值", "数据来源": "林客+跟踪表"}}})
    ready, conflicts = merge_exports(exports, {second: "乙"})
    assert not conflicts
    print("resolved", run(ready), flush=True)
    changed = {**ready, second: {**ready[second], "支付GMV": 4.5}}
    assert run(changed) == {"added": 0, "updated": 1}
    assert run(ready) == {"added": 0, "updated": 1}
    journal["pending"] = [second]
    print("resume", run(ready), flush=True)
    rows = list(base.records(table, [ID, "数据来源", "跟进人", "支付GMV", "采集日期"]))
    assert len(rows) == 2
    checked = {row[ID]: row for _, row in rows}
    assert checked[merchant]["跟进人"] == "人工验收值" and checked[merchant]["数据来源"] == "林客+跟踪表"
    assert checked[merchant]["支付GMV"] == 0 and checked[second]["支付GMV"] == 4.75
    fields = base.call("field-list", "--table-id", table)["fields"]
    assert next(field for field in fields if field["name"] == "运营")["select"] == "12月运营"
    print("verified_rows", len(rows), "fields", len(fields), "date_format", str(checked[merchant]["采集日期"]))


if __name__ == "__main__":
    check(Base(input().strip()), sys.argv[1])
