# 伦理与隐私说明（受访者数据）

## 目的与自愿参与

本系统用于 AI 主持的异步访谈。参与完全自愿；受访者可随时拒绝、退出或要求撤回数据。AI 主持身份在每个新访谈的知情同意提示中由系统固定条款明示（“本访谈由 AI 主持，问题与回应由人工智能自动生成”）。

## 知情同意与模板配置

- 每个新建访谈在所有入口（消息开始、startInterview、计划发送/邀请、成员导入及任何服务）均创建为 `AWAITING_CONSENT`，同时冻结 `consentSnapshot`（同意文本、版本、留存天数、撤回策略、联系人）与 `consentVersion`；不会直接创建 `PENDING/ACTIVE/etc` 访谈。
- 提示文本由“模板补充说明（不可信展示数据）”块在前 + 系统固定条款在后，并以“固定条款优先”结束。模板作者填写的同意说明/联系人不驱动任何控制逻辑；控制消息仅按代码正则识别。
- 模板发布前必须通过 consent/retention 配置校验；历史已发布且 content 无 `consent` 键的模板运行期使用默认值，但任何保持 `PUBLISHED` 的更新都必须补齐并通过校验。草稿/归档不会用于访谈。
- 默认同意文案、版本 `1`、90 天留存、撤回策略 `delete`、联系人回退 `本次访谈组织方`（或有效 `PRIVACY_CONTACT`）。

## 同意与拒绝

- 回复 `同意`（支持“同意参与/开始”等固定模式）前，系统先在事务外生成首题；随后在单事务写入 `consentAt`、`consentVersion`、`ACTIVE`、首题 assistant `Message` 与 `AuditLog CONSENT_GRANTED`（仅版本，无消息/联系人/用户标识）。事务失败回滚；提交后发送失败不回滚，`delivered=false` 可由启动重发恢复。
- 回复 `不同意`/`拒绝` 将访谈置为 `CANCELLED`、清空 `consentAt/consentVersion`，保留 `consentSnapshot`，不生成首题。
- 等待同意期间其他消息（含纯数字）不评分、不进入访谈；重新发送同一冻结快照提示。

## 撤回

- 支持“撤回/删除…”请求与“确认撤回/删除…”确认。优先级：待确认请求取消（非确认消息单事务清除待确认标记）→ 登记 → 撤回 → 评分 → 同意 → 正常消息。
- 请求目标优先交互活跃访谈（含 `AWAITING_CONSENT`），否则最近 `COMPLETED/INTERRUPTED/CANCELLED`（排除 `WITHDRAWN`）；单事务清空该用户待确认标记并设置目标，始终最多一个待确认。
- `delete`：确认单事务删除 `Message/Response/AnalysisReport/AnalysisFailure` 与 `Interview`。
- `anonymize`：确认单事务删除上述子内容；保留 `Interview` 行但将状态置为 `WITHDRAWN`、写入 `withdrawnAt`、清空待确认/评分/报告路径并重置会话计数，将 `userId` 替换为 `'anon:v1:' + 随机 UUID`（应用独立生成，不由 `interviewId` 推导）。**该操作是假名化 + 内容删除，不是不可逆匿名化**；保留行仍保 `interviewId`、模板 id、时间与 `consentSnapshot`（仅模板文本/策略/联系人），数据库运维可经 `interviewId` 关联元数据。原始 `userId` 被移除。计划 `inviteeData` 与模板内容属计划/模板域，不在访谈撤回中修改。
- 撤回事务**永不删除审计日志**。`CONSENT_GRANTED`/`INTERVIEW_WITHDRAWN` 事件仅含动作/实体/版本或策略，`expiresAt = 事件时间 + 90 天`。`delete` 策略撤回后无 `Interview` 行，其关联审计行只由每日通用 `AuditCleanupService` 按 `expiresAt` 清理；`anonymize` 保留的 `WITHDRAWN` 行，其关联审计行由留存清理删除该行时同事务删除，或通用 `expiresAt` 清理先到者删除。
- 撤回提交后释放消息用户锁，再获取 retention 互斥执行 legacy 采纳与当前 `GeneratedArtifact` 文件清理；全部脚本清理成功返回正常成功文案；任一目标文件清理失败或清理阶段异常保留未确认行并返回“清理待每日任务重试”的固定文案（数据库撤回已提交、不回滚）。撤回后不再向该访谈发送消息，后续消息走正常优先级（评分→冷却→同意）。

## 留存清理

