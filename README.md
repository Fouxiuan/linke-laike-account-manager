# 林客来客多账号管理

Windows 桌面应用。每张账号卡使用独立的内置浏览器会话。添加和重新登录沿用独立 Edge 窗口，账号索引及登录快照由 Electron `safeStorage` 加密。

## 运行

要求 Node.js 22+、Microsoft Edge。

```powershell
npm install
npm run dev
```

检查需要 Python 3.12 或 3.13 及 openpyxl。将 Python 加入 `PATH`，或将 `WEEKLY_TEST_PYTHON` 设为解释器的绝对路径。测试会读取当前检出目录的 `.local/weekly-python`。如需复用其他检出目录中已安装的依赖，可将该依赖目录的绝对路径加入 `PYTHONPATH`。

```powershell
python -m pip install --target .local/weekly-python openpyxl==3.1.5
npm test
npm run check
npm run build
```

本项目不制作安装包。生产构建位于 `desktop/renderer-dist`；执行 `npm start` 可构建并启动桌面应用。

## 林客商家周报

周报需要 Python 3.12 或 3.13，以及已用本人身份登录的飞书 `lark-cli`。在项目目录安装 Python 依赖。应用默认运行 `python`，可用 `WEEKLY_PYTHON` 指定解释器路径。

```powershell
python -m pip install --target .local/weekly-python -r desktop/weekly/requirements.txt
```

打开「林客商家周报」，勾选账号，选择起止日、原件目录并填入含「周数据」目录的 Base 链接。每张卡独立核验、导出和核对行数。原始工作簿存入 `数据目录/林客/账号UUID/完整区间/批次UUID/`。Browser Use 通过子进程专用管道操作当前页面。

当期表按 `MMDD-MMDD周数据` 命名，并核对完整年份。应用复制紧邻上一期的结构，按目标列类型写入林客字段。已有同名空表如无法核对年份，会显示原因。对跨账号冲突，选择采用的来源，再按「确认选源并同步明细」。历史批次可重新打开，恢复前校验原件摘要。若新增回执不确定，先回读核对，确认上批操作结束后可补传缺行。

首次发布「周数据最新汇总」须预览并确认。此后，最近结束的完整统计周在明细同步、回读和[发布资格核验](docs/weekly-summary-rules.md)通过后自动发布。确认零家或调整本周应报名单后，如已收齐但仍未核验，请重新同步明细。同周内容一致时跳过写入，有变化时请核对全部差异后确认重发。

同一 Base 请一次只用一个客户端发布。飞书发布记录无法提供跨客户端的原子锁。遇到「更新中」或「待恢复」，请在原客户端恢复原发布。跨周恢复完成后，应用会重新判断该 Base 已核验的新周能否发布。

`npm test` 和 `npm run check` 均先构建界面，再运行 Node 测试（含桌面周报合成飞书测试和 Python unittest）。`npm run check` 还检查桌面脚本语法。

## 行为边界

- 每张账号卡独享 Edge 用户数据目录。管理器新启动的实例关闭浏览器同步，仅从对应账号目录重连。此隔离保护本地登录态，同机上的设备与网络特征仍可能被平台关联。
- 应用启动时只恢复上次活动账号标记，不自动打开网站。
- 切换前在线验证目标账号；过期、撤销或风控仍需重新登录。
- 退出应用只断开 CDP，保留当前 Edge；只关闭本次应用明确启动且确认归属的旧 Edge。
- “移除登录态”保留账号卡片和备注，只清理该账号的加密快照及 Profile。
- 「访问/切换」在主窗口打开已验证的卡片。用「返回账号管理」收起页面。来客账号可在应用内访问，周报采集只接受林客卡片。
