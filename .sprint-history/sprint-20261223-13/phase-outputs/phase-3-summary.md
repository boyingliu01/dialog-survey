# Phase 3/6 BUILD — Summary

- Sprint: `sprint-20261223-13`（M1b：伦理合规 #291）
- 依据：R1 需求 v15（APPROVED）+ `specification.yaml` + 8 个切片（slice-1..8，全部完成）
- 规格/切片：已按实际实现更新（DD-001..010；R2 残余按 DR-011 记录未纳入）

## 已交付

- **迁移/状态**：additive migration `20261223010000_m1b_consent_retention_artifacts`：`AWAITING_CONSENT`/`WITHDRAWN` enum、Interview 5 个可空列（consentAt/consentVersion/withdrawnAt/withdrawalRequestedAt/consentSnapshot）、`GeneratedArtifact`（无 FK、app UUID id、fileName @unique、kind、createdAt、interviewId 索引）。active/terminal/analytics/plan terminal/template usage 同步。
- **模板**：TemplateContent consent/retention 扩展；admin 扁平表单字段 + 原子校验/回显；`template-publish-validator` + `TemplateRepository` 覆盖 publish/update/updateWithVersion/任何保持 PUBLISHED 写入，失败不改库；历史无 consent 键 PUBLISHED 仅运行时默认、可 archive；现有 API/admin/E2E 测试按新契约更新。
- **同意状态机**：`consent-policy` 默认值/清洗/严格 snapshot 校验/固定提示；消息前置排序（pending 取消→注册→撤回→评分→同意）；所有新建入口 AWAITING_CONSENT+snapshot/version（消息创建、计划成员 add/import）；startInterview/计划发送使用 consentPrompt；接受事务前捕获 Template 并使用纯 `buildFirstQuestionMessageFromCapture`，事务内重读校验一致后写 consentAt/ACTIVE/首题 Message/AuditLog；拒绝/重发/非法快照 fail closed。
- **撤回**：request/confirm 目标选择与单事务；delete/anonymize 明确删除子表与字段、独立 `anon:v1:` 随机令牌、保留 snapshot/元数据、AuditLog 不删且 expiresAt=事件+90d；提交后释放 user lock→retention 互斥 legacy 采纳+artifact 清理，失败/异常返回固定 pending 文案并保留行；pending 取消/损坏快照阻断。
- **文件与留存**：`artifact-storage` canonical REPORTS_DIR 目录句柄/权限/owner/dev-ino 校验、直接最终文件 O_EXCL|O_NOFOLLOW 0600 独占写、不覆盖/不删预存 final、失败按打开 fd inode 对账；`artifact-registry` 登记/对账/清理/统一 sweep/1h stale/严格 UUID legacy 采纳；`retention-cleanup` 全状态判定、非法非 null 快照显式跳过 error/failed++、锁顺序 retention→user 事务删除子行+Interview+关联 AuditLog、artifact sweep；server 03:00 cron；`docs/ethics-and-privacy.md`。
- **报告/导出脱敏**：`report-anonymizer` 全字段写边界脱敏（AnalysisService 只存脱敏值、返回/Markdown 一致）；`export-anonymizer` 递归字符串值保留结构与语义；管理详情报告区读脱敏存储；Markdown 下载/PDF/Excel 拒绝缺失/WITHDRAWN 并脱敏；报告生成/重分析/PDF/Excel 写文件均在 sharedUserLock 内重查存在非 WITHDRAWN；PDF/Excel/report 文件经 GeneratedArtifact 登记并安全写。
- **共享锁/身份**：`user-lock` sharedUserLock/retention mutex；StreamMessageService 改用共享锁；所有创建入口（消息/同意/计划成员）加锁；`anon:v1:` 保留前缀入口拒绝/跳过。

## 验证

- `npx vitest run`：**251 files passed / 2857 passed / 4 skipped**（EXIT 0）
- `npx tsc --noEmit`：通过
- `npm run lint` 与 `npm run check`（Biome）：通过
- 新/改生产函数 CCN≤5（`node scripts/ccn-report.cjs --threshold 5` 变更文件无违规）
- 新测试：`tests/consent-policy.test.ts`、`tests/artifact-storage.test.ts`、`tests/m1b-artifact-retention.integration.test.ts`、`tests/m1b-stream-withdrawal.integration.test.ts`、`tests/m1b-template-publish.integration.test.ts`；`tests/stream-message-first-turn.test.ts` 重写为新同意流程。

## 已知残余/范围收缩（DR-011，见 design-review-r2/phase-2-summary）

- R2 追加硬化未实现：DB RuntimeLease/fencing、publishedAt+temp/hardlink 崩溃协议（实现选择 R1 允许的直接最终独占写）、启动自动修复旧报告/快照/legacy 文件、运维修复 CLI、sweep 条件 CAS（通过 user lock+retention 互斥+active 重查）。
- 非法非 null snapshot：保留 fail-closed 与留存跳过 error/failed++；修复需运维手动修正合法快照（文档说明，无自动 CLI）。
- 非 legacy 未登记文件不自动删除；legacy 采纳严格 UUID 命名。
