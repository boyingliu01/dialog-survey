# M1b Design — 伦理合规（#291）

需求：`.sprint-state/phase-outputs/requirements-m1b.md`（v15，R1 3/3 APPROVED）。本文只定义实现结构与接口边界；所有安全/失败语义以需求为准，本文不收敛或替换需求。

> **实现状态（DR-011）**：BUILD 以已批准 R1 v15 需求为实现基线。§10–§12 中超出 R1 范围/与 R1 冲突的 R2 追加硬化（RuntimeLease/leader fencing、publishedAt+temp/hardlink 崩溃协议、自动修复非法快照/回填旧报告）**未纳入本期实现**，记录于 `design-review-r2.md`/`phase-2-summary.md` 残余风险；实际实现见 `specification.yaml`、代码与测试。

## 1. 架构分解

新增/改造模块：

| 模块 | 责任 |
|---|---|
| `src/utils/consent-policy.ts` | 模板 consent/retention 默认值、归一化/清洗、`validateTemplateConsentFields`、`buildConsentSnapshot`、`validateConsentSnapshot`、`resolveConsentSnapshotForInterview`（仅 null 走 legacy）、`composeConsentPrompt`、`validateTemplateForPublish`、消息/控制正则与 AUTO160 常量 |
| `src/utils/interview-status.ts` | 显式 `ACTIVE_INTERVIEW_STATUSES` / `TERMINAL_INTERVIEW_STATUSES` / `isInteractiveActiveStatus` / `isTerminalStatus` / 保留前缀 `ANON_USER_PREFIX='anon:v1:'` 与 `isReservedAnonymousUserId` |
| `src/utils/user-lock.ts` | 共享 per-user 进程内互斥（`UserLockRegistry.run(userId, fn)`，单实例部署假设）；消息处理、创建入口、报告/导出、留存逐访谈使用同一实例；设计约定不重入，调用方不得在已持有锁时再次调用 |
| `src/utils/retention-mutex.ts` | 进程内 retention 互斥（`runExclusive`），锁顺序 `retention → per-user` |
| `src/utils/artifact-storage.ts` | 基于 canonical `REPORTS_DIR` 目录句柄的 symlink-safe 文件操作：`writeRegistered`（写前登记由 registry 完成）、独占临时/直接写、无覆盖发布、lstat/unlink（不跟随 symlink）、readdir（仅 legacy 采纳）、dev/ino 校验、fail-closed 错误类型 |
| `src/utils/report-anonymizer.ts` | `anonymizePII` 对 AnalysisReport 所有字段的写边界脱敏（content/keyFindings/recommendations/emergentTags/sentiment/dimensionTags.dimensionId/label/quotes） |
| `src/utils/export-anonymizer.ts` | 递归匿名化导出数据模型/导出字符串（Interview/Plan+inviteeData/inviteeInfo/Template 递归 content/Message/Response/Report），供 Markdown/PDF/Excel 生成入口使用 |
| `src/services/template-publish-validator.ts` | 模板写路径统一验证：基于 `existing` + 目标 content/status 校验 `PUBLISHED` 不变量；历史豁免仅运行时读取；`TemplatePublishValidationError(code, message)` |
| `src/services/interview-consent.service.ts` | 同意状态机（创建/接受/拒绝/重发/撤回控制），快照解析校验，接受时事务与首题发送；提供 `createAwaitingConsentInterview` 共享创建函数 |
| `src/services/interview-withdrawal.service.ts` | 撤回 pending 标记/目标查询、delete/anonymize 单事务、AuditLog、提交后清理编排与正常/pending 响应选择 |
| `src/services/generated-artifact.service.ts` | `GeneratedArtifact` 写前登记、唯一命名 `${id}.${ext}`、写/发布失败对账、按访谈/全表清理、strict legacy 采纳、审计统计；封装 `ArtifactStorage` |
| `src/services/retention-cleanup.service.ts` | `cleanupExpired(now?)`：legacy 采纳→过期 DB 删除（per-user lock）→统一 artifact sweep；计数/日志；独立于 AuditCleanupService |
| `src/services/export-service` 改造 | PDF/Excel/下载入口：状态校验、user lock、导出数据脱敏、经 `GeneratedArtifactService` 写文件 |
| `src/services/report.service.ts` / `analysis.service.ts` 改造 | 报告字段脱敏写边界、Markdown 报告经 artifact service、生成/重分析 user lock + 非 WITHDRAWN 校验 |
| `src/services/stream-message.service.ts` | 前置控制流排序、同意/撤回拦截、发布后清理钩子、接收共享 `UserLockRegistry` |
| `src/services/registration.ts` / `interview-plan-members.service.ts` / plan send | 保留前缀拒绝/跳过；所有 Interview 创建走共享创建 helper（AWAITING_CONSENT+snapshot）；计划发送使用 consentPrompt |
| `src/server.ts` / `src/server-task-helpers.ts` | 同一 shared lock 注册 retention daily 03:00 cron；初始化 artifact storage canonical dir |
| `docs/ethics-and-privacy.md` | 伦理/隐私/留存/联系人/安全边界/运维文档 |

## 2. 数据模型与迁移

Prisma：

