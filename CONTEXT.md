# Dialog Survey — Domain Context

- **访谈计划（InterviewPlan）**：一次问卷/访谈活动的配置与成员集合。成员列表存于 `inviteeData` JSON 列，成员身份字段为 `{ userId, name?, phone? }`。
- **受访者（Respondent / Invitee）**：被邀请参加访谈的人，以钉钉 `userId` 为稳定身份；`name` 用于展示和校验，`phone` 仅在通过钉钉验证后保存。
- **导入（Import）**：把一批受访者写入计划。现有入口为 CSV/JSON 上传预览（`/api/plans/:id/import-preview`）和确认提交（`/api/plans/:id/import-commit`）。提交前必须逐行校验并生成可导入状态。
- **钉钉目录（Directory）**：外部身份与组织信息来源，包括按姓名/手机号/userId 查人、部门树、部门成员、群成员。目录是外部依赖，不应成为计划/访谈/问卷领域的核心模型。
- **DirectoryProvider**：集成层接口，把钉钉目录能力归一化为 `DirectoryCandidate` / `DirectoryDepartment` / `DirectoryGroup`，并映射权限/网络/未配置错误。业务层只依赖该接口。
- **快照语义**：从组织或群选择受访者时，只把当时选中的人写入 `inviteeData`，不保存部门/群作为动态成员来源；之后组织或群变更不影响已创建的计划。
