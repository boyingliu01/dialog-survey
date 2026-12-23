# Emergent Issues — M1a（可观测性与评分，#289、#288）

## 验收日期: 2026-12-23

## 用户验收

- 用户在 Phase 6 CLOSE 人工验收选择：**「验收通过，继续 M1b」**（2026-12-23T13:35:39+08:00）。
- 验收观察点：报告详情 `受访者评分：N/5` 行（`src/views/admin/content/report-detail.njk`）；analytics 页「追问策略分布」区块（`src/views/analytics/index.njk`）。路由级 HTML 测试已断言实际渲染输出。
- 验收结论：✅ 验收通过，进入 CLEANUP 并继续 M1b。

## 发现的问题

### Critical

- 无。

### Major

- 无。

### Minor

- 既有、非本 sprint 引入：`npx xp-gate check --all` 的 TS 路径 Gate 3 不识别 legacy 扁平 `.ccn-baseline.json`（同 master）；Semgrep 环境 runtime error SKIP；Gate UI 需要 `XP_GATE_UI_DETECTOR` 指向已安装包 `lib/ui-detector.ts` 且提供 `.ui-gate-result.json`。均已记录于 feedback-log/learnings，不阻塞本 sprint。

## 验收结论

- [x] ✅ 验收通过，进入 CLEANUP（保留 worktree 与 `feat/v2.0`，继续 M1b）
- [ ] ⚠️ 发现问题需 Sprint 2 迭代
