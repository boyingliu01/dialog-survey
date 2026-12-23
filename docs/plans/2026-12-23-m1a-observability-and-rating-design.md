# M1a 设计：可观测性与评分（#289、#288）

状态：Accepted（R2 评审遗留项为实现级细节，按用户 2026-12-23 指示进入 BUILD；见 `.sprint-state/decisions.md` DR-005）
日期：2026-12-23
关联：`docs/plans/2026-12-22-v2.0-roadmap.md` M1、`#289`、`#288`

## 1. 范围

本设计只实现 `#289`（策略 1–10 契约、`Response.strategy` 落库、analytics 策略分布）与 `#288`（模型自评退出质量结论、受访者评分落库与展示）。
不在范围：`#291`（知情同意/撤回/留存/脱敏/模板校验，M1b）、HostStyle/终止策略（M2）、任何非加法式 schema 变更。

## 2. 数据模型与迁移

新增 Prisma 字段（均可空，加法式）：

- `Response.strategy Int?`：1..10 或 `NULL`（应用层强制，无 DB CHECK）。
- `Interview.respondentRating Int?`：1..5 或 `NULL`。
- `Interview.ratingPromptedAt DateTime?`：完成回合持久化含评分邀请的收尾消息的时间。
- `Interview @@index([userId, status, ratingPromptedAt])`：评分查找索引。

迁移 `prisma/migrations/20261223000000_m1a_strategy_and_respondent_rating/migration.sql` 只包含：

```sql
ALTER TABLE "Response" ADD COLUMN "strategy" INTEGER;
ALTER TABLE "Interview" ADD COLUMN "respondentRating" INTEGER;
ALTER TABLE "Interview" ADD COLUMN "ratingPromptedAt" TIMESTAMP(3);
CREATE INDEX "Interview_userId_status_ratingPromptedAt_idx" ON "Interview"("userId", "status", "ratingPromptedAt");
```

`AnalysisReport.interviewerRating` 列保留原样，不写入、不读取、不展示。

## 3. #289 设计

### 3.1 提示词与文档

- `src/services/prompt.service.ts`：`generateSmartResponse` 输出格式的 `"strategy": "选择的策略编号（1-9）"` 改为 `1-10`；策略清单已含 10 条，无需增删。
- `docs/code-race-8th/01-陈述文档.md`：「9 种应对策略」改为「10 种应对策略」，表格补第 10 行「已答 / 前提已锁定」。

### 3.2 解析与落库

- `src/services/followup.service.ts`：
  - `strategyOf(parsed)` 返回 `number | null`：number 且 `Number.isInteger` 且 1..10 → 数值；string 匹配 `/^(?:[1-9]|10)$/` → 数值；其余 `null`。
  - `StructuredResponse.strategy: number | null`；`SmartResponseResult.strategy: number | null`。
  - `structuredFrom` 使用 `strategyOf`；`nextResult` 设 `strategy: null`；`resultFromParsed` 透传 `parsed.strategy`（`capped` 不改变 strategy，仍记录模型选择的策略）。
- `src/core/types/index.ts`：`responses` 与 `pendingResponses` 条目新增 `strategy?: number`。
- `src/core/nodes/interviewing.ts`：`answerRecord` 保持无 strategy；`advanceConversation` 在 `generateSmartResponse` 返回后，将 `smartResult.strategy`（非 null）写到当前回答（`newResponses` 最后一项）；回退路径不写。`buildFallbackResponse` 的 responses 无 strategy。
- **策略传递链路**：节点返回的 `responses` 携带 strategy → `stream-message.service.ts#stageAssistantReply` 取 `nextState.responses.slice(state.responses.length)` 写入 `nextState.pendingResponses` → `writeFullState#appendPendingResponses` 写 `Response.strategy`（`r.strategy ?? null`）；`saveState` 的 delete/create 路径同样写 strategy。测试必须覆盖「节点 responses 带 strategy → pendingResponses → DB 行 strategy」的端到端链路。
- `src/repositories/interview-state-mapper.ts`：加载 responses 时带上 `strategy`（缺失为 undefined）。
- `src/repositories/interview-state.repository.ts`：`appendPendingResponses` 与 `saveState` 的 deleteMany/create 路径写入前做持久化校验：仅当 `r.strategy` 是 1..10 的整数时写该值，否则写 `null`（`normalizeStrategyForStorage`）；非法值不会进入数据库。`saveState` 的 state 由 `loadFullState`/mapper 加载，mapper 已包含 `strategy`，因此 delete/recreate 往返保留既有 strategy（测试覆盖 round-trip）。

