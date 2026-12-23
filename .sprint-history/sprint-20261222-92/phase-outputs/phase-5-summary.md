# Phase 5/6 SHIP — Summary

- Sprint: `sprint-20261222-92`（M0 冻结与地基）
- HEAD: `9fc46b19cf78b181393c5e4b537c5e799d6ecb82`

## VERSION-GATE

- **不适用/有意延后**：按 `docs/plans/2026-12-22-v2.0-roadmap.md` 与 ADR-0003，1.x 冻结在 `v1.21.0`，2.0 在开发分支演进，**GA（M5）才合并回 master 并打 `v2.0.0`**。
- 因此 M0 不 bump `VERSION`、不写 CHANGELOG 发布条目、不创建 GitHub Release；`VERSION`/`package.json`/README 徽章保持 `1.21.0`（AC-M0-02 要求）。

## 分支完成决策（用户确认）

- 用户选择：**创建并推送 `feat/v2.0`**（推荐项）。
- 执行：
  - `git branch feat/v2.0 9fc46b1`（M0 HEAD）
  - `git push -u origin feat/v2.0`（新分支创建；pre-push hook 的 code-walkthrough Gate MW 验证通过，Verdict APPROVED）
- `origin/master` 保持 `4b6fbc9`（v1.21.0），未被修改。
- 当前 worktree 分支仍为 `dsh-34b7303e-8fb5`（与 `feat/v2.0` 同一提交）。

## SHIP→CLOSE GATE（按路线图适配）

- 原门禁要求「PR merged + on main + release exists」，但 2.0 的分支策略明确要求 GA 前不合并 master；M0 的“发布”定义为推送到 2.0 开发分支 `feat/v2.0`。
- 已完成：`feat/v2.0` 已推送、工作树干净（仅未跟踪的 `node_modules` 符号链接）、无未提交变更。
- 未完成（有意延后至 M5）：合并 `master`、bump `VERSION`、GitHub Release。

## 下一步

- 用户确认 M0 后继续启动 M1（知情同意与伦理）的 sprint-flow。
