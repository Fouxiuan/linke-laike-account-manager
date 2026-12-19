import asyncio
from hashlib import sha256
from io import BytesIO
import json
import sys
from pathlib import Path
from types import SimpleNamespace
from feishu import BEIJING, Base, collection_time, save, sync
from workbook import merge_exports, read_export, read_original


def emit(kind, **data):
    print(json.dumps({"kind": kind, **data}, ensure_ascii=True), flush=True)


def request(kind, **data):
    emit(kind, **data)
    response = json.loads(input())
    if "error" in response:
        raise ValueError(response["error"])
    return response["value"]


async def export(job):
    from browser_use.actor.page import Page
    async def evaluate(params, session_id):
        return request("evaluate", expression=params["expression"])

    runtime = SimpleNamespace(evaluate=evaluate)
    connection = SimpleNamespace(cdp_client=SimpleNamespace(send=SimpleNamespace(Runtime=runtime)))
    page = Page(connection, target_id=job["account"], session_id=job["account"])
    script = Path(__file__).with_name("page.js").read_text(encoding="utf-8")
    async def act(action, args):
        if action == "files":
            listing = request("records")
            if listing is not None:
                return listing
        value = await page.evaluate(script, action, args)
        if value in ("True", "False"):
            return value == "True"
        if not value:
            return None
        try:
            return json.loads(value)
        except (TypeError, json.JSONDecodeError):
            return value

    async def until(action, args, message, attempts=30):
        for _ in range(attempts):
            value = await act(action, args)
            if value is not None and value is not False:
                return value
            await asyncio.sleep(0.5)
        if action == "files":
            message += f"（{await act('recordState', None)}）"
        raise ValueError(message)

    async def click(label):
        await until("click", label, f"未找到唯一可操作的「{label}」")

    async def stable_count():
        previous, repeated = None, 0
        for _ in range(70):
            current = await act("summary", dates)
            repeated = repeated + 1 if current is not None and current == previous else 0
            if repeated >= 4:
                return current
            previous = current
            await asyncio.sleep(0.6)
        raise ValueError("页面统计区间或商家数量尚未稳定")

    async def open_records():
        if not await act("recordsOpen", None):
            request("resetRecords")
            await click("查看导出记录")
        await until("recordsOpen", None, "导出记录未打开")
        await asyncio.sleep(0.8)
        await act("redraw", None)

    async def close_records():
        if await act("recordsOpen", None):
            await until("closeRecords", None, "无法关闭导出记录")
            for _ in range(20):
                await asyncio.sleep(0.2)
                if not await act("recordsOpen", None):
                    break
            await asyncio.sleep(0.5)

    if job.get("cooperation"):
        request("cooperationStage", stage="核对服务中合作")
        count = await act("cooperationCount", None)
        if count is None:
            await click("合作管理")
            saw_tab = False
            for attempt in range(150):
                if not saw_tab and await act("cooperationTab", None):
                    saw_tab = True
                if saw_tab and (count := await act("cooperationCount", None)) is not None:
                    break
                if attempt == 30:
                    request("reload")
                    saw_tab = False
                await asyncio.sleep(0.5)
            else:
                raise ValueError("无法确认服务中合作数，页面可能尚未加载")
        if await act("has", "重置筛选"):
            await click("重置筛选")
            count = await until("cooperationCount", None, "重置后无法核对服务中合作数", 90)
        refreshed = []
        for _ in range(8):
            refreshed.append(await until("cooperationCount", None, "无法核对刷新后的服务中合作数"))
            await asyncio.sleep(0.5)
        if len(set(refreshed[-4:])) != 1:
            raise ValueError("服务中合作数未稳定")
        count = refreshed[-1]
        if count == 0:
            raise ValueError("服务中合作数为零，需人工核实后再导出")
        request("cooperationStage", stage="核对历史导出记录")

        async def open_cooperation_records():
            for _ in range(30):
                if await act("cooperationRecordsOpen", None):
                    break
                await act("click", "批量导出记录")
                await asyncio.sleep(0.5)
            else:
                raise ValueError("合作批量导出记录未打开")
            await act("redraw", None)

        async def close_cooperation_records():
            await until("closeCooperationRecords", None, "无法关闭合作批量导出记录")
            for _ in range(20):
                if not await act("cooperationRecordsOpen", None):
                    return
                await asyncio.sleep(0.25)
            request("escapeCooperationRecords")
            for _ in range(20):
                if not await act("cooperationRecordsOpen", None):
                    return
                await asyncio.sleep(0.25)
            raise ValueError("合作批量导出记录仍打开")

        await open_cooperation_records()
        before = {(row["name"], row["timestamp"]) for row in await until(
            "cooperationFiles", None, "无法读取合作批量导出记录")}
        request("cooperationStage", stage="已读取旧导出记录")
        await close_cooperation_records()
        if await until("cooperationCount", None, "导出前无法重新核对合作数") != count:
            raise ValueError("导出前服务中合作数发生变化")
        request("verify")
        request("markCooperationExport")
        request("cooperationStage", stage="准备提交本次导出")
        await click("批量导出")
        await until("confirmCooperationExport", None, "无法确认导出服务中合作列表所有数据")
        request("cooperationStage", stage="等待本次导出文件")
        for attempt in range(120):
            await open_cooperation_records()
            files = await act("cooperationFiles", None) or []
            candidates = [row for row in files if (row["name"], row["timestamp"]) not in before]
            if len(candidates) > 1:
                raise ValueError("出现多个新合作导出文件，无法确认本次原件")
            if candidates and candidates[0]["status"] == "生成成功":
                row = candidates[0]
                request("verify")
                request("arm", filename=row["name"], count=count)
                await until("cooperationDownload", row, "无法下载本次服务中合作原件")
                return {"count": count, "file": request("download")}
            if attempt % 6 == 5:
                await close_cooperation_records()
            await asyncio.sleep(1)
        raise ValueError("等待新的服务中合作原件超时")

    dates = [job["start"], job["end"]]
    for label in ("商家数据", "商家明细", "全部商家"):
        await click(label)
    if await until("selectedDates", None, "无法回读林客当前统计区间") != dates:
        for _ in range(4):
            if await act("calendar", None):
                break
            point = await until("calendarPoint", None, "找不到自定义时间入口")
            request("pointer", point=point)
            await asyncio.sleep(0.5)
            if not await act("calendar", None):
                await act("focusCalendar", None)
                await asyncio.sleep(0.5)
        await until("calendar", None, "无法打开自定义时间", 3)
        for index, day in enumerate(dates):
            if index == 1:
                request("resetCount")
            await until("day", day, f"日历无法选择 {day}（当前 {await act('calendarTitles', None)}）", 75)
        for _ in range(100):
            if request("countsReady"):
                break
            await asyncio.sleep(0.4)
        else:
            raise ValueError("林客尚未返回所选区间的商家列表")
    if job.get("checkPeriod"):
        return {"count": await stable_count(), "start": dates[0], "end": dates[1]}
    if not job.get("knownFile"):
        await until("ensureExportColumns", None, "未能确认「自定义列表」已全选，本次未提交导出", 125)
    count = await stable_count()
    await open_records()
    try:
        before = set(await until("files", None, "无法读取导出记录"))
    except ValueError:
        await close_records()
        await open_records()
        before = set(await until("files", None, "无法读取导出记录", 55))
    await close_records()
    confirmed = await stable_count()
    if count != confirmed:
        raise ValueError(f"页面商家数量从 {count} 变为 {confirmed}，本次未提交导出")
    if not job.get("knownFile"):
        request("verify")
        request("resetRecords")
        await until("exportDetails", None, "无法在「自定义列表」全选状态下提交导出")
        if await act("has", "确认导出"):
            await click("确认导出")
    await asyncio.sleep(1)
    await open_records()
    for attempt in range(120):
        files = await act("files", None)
        candidates = [name for name in files or [] if (name == job["knownFile"] if job.get("knownFile") else name not in before)]
        if len(candidates) > 1:
            raise ValueError("出现多个新导出文件，请核对本次导出记录")
        if candidates:
            request("verify")
            downloading = request("arm", filename=candidates[0], count=count, link=await act("downloadLink", candidates[0]))
            if downloading or await act("download", candidates[0]):
                return {"count": count, "file": request("download")}
        if attempt % 8 == 7:
            await close_records()
            await open_records()
        await asyncio.sleep(1)
    raise ValueError("等待新导出文件超时，请核对导出记录")


