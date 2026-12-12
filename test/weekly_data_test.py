import asyncio
import json
import sys
import unittest
from datetime import date
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch
from zipfile import ZipFile
from openpyxl import Workbook

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "desktop/weekly"))
from workbook import ID, cell, merge_exports, read_export
from feishu import SUMMARY_FIELDS, sync_rows, sync_summary, target_table
from worker import export


class WeeklyTest(unittest.TestCase):
    def test_default_period_waits_for_count_without_reopening_calendar(self):
        dates = ["2026-11-27", "2026-12-03"]
        responses = {"click": iter(["True"] * 3), "selectedDates": iter(["", json.dumps(dates)]),
                     "summary": iter(["", "0", "0", "0", "0", "0"])}

        async def evaluate(script, action, args):
            return next(responses[action])

        page_module = SimpleNamespace(Page=Mock(return_value=SimpleNamespace(evaluate=evaluate)))
        with patch.dict(sys.modules, {"browser_use.actor.page": page_module}), \
                patch("worker.asyncio.sleep", new_callable=AsyncMock), \
                patch("worker.request", side_effect=AssertionError("不应点击日历或提交导出")):
            result = asyncio.run(export({"account": "test", "start": dates[0], "end": dates[1], "checkPeriod": True}))
        self.assertEqual(result["count"], 0)

    def test_workbook_and_merge(self):
        merchant = "1234567890123456789"
        with TemporaryDirectory() as directory:
            path = Path(directory, "raw.xlsx")
            book = Workbook()
            sheet = book.active
            sheet.append([ID, "商家名称", "支付GMV", "运营"])
            sheet.append([merchant, "甲", 0, "人工"])
            book.save(path)
            first = read_export(path, 1)
            self.assertNotIn("运营", first[merchant])
            with self.assertRaises(ValueError):
                read_export(path, 2)
            self.assertEqual(merge_exports({"A": first, "B": first}, {}), (first, []))
            changed = {merchant: {**first[merchant], "支付GMV": None}}
            ready, conflicts = merge_exports({"A": first, "B": changed}, {})
            self.assertFalse(ready)
            self.assertEqual(conflicts[0]["fields"], ["支付GMV"])
            self.assertEqual(merge_exports({"A": first, "B": changed}, {merchant: "A"}), (first, []))
            sheet["A2"] = int(merchant)
            book.save(path)
            with self.assertRaisesRegex(ValueError, "精确文本"):
                read_export(path, 1)
            book.close()

    def test_destination_types(self):
        self.assertEqual(cell("0", {"type": "number"}), 0)
        self.assertEqual(cell(0, {"type": "text"}), "0")
        self.assertIsNone(cell(None, {"type": "number"}))

    def test_original_with_incorrect_sheet_dimensions(self):
        with TemporaryDirectory() as directory:
            path = Path(directory, "source.xlsx")
            raw = Path(directory, "download.xlsx")
            book = Workbook()
            book.active.append([ID, "商家名称"])
            book.active.append(["1234567890123456789", "甲"])
            book.save(path)
            with ZipFile(path) as source, ZipFile(raw, "w") as output:
                for entry in source.infolist():
                    contents = source.read(entry)
                    if entry.filename == "xl/worksheets/sheet1.xml":
                        contents = contents.replace(b'ref="A1:B2"', b'ref="A1"')
                    output.writestr(entry, contents)
            self.assertEqual(len(read_export(raw, 1)), 1)

    def test_operator_lookup_selects_month_by_field_id(self):
        class BaseFixture:
            def __init__(self):
                self.updates = []

            def records(self, table, fields):
                return []

            def call(self, name, *args, body=None):
                if name == "field-list":
                    if "tblMaster" in args:
                        return {"fields": [{"id": "fldMonth", "name": "12月运营"}]}
                    fields = [{"name": key, "type": kind} for key, kind in (
                        (ID, "text"), ("商家名称", "text"), ("统计区间", "text"),
                        ("数据来源", "text"), ("采集日期", "datetime"))]
                    fields += [{"name": key, "type": "lookup", "from": "tblMaster"} for key in ("省区", "服务商")]
                    fields.append({"name": "运营", "id": "fldOp", "type": "lookup",
                                   "from": "tblMaster", "select": "fldMonth"})
                    return {"fields": fields}
                if name == "field-update":
                    self.updates.append(body)
                    return {}
                if name == "record-batch-create":
                    return {"record_id_list": ["rec"]}
                raise AssertionError(name)

        base = BaseFixture()
        ready = {"1234567890123456789": {ID: "1234567890123456789", "商家名称": "甲"}}
        job = {"start": "2026-12-04", "end": "2026-12-10", "collected": "2026-12-11"}
        self.assertEqual(sync_rows(base, "week", ready, job, {"created": True}, lambda: None),
                         {"added": 1, "updated": 0})
        self.assertEqual(base.updates, [])
        job = {"start": "2027-01-01", "end": "2027-01-07", "collected": "2027-01-08"}
        with self.assertRaisesRegex(ValueError, "门店主表缺少1月运营"):
            sync_rows(base, "week", ready, job, {"created": True}, lambda: None)

    def test_summary_overwrite_by_master_store_name(self):
        merchant = "1234567890123456789"
        master_rows = [("m1", {"门店名字": "甲"}), ("m2", {"门店名字": "乙（分店）"}),
                       ("m3", {"门店名字": "丙"}), ("m4", {"门店名字": "丁"}),
                       ("m5", {"门店名字": "戊"})]
        rows = [
            ("byName", {"门店名称": "甲", "支付GMV": 1, "是否动销": "否"}),
            ("normalized", {"门店名称": "乙(分店)", "支付GMV": 0}),
            ("dupA", {"门店名称": "丙", "支付GMV": 0}),
            ("dupB", {"门店名称": "丙", "支付GMV": 0}),
            ("twoMerchants", {"门店名称": "丁", "支付GMV": 0}),
            ("unknown", {"门店名称": "无名店", "支付GMV": 0}),
        ]

        class BaseFixture:
            def __init__(self):
                self.batches = []

            def records(self, table, fields):
                source = master_rows if table == "master" else rows
                return [(record, {key: row.get(key) for key in fields}) for record, row in source]

            def call(self, name, *args, body=None):
                if name == "base-block-list":
                    return {"blocks": [{"name": "周数据最新汇总", "id": "summary", "type": "table"}]}
                if name == "field-list":
                    fields = [{"name": key, "type": "text"} for key in ("门店名称", "门店ID")]
                    fields += [{"name": target, "type": "number" if "GMV" in target or target in
                                ("门店经营分", "服务商预估佣金") else "text"} for target in SUMMARY_FIELDS.values()]
                    return {"fields": fields}
                if name == "record-batch-update":
                    self.batches.append(body["update_records"])
                    return {}
                raise AssertionError(name)

        base = BaseFixture()
        ready = {
            merchant: {ID: merchant, "商家名称": "甲", "支付GMV": 199.1, "是否动销": "是", "商家经营分": "-"},
            "2": {ID: "2", "商家名称": "乙(分店)", "支付GMV": 7},
            "3": {ID: "3", "商家名称": "丙", "支付GMV": 5},
            "4": {ID: "4", "商家名称": "丁", "支付GMV": 5},
            "5": {ID: "5", "商家名称": "丁", "支付GMV": 6},
            "6": {ID: "6", "商家名称": "不在汇总", "支付GMV": 5},
        }
        journal = {}
        result = {"updated": 4, "matched": 3, "unmatched": 1}
        self.assertEqual(sync_summary(base, ready, journal, lambda: None, "master"), result)
        self.assertEqual(base.batches[0]["byName"]["支付GMV"], 199.1)
        self.assertEqual(base.batches[0]["byName"]["是否动销"], "是")
        self.assertNotIn("商家经营分", base.batches[0]["byName"])
        self.assertEqual(base.batches[0]["normalized"]["支付GMV"], 7)
        self.assertEqual(base.batches[0]["dupA"], {"支付GMV": 5, "门店ID": "3"})
        self.assertEqual(base.batches[0]["twoMerchants"]["支付GMV"], None)
        self.assertEqual(journal["summary_updated"], 4)
        rerun = sync_summary(base, ready, journal, lambda: None, "master")
        self.assertEqual(rerun["updated"], 4)

    def test_cross_year_template_and_copy_recovery(self):
        class BaseFixture:
            def __init__(self):
                self.period = "2026-12-25至2026-12-31"
                self.writes = []

            def records(self, *args):
                return [("record", {"统计区间": self.period})]

            def call(self, name, *args):
                if name == "base-block-list":
                    return {"blocks": [{"name": "周数据", "id": "folder", "type": "folder"},
                                       {"name": "1225-1231周数据", "parent_id": "folder", "id": "template", "type": "table"}]}
                self.writes.append((name, args))
                return {"table": {"id": "new"}} if name == "table-copy" else {}
        base = BaseFixture()
        start, end = date(2027, 1, 1), date(2027, 1, 7)
        state = {}
        self.assertEqual(target_table(base, start, end, state, lambda: None), "new")
        self.assertEqual([name for name, _ in base.writes], ["table-copy", "base-block-move"])
        self.assertEqual(base.writes[0][1][-1], "schema")
        base.period = "2025-12-25至2025-12-31"
        with self.assertRaisesRegex(ValueError, "年份"):
            target_table(base, start, end, {}, lambda: None)
        with self.assertRaisesRegex(ValueError, "回执不确定"):
            target_table(base, start, end, {"copy_pending": True}, lambda: None)


if __name__ == "__main__":
    unittest.main()
