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
from feishu import sync_rows, target_table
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
                self.rows = []

            def records(self, table, fields):
                return self.rows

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
                    self.rows = [("rec", body["create_records"][0])]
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
            sync_rows(BaseFixture(), "week", ready, job, {"created": True}, lambda: None)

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
