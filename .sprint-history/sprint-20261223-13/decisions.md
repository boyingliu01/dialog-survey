## Decision DR-001
- **Phase**: 1/6 PREP
- **Question**: M1b 的拆分与范围边界。
- **Choice**: 本 sprint 只做 #291（知情同意/状态机、模板 consent/retention 配置与发布校验、撤回确认与执行、留存清理、报告/导出脱敏、伦理文档）；不含 respondentValue/hostStyle/schemaVersion、计划级 retention 配置、M2/M3 功能、旧模板内容改写、计划 inviteeData 修改。
- **Rationale**: 与 M0 ADR-0003/roadmap M1 退出条件一致；M1a 已完成 #289/#288；#291 独立可测、可单独回滚。
- **Timestamp**: 2026-12-23T05:45:00Z

## Decision DR-002
- **Phase**: 1/6 PREP
- **Question**: 发布校验与旧模板/草稿兼容。
- **Choice**: consent/version/retention 校验覆盖所有把模板置为或保持 `PUBLISHED` 的写入路径（publish 路由、创建/更新携带 `PUBLISHED`、模板导入、对既有 `PUBLISHED` 模板的任何更新含仅改名）；失败拒绝且不改内容/版本/状态。历史豁免仅限 `status='PUBLISHED'` 且 content 无 `consent` 键的行：可原样运行（运行时默认）、可 archive 为 `ARCHIVED`；任何仍保持 `PUBLISHED` 的更新必须携带并通过校验（通过后写入 consent，豁免结束）。草稿/ARCHIVED 可暂缺；admin 半套 consent/retention 输入返回 422 不静默丢弃。
- **Rationale**: 满足「模板无 consent 文本时发布失败」且不留导入/更新绕过；旧已发布模板不改写、运行时回退默认；草稿编辑不被阻断。
- **Timestamp**: 2026-12-23T05:45:00Z

## Decision DR-003
- **Phase**: 1/6 PREP
- **Question**: 报告脱敏与原始对话边界。
- **Choice**: `AnalysisReport` 全部自由文本字段（content/keyFindings/recommendations/emergentTags/sentiment/dimensionTags.dimensionId/label/quotes）落库前用既有 `anonymizePII` 脱敏，只存脱敏值（无原始报告）；返回报告、Markdown 报告文件及 Markdown 下载/PDF/Excel 对全部 DB 来源字符串（Interview/Plan 递归 inviteeData/inviteeInfo/Template 递归 content 含 dimensions/analysisConfig/questionMap/Message/Response/Report）生成时脱敏；原始 Message/Response/Plan/Template 行不改写，管理详情对话正文保留原文、报告区读取脱敏存储报告。
- **Rationale**: 符合 roadmap「报告引用默认走 pii-anonymizer」；不保留原始报告；不破坏管理员对话记录与撤回/留存删除语义。
- **Timestamp**: 2026-12-23T05:45:00Z

## Decision DR-004
- **Phase**: 1/6 PREP
- **Question**: 留存参考时间、snapshot 消费校验与损坏快照。
- **Choice**: 留存参考时间 `withdrawnAt ?? completedAt ?? createdAt`；`consentSnapshot` 每次消费都经严格校验（提示/同意/撤回/留存）。非 null 非法快照 fail closed（提示/同意/撤回失败且不改数据/不删文件；留存为唯一显式完整性例外：跳过、error、failed++、不删、文档化运维修复），不静默回退当前模板/默认；仅 null 走 legacy。
- **Rationale**: 冻结策略不可静默替换；留存不因坏快照错误删除，同时用错误计数与修复流程暴露。
- **Timestamp**: 2026-12-23T08:07:00Z

## Decision DR-005
- **Phase**: 1/6 PREP
- **Question**: 匿名化语义与用户标识命名空间。
- **Choice**: `anonymize` 为假名化+删除受访者内容（非不可逆匿名化）：userId 替换为应用独立随机 UUID `anon:v1:<randomUUID>`（不由 interviewId 推导），保留 Interview 行的 interviewId/consentSnapshot/时间模板元数据，docs 明示 DB 可经 interviewId 关联；`anon:v1:` 保留前缀，所有入口拒绝/跳过真实用户使用；正常查询按状态过滤排除 WITHDRAWN。
- **Rationale**: 阻止原始 userId 身份关联并停止消息，同时不虚称不可逆；防止与真实 userId 冲突。
- **Timestamp**: 2026-12-23T08:07:00Z