### 3.3 Analytics 策略分布

- `src/services/analytics.service.ts`：
  - 导出 `STRATEGY_LABELS: Record<number, string>`：`{1:'认真回答',2:'敷衍回答',3:'困惑不理解',4:'拒绝不想答',5:'不满情绪激动',6:'要求结束',7:'要求跳过',8:'质疑测试边界',9:'转移话题',10:'已答 / 前提已锁定'}`。
  - `getStrategyDistribution(): Promise<Array<{ strategy: number; count: number; percentage: number }>>`：`prisma.response.groupBy({ by: ['strategy'], where: { strategy: { in: [1..10] } }, _count: { _all: true } })`；按 1..10 补齐；`total` 为有效行数；`percentage = total === 0 ? 0 : Math.round(count / total * 100)`。
- `src/api/admin/analytics.ts`：页面路由与数据接口并行加载 `strategyDistribution`；`data.strategyDistribution` 输出该数组；页面上下文传入 `strategyDistribution` 与 `STRATEGY_LABELS`。
- `src/views/analytics/index.njk`：新增「追问策略分布」区块，逐项显示名称、计数、百分比。

## 4. #288 设计

### 4.1 移除模型自评

- `src/services/prompt.service.ts`：`analyzeWithDimensions` 的输出 JSON 去掉 `"interviewerRating":3` 及任何要求该字段的说明。
- `src/services/report.service.ts`：`ReportWithDimensions` 移除 `interviewerRating`；`parseDimensionAnalysis` 不再读取/返回它。
- `src/services/analysis.service.ts`：`reportRowData` 删除写 `interviewerRating` 的分支；`getReportByInterviewId` 改为显式 select `{ id, interviewId, content, keyFindings, sentiment, recommendations, dimensionTags, emergentTags, createdAt }`；`findRecentReports` 显式 select 上述字段 + `interview: { select: { id, userId, status } }`。
- `src/services/export.service.ts`：`findLatestReport` 保持现有显式 select `{ content, keyFindings, sentiment, recommendations }`（**不包含** `interviewerRating`，不读取该列）；PDF/Excel 不展示模型自评。

### 4.2 评分邀请与持久化

- `src/core/nodes/interviewing.ts`：导出常量 `RATING_PROMPT = '\n\n最后，请给这次访谈打个分（1-5 分，5 分为最满意），直接回复数字即可。'`；`interviewingNode` 在得到节点结果后统一处理：仅当 `result.status === 'COMPLETED'` **且** `state.ratingPromptedAt` 未设置时把 `RATING_PROMPT` 追加到 `result.response` 末尾，并返回 `ratingPromptedAt: new Date()`；若 `state.ratingPromptedAt` 已设置则既不追加也不改标记（重放/重试不重复邀请）。`buildFallbackResponse` 无 `status: 'COMPLETED'`，不追加也不设标记。
- `src/core/types/index.ts`：`InterviewStateSchema` 增加可选 `ratingPromptedAt?: Date`；`interview-state-mapper.ts` 从 `Interview.ratingPromptedAt` 映射（缺失为 undefined）。
- `src/repositories/interview-state.repository.ts`：**仅 `writeFullState`** 在 `state.ratingPromptedAt` 存在时写 `ratingPromptedAt: interview.ratingPromptedAt ?? state.ratingPromptedAt`（不覆盖已有值）；没有显式标记时不写该列（不按状态或消息文本推断）。`saveState` **不写** `ratingPromptedAt`（只写 strategy 等既有列），因此不会产生「有标记无邀请消息」的状态。`state.ratingPromptedAt` 只由节点在追加 `RATING_PROMPT` 时设置，或由 mapper 从数据库既有值映射；`stageAssistantReply` 在同一 `state.pendingMessages` 中放入含邀请的收尾 assistant 消息，`writeFullState` 在同一事务追加该消息并更新标记。测试覆盖：无邀请消息时不写标记、标记与邀请消息同事务持久化、回滚后两者都不存在、saveState 不改变 `ratingPromptedAt`。

