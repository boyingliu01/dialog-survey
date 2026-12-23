# Emergent Issues - M1b（伦理合规 #291）

## 验收日期: 2026-12-23

- 验收方式：用户确认「验收通过，继续归档/CLOSE」（2026-12-23，ask_user_question）。

## 发现的问题

### Critical

- 无。

### Major

- 无。

### Minor

- 既有环境事项（非本 sprint 回归）：`npx xp-gate check --all` 的 TS 路径 Gate 3 不识别 legacy 扁平 `.ccn-baseline.json`（全仓 166 CCN>5，与 master/M1a 一致；变更生产文件按 `scripts/ccn-report.cjs --threshold 5` 无违规）；Semgrep 环境 runtime error → Gate 10 SKIP；Gate UI detector 需显式 `XP_GATE_UI_DETECTOR` 指向已安装包 `lib/ui-detector.ts`。
- 浏览器自动化验证可选链 SKIP（无 gstack browse / browser-use MCP）；视图/表单由 admin 路由 HTML 测试与 Playwright e2e 套件覆盖。
- DR-011 残余硬化（跨进程 leader 租约/fencing、publishedAt+hardlink 崩溃协议、自动修复非法快照/启动回填旧报告/legacy 文件、sweep 条件 CAS）未纳入本期实现，记录为已知残余风险与后续 backlog；单实例部署假设与手动修复流程已写入 `docs/ethics-and-privacy.md`。

## 验收检查清单

1. 模板编辑/新建页：知情同意补充说明、版本、留存天数、撤回策略、联系人字段可编辑并回显；半套/非法配置返回 422 且不丢字段。
2. 发布校验：缺失/非法 consent 或 retention 的模板不可发布且数据库不变；已发布模板仅改名也需补齐合法配置；历史无 consent 键的已发布模板可 archive。
3. 新用户首条消息：回复包含模板补充说明 + 系统固定条款的同意提示（非首题），同意/拒绝/其他控制符合预期；拒绝后保留快照、无首题；同意后进入首题。
4. 撤回：请求 → 确认后按策略删除或假名化（`anon:v1:` 随机令牌保留行 linkability），AuditLog 保留且 90 天过期；导出/报告/Markdown 不再暴露原始 PII。
5. 留存清理：每日 03:00 清理过期访谈（全状态参考时间 `withdrawnAt??completedAt??createdAt`），非法非 null 快照显式跳过 error 不删除；artifact 清理与 legacy 严格 UUID 采纳；`docs/ethics-and-privacy.md` 说明可查阅。
6. 报告/导出：AnalysisReport 只存脱敏值；管理详情对话原文保留、报告区脱敏；Markdown/PDF/Excel 生成时脱敏；已撤回/不存在访谈拒绝导出。

## 验收结论

- [x] ✅ 验收通过，进入 CLEANUP（归档、审计、cleanup）
- [ ] ⚠️ 发现问题需 Sprint 2/后续迭代
