# Phase 1/6 PREP — Summary

- Sprint: `sprint-20261223-46`（M1a：可观测性与评分）
- Issues: `#289`（追问策略 1-10 + Response.strategy 落库 + analytics）、`#288`（受访者评分替代模型自评）
- 隔离：已在 worktree `/home/bull/projects/dialog-survey/.agents/worktrees/dsh-34b7303e-8fb5`，分支 `feat/v2.0`（M0 交付分支，origin 已同步到 `a055e66`）
- 基线：M0 全量 `npx vitest run` → 238 files / 2773 passed / 4 skipped；`tsc --noEmit`、`npm run lint` 通过

## AUTO-ESTIMATE（复杂）

- 变更类型：功能增强 + 数据结构增量（additive migration）
- 引用面：`prompt.service.ts`（策略 1-10 输出契约）、`followup.service.ts`（strategyOf/resultFromParsed）、`core/nodes/interviewing.ts`（Response.strategy/收尾评分）、`interview-state.repository.ts` + mapper（持久化）、`prisma/schema.prisma`（Response.strategy、Interview.respondentRating/ratingPromptedAt）、`analytics.service.ts` + admin analytics（策略分布）、`report.service.ts`/`analysis.service.ts`/report views（移除模型自评、展示受访者评分）、`stream-message.service.ts`（评分回复处理）
- 跨模块：6+ 模块；新增 Prisma 字段与迁移；公共 API/视图/导出有变更
- 结论：复杂 → 完整 6 phases（DR-002）

## 范围拆分（DR-001）

- 本 sprint（M1a）：#289 + #288。
- 下一 sprint（M1b）：#291 知情同意/撤回/留存/脱敏/模板发布校验。

## 风险与约束

- 迁移必须加法式：新增可空列/字段，不改写或删除 1.x 列；保留 `AnalysisReport.interviewerRating` 列以兼容历史数据，但不再写入、不再展示。
- 收尾评分会改变完成消息文本；既有测试中精确断言 closingMessage 的用例需同步更新。
- 评分回复必须在开启新访谈之前被识别（只接受 1-5 的纯评分消息，且有 24h 窗口），避免抢占正常新访谈。
- 不新增外部依赖。