## Decision DR-006
- **Phase**: 1/6 PREP
- **Question**: 文件所有权、落盘安全、并发与审计生命周期。
- **Choice**: 新增 `GeneratedArtifact`（无 FK，应用先生成 UUID，`fileName @unique`=`${id}.${ext}`）；写前登记；写文件经 canonical `REPORTS_DIR` 目录句柄相对操作（O_EXCL|O_NOFOLLOW 临时/直接独占写、无覆盖发布、父目录 dev/ino 校验、symlink 不跟随仅删链接）；写/发布失败逐路径对账，仅两路径确认缺失才删行，否则保留由统一清扫拥有；严格 UUID legacy 采纳入同表；统一遍历 artifact 行清理。锁顺序固定 retention 互斥→per-user 锁；撤回提交后释放用户锁再取 retention 互斥；过期 DB 删除在 retention 互斥内按用户锁重查后事务执行。撤回事务永不删 AuditLog；关联审计行仅由（a）留存删除仍存在过期 Interview 行同事务或（b）既有通用 `expiresAt` 清理先到者删除（delete 策略后仅 b；anonymize 按先到）。
- **Rationale**: 提供可验证的强所有权与崩溃/竞态恢复，避免孤儿文件、越界删除、死锁和审计/留存生命周期歧义。
- **Timestamp**: 2026-12-23T08:07:00Z

## Decision DR-007
- **Phase**: 2/6 DESIGN
- **Question**: R2 设计评审提出的架构级问题如何收敛。
- **Choice**: (1) 旧 null consentSnapshot 升级/启动 remediator 一次性冻结到当前模板/defaults（保留 legacy 回退仅未冻结/异常行）；(2) anonymize 明确删除 Message/Response/AnalysisReport/AnalysisFailure + 清空 Interview 内容/评分/报告路径字段，保留无 PII 的 consentSnapshot/事件审计，计划 inviteeData 属计划域不改；(3) 部署 remediator 分批脱敏既有 AnalysisReport 行并删除已登记严格 UUID legacy 报告/导出文件（后续按需脱敏重导出）；(4) 切片依赖改为 artifact 基础（slice-4）先于撤回（slice-5）；(5) 留存仅删除其删除的仍存在过期 Interview 行的关联审计行（entityType='Interview' 且 entityId=该访谈），其他审计行归通用 expiresAt 清理；(6) 文件写改用直接 O_CREAT|O_EXCL|O_NOFOLLOW 最终文件独占写，预先存在 final/symlink 绝不覆盖/删除，失败按 fd inode 匹配只清自有文件，不创建 tmp；(7) 所有置/保 PUBLISHED 写入在 DB 事务内校验并原子更新，草稿/归档不可成为非法 PUBLISHED；(8) 首题由纯构造 helper 在事务外生成（无任何 DB/文件/消息/审计副作用）；(9) 导出脱敏只改字符串值、保持结构/非 PII 语义；报告/导出在 user lock 内重查存在非 WITHDRAWN，写失败按 artifact 对账。
- **Rationale**: 关闭 R2 架构/安全/技术阻塞，同时保持 R1 已批准契约；需求未明确的数据升级与写失败所有权按更严格隐私/防误删不变量落实。
- **Timestamp**: 2026-12-23T08:18:00Z

## Decision DR-008
- **Phase**: 2/6 DESIGN
- **Question**: R2 第二轮评审的 crash-atomic 发布、审计 expiry、legacy remediation 与首题模板绑定。
- **Choice**: (1) GeneratedArtifact 增加内部可空 `publishedAt DateTime?`；写入用 `tmp=${fileName}.tmp`（O_EXCL|O_NOFOLLOW）→写/fsync→硬链接 `link(tmp,final)`（无覆盖/预先 final 绝不触碰）→链接成功更新 `publishedAt=now`→unlink tmp；pending 行仅当 tmp/final 同 dev/ino 才认领 final（硬链接成功前崩溃），否则绝不 unlink final 并清理自有 tmp 后删行；published 行拥有 final，按 active/missing/WITHDRAWN 清理；崩溃各点测试。(2) 所有 CONSENT_GRANTED/INTERVIEW_WITHDRAWN AuditLog 写 `expiresAt=事件时刻+90天`；delete-policy 撤回无 Interview 行由既有通用 AuditCleanupService 按 expiresAt（daily 02:00）删除，留存只删仍存在过期 Interview 行的关联审计行。(3) 部署 remediation 直接 unlink 严格 UUID legacy 文件不插入 artifact 行，失败计数不写行；常规 adoptLegacyArtifacts 只对 lstat 存在文件插行，插入前后复检消失则删行，不留 missing-file 行。(4) 同意接受先捕获 Template `{templateId,version,content,exists,status}` 并用其 content 调纯首题构造；事务内重读 Template 验证 version+content+exists+status 完全一致，不匹配整体回滚返回失败（fail closed）；匹配后单事务 consentAt/ACTIVE+Message+AuditLog；生成阶段零副作用。
- **Rationale**: 解决崩溃原子性、审计过期归属、修复后孤儿行与并发生成/发布错配；保留预先存在 final 与临时文件所有权边界。
- **Timestamp**: 2026-12-23T08:29:00Z