### 4.3 评分拦截

- 新增常量与纯函数（`src/services/respondent-rating.ts`，便于单测）：
  - `RATING_THANKS = '感谢您的评分！'`
  - `parseRatingMessage(content: string): number | null`：`trim()` 后匹配 `/^([1-5])(?:\s*分)?$/u`，返回 1..5，否则 `null`。
- `src/repositories/interview-state.repository.ts` 新增：
  - `findLatestPromptedInterview(userId: string): Promise<{ id: string; userId: string; status: string; respondentRating: number | null } | null>`：`status: 'COMPLETED'`, `ratingPromptedAt: { not: null }`, `orderBy: [{ ratingPromptedAt: 'desc' }, { id: 'desc' }]`, `select` 上述字段。
  - `recordRespondentRating(id: string, userId: string, rating: number): Promise<number>`：`updateMany({ where: { id, userId, status: 'COMPLETED', ratingPromptedAt: { not: null }, respondentRating: null }, data: { respondentRating: rating } })`，返回 `count`。
- `src/services/stream-message.service.ts#processMessageInternal`：在 `handleRegistration` 之后、`openTurnState` 之前调用 `tryRespondentRating(parsed)`：
  1. `parseRatingMessage` 为 null → 返回 null（走正常回合）；
  2. `repo.findActiveInterview(userId)` 非 null → 返回 null；
  3. `repo.findLatestPromptedInterview(userId)` 为 null 或其 `respondentRating !== null` → 返回 null；
  4. `repo.recordRespondentRating(id, userId, rating)`（0 或 1 均可）；
  5. 若 `parsed.sessionWebhook` 存在，`await this.sendReply(webhook, RATING_THANKS)`，捕获异常并忽略；无 webhook 不发（与既有 `finishWithReply` 一样在 `withUserLock` 内等待发送；不新增锁外发送路径）；
  6. 返回 `{ success: true, response: RATING_THANKS }`；不写 Message/Response、不改访谈状态/版本。
- 该方法在既有 `withUserLock` 内执行；查询与条件更新同一锁内完成。
- **重放（显式局限）**：同一入站消息的重放依赖既有 `admitStreamMessage`（messageId 去重缓存）在进入处理前拒绝；评分消息本身不落库。缓存有效期内重放被拒绝；缓存淘汰/进程重启后同一 messageId 可能再次进入处理：条件更新 `respondentRating: null` 保证不重复写入评分，但可能再次回复一次感谢（幂等但非恰好一次回复）。持久化消息级 dedup 超出本 sprint，沿用平台既有语义；测试覆盖缓存有效期内重放拒绝 + 条件更新不覆盖。评分后另一条新 messageId 的纯评分消息按「最新访谈已评分 → 既有流程」处理（设计如此）。

### 4.4 报告展示

- `src/repositories/interview.repository.ts`：`findByIdForReportDetail` 与 `findByIdForReportExport` 的 select 增加 `respondentRating: true`。
- `src/api/admin/report-view.ts`：`reportHeaderLines` 增加可选参数 `respondentRating?: number | null`；非空时追加 `- **受访者评分**: N/5`。调用方（Markdown 导出路由）传入 `interview.respondentRating`。
- `src/views/admin/content/report-detail.njk`：在报告头部/分析卡片区域，`{% if interview.respondentRating %}` 显示「受访者评分：N/5」。
- PDF/Excel 不改。

## 5. 边界与失败语义

