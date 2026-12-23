# Phase 5/6 SHIP — Summary

- Sprint: `sprint-20261223-46`（M1a：可观测性与评分，#289 + #288）
- HEAD: `2829ffbb3d796cb3516d31ed8db8f1986c84dc7e`（`feat(m1a): collect respondent ratings and persist strategy 1-10`）

## VERSION-GATE

- **不适用/有意延后**：依 `docs/plans/2026-12-22-v2.0-roadmap.md` 与 ADR-0003，2.0 在 `feat/v2.0` 开发，GA（M5）才合并 main 并 bump/发布 `v2.0.0`。本 sprint 不 bump `VERSION`、不写发布 CHANGELOG 条目、不创建 GitHub Release；`VERSION`/`package.json`/README 徽章保持 `1.21.0`。

## 分支完成决策

- 沿用 M0 SHIP 时用户确认的既定方向：**推送 `feat/v2.0`、保留 worktree、继续 M1**；不创建 PR、不合并 main、不改 `origin/master`（仍 `4b6fbc9`）。
- M1a 执行 `git push`（无 force、无 `--no-verify`）：`9fc46b1..2829ffb feat/v2.0 -> feat/v2.0`；远端同步包含 M0 archive commit `a055e66` 与 M1a commit `2829ffb`。

## Pre-push 门禁

- `⚠️ Gate MP SKIP`（check-hook-mirror.sh 不在本仓）；`Gate M Python SKIP`（无变更 Python）。
- `✅ Gate M: PASS`（TypeScript mutation gate 已跑）。
- Gate UI：首次 push 因 `hooks` 目录未带 `ui-detector.ts` 且推送触及 `.njk` 路径而失败（非代码问题）；解析实际 detector（`XP_GATE_UI_DETECTOR` 指向已安装包 `lib/ui-detector.ts`，非绕过），审阅两个变更模板并生成 `.ui-gate-result.json`（`ui_changes_detected` 仅两个实际变更文件；`design_review: APPROVED`（静态检查 + 路由级 HTML 断言）；`browser_qa` 如实标注 `SKIPPED`（无浏览器自动化工具），未伪造浏览器验证）。重试 push：`✅ Gate UI: PASS`。
- `✅ Gate T: PASS`，覆盖率 **95.87%**（floor 80%）。
- `✅ GATE MW: CODE WALKTHROUGH VERIFIED`：commit `2829ffbb...`，Verdict APPROVED（3/3 Delphi，consensus 100%）。
- 推送成功：`To https://github.com/boyingliu01/dialog-survey.git 9fc46b1..2829ffb feat/v2.0 -> feat/v2.0`。

## SHIP→CLOSE GATE（按路线图适配）

- 2.0 分支策略：GA 前不合并 master，不 bump/发布；M0 已定义「发布」= 推送到 `feat/v2.0`。M1a 的「完成」= M1a 提交在 `origin/feat/v2.0` 上、工作树无未提交源码变更（仅生成的 `.ui-gate-result.json` 待清理与预存的 `.sprint-history` 状态快照）。
- 未做（有意延后至 M5）：合并 main、bump VERSION、GitHub Release。

## 下一步

- 进入 Phase 6 CLOSE：备份 sprint state、用户验收（M1a UI 变更）、归档与清理。
