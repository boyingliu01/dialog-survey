# Phase 3/6 BUILD — Summary

- Sprint: `sprint-20261223-46`（M1a：可观测性与评分，`#289` + `#288`）
- 实现提交：`2829ffbb3d796cb3516d31ed8db8f1986c84dc7e`（42 files changed）

## 交付内容

1. **Slice-1 schema/迁移**（REQ-M1-2）：`Response.strategy Int?`、`Interview.respondentRating Int?`、`Interview.ratingPromptedAt DateTime?`、索引 `Interview(userId, status, ratingPromptedAt)`；迁移 `20261223000000_m1a_strategy_and_respondent_rating` 仅 3 个可空 ADD COLUMN + 1 个 CREATE INDEX。
2. **Slice-2 策略解析/提示词/文档**（REQ-M1-1）：`strategyOf` 精确接受 1..10 整数与 canonical string，其余 null；`StructuredResponse.strategy`/`SmartResponseResult.strategy` 为 `number | null`；提示词输出格式 1–10；`docs/code-race-8th/01-陈述文档.md` 改 10 种策略并补第 10 条。
3. **Slice-3 Response.strategy 持久化**（REQ-M1-1）：节点写入当前回答；`InterviewState` responses/pendingResponses 携带 strategy；mapper 读取；repository `normalizeStrategyForStorage` 校验后写库（非法值 NULL），`saveState` 往返保留。
4. **Slice-4 Analytics 策略分布**（REQ-M1-1）：`STRATEGY_LABELS`（10 项固定中文标签）、`getStrategyDistribution()`（10 项 1..10，分母为有效策略响应数，四舍五入，空数据全 0）；`GET /admin/api/analytics/data` 的 `data.strategyDistribution`；analytics 页新增「追问策略分布」区块。
5. **Slice-5 模型自评移除**（REQ-M1-2）：`analyzeWithDimensions` 提示词不再含 `interviewerRating`/满意度评分；`ReportWithDimensions`/`parseDimensionAnalysis` 忽略该字段；`AnalysisService` 不写该列；`getReportByInterviewId`/`findRecentReports` 显式 select 排除该列；`ExportService.findLatestReport` 维持显式 4 字段。
6. **Slice-6 评分邀请/标记**（REQ-M1-2）：`RATING_PROMPT` 在节点 `status === 'COMPLETED'` 且未设置 `ratingPromptedAt` 时追加；`ratingPromptedAt` 随 state 传入；`writeFullState` 在同一事务写完成状态/含邀请收尾消息/标记（不覆盖已有值）；`saveState` 不写标记。
7. **Slice-7 评分拦截/展示**（REQ-M1-2）：`parseRatingMessage`（仅 ASCII 1–5，可带空白/「分」）；每用户无活跃访谈且最近一条带邀请已完成访谈未评分时，条件 `updateMany` 写 `respondentRating` 并返回 `{success:true,response:'感谢您的评分！'}`；感谢走纯传输 `sendReply`，发送失败不回滚、不报错；不写 Message/Response；最新已评分/非评分/无符合访谈/有活跃访谈走原流程。报告详情与 Markdown 头展示受访者评分，PDF/Excel 不改。
8. **Slice-8 回归/门禁**：全量测试、tsc、lint、pre-commit gates。

## 验证结果

- 全量：`npx vitest run` → **246 files passed, 2846 tests passed, 4 skipped**；EXIT 0。
- 类型：`npx tsc --noEmit` → 通过。
- Lint：`npm run lint` → 通过；改动文件 `biome check` 通过。
- Pre-commit gates（提交 `2829ffb`）：Gate 1 PASS、Gate 2 PASS、Gate 3 PASS、Gate 4 PASS（34 warnings）、Gate 8 PASS、Gate 9 PASS、Gate 11 PASS、Gate 12 WARN、Gate 13 PASS；Gate 5/6/7/10 在该次 commit 中 SKIP（将在 Phase 4 `check --all` 覆盖）。
- 新增测试文件：`tests/m1a-strategy.test.ts`、`tests/m1a-rating-prompt.test.ts`、`tests/m1a-analytics.test.ts`、`tests/m1a-repository.integration.test.ts`、`tests/respondent-rating.test.ts`、`tests/m1a-rating-interception.test.ts`、`tests/m1a-self-rating.test.ts`、`tests/m1a-migration.test.ts`。

## 实现级决定

- 评审遗留的实现级细节（更新 0 行语义、标记与邀请同事务、策略值二次校验、delta 传播）均在实现与测试中落地（见设计文档 §5.1 与 DR-006/DR-007）。