- `enum InterviewStatus` 增加 `AWAITING_CONSENT`、`WITHDRAWN`（迁移 SQL 用 `ALTER TYPE ... ADD VALUE`；Prisma schema 同步）。
- `Interview` 增加可空列：`consentAt DateTime?`、`consentVersion String?`、`withdrawnAt DateTime?`、`withdrawalRequestedAt DateTime?`、`consentSnapshot Json?`。
- `model GeneratedArtifact`（无 FK、无级联）：
  `id String @id`、`interviewId String`、`fileName String @unique`、`kind String`、`createdAt DateTime @default(now())`，`@@index([interviewId])`。
- 迁移目录在 M1a 之后（`prisma/migrations/20261223010000_m1b_consent_retention_artifacts`）：新增 enum 值、5 个 `ADD COLUMN`、`CREATE TABLE GeneratedArtifact` + 唯一约束/索引；不改写/删除既有数据。
- `src/core/types/index.ts` 状态 enum 同步；`interview-state.repository` 活跃状态、analytics `ALL_STATUSES`、`plan-completion` 终止状态、template usage/状态标签等显式纳入新值（测试覆盖）。

## 3. 模板配置、快照与发布校验

- **模板归一化**（唯一入口 `consent-policy.ts`）
  - `normalizeTemplateConsent(content)` 按需求清洗 `consent.text`/`contact`、解析 version/retentionDays/policy，生成合法规范化策略；任何缺口使用需求默认值（仅用于新快照/legacy 解析）。
  - `buildConsentSnapshot(content)` 返回严格形状 `{text,version,retentionDays,withdrawalPolicy,contact}`；不合法则抛内部错误，绝不持久化非法快照。
  - `validateConsentSnapshot(raw)` 严格校验已存 JSON（不 trim 修正后静默接受：校验规范化后等于合法形态且字段合法）；返回 discriminated `{ok:true,snapshot}|{ok:false,reason}`。
  - `resolveConsentSnapshotForInterview(interview, templateContent)`: `consentSnapshot === null` → 对当前模板走 `buildConsentSnapshot`（legacy）；非 null → `validateConsentSnapshot`，失败抛出 `InvalidConsentSnapshotError`（调用方 fail closed）。
  - `composeConsentPrompt(snapshot)` 生成需求固定结构（模板补充说明在前，系统固定条款最后+优先级声明）；所有文本经统一清洗。
- **模板编辑器**：`template-form.ts` 增加 `consentText/consentVersion/retentionDays/withdrawalPolicy/retentionContact` → 嵌套 `consent/retention`；半套 consent/retention 返回明确 error（422）；`buildContentFromForm`/编辑页 context/`template-new.njk`/`template-edit.njk` 字段回显。
- **发布校验**：`template-publish-validator.ts` `validateTemplateWrite({existingContent, existingStatus, nextContent, nextStatus})`
  - 仅当目标状态为 `PUBLISHED` 时强制：consent.text（清洗后非空、长度/控制/保留标记）、consent.version、retention（days/policy/contact）校验；错误码映射 API 400 `{error}` / admin 422 `htmlError`；失败不写库。
  - 覆盖所有写入路径：`TemplateRepository.publish`、`update`（若最终状态 PUBLISHED；含仅改名/内容更新）、创建（若可设置 PUBLISHED）、模板导入（admin/import）统一调用；`archive` 跳过校验。历史遗留 `PUBLISHED` 且 content 无 `consent` 键仅在读取/运行时用默认值；任何保持/置为 PUBLISHED 的写入均校验，因此豁免不会扩展。
- **运行时模板读取**：`loadTemplateContent` 允许新字段透传；现有 invitation/questions 字段不变。

## 4. 同意与撤回流程

### 4.1 共享创建与锁

- `createAwaitingConsentInterview(prisma, {userId, templateId, planId?})`：拒绝保留前缀；读取模板内容→`buildConsentSnapshot`→create Interview（`status='AWAITING_CONSENT'`、`consentSnapshot`、`consentVersion`、`version=1`）；不创建 Message/Response。
- 所有创建入口（`StreamMessageService` 消息创建、`InterviewStateRepository.createInterview` 委托 helper、计划成员导入/创建、任何 service）在**已持有该目标 userId 的 shared user lock** 内调用；计划成员服务在事务前按成员 userId `userLock.run`，锁内重查交互活跃/唯一性，冲突按路径既有语义跳过/复用/失败。消息路径外层 `processStreamMessage` 已持锁，不重入。
- `ANON_USER_PREFIX` 在消息准入、注册、计划成员导入/发送、创建 helper、按 userId 查询入口拒绝/跳过并记录 error（无 DB 变更/失败结果）。

### 4.2 消息前置顺序（`StreamMessageService.handlePreTurn`）

新增内部 `PreTurnOutcome = { result: ProcessResult; afterRelease?: () => Promise<ProcessResult> } | null`，由 `processStreamMessage` 在释放 user lock 后执行 `afterRelease` 并返回最终结果（仅撤回确认需要；`afterRelease` 在 retention mutex 内完成清理后再发送一次控制回复，返回最终文案）。

顺序（进入 `handlePreTurn` 后）：

