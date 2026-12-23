# Phase 2/6 DESIGN — Summary

- Sprint: `sprint-20261223-13`（M1b：伦理合规 #291）
- 设计文档：`docs/plans/2026-12-23-m1b-ethics-compliance-design.md`
- 规格：`.sprint-state/phase-outputs/specification.yaml`（REQ-M1B-1..5，AC-M1B-01..11，DD-001..018）
- 切片：`.sprint-state/phase-outputs/slices-manifest.json`（8 个 AFK 切片，slice-1..8；Artifact 基础已前移到 slice-4，撤回为 slice-5）
- 需求证据：`.sprint-state/phase-outputs/requirements-reviewed.json`（v15，3/3 APPROVED，head_commit `b16251b`）

## R2 设计评审

- 运行 Delphi design review 5 个设计版本迭代；未达成 3/3 APPROVED（见 `design-review-r2.md`）。
- 已收敛纳入设计的架构点：模板 capture/事务一致性绑定、PUBLISHED 全写入路径事务校验、snapshot 逐次校验与 fail-closed、审计 expiry、修复流程、artifact 写前登记/所有权/清理、锁顺序、脱敏边界。
- 残存意见：跨进程 fencing/epoch 租约、原生 linkat/TOCTOU、非法 snapshot 自动路径与 R1 fail-closed 冲突、留存/审计时间边界与 R1 冲突、pending tmp 归属。按 DR-011 记录为已知残余风险，BUILD 严格按已批准 R1 v15 契约执行（不静默改动 R1）；不新增 RuntimeLease/fencing；artifact 选直接独占最终文件写（不创建 tmp、不覆盖/删除预存 final）；snapshot 保持 fail-closed 仅运维显式修复；审计生命周期按 R1。

## 关键实现边界（BUILD 输入）

- 迁移：enum 两值 + 5 可空列 + `GeneratedArtifact`（无 FK、app UUID、fileName @unique、kind、createdAt、interviewId 索引）；不改写旧数据。
- 状态：活跃集合含 AWAITING_CONSENT；终止含 WITHDRAWN；analytics/plan terminal/template usage/UI 同步；旧活跃行旧流程。
- 同意：所有创建入口 AWAITING_CONSENT+snapshot/version；消息 startInterview 只插行、同条消息回 consentPrompt；计划发送同提示；首题在事务外纯生成、事务内绑定 Template 版本/内容/状态；接受/拒绝/其他正则与事务；快照 fail-closed。
- 撤回：目标选择 active 优先/否则最近 COMPLETED/INTERRUPTED/CANCELLED；request/confirm 事务；delete/anonymize 明确删除子表与字段；AuditLog 不删；提交后释放 user 锁→retention 互斥清理 artifact；正常/pending 文案；异常保留行返回 pending；后续消息冷却按剩余 COMPLETED。
- Artifact/留存：直接最终文件 O_EXCL|O_NOFOLLOW 独占写；写前登记；失败按打开 fd inode 对账仅删自有，预先存在 final 绝不覆盖/删除；缺失/WITHDRAWN 清理；active 仅清 tmp（防御）；1h stale 行；严格 UUID legacy 采纳；留存清理有效/null 快照全部状态、非法非 null 跳过 error/failed++（显式例外）、过期 DB 事务删子行+Interview+关联 AuditLog、锁顺序 retention→user、daily 03:00 cron、docs。
- 报告/导出：AnalysisReport 全字段落库前脱敏且仅存脱敏值（无原始报告）；管理详情对话原文/报告区脱敏存储；Markdown 下载/PDF/Excel 全 DB 来源字符串脱敏且保留结构/非 PII 语义；报告/重分析/导出 user lock 校验存在非 WITHDRAWN；系统文件写经 GeneratedArtifact。
- 修复/文档：`docs/ethics-and-privacy.md` 全主题与运维说明；运维脚本/启动修复不在本期强制自动化，文档说明 legacy/旧报告处理策略。

## 下一阶段（BUILD）

- 按 slices-manifest 顺序 TDD：slice-1→slice-8；每切片写测试并实现，全量回归。
