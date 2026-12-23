# Blind Review Report — M0

- Reviewer: read-only subagent `m0-blind-review`（无写权限；仅读取/搜索）
- 范围：M0 实现 diff 与新增文件（env-flag、registration、web-search、followup、sync-version、release.sh、README/.env.example、ADR/runbook、基线 SQL/报告/夹具/测试）

## Blocking findings

1. **`scripts/sync-version.sh` 未同步 README 徽章**（与 `.cjs` 行为/`--list-targets` 不一致；parity 测试因 fixture 无 README 未暴露）。
   - 处理：已更新 `scripts/sync-version.sh`（`--list-targets` 与 README badge 更新），并更新 `tests/sync-version-parity.test.ts` 的 live target 期望为包含两个 README。
2. **`tests/baseline-metrics.test.ts` import 顺序违反 biome organizeImports**。
   - 处理：`npx biome check --write` 修复；新增/修改文件已复检。

## Non-blocking findings 与处理

3. `webSearch` 的 `query.trim()`/`encodeURIComponent` 在 try 外，非字符串/孤立代理项可能抛出。
   - 处理：`webSearch(query: unknown)` 内先校验字符串与空值，整体包在 try/catch 中；新增非字符串/孤立代理项返回 `[]` 且不 fetch 的测试。
4. 截断 RSS 仍含完整 `<item>` 时返回结果。
   - 说明：与 R1「部分结果仅丢弃缺 title/link 的项，保留其余项」一致；无完整 item/非 RSS/畸形文档级失败返回 `[]`。保留。
5. `sync-version` 对存在但无徽章的 README 静默 no-op。
   - 说明：R1 要求「文件存在时替换徽章」；`release.sh` 预检会在发布前拒绝缺失/过期徽章。保留。
6. README 硬编码当前版本行与测试硬编码 1.21.0/22.22.2。
   - 处理：README 去掉硬编码当前版本行（仅指向 CHANGELOG）；测试按 M0 验收固定 1.21.0/22.22.2（与 AC-M0-02 一致）。
7. `docs/reports/v1-baseline-2026-12-22.md` 被 `.gitignore` 的 `reports/` 规则忽略。
   - 处理：提交时 `git add -f` 强制纳入版本库（与仓库已有 docs/reports 文件一致）。
8. ADR/runbook 硬编码临时 worktree 分支名。
   - 处理：改为引用 `sprint-state.json` 的 `isolation.branch`；`tests/m0-adr.test.ts` 断言「隔离 worktree 分支」。
9. 基线 SQL 同会话重复执行会因临时表已存在失败。
   - 说明：runbook/psql 命令为独立会话；R1 未要求幂等。保留。
10. `release.sh` 后检校验 README 磁盘徽章而非发布提交包含 README；不匹配信息打印两次。
    - 说明：R1 只要求后检校验徽章；匹配时无徽章错误。保留。
11. worktree `node_modules` 为未跟踪符号链接，`git add -A` 会误加。
    - 处理：提交时显式 `git add` 具体路径，不使用 `git add -A`。

## 复核

- 修复后相关测试（9 files / 75 tests）、`npx tsc --noEmit`、`npm run lint` 均通过；全量回归另见 phase-3 summary。