1. **pending-cancel**：`prisma.interview.findFirst({where:{userId,withdrawalRequestedAt:{not:null}}})`；若存在且 trim 内容不匹配 `WITHDRAW_CONFIRM_RE`：事务/update 清空该 userId 所有 `withdrawalRequestedAt`；失败记 error 返回 `{success:false,error}`（不继续/不发送）。
2. `handleRegistration`（既有；消息恰为 `报名` 且开关开启）。
3. `withdrawalService.handleRequestOrConfirm(...)`：
   - confirm：找唯一 pending 访谈；无 pending 返回固定文案；有则校验快照→策略→单事务 delete/anonymize+AuditLog（非法快照 fail closed 返回失败，pending/数据/文件不变）；成功后不立即发送回复，返回 `afterRelease` 执行「释放用户锁→retention mutex→legacy 采纳→重查当前 artifact 行→清理 final/tmp→选择正常/pending 文案→发送」。
   - request：目标选择 active 优先，否则最近 COMPLETED/INTERRUPTED/CANCELLED（按 `completedAt ?? createdAt`/id 降序，JS 排序），单事务清空该用户所有 pending 后设置目标 pending；失败返回失败；成功返回固定确认提示。
4. M1a `tryRespondentRating`（其 active 检查通过 repository 扩展后的活跃集合自动含 AWAITING_CONSENT）。
5. `interviewConsentService.handleMessage(parsed)`：
   - 存在活跃 AWAITING_CONSENT：校验快照（fail closed）；
     * accept 正则：事务外调用 `planningNode`/首题生成 helper（复用既有首题构造，抛错返回失败）；成功后 `InterviewStateRepository` 新方法 `completeConsentGrant` 单事务更新 Interview（`consentAt`、`status='ACTIVE'`、`withdrawalRequestedAt=null`、`currentQuestion=0`、保留 consentVersion）+ 创建首题 assistant Message + `AuditLog CONSENT_GRANTED`；失败回滚返回失败；成功后按既有投递记录发送（失败 delivered=false，由启动重发恢复），返回首题文案。
     * decline 正则：单事务更新 `status='CANCELLED'`、清 consentAt/consentVersion、保留 consentSnapshot、清 pending；返回固定文案。
     * 其他：从校验后的快照重发同一提示，无业务 DB 变更。
   - 无活跃访谈：先走既有冷却检查（复用 stream gatekeeper 的冷却逻辑/文案）；冷却中返回既有拒绝；否则 `createAwaitingConsentInterview`（在同一 user lock 内），返回 `{success:true,response:composeConsentPrompt(snapshot)}`，无 Message/Response/首题。
   - 既有 PENDING/ACTIVE/PROCESSING/WAITING：不拦截，交回正常流程。

### 4.3 撤回事务与清理编排

- `InterviewWithdrawalService` 策略：`resolveConsentSnapshotForInterview`；delete 单事务删 Message/Response/AnalysisReport/AnalysisFailure + Interview + AuditLog `INTERVIEW_WITHDRAWN`；anonymize 单事务删子行、更新 Interview（status WITHDRAWN/withdrawnAt/pending null/`userId='anon:v1:'+randomUUID()`/清评分与报告路径，保留 consentSnapshot/元数据）+ AuditLog。**撤回事务不删除任何 AuditLog 行**。
- `afterRelease`：`retentionMutex.runExclusive(async () => { legacyAdopt(); cleanupArtifactsForInterview(); })`，在互斥内重查当前 artifact 行，逐条经 `ArtifactStorage` 清理 final+tmp（缺失视为成功，删除成功行；失败保留/记 error）；全部成功返回正常成功文案，任一失败/或清理阶段异常（含锁获取/采纳/查询/unlink/删行异常）捕获记 error/保留未确认清理行，返回 pending 文案；不抛出、不返回失败（DB 撤回已提交）。无待清理 artifacts 时正常文案。
- AuditLog 生命周期：撤回不删；关联审计行仅由（a）留存清理删除现存过期 Interview 行事务同删，或（b）既有 `AuditCleanupService` 按 `expiresAt` 清理（先到）。delete 策略后仅（b）；anonymize 后（a）/（b）先到。
- 后续消息正常走 §4.2 步骤 2/3/4/5（无活跃→冷却检查→同意创建），被撤回访谈不是 COMPLETED，不贡献冷却；其他 COMPLETED 冷却照常生效。

## 5. Artifact 存储与留存清理

### 5.1 ArtifactStorage（symlink/TOCTOU）

- `ReportsDirectory` 在首次使用/服务初始化：`mkdir`（如需要）→`realpath` canonical→`open(canonical, O_RDONLY|O_DIRECTORY|O_NOFOLLOW)` 保存 fd 与初始 `dev/ino`；每次操作前后 `fstat(fd)` 与 `lstat(canonical)` 校验 dev/ino 未变；路径使用 `/proc/self/fd/<fd>/<basename>`（Linux dirfd 相对；不支持则 fail closed）并校验 basename 单级、无分隔符/`.`/`..`。
- 写临时：`open(dirfdPath(tmp), O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW, 0o600)`；写内容/fsync/close；最终 `link(dirfdPath(tmp), dirfdPath(final))` 无覆盖原子发布，成功后 unlink tmp；已存在 final/symlink → 失败，绝不覆盖；临时不存在时按失败对账。
- `lstat`/`unlink`：symlink 不跟随，unlink 链接本身；目录/非 owned/父 inode 变化 → fail closed 错误；`readdir` 仅用于 legacy 采纳扫描。
- 所有 fs 错误转换为 `ArtifactStorageError`；调用方按 fail-closed/对账/pending 处理。

