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
from feishu import roster_matches, sync_rows, target_table
from cooperation import join_cooperation
from worker import export, merge


class WeeklyTest(unittest.TestCase):
    def test_cooperation_export_records_submission_before_confirm_and_downloads_only_new_file(self):
        calls = []
        state = {"open": False, "confirmed": False}
        created = {"name": "服务中合作明细20261218.xlsx", "status": "生成成功", "timestamp": "2026-12-18 16:30:00"}

        async def evaluate(script, action, args):
            calls.append((action, args))
            if action == "cooperationCount":
                return "112"
            if action == "has":
                return "False"
            if action == "click":
                if args == "批量导出记录":
                    state["open"] = True
                return "True"
            if action == "cooperationRecordsOpen":
                return str(state["open"])
            if action == "cooperationFiles":
                return json.dumps([created] if state["confirmed"] else [])
            if action == "closeCooperationRecords":
                state["open"] = False
                return "True"
            if action == "confirmCooperationExport":
                self.assertIn(("request", "markCooperationExport"), calls)
                state["confirmed"] = True
                return "True"
            if action in ("cooperationDownload", "redraw"):
                return "True"
            self.fail(f"未知页面操作 {action}")

        def rpc(kind, **values):
            calls.append(("request", kind))
            if kind == "download":
                return "download.xlsx"
            return True

        page_module = SimpleNamespace(Page=Mock(return_value=SimpleNamespace(evaluate=evaluate)))
        with patch.dict(sys.modules, {"browser_use.actor.page": page_module}), \
                patch("worker.asyncio.sleep", new_callable=AsyncMock), patch("worker.request", side_effect=rpc):
            result = asyncio.run(export({"account": "test", "cooperation": True}))
        self.assertEqual(result, {"count": 112, "file": "download.xlsx"})
        self.assertEqual(sum(action == "confirmCooperationExport" for action, _ in calls), 1)
        self.assertEqual([args for action, args in calls if action == "cooperationDownload"], [created])

    def test_cooperation_joins_exact_ids_without_losing_contracts_or_unmatched_rows(self):
        from workbook import FIELDS
        merchant = "1234567890123456789"
        headers = [ID, "商家名称", *sorted(FIELDS - {ID, "商家名称"})]
        merchants = {merchant: {ID: merchant, "商家名称": "周报名", "合作模式": "代运营", "支付GMV": 0},
                     "22": {ID: "22", "商家名称": "仅明细", "合作模式": "代运营"}}
        service_fields = ["商户ID", "合作ID", "商家名称", "合作类型", "近30天支付GMV"]
        services = [
            {"商户ID": merchant, "合作ID": "001", "商家名称": "合作名", "合作类型": "代运营", "近30天支付GMV": "1.25"},
            {"商户ID": merchant, "合作ID": "002", "商家名称": "合作名", "合作类型": "代运营", "近30天支付GMV": "-"},
            {"商户ID": "33", "合作ID": "003", "商家名称": "仅合作", "合作类型": "代运营", "近30天支付GMV": "0"},
        ]
        fields, rows, stats = join_cooperation(headers, merchants, service_fields, services)
        self.assertEqual((stats["matched"], stats["merchantOnly"], stats["cooperationOnly"], stats["rows"]), (1, 1, 1, 4))
        self.assertNotIn("商户ID", fields)
        self.assertNotIn("合作类型", fields)
        self.assertIn("支付GMV", fields)
        columns = [fields.index(name) for name in (ID, "商家名称", "合作ID", "近30天支付GMV")]
        self.assertEqual([[row[column] for column in columns] for row in rows], [
            [merchant, "周报名", "001", 1.25], [merchant, "周报名", "002", "-"],
            ["22", "仅明细", None, None], ["33", "仅合作", "003", 0],
        ])
        with self.assertRaisesRegex(ValueError, "合作 ID.*重复"):
            join_cooperation(headers, merchants, service_fields, [*services, services[0]])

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

    def test_does_not_export_if_full_column_selection_cannot_be_verified(self):
        dates = ["2026-11-27", "2026-12-03"]

        async def evaluate(script, action, args):
            if action == "click" and args in ("商家数据", "商家明细", "全部商家"):
                return "True"
            if action == "selectedDates":
                return json.dumps(dates)
            if action == "ensureExportColumns":
                return "False"
            self.fail(f"未全选时不可调用 {action}")

        page_module = SimpleNamespace(Page=Mock(return_value=SimpleNamespace(evaluate=evaluate)))
        with patch.dict(sys.modules, {"browser_use.actor.page": page_module}), \
                patch("worker.asyncio.sleep", new_callable=AsyncMock), \
                patch("worker.request", side_effect=AssertionError("未全选时不可提交导出")):
            with self.assertRaisesRegex(ValueError, "未能确认.*已全选"):
                asyncio.run(export({"account": "test", "start": dates[0], "end": dates[1]}))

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

    def test_roster_skips_duplicate_ids_and_names_hidden_by_source_conflicts(self):
        roster = {
            "1": {"门店名字": "重复认领甲", "服务商认领id（商家id）": "11"},
            "2": {"门店名字": "重复认领乙", "服务商认领id（商家id）": "11"},
            "3": {"门店名字": "同名冲突"},
            "4": {"门店名字": "唯一"},
        }
        ready = {"11": {"商家名称": "重复认领甲"}, "22": {"商家名称": "同名冲突"}, "44": {"商家名称": "唯一"}}
        self.assertEqual(roster_matches(roster, ready, {"33": ["同名冲突"]}), {"4": "44"})

    def test_merge_keeps_unclassified_sources(self):
        blank = {"行业": None, "类目": " - ", "归属城市": ""}
        classified = {**blank, "归属城市": "长沙"}
        legacy = {"行业": None, "类目": "-"}
        ready, conflicts = merge_exports(
            {"A": {"1": blank, "2": blank, "3": legacy}, "B": {"2": classified}}, {"2": "A"}
        )
        self.assertEqual(ready, {"1": blank, "2": blank, "3": legacy})
        self.assertEqual(conflicts, [])

    def test_required_row_remains_authoritative_when_classification_is_empty(self):
        blank = {"行业": None, "类目": "-", "归属城市": ""}
        classified = {**blank, "行业": "住宿"}
        original = {"id": "A", "collectedAt": "2026-12-12T12:00:00Z", "originalToken": "A"}
        details = [{"id": "B", "hash": "B"}, {"id": "C", "hash": "C"}]
        with patch("worker.read_original", side_effect=[{"1": blank}, {"1": classified},
                                                       {"1": {**classified, "归属城市": "长沙"}}]):
            result = merge({"base": "test", "start": "2026-12-04", "end": "2026-12-10", "id": "batch",
                            "originals": [original], "files": details, "mode": "merge"})
        self.assertEqual(result["unique"], 1)
        self.assertEqual(result["conflicts"], [])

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

    def test_new_week_needs_no_template_and_checks_copy_recovery(self):
        class BaseFixture:
            def __init__(self):
                self.writes = []

            def records(self, *args):
                return [("store", {"编号": "007", "门店名字": "甲"})]

            def call(self, name, *args):
                if name == "base-block-list":
                    return {"blocks": [{"name": "周数据", "id": "folder", "type": "folder"},
                                       {"name": "门店信息及运营进度", "id": "master", "type": "table"}]}
                if name == "field-list":
                    return {"fields": [{"name": "编号", "type": "auto_number"}, {"name": "门店名字", "type": "text"}]}
                self.writes.append((name, args))
                return {"table": {"id": "new"}} if name == "table-create" else {}
        base = BaseFixture()
        start, end = date(2027, 1, 1), date(2027, 1, 7)
        state = {}
        self.assertEqual(target_table(base, start, end, state, lambda: None), "new")
        self.assertEqual([name for name, _ in base.writes], ["table-create", "base-block-move"])
        self.assertEqual(base.writes[0][1][1], "0101-0107周数据")
        self.assertEqual(state["seed"], {"007": "甲"})
        with self.assertRaisesRegex(ValueError, "回执不确定"):
            target_table(base, start, end, {"copy_pending": True}, lambda: None)


if __name__ == "__main__":
    unittest.main()