def process(job):
    if job["mode"] == "combine-cooperation":
        from cooperation import export_combined
        return export_combined(job)
    if job["mode"] in ("preview-summary", "publish-summary", "resume-summary"):
        from publication import publication
        return publication(Base(job["base"]), job, request)
    if job["mode"] == "export":
        return asyncio.run(export(job))
    if job["mode"] == "inspect":
        original = Path(job["file"]).read_bytes()
        count = len(read_export(BytesIO(original), job["count"], verify_metrics=job.get("strictSummary", False)))
        result = {"count": count, "hash": sha256(original).hexdigest()}
        if job.get("strictSummary"):
            try:
                read_export(BytesIO(original), count, summary=True)
                result["summaryError"] = None
            except ValueError as error:
                result["summaryError"] = str(error)[:220]
        return result
    return merge(job)


def merge(job):
    required_exports, invalid_required, collection_days, account_days = {}, {}, {}, {}
    originals = job.get("originals", [])
    for original in originals:
        account = original["id"]
        try:
            rows = read_original(original, summary=True)
        except Exception:
            invalid_required[account] = "应报原件已变更或无法重新核验"
            continue
        required_exports[account] = rows
        day = collection_time(original["collectedAt"]).astimezone(BEIJING).date().isoformat()
        account_days[account] = day
        for merchant in rows:
            collection_days[merchant] = max(day, collection_days.get(merchant, day))
    required_accounts = {original["id"] for original in originals}
    exports, invalid = {}, {}
    for item in job["files"]:
        if item["id"] in required_accounts:
            continue
        try:
            exports[item["id"]] = {merchant: row for merchant, row in read_original(item).items()
                                   if merchant not in collection_days}
        except ValueError as error:
            invalid[item["id"]] = str(error)[:220]
        except Exception:
            invalid[item["id"]] = "无法读取导出原件"
    required_ready, required_conflicts = merge_exports(required_exports, {})
    ready, local_conflicts = merge_exports(exports, {})
    scope = [job["base"], job["start"], job["end"]]
    for conflicts, kind, version, tokens in (
        (required_conflicts, "required", job.get("rosterVersion"),
         {original["id"]: original["originalToken"] for original in originals}),
        (local_conflicts, "detail", job["id"], {item["id"]: item["hash"] for item in job["files"]}),
    ):
        for conflict in conflicts:
            evidence = [*scope, kind, version, conflict["merchant"],
                        sorted((account, tokens[account]) for account in conflict["sources"])]
            conflict.update(scope=kind, evidence=sha256(json.dumps(evidence).encode()).hexdigest())
    conflicts = required_conflicts + local_conflicts
    if job["mode"] == "merge":
        return {"conflicts": conflicts, "unique": len(ready) + len(required_ready) + len(conflicts),
                "invalidOriginals": invalid_required}
    if invalid_required:
        return {"conflicts": [], "unique": 0, "added": 0, "updated": 0, "invalidOriginals": invalid_required,
                "error": "应报原件已变更，请重新核验后恢复", "detailSync": {"status": "recoverable"},
                "requiredDetailSync": {"status": "recoverable"}}

    decision = request("choices", conflicts=conflicts)
    for conflict in required_conflicts:
        merchant = conflict["merchant"]
        chosen = decision["choices"].get(merchant)
        if chosen in conflict["sources"]:
            required_ready[merchant] = required_exports[chosen][merchant]
            collection_days[merchant] = account_days[chosen]
    for conflict in local_conflicts:
        merchant = conflict["merchant"]
        chosen = decision["localChoices"].get(merchant)
        if chosen in conflict["sources"]:
            ready[merchant] = exports[chosen][merchant]
    required_conflicts = [conflict for conflict in required_conflicts if conflict["merchant"] not in required_ready]
    ready.update(required_ready)
    conflicts = [conflict for conflict in conflicts if conflict["merchant"] not in ready]

    journal_path = Path(job["journal"])
    journal = json.loads(journal_path.read_text(encoding="utf-8")) if journal_path.exists() else {}
    if journal.get("job") != job["id"]:
        journal.update(job=job["id"], added=0, updated=0)
    totals = {"conflicts": conflicts, "unique": len(ready) + len(conflicts), "added": 0, "updated": 0,
              "detailSync": {"status": "not-synced"}, "requiredDetailSync": {"status": "not-synced"}}
    if decision["rejected"]:
        totals["choiceError"] = "以下商家的来源已改变或选择无效，请重新确认：" + "、".join(decision["rejected"])
    if ready or conflicts or any((*required_exports.values(), *exports.values())):
        unresolved = {}
        for conflict in conflicts:
            merchant = conflict["merchant"]
            group = required_exports if conflict["scope"] == "required" else exports
            unresolved[merchant] = [group[account][merchant].get("商家名称") for account in conflict["sources"]]
        try:
            totals["detailSync"] = sync(Base(job["base"]), ready, job, journal, lambda: save(journal_path, journal),
                                        collection_days, required_ready.keys(), unresolved)
        except Exception as error:
            totals["detailSync"] = {"status": "recoverable"}
            totals["error"] = str(error) if isinstance(error, ValueError) else "飞书同步未完成，请核对回执后恢复"
    if required_ready and totals["detailSync"]["status"] == "recoverable":
        totals["requiredDetailSync"] = {"status": "recoverable"}
    elif required_conflicts:
        totals["requiredDetailSync"] = {"status": "blocked-conflicts", "conflicts": len(required_conflicts)}
    elif required_ready:
        detail = totals["detailSync"]
        totals["requiredDetailSync"] = {**detail, "verifiedRows": detail.get("requiredVerifiedRows", len(required_ready))}
    if invalid:
        totals["invalidFiles"] = invalid
    if invalid and not (exports or required_exports):
        totals.update(detailSync={"status": "recoverable"}, error="无法核验导出原件")
    totals.update(added=journal.get("added", 0), updated=journal.get("updated", 0))
    return totals


if __name__ == "__main__":
    try:
        emit("result", value=process(json.loads(input())))
    except (ValueError, ImportError) as error:
        emit("failure", message=str(error)[:220])
    except Exception:
        emit("failure", message="周报步骤未完成，请检查依赖、页面、工作簿及飞书回执")