### 5.2 GeneratedArtifactService

- `registerAndWrite({interviewId, kind, ext, content})`：应用 `crypto.randomUUID()` 生成 id→`fileName=${id}.${ext}`→`prisma.generatedArtifact.create`（写前登记）；写失败/发布失败→`reconcileFailure(fileName)`：目录相对 lstat/unlink final 与 tmp；仅两者确认不存在→删除 artifact 行；否则保留行；异常记录并保留行；返回失败。
- `cleanupInterviewArtifacts(interviewId, {lockUserId?})`（调用方需在 retention mutex 内；若需 user lock 由调用方按顺序获取）；`sweepAllArtifacts(now)`：遍历全部行，按需求分 missing/WITHDRAWN 与 existing 非 WITHDRAWN 两分支（后者 user lock；tmp 清理、双缺失+1h stale 行删除）；`adoptLegacyArtifacts()`：readdir 仅严格 UUID legacy 正则→冲突幂等插入（kind legacy_adopted，app id）；所有文件操作走 ArtifactStorage。
- 写入集成：`report.service` 的 `saveReport` 与 `ExportService` PDF/Excel 文件输出替换为 `GeneratedArtifactService.registerAndWrite`；返回 canonical path；写失败时报告仍可返回但错误记录（报告文件缺失）；导出写失败返回错误。

### 5.3 RetentionCleanupService

- `cleanupExpired(now = new Date())`：`retentionMutex.runExclusive` 内：
  1. `adoptLegacyArtifacts()`（幂等）。
  2. 查询全部候选（所有状态），逐行确定快照策略：有效/null 得 retentionDays 与参考 `withdrawnAt ?? completedAt ?? createdAt` 判定过期；非 null 非法快照→显式例外（error/`failed++`/跳过）。
  3. 对每个过期候选：若存在且非 WITHDRAWN，按顺序保持 retention mutex 内获取 `userLock.run(userId)` 并在锁内重新查询/复核；`WITHDRAWN`/不存在仅 mutex。单事务删除 `Message/Response/AnalysisReport/AnalysisFailure/Interview` + 关联 AuditLog；异常回滚该访谈、log、`failed++`、继续。不删 GeneratedArtifact。
  4. `sweepAllArtifacts(now)`。
  5. 聚合 `{deletedInterviews, deletedFiles, failed}` info 日志；不抛异常。
- cron：`registerScheduledJobs` 创建 `RetentionCleanupService`（shared registry/lock/storage），`server-task-helpers` 新增 `createRetentionCleanupTask` cron `'0 3 * * *'`，错误捕获日志；与 AuditCleanup 并存。测试注入 `now`/直接调用服务，无需等 cron。

## 6. 报告与导出脱敏

- `report.service.ts`：`generateReport`/`generateReportWithDimensions` 在写入 `AnalysisReport` 与调用 `saveReport` 前对报告字段应用 `anonymizeReportFields`（全部字段）；确保无任何 raw report 落库/落盘。`AnalysisService` 返回结果前确认/应用同一脱敏；维度 quotes 脱敏合并。
- `AnalysisService.analyzeInterview` 与 reanalyze：先查 Interview（userId/status），`userLock.run(userId)` 内重查存在且非 WITHDRAWN 后执行生成/落库/写报告；缺失/WITHDRAWN 返回错误不写报告/文件。
- `ExportService`：导出方法/路由进入时查 Interview 存在且非 WITHDRAWN，`userLock.run(interview.userId)` 内重查后生成；所有 PDF/Excel 使用的 Interview/Plan(inviteeInfo/inviteeData)/Template/Report/Message/Response 数据副本先经 `anonymizeExportData`；PDF/Excel 文件写入走 artifact registry（kind report_pdf/report_xlsx，ext pdf/xlsx），返回 canonical 文件路径。
- Markdown 下载路由：拒绝缺失/WITHDRAWN；对 header 行、报告字段、transcript 行逐串应用 `anonymizePII` 后再 join（不写文件）。
- 管理报告详情：展示原始 transcript（既有）+ 读取已脱敏存储报告（无需改变展示数据来源；报告落库时已脱敏）。

## 7. 测试与切片策略

- 单元测试优先纯函数（consent-policy/status/validators/anonymizers/storage fail-closed），集成测试用 PGlite + 临时 `REPORTS_DIR`（含 symlink/已存在 final/父目录替换/legacy 文件名/并发锁）。
- 所有既有模板/发布/消息/计划/报告/导出测试按新契约更新；回归用全量 `npx vitest run`、`tsc --noEmit`、`npm run lint`。
- 切片清单见 `slices-manifest.json`；顺序：基础状态/迁移/锁/存储工具 → 模板配置与发布/编辑器 → 同意流程与所有创建入口 → 撤回/审计生命周期/清理编排 → artifact 注册/对账/脱敏导出 → 留存清理/legacy 采纳/cron/docs → 全量回归与文档/边界测试。

## 8. 已知实现取舍

- 单实例部署假设：per-user 锁与 retention 互斥均为进程内；沿用既有 `withUserLock` 模型，不引入分布式锁。
- 不做 consent text 法务语义 NLP 校验；以清洗/保留标记/长度/控制字符校验 + 固定条款优先边界约束。
- 保留的 Interview 行在 anonymize 后是假名化+内容删除（可按 interviewId 关联元数据，文档明示），不宣称不可逆匿名化。
- 未登记非 legacy 文件不自动删除；运维文档说明手动处理。legacy 采纳仅匹配严格 UUID 旧命名。

