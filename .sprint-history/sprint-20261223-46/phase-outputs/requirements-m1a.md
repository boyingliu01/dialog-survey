# M1a 需求：可观测性与评分（#289、#288）

## 范围

- 只做 `#289`（追问策略 1–10、`Response.strategy`、analytics 策略分布）与 `#288`（模型自评退出质量结论、受访者评分落库与展示）。
- `#291` 归 M1b；不引入 HostStyle（M2）；不新增依赖；迁移只加可空列与索引。
- strategy 1..10、rating 1..5 由应用层强制（不加 DB CHECK）。

## REQ-M1-1 策略 1–10 与分布

- `generateSmartResponse` 提示词策略清单与输出格式统一为 1–10；`docs/code-race-8th/01-陈述文档.md` 改为 10 种并补第 10 条「已答 / 前提已锁定」。
- `strategyOf(parsed)` 只接受 number（整数 1..10；JSON `1.0` 解析为 1 按 1 接受）或 string 匹配 `/^(?:[1-9]|10)$/`；其余（0、11、负数、非整数、`"01"`、`"1.0"`、空白、`+1`、全角、布尔、null、对象、数组、NaN/Infinity、缺失）返回 `null`，不抛异常。
- `StructuredResponse.strategy`/`SmartResponseResult.strategy`: `number | null`。LLM 成功且结构化解析成功 → `strategyOf` 结果；失败/不可解析/`nextResult` → `null`。`interviewingNode` 把非空值写入当前回答 `Response.strategy`；`null` 时为 DB `NULL`。
- `AnalyticsService.getStrategyDistribution()` 返回 10 项（1..10 升序）`{ strategy, count, percentage }`；分母为 1..10 内 `Response.strategy` 行数；`percentage = 分母 0 ? 0 : Math.round(count/分母*100)`；空数据全 0。`STRATEGY_LABELS`: 1 认真回答、2 敷衍回答、3 困惑不理解、4 拒绝不想答、5 不满情绪激动、6 要求结束、7 要求跳过、8 质疑测试边界、9 转移话题、10 已答 / 前提已锁定。
- `GET /admin/api/analytics/data` 的 `data.strategyDistribution` 为该数组；analytics 页新增「追问策略分布」区块按 `STRATEGY_LABELS` 展示名称/计数/百分比；失败沿用 500。

## REQ-M1-2 模型自评移除与受访者评分

- 提示词 `analyzeWithDimensions` 不含 `interviewerRating`；`parseDimensionAnalysis`/`ReportWithDimensions` 不解析/保留它；`AnalysisService` 不写它。`AnalysisReport.interviewerRating` 为既有 `Int?` 列，保留历史、不改列定义、不写新值。
- 质量结论区域（报告详情情感/关键发现/建议卡片、Markdown `analysisSectionLines`、PDF 正文、Excel「报告摘要」）不得包含模型自评。生产代码不读取/写入/展示 `interviewerRating`（注释允许）；报告读取用显式 `select` 排除该列：
  - `AnalysisService.getReportByInterviewId` select：`{ id, interviewId, content, keyFindings, sentiment, recommendations, dimensionTags, emergentTags, createdAt }`；
  - `AnalysisService.findRecentReports` select：上述字段 + `interview: { select: { id, userId, status } }`；
  - `ExportService.findLatestReport` 保持现有 select `{ content, keyFindings, sentiment, recommendations }`；
  - `interviewRepo.findByIdForReportDetail` select：`BASE_INTERVIEW_SELECT`（`id, userId, status, planId`）+ `createdAt, completedAt, respondentRating, template: { content }` + `messages` + `responses(questionId, content, isFollowup, followupDepth)`；
  - `interviewRepo.findByIdForReportExport` select：`BASE_INTERVIEW_SELECT` + `respondentRating` + `messages`。
  生产代码对 `AnalysisReport` 的查询仅有上述三处 + `create`。