- 留存清理适用于所有状态（含交互活跃、`WITHDRAWN` 等），不设状态豁免。参考时间 `withdrawnAt ?? completedAt ?? createdAt`；保留天数取自经校验的 `consentSnapshot.retentionDays`；仅 `consentSnapshot` 为 `null` 的历史行使用当前模板 `retention.days`（缺失/无效回退 90）。
- **非 null 非法快照是唯一显式完整性例外**：运行时所有消费（提示/同意/撤回/留存）均 fail closed；撤回不可用、不删数据/文件，留存清理跳过该行、记录 error 并 `failed++`，不静默回退当前模板/默认，也不删除。运维流程：定位该行 → 核验并以严格合法完整快照显式修复（不自动回退模板）→ 重跑清理/撤回。正常写入路径校验保证此例外只能由数据损坏/手工篡改造成。
- 过期清理事务删除该访谈 `Message/Response/AnalysisReport/AnalysisFailure/Interview` 及与该 `Interview` 行关联的 `AuditLog`（`entityType='Interview' AND entityId=interviewId`）。`WITHDRAWN` 过期行在 retention 互斥内直接处理；其余存在且过期行在 retention→user 锁顺序下重查后执行事务。失败回滚并计数继续，不抛错。
- 每日 03:00 cron 执行留存清理；文件统一清扫同在其中（见下）。

## 系统文件与 GeneratedArtifact

- 所有系统生成报告/导出文件（`REPORTS_DIR`）写入前先登记 `GeneratedArtifact`（应用生成 UUID `id`，唯一 `fileName=${id}.${ext}`，`kind` 为 `report_md/report_pdf/report_xlsx/legacy_adopted`，无 FK）。
- `REPORTS_DIR` 经 realpath canonical 化并以目录句柄校验 dev/ino、owner 与权限（不得 group/other 可写）；文件操作使用目录句柄相对路径、单级安全 basename 校验、`O_CREAT|O_EXCL|O_NOFOLLOW` 直接最终文件独占写（0600），不覆盖、不跟随符号链接，绝不删除预先存在的 final。
- 写入失败按打开 fd 的 inode 对账：只清理确认属于本次写入的文件；仅在确认无自有文件残留时删除登记行，否则保留交由统一清扫。报告/重分析/导出在对应用户锁内重查存在且非 `WITHDRAWN` 后执行。
- 统一 artifact 清扫：`Interview` 缺失或 `WITHDRAWN` → 删除自有 final+派生 tmp+登记行；现有非 `WITHDRAWN` → 只清理 tmp，若 final 与 tmp 均缺失且行创建超过 1 小时删除残留行。
- legacy 采纳仅匹配严格小写 UUID 旧命名（`md`：`<uuid>_<13位>.md`；`pdf`/`xlsx`：`interview-<uuid>.pdf/.xlsx`），且在登记前后确认文件存在；冲突幂等，不留缺失文件行。非匹配/未登记的非 legacy 文件不会自动删除，需运维手动处理。
- 已知残余硬化项（fencing 租约、原生 inode-bound linkat 等）不在本期已批准范围；生产假设单实例部署，进程内 per-user 锁 + retention 互斥串行；详见 sprint 设计评审记录。

## 报告与导出脱敏

- `AnalysisReport` 全部自由文本字段（`content`、`keyFindings`、`recommendations`、`emergentTags`、`sentiment`、`dimensionTags` 的 `dimensionId/label/quotes`）在落库/返回/写 Markdown 前使用既有 `anonymizePII` 脱敏；只存脱敏值，不保留原始报告。
- 管理报告详情对话正文保留原文，报告区读取已脱敏存储报告（内部管理员边界）。
- Markdown 下载、PDF、Excel 在生成时对所有数据库来源字符串（访谈、计划 `inviteeData/inviteeInfo`、模板递归内容含 `dimensions/analysisConfig/questionMap`、消息/回答/报告）递归应用 `anonymizePII`；仅替换字符串值，保持对象键、数组顺序、数字/布尔/null/日期结构及非 PII 文本语义，系统固定标签不处理。

## 保留标识与联系

- `anon:v1:` 是保留用户标识前缀，真实用户标识不得使用；所有消息/创建/成员/查询入口拒绝或跳过并记录错误。匿名化行使用独立随机令牌。
- 联系人来源：模板 `retention.contact`（清洗/校验）→ `PRIVACY_CONTACT` 环境变量（同样规则）→ 默认 `本次访谈组织方`。模板补充说明/联系人为不可信展示数据，不驱动控制逻辑。
