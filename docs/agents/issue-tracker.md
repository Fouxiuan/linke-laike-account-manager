# 工单跟踪：GitHub

本仓库的工单与需求说明均通过 `gh` 在 `Fouxiuan/linke-laike-account-manager` 中管理。每次首次写入前，先运行 `gh repo view --json nameWithOwner` 核实目标；如果仓库不符，立即停止。

- 使用 `gh issue create` 发布工单；多行正文使用 `--body-file`。
- 使用 `gh issue view` 查看工单，使用 `gh issue list` 列出工单；必要时一并查看标签和评论。
- 使用 GitHub 原生子工单（`--parent` 或 `--add-sub-issue`）和依赖关系（`--blocked-by` 或 `--add-blocked-by`）。只有所有阻塞工单都已关闭，工单才可开始处理。
- 使用 `gh issue comment` 添加评论，使用 `gh issue edit` 修改标签。关闭工单前，先使用 `gh issue comment` 说明原因，再运行 `gh issue close`。
- 对 `/wayfinder`，创建一个 `wayfinder:map` 总览工单，并为各事项创建 `wayfinder:<type>` 子工单。按总览中的顺序，选择第一个仍开放且没有未解决阻塞项的子工单。使用 `--add-assignee @me` 认领；在子工单记录结果，并在总览工单中添加链接。

**PRs as a request surface: no.**（不将拉取请求作为需求入口。）
