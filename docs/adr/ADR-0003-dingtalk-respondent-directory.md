# ADR-0003: 钉钉受访者目录通过 DirectoryProvider 隔离接入

- **Status**: Accepted
- **Date**: 2026-12-23
- **Sprint**: sprint-20261223-58

## Context

dialog-survey 需要支持两种钉钉受访者导入方式：

1. Agent/API 通过提示词给出姓名、手机号、userId、部门或群，由程序解析并导入受访者；
2. 管理界面类似钉钉调查问卷，按组织架构、钉钉群或姓名搜索选择受访者。

现有 `DingTalkClient` 只封装了 `gettoken`、`getbymobile`、`user/get`，且 `plan-import` 路由直接 `DingTalkClient.fromEnv()` 并调用钉钉接口。若把部门树、群成员、姓名搜索直接写进 API 路由或视图逻辑，计划/访谈领域将绑定钉钉的响应结构和身份模型，后续替换通讯录提供方或处理权限降级都会变得困难。

## Decision

在集成层定义与钉钉无关的 `DirectoryProvider` 契约，由 `DingTalkDirectoryProvider` 适配钉钉通讯录/群接口；业务层的 `RespondentDirectoryService` 只依赖该契约，统一产出可预览、可提交的受访者解析结果。管理界面只调用本系统后台接口，不接触钉钉 token；从组织或群选人时只把选中成员快照写入计划的 `inviteeData`，不保存部门/群为动态来源。

## Consequences

### Positive
- 计划、访谈、问卷、报告继续只认识 `{ userId, name, phone? }`，不感知钉钉原始响应。
- 钉钉权限缺失、凭据缺失或接口变更被限制在适配器内，API/UI 可以按结构化错误降级。
- Agent API 与管理界面复用同一套解析、预览、提交管线，避免两套校验逻辑漂移。
- 未来接入企业微信/飞书或其他目录只需新增 Provider 实现。

### Negative
- 多一层接口与映射代码，新增字段时需要同步维护归一化类型。
- 组织树、群成员接口的可用性依赖钉钉开放平台权限，需要管理员配合开通并验证。
- 群/部门选择是快照语义，成员后续变动不会自动同步到已创建的计划（这是刻意选择，但需要向用户说明）。

### Neutral
- 钉钉接口路径和错误码细节封装在 `DingTalkDirectoryProvider` 中；接口变更只改这一处。

## Alternatives Considered

### 前端直接调用钉钉开放平台 API
需要把应用凭证或 token 暴露给浏览器，且前端与钉钉响应格式强绑定；跨域、权限和审计都不可控，拒绝。

### 只在 API 层新增解析逻辑，不做 DirectoryProvider
实现更快，但会把钉钉调用继续扩散到路由和视图，后续无法在不改业务代码的情况下降级或替换提供方，拒绝。

### 把部门/群作为计划的动态成员来源
计划成员会随组织/群变化而漂移，已发送的邀请和访谈记录也会失去稳定对应关系；改为选择时快照，拒绝动态绑定。
