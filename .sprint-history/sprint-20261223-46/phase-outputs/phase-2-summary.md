# Phase 2/6 DESIGN — Summary

- Sprint: `sprint-20261223-46`（M1a：可观测性与评分，`#289` + `#288`）
- 设计文档：`docs/plans/2026-12-23-m1a-observability-and-rating-design.md`
- 需求陈述：`.sprint-state/phase-outputs/requirements-m1a.md`
- 规格：`.sprint-state/phase-outputs/specification.yaml`（REQ-M1-1/2，AC-M1-01..10，DD-001..006）
- 切片：`.sprint-state/phase-outputs/slices-manifest.json`（8 个 AFK 切片，顺序 slice-1..8）

## R1 需求评审

- 3 席（architecture `deepseek-v4.1-flash`、technical `hy4-flash`、feasibility `gpt-6.1-terra`）最终 **3/3 APPROVED，consensus 1.0，2 轮**。
- 证据：`.sprint-state/phase-outputs/requirements-reviewed.json`（verdict APPROVED，head_commit `a055e66`，requirements_hash `fb47f9eb…`）。
- 主要收敛点：strategyOf 精确接受/拒绝；Response.strategy 持久化校验；interviewerRating 移除与显式 select；评分邀请/标记事务；评分拦截条件/条件更新/返回契约/无时间窗与每访谈一次。

## R2 设计评审

- 多轮评审后剩余意见均为实现级细节（`count=0` 结果区分、标记与消息配对 enforcement、响应 delta 切片、缓存淘汰后重放语义）。
- 按用户 2026-12-23 指示（架构级问题继续改，实现级细节交由 BUILD 测试/工具拦截）进入 BUILD；决定记录 DR-003/DR-004/DR-005。

## 关键设计决策

- 迁移：`20261223000000_m1a_strategy_and_respondent_rating` 仅 3 个可空列 + 1 个索引；无 DB CHECK；保留 `AnalysisReport.interviewerRating` 历史列。
- 策略：`strategyOf` 1..10 否则 null；repository `normalizeStrategyForStorage` 再校验；节点写入 → pendingResponses → DB。
- 评分：完成节点追加 `RATING_PROMPT` 并设 `ratingPromptedAt`；`writeFullState` 同事务持久化；`saveState` 不写标记；拦截仅在无活跃访谈且最近带邀请已完成访谈未评分时生效；条件 `updateMany`；感谢走纯传输 `sendReply`；返回成功契约。
- 展示：报告详情「受访者评分：N/5」、Markdown 头部 `- **受访者评分**: N/5`；PDF/Excel 不改。