## 9. R2 设计评审收敛与修订（覆盖上述冲突细节）

以下为最终实现约束，优先于前文任何较松表述：

1. **旧快照冻结修订（AR-01）**：保留 approved 需求的 null→legacy 回退路径（仅 unbackfilled/null 行或人工测试行）。部署/启动 remediator 另外提供幂等 `pinLegacyConsentSnapshots()`：对所有既有 `consentSnapshot=null` 的历史 Interview，按当前模板/defaults **一次性**解析并写入合法 `consentSnapshot`/`consentVersion`；在开始承接撤回/留存动作前执行（运维命令或启动迁移步骤，文档化）。之后模板更新不再改变既有访谈的同意/留存/撤回语义；缺模板/异常模板仅走显式 fail-closed/legacy 回退并记录。
2. **匿名化字段与关联记录完整性（AR-02/XX-02）**：anonymize 单事务明确逐表操作：`message.deleteMany({interviewId})`、`response.deleteMany({interviewId})`、`analysisReport.deleteMany({interviewId})`、`analysisFailure.deleteMany({interviewId})`，更新 `interview` `status=WITHDRAWN`、`withdrawnAt=now`、`withdrawalRequestedAt=null`、`userId='anon:v1:'+randomUUID()`、`respondentRating=null`、`ratingPromptedAt=null`、`reportPath=null`、`currentQuestion=0`、`followupCount=0`、`nudgeCount=0`、`sendError=null`，保留 `consentSnapshot`（模板文本/策略/联系人，无受访者内容）、`id/interviewId/templateId/planId/createdAt/completedAt[started?]/status/consentVersion` 元数据；`AuditLog` 不删（仅事件元数据）。`InterviewPlan.inviteeData`/模板属计划与模板域，不修改（文档明确边界；计划管理另行删除）。删除清单以 schema 中所有带 `interviewId` 的访谈内容表为准，新增此类表须显式纳入（测试给 schema/表清单断言）。
3. **既有数据/文件修复（AR-03）**：部署 remediator `remediatePreUpgradeReports()` 幂等执行：(a) 分批对所有现有 `AnalysisReport` 行应用 `anonymizeReportFields` 并只写回脱敏值（单批事务，失败重试，完成日志无 PII）；(b) 对 `REPORTS_DIR` 内严格 UUID legacy 命名的旧报告/导出文件（md/pdf/xlsx），经 ArtifactStorage 采纳登记后**删除**旧文件（pre-upgrade PDF/XLSX/MD 可能含原文且不可安全重写）；后续按需从脱敏存储报告重新导出/生成新脱敏文件；未登记非 legacy 文件不动（文档手动）。该修复在对外启用前/启动后一次性运行，且与 retention 互斥、user lock 顺序一致；legacy 采纳/留存清理的常规路径仍保留。
4. **切片依赖重排（AR-04）**：`ArtifactStorage/GeneratedArtifactService/legacy 采纳` 切片移到撤回之前（slice-4 = artifact 基础，slice-5 = 撤回），撤回的提交后清理可依赖已交付 artifact 基础设施；manifest/execution_order 同步更新。
5. **审计删除边界（AR-05/TC-04）**：留存事务仅在删除一个仍存在的过期 `Interview` 行时，同事务删除 `AuditLog` 中 **`entityType='Interview' AND entityId=该 interviewId`** 的行（仅该访谈的 `CONSENT_GRANTED`/`INTERVIEW_WITHDRAWN` 事件）；不按其他 entityType/其他 interviewId 删除；更早被撤回 delete 的行无 Interview 行，其审计行不受留存事务影响，仅通用 `AuditCleanupService` 按 expiresAt 清理。删除授权来自该访谈行的留存到期删除；docs 明确该边界与 `expiresAt` 先到关系。撤回事务永不删 AuditLog。
6. **写失败对账绝不删预先存在的 final（XX-01）**：写入协议最终选用 **(b) 直接最终文件独占写**：登记 artifact 行后，经目录句柄相对路径以 `O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW`（0600）打开最终 `fileName`；若打开报 EEXIST/ELOOP（预先存在文件或 symlink）→ **绝不 unlink/不触碰已存在 final**，删除我们刚登记的 artifact 行（该行未产生文件）、记 error、返回失败。若打开成功后的 write/关闭失败：以打开 fd 的 fstat dev/ino 与目录相对 lstat final 的 dev/ino 比对；仅匹配（确认是我们的文件）才 unlink final；不匹配/无法确认 → 绝不 unlink final，删除本行（没有我们的文件留下）或保留仅在 unlink 失败/本文件仍存在时；unlink 失败保留行供 sweep 重试；成功后删行。写协议不再创建 tmp/rename；清理函数仍防御性处理登记的 `${fileName}.tmp`（若外部遗留）但正常不产生。测试覆盖：预先存在 final（含 symlink）不被覆盖/删除且行不残留；打开 fd 的我们的文件写失败被 unlink/重试；inode 不匹配绝不删。
7. **草稿/已发布校验原子性（TC-02）**：草稿/ARCHIVED 允许缺省/无效 consent/retention，但运行时模板读取只取 `PUBLISHED`；所有将模板置为或保持 `PUBLISHED` 的写入在 DB 事务内读取当前行+校验目标内容并原子更新（校验失败不写；并发更新用事务/版本保护）——因此无效草稿不能通过 publish/update/import 变为或者保持 PUBLISHED；archived/draft 不被访谈流程使用。测试覆盖无效草稿 publish 拒绝、并发发布/更新后无非法 PUBLISHED。
8. **首题生成无副作用（TC-03）**：从 `planningNode` 抽取纯构造 `buildFirstQuestionMessage(templateContent, state)`（只读模板内容/调用既有 polish，绝不写 DB、不写 state/Message/AuditLog/文件、不发消息）；同意接受先调用该纯函数，抛错返回失败且无任何 DB 副作用；成功后单事务完成同意+首题 Message+AuditLog；测试 mock 证明生成阶段零写库/零文件/零审计。
9. **导出脱敏语义保持（TC-01）**：`anonymizeExportData` 只递归替换**字符串值**，不改变对象键、数组顺序、数字/布尔/null/日期结构；`anonymizePII` 仅掩码识别到的电话/邮箱/姓名模式，非 PII 文本按原样保留（语义/布局/标题/字段关系不变）；仅对确定为 DB 来源的字符串值执行，系统固定标签不处理；测试断言 PII 掩码同时非 PII 值/结构/格式化保持不变（含空 invitee 字段语义、题目文本、回答文本正常保留）。
10. **报告/导出锁与失败语义**：报告生成/重分析/导出在 `userLock.run(interview.userId)` 内重查存在且非 WITHDRAWN 再生成；写报告文件失败保持既有“报告结果仍可返回但记录 error”语义，artifact 对账/回收按 §9.6；文件回复导出失败返回错误。所有系统文件写入必须先登记（GeneratedArtifact）后按 §9.6 独占写。

