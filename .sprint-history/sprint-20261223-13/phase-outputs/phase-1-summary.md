# Phase 1/6 PREP — Summary

- Sprint: `sprint-20261223-13`（M1b：伦理合规 #291）
- Issues: `#291`（知情同意与状态机、模板 consent/retention 配置与发布校验、撤回确认与执行、留存清理、报告/导出脱敏、伦理与隐私文档）
- 隔离：worktree `/home/bull/projects/dialog-survey/.agents/worktrees/dsh-34b7303e-8fb5`，分支 `feat/v2.0`，HEAD `b16251b`（M1a 归档提交，本地领先 origin 1 个归档提交；将在本 sprint push 时一并推送）
- 基线：M1a 全量 `246 files / 2846 passed / 4 skipped`；`tsc --noEmit`、`npm run lint` 通过

## AUTO-ESTIMATE（复杂）

- 变更类型：功能 + 加法式数据结构（enum 值、5 个可空列、新表 `GeneratedArtifact`、模板 content 扩展）+ 存储与导出安全边界 + 定时任务。
- 引用面：Prisma schema/migration、模板配置解析/发布/编辑表单、`StreamMessageService` 前置控制流与状态机、`TemplateContent`/types、报告生成与分析、报告/导出/管理详情、留存清理 cron/服务、伦理与隐私文档。
- 跨模块：6+ 模块；发布/撤回/留存/导出的新安全不变量与大量既有测试更新。
- 结论：复杂 → 完整 6 phases（DR-001）。

## 范围与关键决策（DR-001..DR-006）

- 只做 #291；M2/M3 与模板 respondentValue/hostStyle/schemaVersion 不在本 sprint；不重写旧模板/旧数据。
- 模板 consent/retention 配置、编辑器、publish 校验 + `PUBLISHED` 全写入路径不变量 + 历史豁免与导入路径（DR-002）。
- 报告字段落库脱敏仅存脱敏值；全 DB 来源字符串导出脱敏（DR-003）。
- 留存参考 `withdrawnAt ?? completedAt ?? createdAt`；`consentSnapshot` 逐次校验、非 null 损坏快照 fail closed（留存唯一显式完整性例外 + 运维修复）（DR-004）。
- `anonymize` 是假名化+内容删除（随机 `anon:v1:` 令牌、保留行 linkability，不称不可逆）（DR-005）。
- `GeneratedArtifact` 写前登记/全局唯一命名/symlink-safe 目录句柄写入/歧义失败对账/严格 UUID legacy 采纳/统一清扫/锁顺序与审计生命周期（DR-006）。

## R1 Requirements Review

- 评审：Delphi requirements，三位外部专家（architecture / technical / feasibility）。
- 经过多轮实质修订（固定策略快照与消费校验、模板原子配置/发布不变量、撤回事务与文件安全、artifact 登记与崩溃恢复、锁顺序、symlink/TOCTOU 目录边界、审计生命周期、留存例外等）。
- 最终 v15：round 3/3 valid 全部 APPROVED，consensus 100%；requirements-reviewed.json 已写入（head_commit `b16251b`）。
- 需求文档：`requirements-m1b.md`（完整规范与验收标准）。

## 下一阶段（DESIGN）

- 将需求落为设计文档/specification.yaml/slices-manifest.json（Phase 2），执行 R2 design review，再进入 BUILD（TDD）。