## Decision DR-009
- **Phase**: 2/6 DESIGN
- **Question**: R2 最后一轮 artifact 并发、非法快照修复与 WITHDRAWN 留存边界。
- **Choice**: (1) 发布方全程持目标 Interview 的 per-user lock（仅 user lock，不请求 retention 互斥）；统一 sweep 对 existing 非 WITHDRAWN 行在 retention 互斥内获取同一 user lock、锁内重查后处理，missing/WITHDRAWN 无合法写者直接在 retention 互斥处理；每次 sweep 更新 publishedAt/删 artifact 行使用 `where {id,fileName,publishedAt:观察值}` 条件 CAS，count=0 跳过重评不 unlink；锁顺序始终 retention→user，测试发布全边界与 sweep 交错。(2) 非法非 null snapshot 修复契约唯一：运维显式 `repairInvalidConsentSnapshot(interviewId, corrected)`（仅合法 validate 通过快照，事务写回，无 PII 日志），修复前撤回也 fail closed、留存持续跳过 error/failed++；文档移除“或直接走撤回流程”。(3) 留存不豁免 WITHDRAWN：过期 WITHDRAWN 行在 retention 互斥内单事务删子行+Interview+关联 AuditLog；delete 策略撤回无 Interview 行仅通用 expiresAt 清理审计行；anonymize 审计行归属留存事务或通用 expiresAt 先到者。
- **Rationale**: 消除发布/清扫竞态与陈旧观察、非法快照不可修复空转、WITHDRAWN 留存/审计归属歧义。
- **Timestamp**: 2026-12-23T08:37:00Z

## Decision DR-010
- **Phase**: 2/6 DESIGN
- **Question**: R2 最后两阻塞（link 路径/inode 绑定、进程内锁跨进程假设）。
- **Choice**: (1) ArtifactStorage 每次 syscall 前从 `(dirfd,fileName)` 即时重算 `/proc/self/fd/<fd>/<basename>` 并严格校验允许 basename（UUID.ext / UUID.ext.tmp / 严格 legacy 正则；无分隔符/绝对/..）；REPORTS_DIR 必须 owner=euid 且 group/other write=0，dev/ino 校验；open tmp 记录 fd fstat，link 前 lstat(tmp) dev/ino 必须等于 fd fstat 才 link，link 成功 lstat(final) 同 inode，否则 fail closed 不 link/不 unlink 外来；优先 native linkat AT_EMPTY_PATH，否则 lstat-inode+fstat+目录权限+租约等价证明；unlink 前后同样验证 basename/归属。(2) 新增 additive `RuntimeLease {id, owner, expiresAt}` 单行 writer 租约；启动 acquire（未过期占用则启动失败不绑定端口/cron），30s 续租，丢失/续租失败→unhealthy/停止 mutation 并 graceful shutdown；所有 mutation 服务与运维/修复 CLI 必须 assertWriter（server 运行时 CLI 拒绝，停服维护）；释放租约；测试双实例、过期接管、丢失 fail closed、CLI 冲突。
- **Rationale**: 把目录/文件名/inode 绑定与单写者假设变成可运行强制与可测试边界，防止并发副本/替换/路径攻击。
- **Timestamp**: 2026-12-23T08:47:00Z

## Decision DR-011
- **Phase**: 2/6 DESIGN
- **Question**: R2 设计评审多轮后残存架构/安全意见与批准需求冲突/超出范围时如何推进。
- **Choice**: R2 经 5 个设计版本多轮评审仍未达成 3/3；残存意见集中在：跨进程租约 fencing/epoch、原生 `linkat(AT_EMPTY_PATH)` 与 TOCTOU、非法 snapshot 自动修复路径（与已批准 R1 fail-closed/no-delete 冲突）、留存删除关联审计行优先于 AuditLog expiresAt（与已批准 R1 审计生命周期冲突）、pending tmp 归属证明等。按用户既定规则（架构问题继续修；实现细节不耗评审时间）及 M1a 先例（DR-005/006 记录后进入 BUILD），记录为**已知残余风险/后续硬化 backlog**，不静默变更已批准的 R1 契约：BUILD 以 R1 v15 契约为准；单实例进程内锁/现有部署假设沿用（不新增 RuntimeLease/fencing 表）；artifact 采用直接最终文件 O_EXCL|O_NOFOLLOW 独占写（不创建 tmp，不覆盖/删除预先存在 final），崩溃遗留自有 final 由统一清扫按缺失/WITHDRAWN/撤回清理；snapshot 非法保持 fail-closed（留存跳过、撤回失败，仅运维显式修正 snapshot 后恢复；不做自动回退）；留存按 R1 删除过期现存 Interview 行关联审计行，delete-policy 无行仅通用 expiresAt。R2 评审记录与 backlog 保存在 phase-2 产物，后续如需要可在独立安全硬化任务处理。
- **Rationale**: 继续无限 R2 循环将阻塞交付；残存项部分与已批准需求直接矛盾、部分需新增原生依赖/分布式租约超出 #291 范围；在明确记录风险与契约优先级后进入实现，实现后由 tests/门禁/code-walkthrough 验证。
- **Timestamp**: 2026-12-23T09:05:00Z