## 10. R2 第二轮收敛（最终覆盖 §9.6 等的写/修复/绑定细节）

1. **Crash-atomic artifact 发布（覆盖 §9.6 直接独占写）**：`GeneratedArtifact` 增加内部可空列 `publishedAt DateTime?`（migration 同表新增；无 FK；pending=null）。登记行（app UUID，fileName `${id}.${ext}`，publishedAt=null）后：
   - 临时文件 `tmp=${fileName}.tmp` 经 canonical dirfd 相对路径 `open(O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW, 0o600)` 独占创建；若 EEXIST/ELOOP（预先存在 tmp/symlink）→ 不 unlink/不触碰它、删除刚登记的 artifact 行（未创建任何自有文件）、log/error 返回失败；其他 open 失败同样删行返回失败。
   - 写/fsync 失败：fd 已知；仅当 dirfd-relative lstat(tmp) dev/ino 等于该 open fd fstat dev/ino（确认自有）才 unlink tmp；unlink 成功→删除 artifact 行；unlink 失败/不匹配→保留 pending 行，最终文件未触碰；返回失败。
   - 发布用硬链接 `link(tmp, final)`（目录相对，无覆盖；final 已存在/为 symlink/目录→ EEXIST/失败）。**链接失败**：绝不 unlink final（可能预先存在/外来）；清理自有 tmp（fd inode 校验/失败保留 pending 行）；tmp 确认清理后删除 artifact 行；返回失败。**链接成功**：final 与 tmp 同 dev/ino；DB 将 `publishedAt=now`（失败则 pending 行保留，由清扫以同 inode 识别）；随后 unlink tmp（失败仅 log，published 行保留 final，清扫删除 tmp）；返回成功。
   - 清扫/对账对 pending 与 published 差异化：`publishedAt != null` → final 归本行所有，按需求 active 删 tmp/保留 final，missing/WITHDRAWN 删 final+tmp+行，失败保留并计数；`publishedAt == null`：若 tmp 与 final 同 dev/ino（硬链接成功但 DB 更新前崩溃）→ 确认本行拥有 final，更新 `publishedAt=now`，再按 published 规则处理；若 final 存在但 tmp 缺失或 inode 不同 → **绝不 unlink final**（外来/预先存在），清理自有 tmp（若有），确认 tmp 不存在后删除 pending 行；若 tmp unlink 失败保留 pending 行重试；若 final/tmp 均不存在且 createdAt<=now-1h 删除 stale 行。所有 lstat/unlink/link 走 canonical dirfd helper、不跟随 symlink；测试覆盖 crash 点（插行后/写 tmp 中/写失败/链接 EEXIST 预存 final/链接成功未更新 publishedAt/更新后 tmp unlink 失败/压缩缺失）及预先存在 final 绝不覆盖/删除。