- `strategyOf` 不抛异常；非法值返回 `null`；数据库 `NULL` 合法。
- 评分正则只接受 ASCII 1–5（可带空白与「分」）；其余走正常回合。
- 评分消息与感谢文本不写入 `Message`/`Response`；感谢发送失败不回滚评分、不抛错，返回成功结果。
- 评分查找与条件更新限定 `userId`，不跨用户；已评分后不再拦截，纯评分消息按既有流程处理。
- 评分资格以 `ratingPromptedAt` 持久化标记为准，不依赖投递成功；无时间窗。
- 模型自评列保留历史值但生产代码不读取/写入/展示。

### 5.1 实现级澄清

- **策略持久化校验**：repository 层 `normalizeStrategyForStorage` 只放行 1..10 的整数，其余写 `NULL`；不信任调用方。
- **`AnalysisReport.interviewerRating` 可空性**：Prisma schema 中为 `Int?`（可空、无默认值），不写即 `NULL`；不修改列定义，创建报告不受影响。
- **评分更新 0 行**：`count=0` 表示并发请求已写入评分（同一 per-user 锁下罕见）；不覆盖、不重试，仍返回成功与感谢，避免把已完成的评分误报为失败。
- **消息来源**：评分判定使用 `parseStreamMessage` 产出的文本 `content`（非文本消息 content 为空，不匹配正则，走正常回合）；附件/富文本由既有解析器先转为文本，规则与正常访谈消息一致。
- **每访谈一次评分**：语义是「最新一条带邀请的已完成访谈可被评分一次」；若该最新访谈已评分则不再拦截；若更新的访谈未评分，则它可以被评分（预期行为），不回溯更早未评分访谈。不是用户终身一次。
- **投递延迟**：感谢文本发送失败/延迟不影响评分落库；不新增 outbox；锁内等待发送与既有 `finishWithReply` 行为一致。

## 6. 测试与切片

1. **slice-1 schema/迁移**：迁移文件 + `prisma/schema.prisma` 字段/索引；PGlite 迁移可应用、历史行可读。
2. **slice-2 策略解析/提示词/文档**：`strategyOf` 全部接受/拒绝用例、`SmartResponseResult.strategy`、prompt 1–10、文档 10 策略。
3. **slice-3 Response.strategy 持久化**：`interviewingNode` 写入、`stageAssistantReply` 将 delta 写入 `pendingResponses`、`appendPendingResponses` 落库、mapper/save 路径、回退为 NULL、PGlite 集成断言。
4. **slice-4 analytics 策略分布**：service 聚合/空数据/舍入、API 字段、页面渲染、`STRATEGY_LABELS`。
5. **slice-5 模型自评移除**：prompt 不含、parse 忽略、analysis 不写、显式 select、渲染/导出断言。
6. **slice-6 评分邀请/标记**：完成消息含 `RATING_PROMPT`、非 COMPLETED 不含、节点返回 `ratingPromptedAt`、`writeFullState`/`saveState` 仅在 state 显式携带标记时写 `ratingPromptedAt`（不覆盖已有值）、无标记时不写、事务回滚后无标记、提交后才发送（`finishWithReply`）。
7. **slice-7 评分拦截/展示**：`parseRatingMessage`、无活跃/已评分/超时不存在、`updateMany` 条件、`count=0`、感谢发送失败、返回结果、报告详情/Markdown 展示。
8. **slice-8 回归**：全量 `npx vitest run`、`tsc --noEmit`、`npm run lint`。

## 7. 被否决的方案

- 不改用人工评分：路线图 M1 明确要求受访者评分与收尾收集；人工评分作为后续可选补充，不在本 sprint 替代。
- 不加 DB CHECK 约束：保持迁移纯加法式；应用层强制 + 测试覆盖。
- 不设评分时间窗：避免启动重发晚到导致邀请不可评分；采用「一次评分/用户 + 最新带邀请访谈」语义，已评分后不拦截。
- 不重构完成发送链路：保持 `saveFullState` → `finishWithReply` 顺序，`ratingPromptedAt` 与完成消息同事务写入，投递失败沿用既有 `delivered=false`/重发。
