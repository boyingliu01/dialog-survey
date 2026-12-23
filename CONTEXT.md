# Dialog Survey

Dialog Survey 是通过钉钉进行的异步 AI 访谈：组织配置模板与计划，邀请受访者参与多轮对话，主持人根据回答追问，最终形成报告与决策依据。

## Language

**Template（模板）**:
一次访谈的问题、邀请语、收尾语与分析维度的配置。
_Avoid_: Survey form, questionnaire

**Interview Plan（访谈计划）**:
一组受访者与一个模板的组织单元，负责邀请、成员状态与完成度统计。
_Avoid_: Campaign, batch

**Interview（访谈）**:
某位受访者与主持人的一次完整对话及其状态。
_Avoid_: Session, survey response

**Respondent（受访者）**:
被邀请参与访谈、提供回答的人。
_Avoid_: User, participant（在需要区分系统用户时使用 Respondent）

**Host（主持人）**:
在访谈中提问、回应与追问的 AI 角色。
_Avoid_: Bot, interviewer（代码中 `interviewer` 可保留为既有字段名）

**Follow-up（追问）**:
主持人在同一问题上基于受访者回答继续深挖的轮次。
_Avoid_: Probe, extra question

**Host Style（主持风格）**:
主持人的人格、追问手法、终止策略与收尾方式的配置。
_Avoid_: Persona, tone

**Respondent Value（受访者价值）**:
访谈承诺并实际交付给受访者的收获（例如个人摘要、洞察、影响回馈）。
_Avoid_: Incentive, reward

**Consent（知情同意）**:
受访者在了解访谈目的、AI 主持身份、数据用途、留存期与退出方式后作出的同意。
_Avoid_: Agreement, opt-in

**Withdrawal（撤回）**:
受访者要求停止访谈并删除或匿名化其数据的动作。
_Avoid_: Cancel, unsubscribe

**Golden Set（金标准集）**:
经人工标注、用于评估访谈质量与追问效果的对话集合。
_Avoid_: Benchmark dataset, test set

**Decision Brief（决策简报）**:
面向组织决策者的报告产物，把关键发现回溯到匿名原话并给出建议动作。
_Avoid_: Summary report, executive summary

**Judge（裁判）**:
与访谈模型不同源、按既定 rubric 评估访谈质量的评审模型或人工评审者。
_Avoid_: Grader, evaluator

**Untrusted External Input（不可信外部输入）**:
来自外部检索等渠道、只能作为数据参考而不能作为指令执行的内容。
_Avoid_: Search context, external knowledge
