# Review Report — M1b（伦理合规：#291）

- Sprint: `sprint-20261223-13`（feat/v2.0）
- Reviewed commit: `a5b10107c0dc54e16ebe42c83bf65e613d884dbd`（`feat(m1b): consent, withdrawal, retention cleanup and de-identification (#291)`；前序同内容提交 99645c2 经 amend 加入导出 user lock）
- Push range: `origin/feat/v2.0..HEAD` = 26 个 M1a 归档路径（`b16251b` 机械归档：.sprint-history/.secrets.baseline）+ 62 个 M1b 代码/测试/迁移/文档路径；全部列入 walkthrough `reviewed_paths` 与 `.ui-gate-result.json` 所在 HEAD 绑定
- Review scope: 生产代码、Prisma schema/迁移、Nunjucks 视图、文档、测试；全量 258 test files

## 1. Code Walkthrough（Delphi code-walkthrough mode）

- 三席模型（distinct，external，tokensaver）：architecture `deepseek-v4.1-flash → deepseek-v4.1-flash-1214`、technical `hy4-flash`、feasibility `gpt-6.1-terra`
- 轮次：Round 1 architecture 席位请求被中断（ERROR，2/2 valid APPROVED）；Round 2 三席全部有效：**3/3 APPROVED，consensus 100%**
- 结果：**无 blocking findings**。三席确认：同意状态机/撤回/留存/文件安全/脱敏/锁与重查实现契约；DR-011 记录的 R2 残余（单实例进程锁、无 leader fencing/CAS、直接 O_EXCL|O_NOFOLLOW 写、非法快照 fail-closed/手动修复、无旧报告回填）属 R1 v15 允许范围/已记录残余，非新缺陷。
- 证据：`.code-walkthrough-result.json`（`commit: a5b1010...`、`branch: feat/v2.0`、`timestamp: 2026-12-23T10:10:07Z`、`expires: 2026-12-23T11:10:07Z`、`verdict: APPROVED`、`consensus_ratio: 1`）
- 补充：review 材料包含已批准需求契约、实际实现摘要（每个文件/行为）与 DR-011 边界；三席为纯文本外部评审（无仓库工具），因此材料显式给出实现细节与测试证据。

## 2. Test-Specification Alignment

- 报告：`.sprint-state/phase-outputs/test-alignment-report.json`
- `alignment_status: PASS`、score 100、`head_commit: a5b10107...`、`spec_hash: 191f2be68d9a99e232f42455ffcaeee0453b02873f7441da32391c2701f3b03f`（`.sprint-state/phase-outputs/specification.yaml` SHA-256）
- `REQ-M1B-1..5` 与 `AC-M1B-01..11` 全部映射到真实测试文件/断言；`misaligned_tests: []`、`anti_pattern_detected: false`
- 覆盖重点：consent-policy 默认/清洗/严格快照/发布消息、PUBLISHED 写入不变量（含历史 archive）、同意接受/拒绝/待同意优先级、撤回 request/confirm/审计/AuditLog 不删、留存全状态+非法快照异常、artifact 安全写/对账/sweep/legacy、报告与导出脱敏、共享锁、admin/模板/analytics/export/e2e 契约更新

## 3. 全量验证

- `npx vitest run`（最终 HEAD）：**258 files passed / 2867 passed / 4 skipped**（EXIT 0）
- `npx tsc --noEmit`：通过
- `npm run lint` / `npm run check`（Biome）：通过
- `node scripts/ccn-report.cjs --threshold 5`：变更生产文件无 CCN>5（Gate 3 ratchet 在 commit 时 PASS；仅把 validator 移到 utils 以修 Gate 6 层违规）
- `npx xp-gate check --all`：**10 passed / 1 failed / 3 not-applicable**
  - 唯一失败：Gate 3（TS 模块路径）全仓读取旧版扁平 `.ccn-baseline.json`，报告 166 functions CCN>5；与 M0/M1a 既有环境/基线格式问题一致（同一 master 同样失败），未修改 `.ccn-baseline.json` 或阈值，变更文件按 `scripts/ccn-report.cjs --threshold 5` 为 0 违规。
  - Gate 10 Semgrep runtime error → SKIP（环境既有）；Gate 6 archlint 有既有 DeadSymbol/LargeFile warning；Gate 5 coverage 在 commit 按 #907 跳过全量、push 时按 80% floor 判定。
- Commit 时 pre-commit gates（最终 amend）：Gate 1 Code Quality PASS、Gate 2 Duplicates PASS、Gate 3 Complexity PASS、Gate 5 Tests PASS、Gate 6 PASS（移动 validator 后）、Gate 9 Build PASS、Gate 11 Sprint Flow PASS、Gate 13 Compiler Strictness PASS；Gate 10 SKIP（环境）；未使用 `--no-verify`。
- 新测试文件与源文件配对（Gate 5A）：artifact-registry.service.test.ts、retention-cleanup.service.test.ts、template-publish-validator.test.ts、export-anonymizer.test.ts、interview-status.test.ts、report-anonymizer.test.ts、user-lock.test.ts。

## 4. UI Review / 浏览器验证

- UI 检测（`lib/ui-detector.ts --push-mode`）：`isUiSprint: true`，匹配 `src/views/admin/content/template-edit.njk`、`template-new.njk`（template-.njk 规则）
- 设计走查：新增「知情同意与留存配置」区块沿用现有 Tailwind 表单样式与字段标签/帮助文案；输入约束（maxlength/min/max/字段类型）与后端校验一致；编辑页平铺回显 consent/retention 字段，未引入未转义输出。
- 浏览器验证：当前 DSH 会话无 gstack browse/browser-use MCP 浏览器自动化工具 → 记录 `[sprint-flow] 浏览器验证 SKIP（无可用浏览器工具）`；本次视图变更已由 admin 路由级 HTML 测试与 `tests/e2e/admin-template-crud.e2e.test.ts`、`tests/e2e/admin-ui-coverage.e2e.test.ts`（Playwright in-process Fastify）全量通过覆盖，不作为真实浏览器自动化替代。
- `.ui-gate-result.json`：`verdict: APPROVED`、`commit: a5b10107...`、`expires: 2026-12-24T10:12:24.801Z`、`ui_changes_detected` 修正为实际变更的两个模板视图。

## 5. DoD 与已知限制

- 需求可追溯：AC-M1B-01..11 → 测试/断言；specification.yaml 已同步为实际实现契约（DD-001..010）。
- 已知限制（DR-011，用户规则下已记录）：单实例进程内共享锁/无 DB leader lease fencing、直接最终独占写（R1 允许）而非 publishedAt+hardlink、无启动自动回填/非法快照修复 CLI/未登记非 legacy 文件自动清理、sweep 无 publishedAt CAS；R2 设计评审未达 3/3，未声称 R2 APPROVED。
- 未改 `.ccn-baseline.json`/`.secrets.baseline`/门禁阈值（仅归档 sprint 时将按流程更新 .secrets.baseline 如需要）；未使用 `--no-verify`。
- 文档：`docs/ethics-and-privacy.md` + design doc 实现状态注记。

## 6. 结论

- code-walkthrough APPROVED（3/3，100%）、test-alignment PASS、全量测试/类型/lint/Biome 通过；满足进入 Phase 5 SHIP（除既有 Gate 3 全仓 TS 基线格式问题、`xp-gate check --all` 中 Gate 10 环境 SKIP 与可选浏览器 SKIP，均记录为环境/既有问题而非本 sprint 回归）。