2. **审计行过期（覆盖 AR-02 未定义点）**：`AuditLog` 的 `CONSENT_GRANTED` 与 `INTERVIEW_WITHDRAWN` 写入均设 `expiresAt = now + 90 days`（事件时间+90d）。既有通用 `AuditCleanupService.cleanupOldLogs(90)`（daily 02:00）按 `expiresAt < now` 或 `expiresAt=null && createdAt < cutoff` 删除；因此 delete-policy 撤回后即使无 Interview 行，其审计行也有明确 expiry，由该通用清理删除。留存事务仅在删除仍存在的过期 Interview 行时同事务删除关联审计行（可能早于 90d）；anonymize 保留 WITHDRAWN 行则先到者；文档/测试明确。
3. **Legacy remediation 不留下指向缺失文件的行**：`remediatePreUpgradeReports()` 在 retention 互斥内用 ArtifactStorage 列严格 UUID legacy 文件并**直接 unlink**（不插入 GeneratedArtifact 行；删除成功仅计数 + info 日志；删除失败记 error/failed++，无行写入，保留文件供下次 remediation/常规采纳重试）。常规 `adoptLegacyArtifacts()` 仅对 lstat 确认存在的文件登记（插入前后各检查一次；若插入后文件消失则删除刚插入行/并幂等，绝不留下 missing-file adoption 行）；所有 adoption 冲突幂等。
4. **首题与模板内容/版本绑定（覆盖 AR-04）**：同意接受先读取并捕获 `TemplateCapture = {templateId, version, content（原始 JSON 串）, exists}`（missing template 记录 exists=false/defaults 分支）；`buildFirstQuestionMessage(capturedContent, state)` 纯构造（零 DB/文件/消息/审计/状态写入）使用该捕获生成首题。事务内再次读取同一 Template 行，验证 `version` 与 `content` 与本捕获完全一致（exists 状态一致；若存在还须 status 与捕获一致）——不匹配→整个事务回滚、无 consentAt/ACTIVE/Message/AuditLog，log error 返回 `{success:false,error}`（fail closed；用户再次同意会重新生成）；匹配→单事务 consentAt/ACTIVE/首题 Message/AuditLog。测试并发改模板版本/内容/归档导致接受 fail closed 且无 DB 变化；无变更成功；生成逻辑无副作用。

## 11. R2 最终收敛（artifact 发布/清扫互斥、非法快照修复、WITHDRAWN 留存边界）

1. **Artifact 发布与清扫共享同一 per-user 互斥 + CAS（覆盖 TC-01/XX-01）**：
   - 发布方（report/reanalysis/PDF/Excel 写文件）必须在事务外先持有目标 Interview 的 `userLock.run(interview.userId)`，锁内重查 Interview 存在且非 `WITHDRAWN`，再执行 artifact 行写入（pending）/tmp 创建/写/link/publishedAt 更新/tmp unlink 的完整生命周期；发布方只持 user lock，不请求 retention 互斥（符合锁顺序）。
   - 统一 sweep/撤回清理在 retention 互斥内：对每一 artifact 行先按 `interviewId` 查 Interview；若存在且非 `WITHDRAWN` → 在 retention 互斥内按当前 userId 获取同一 `userLock.run`（顺序 retention→user），锁内重查 Interview 存在且非 WITHDRAWN 后再检查/处理该行；若 Interview 不存在或 `WITHDRAWN` → 无合法发布者（所有发布入口要求存在且非 WITHDRAWN 且持同一 user lock；撤回清理已提交并在 retention 互斥内），直接在 retention 互斥内处理。
   - 每次 sweep 变更（更新 `publishedAt`/删除 artifact 行/删除 final+tmp）前先做 **DB 条件 CAS**：`updateMany/deleteMany where { id, fileName, publishedAt: 观察值 }`（Prisma updateMany/deleteMany 返回 count；count=0 视为行已被并发修改/发布，重新读取该行并按规则重评，不执行任何文件 unlink）。执行 unlink 前已持有 user lock（active 分支）或确认无写者（missing/WITHDRAWN 分支），且 inode/所有权分类按 §10.1；任何不稳定状态保留行、记 error、计入 failed，不抛错。
   - 因此 sweep 不会在发布方写 tmp/link/更新 publishedAt 的任何边界观察到可行的 pending 行并误删；测试覆盖每个发布边界（insert 后、tmp 创建后、write 中、link 前后、publishedAt 更新前后、tmp unlink 前后）与 sweep 的并发交错，断言最终文件要么完整保留/发布、要么按规则删除且无孤儿。
2. **非法非 null snapshot 的唯一修复契约（覆盖 TC-02）**：
   - 非法非 null `consentSnapshot` 行在任何运行时消费者（同意提示/接受、撤回确认、留存天数）均 fail closed；**在快照修复前撤回确认也不可用**（不删除数据）。
   - 文档只提供一种运维修复流程：运维查库定位行→经 `repairInvalidConsentSnapshot(interviewId, corrected)`（运维/脚本显式调用，仅接受通过 `validateConsentSnapshot` 的合法完整快照，事务写回并记录无 PII 运维日志；不自动回退模板/defaults）修复→之后正常撤回流程或留存清理生效；未修复前留存清理持续跳过该行、记 error 且 `failed++`。移除“或直接走撤回流程”的旧表述；docs 明确此例外与修复步骤。
3. **WITHDRAWN 行留存与审计归属明确（覆盖 TC-03）**：
   - 留存清理不豁免任何状态（含 `WITHDRAWN`）：过期判断用 `withdrawnAt`。过期的 `WITHDRAWN` 行（anon 假名化行）由 retention 互斥内直接删除（无 user lock 必要、无合法写者），单事务删除其子行/`Interview` 行 + 关联 `AuditLog`（`entityType='Interview' AND entityId`）；若其审计行已先被通用 `expiresAt` 清理则不存在，无额外操作。
   - `delete` 策略撤回后 `Interview` 行已删，留存清理不触碰其审计行；仅通用 `AuditCleanupService` 按 `expiresAt=事件+90天` 清理。`anonymize` 保留 WITHDRAWN 行时，关联审计行的删除归属仍是 **（a）留存删除该过期 WITHDRAWN 行的事务** 或 **（b）通用 expiresAt 清理** 的先到者；不会出现“留存跳过 WITHDRAWN 却声称删除其审计行”的歧义。