- 报告详情在 `respondentRating` 非空时显示「受访者评分：N/5」；Markdown 头部增加 `- **受访者评分**: N/5`。两处通过上述 Interview 查询读实时 Interview；缺行沿用 404；PDF/Excel 不要求显示它。
- 节点结果 `status = COMPLETED` 时收尾响应末尾追加 `RATING_PROMPT`（`\n\n最后，请给这次访谈打个分（1-5 分，5 分为最满意），直接回复数字即可。`）；非 `COMPLETED` 不追加。
- 新增 `Interview.respondentRating Int?`、`Interview.ratingPromptedAt DateTime?`、索引 `Interview(userId, status, ratingPromptedAt)`。`ratingPromptedAt` 标记「完成回合已持久化含评分邀请的收尾消息」：完成节点在追加 `RATING_PROMPT` 时把 `ratingPromptedAt` 设为 `state.ratingPromptedAt ?? now`，`writeFullState` 在同一 DB 事务写入完成状态、收尾 assistant 消息并持久化 `ratingPromptedAt`（不覆盖已有值）；`sendReply` 在事务提交后执行，不属事务；投递失败沿用 `delivered=false`/重发。`InterviewState` 增加可选 `ratingPromptedAt?: Date`（仅用于传递本回合已追加邀请，不新增数据库列）。**资格判定以持久化标记为准，不以投递成功为前提**（显式取舍）：若收尾消息未投递，用户不会看到邀请、也不会评分；若后续重发成功，用户仍可评分（无时间窗）；本 sprint 不做「投递失败则撤销资格」。
- 拦截优先级：报名注册（既有 `handleRegistration`，仅在 `ENABLE_JUDGE_REGISTRATION` 开启且消息恰为 `报名` 时生效）→ 评分拦截 → 正常回合；评分正则只匹配 1–5，与 `报名` 不重叠。同时满足才拦截：
  1. `trim()` 后匹配 `/^([1-5])(?:\s*分)?$/u`（仅 ASCII 1–5，可带空白/「分」；拒绝全角、`05`、自然语言）；
  2. 无活跃访谈（无 `status IN (PENDING, ACTIVE, PROCESSING, WAITING)`）；有活跃访谈时纯数字走正常回合；
  3. 该 userId 的最近一条 `status='COMPLETED'` 且 `ratingPromptedAt` 非空的 Interview（`ratingPromptedAt DESC, id DESC`，用上述索引）存在，且该行 `respondentRating IS NULL`。若该行已评分，则不拦截、按既有流程处理（不回溯更早未评分访谈）。
  - `respondentRating` 空：条件更新 `updateMany({ where: { id, userId, status: 'COMPLETED', ratingPromptedAt: { not: null }, respondentRating: null }, data: { respondentRating: n } })` 并回复 `感谢您的评分！`。
  - `updateMany` 的 `count=0`（并发已被其他请求写入）：不覆盖、不重试、不新建访谈；仍回复感谢并返回成功结果。
  - 感谢用纯传输层 `sendReply`；不调用 `finishWithReply`/`deliverAndRecord`/`saveFullState`，不写 `Message`/`Response`，不改状态/消息/响应/版本/`completedAt`；评分消息不写库。
  - **可观察结果**：评分处理成功（`count=1` 或 `count=0`）时 `processMessageInternal` 返回 `{ success: true, response: '感谢您的评分！' }`，无论 `sendReply` 成功、返回 false 还是抛错；感谢发送失败时评分保留、不重试/不回滚、不向调用方报错；不写入 Message/Response。
  - 一次评分/用户：目标固定为最近一条带评分邀请的已完成访谈（先选最近，再检查是否未评分）；无时间窗口；该行已评分后不再拦截，纯评分消息按既有流程处理（开启新访谈，受既有冷却限制），不回溯更早未评分访谈。非纯评分、无带邀请已完成访谈或最近一条已评分 → 既有流程。
  - 并发：`withUserLock` 串行化同一 userId 的消息处理；活跃检查、最近查询、条件更新均在锁内；更新带 `id+userId+respondentRating: null`。其他创建路径（如计划发送）不要求加锁；若其在检查与更新之间并发创建新访谈，评分仍写入已查询到的旧访谈，新访谈保持活跃且不被修改（显式接受该良性竞态），不引入跨表事务。
- 完成投递：不调整既有方法顺序。`persistAndFinishTurn` 先 `saveFullState`（内部 `writeFullState` 事务：追加含收尾消息的 pending messages、更新 `status`/`completedAt` 并写 `ratingPromptedAt`），成功后调用 `finishWithReply`（`deliverAndRecord` 调 `sendReply` 并 `markAssistantMessageDelivery` 记录 `delivered`）。`sendReply` 失败按既有 `delivered=false`/启动重发处理，不新增 outbox。

## 验收标准

- **AC-M1-01**：提示词输出格式 1–10 且无 `1-9`；陈述文档写 10 种策略并列出第 10 条。
- **AC-M1-02**：`strategyOf` 对 number 1..10 与 string `"1"`..`"9"`/`"10"` 解析正确；拒绝列表全部返回 `null`；不抛异常。
- **AC-M1-03**：LLM 成功解析时 `Response.strategy` 等于 `strategyOf` 结果（1..10 或 `NULL`）；失败/不可解析回退为 `NULL`；迁移可应用且历史行可读。
- **AC-M1-04**：`getStrategyDistribution()` 返回 10 项 1..10（分母/舍入/空数据按上文）；API `data.strategyDistribution` 相等；页面按 `STRATEGY_LABELS` 渲染名称/计数/百分比。
- **AC-M1-05**：提示词不含 `interviewerRating`；模型返回含该字段 JSON 时结果不含它；创建报告不写它。
- **AC-M1-06**：报告详情/Markdown/PDF/Excel 均不展示模型自评；渲染输出断言不含 `interviewerRating`；生产代码不读取/写入/展示该字段（注释允许）；报告查询显式排除该列。
- **AC-M1-07**：完成消息以 `RATING_PROMPT` 结尾；无活跃访谈时 1–5 纯评分写入最近一条带评分邀请的已完成访谈的 `respondentRating`（仅当该行未评分），返回 `{ success: true, response: '感谢您的评分！' }` 并发送感谢；`updateMany count=0` 不覆盖、不重试、不新建访谈，仍返回同一成功结果；感谢发送失败不回滚评分、不抛错；最近一条已评分/非评分/无带邀请已完成访谈/有活跃访谈走原流程（不回溯更早未评分访谈）；评分与感谢不写 `Message`/`Response`。
- **AC-M1-08**：报告详情与 Markdown 在 `respondentRating` 存在时展示该评分，不存在时不显示该行；PDF/Excel 不要求展示它。
- **AC-M1-09**：迁移仅新增 `Response.strategy`、`Interview.respondentRating`、`Interview.ratingPromptedAt`（均可空）与索引 `Interview(userId, status, ratingPromptedAt)`；历史行可读。
- **AC-M1-10**：全量测试、`tsc --noEmit`、`npm run lint` 通过。

## 安全与边界

- 评分只接受上述正则；不解析自然语言。
- 评分查找限定 userId；条件更新带 `userId` 与 `respondentRating: null`；不跨用户、不覆盖已评分值。
- 分布只读聚合，不暴露原文；`Response.strategy` 只接受 1..10 或 `NULL`（应用层）。
- 移除模型自评不改变既有报告内容/脱敏逻辑；不删除历史列。