## 12. R2 最终双阻塞收敛（路径/inode 绑定、DB leader lease）

1. **每次 syscall 的 canonical 路径与 inode 绑定证明（XX-01）**：
   - ArtifactStorage 对每个操作（open tmp、write、link、lstat、unlink、readdir）都从 `(dirfd, fileName)` **即时重算** `dirfdPath = /proc/self/fd/<fd>/<basename>`；`validateArtifactFileName` 只接受需求允许的生成名：`${UUID}.${md|pdf|xlsx}`、派生 `${UUID}.${ext}.tmp` 或严格 legacy 正则捕获的 basename（禁止空/绝对路径/`/`/`\`/`:`/`..`/`.`/NUL/超长）；任何不匹配在 syscall 前拒绝。
   - 目录访问边界在构造时强制：canonical `REPORTS_DIR` 的 `fstat`/`lstat` 必须是目录、owner euid==进程有效 uid、mode group/other write 位为 0（建议 0700；否则启动/服务构造 fail closed 拒绝运行）；持有目录 fd 的 dev/ino 与最近一次 lstat(canonical) 不一致即 fail closed。结合 §12.2 的 DB 单写者租约，其他进程/实例无法合法替换目录项或基线文件；同一进程内 artifact 操作由用户锁/retention 互斥串行。
   - 发布 link 绑定：open tmp 得到 fd 后记录 `tmpFdFstat{dev,ino}`；写/fsync 完成、调用 `link(tmp, final)` 前立即 `lstat(tmp)` 并用同一 `tmpFdFstat.dev/ino` 比对（不等/不存在/symlink → fail closed：绝不 link、绝不 unlink 任何 final/tmp，保留/删除按自有 tmp inode 与错误处理）；link 必须用校验后的 tmp/final 两个 dirfd-relative basename（无绝对路径/遍历）；link 成功立即 `lstat(final)` 并验证其 dev/ino 与 `tmpFdFstat` 相同（harden 绑定；异常/mismatch 记 error 并按 pending 处理，不 unlink 外来 final）；然后 publishedAt=now、unlink tmp（同样先校验 tmp/final lstat inode 归属）。平台允许时优先 native `linkat(tmpFd, "", dirfd, final, AT_EMPTY_PATH)`（inode 由 fd 直接绑定），否则使用上述 lstat-inode+fstat 等价证明并强制目录权限+单写者租约。清理 unlink 前也验证 basename（生成或 strict legacy）及目标归属（published/同 inode 证书/strict legacy），不跟随 symlink。
   - 测试覆盖：tmp 在 open 后被同进程/外部替换为 symlink/其他文件（lstat inode 不等于 fd → 不 link、不删 unrelated）、dirfd 外路径/分隔符/绝对名/`..` 被拒、目录 group-writable 启动拒绝、final 已被替换 inode mismatch 不认领不删。
2. **DB-backed 单写者 leader lease（覆盖 XX-02，替代仅进程内假设）**：
   - 新增 additive 表 `RuntimeLease { id String @id; owner String; expiresAt DateTime }`（migration 同批创建；单例行 `id='dialog-survey-writer'`，无 FK）。启动时 `LeaderLeaseGuard.acquire()` 在 DB 事务中读取单例：不存在或 `expiresAt <= now` → 条件写入/更新 owner=随机 UUID、expiresAt=now+90s（使用带 `expiresAt` 的 CAS updateMany/事务冲突重试一次）；被未过期 owner 占用 → **启动失败**并报错（不绑定端口/不启动 cron）。运行中每 30s 续租（条件 `owner=本进程` 更新 expiresAt），续租失败/租约丢失 → guard 标记 unhealthy、log error、停止接受任何 mutation（服务返回失败；server 触发 graceful shutdown/health unhealthy），绝不继续写入；优雅关闭释放租约（删除/缩短 expiresAt）。测试：第二 guard 获取失败；过期租约可被接管；续租丢失后所有 mutation fail closed；关闭释放后另一进程可获取。
   - `LeaderLeaseGuard.assertWriter()` 必须在每个 mutation 前校验（DB 读 owner+expiresAt>now，且本地 lease 未失效）：所有 Interview 创建/同意/撤回/报告生成/导出写文件/artifact 写入与清理/retention 清理/运维 remediation/repair 脚本/service。CLI 运维脚本（remediate/pin/repair）也走同一 guard：server 运行时拒绝执行（提示停服维护）；server 未运行时脚本可成为短暂 leader 执行后释放。cron 与 web 共享同一进程 guard；若多副本部署，只有一个实例能获得 lease，其余拒绝启动（fail closed），因此 per-user/retention 进程内锁的有效性由 DB 租约强制为保证。
   - Middleware/routes 对读操作不检查 leader；mutation 服务构造时注入 guard，测试可注入 test guard（真实实现仍须通过 DB lease）；生产 `buildApp` 默认强制。文档/部署说明明确单写者 lease 与停服运维步骤；测试覆盖双实例、租约丢失、CLI 冲突。
