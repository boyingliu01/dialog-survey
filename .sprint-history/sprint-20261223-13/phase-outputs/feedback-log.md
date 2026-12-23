# Feedback Log — M1b（伦理合规：#291）

## 流程观察

1. **需求 R1 与 R2 设计漂移，BUILD 基线必须写死**：R1 requirements v15 获 3/3 APPROVED 后，R2 设计评审在 5 个版本间追加 RuntimeLease/publishedAt/hardlink/自动修复/导出写锁等硬化且未达 3/3。按用户规则与 DR-011 以 R1 v15 为实现基线，把 R2 超出项显式记入残余风险，并在 spec/phase-2/phase-3/design doc 同步收缩；避免实现阶段被未批准设计反复拉扯。
   - 行动：任何 sprint 开始 BUILD 前把「已批准基线版本 + 未纳入项/允许替代方案」写入 decisions 与 spec；不再把 R2 未批准内容悄悄带入测试对齐。
2. **需求文档过长影响评审输入预算**：requirements v15 为 34k+ 字符（62KB UTF-8），外部 Delphi 席位在长 subject 下多次出现 ERROR/中断。最终 code-walkthrough 用「已批准契约摘要 + 每文件行为 + 测试/残余证据」并在 Round 2 获得 3/3 APPROVED；但本轮未把 requirements 原文全文放入 subject（与 M1a 教训存在偏差，需在后续 M2 改进：提供 requirements 原文的精简无歧义副本或分段评审机制，避免超长输入崩溃）。
   - 行动：requirements 保持可审阅规模（或将「行为契约/边界」与背景叙事分离）；code-walkthrough 材料同时给出逐文件/行为证据与完整关键条件。
3. **Delphi 工具在部分席位 ERROR 时仍可能提前停止并写证据口径需核验**：Round 1 architecture 席位报 `This operation was aborted`（2/2 valid），工具输出 2/2 后继续 Round 2 才达 3/3；始终逐席核验有效数与模型 distinct 后再接受 evidence。
   - 行动：遇到 ERROR 席位重试/调整 subject；只在 3/3 有效且 APPROVED 时接受 evidence；不修改 evidence、不降级为少数席位。
4. **Gate 3 CCN 棘轮对旧基线值敏感**：新逻辑让既有函数 CCN 从 baseline 值小幅上升（如 addMember 1→2、update/publish 1→2、mapUpdateError 4→5、deliverAll 4→5、saveReport 2→3）即被 pre-commit BLOCK；通过提取 ≤5 的新辅助函数/查表（不刷新基线）使 10 处全部 PASS。匿名函数按行号键控也会因插入行而碰撞。
   - 行动：改动热路径前先看 `.ccn-baseline.json` 对应函数 old CCN；用提取 helper/表驱动保持原函数复杂度不增；绝不通过改基线/阈值绕过。
5. **Gate 5A 新源文件配对要求测试文件与源 basename 完全一致**（如 `artifact-registry.service.ts` → `tests/artifact-registry.service.test.ts`），而不是泛化的 `m1b-...test.ts`。本轮为 7 个新源补了同名前缀测试并通过。
   - 行动：新增源文件时同时创建对应 `tests/<basename>.test.ts`；集成测试可保留额外命名，但配对文件不可省。
6. **Gate 6 层契约发现晚**：Repository 导入 `services/template-publish-validator` 在 commit 时触发 `repositories -> services` 层违规；将纯校验器移动到 `src/utils/template-publish-validator.ts` 并更新 6 处 import 后通过（utils 层为 repository 允许依赖）。早做分层依赖检查可避免 commit 失败。
   - 行动：新增共享纯逻辑时优先放 utils；commit 前运行 gate-check/arch 或检查 `.layer-contract.yaml`。
7. **`xp-gate check --all` 全仓 Gate 3 TS 路径与扁平 `.ccn-baseline.json` 不兼容是既知环境问题**：本次同样 10 passed /1 failed（166 CCN>5），未改基线/阈值；变更文件 CCN 合规与 commit Gate 3 PASS 是更准确信号。
   - 行动：继续在 review report 记录该既有失败及证据；不以此放松本地复杂度纪律。
8. **需求遗漏在实施阶段被发现并修复**：准备 code-walkthrough 材料时确认「导出写入期 user lock」是已批准 REQUIREMENT 但实现只做状态校验；随后经 withLockedExport 在 PDF/Excel 生成/write 前 sharedUserLock 内重查并运行 100 个导出/报告测试，amend 后 code-walkthrough 通过。
   - 行动：把每个 REQ 的动词（含并发/锁/审计/文件）逐条对照实现清单做自检；在提交前而非评审后修。
9. **UI gate 检测器可用且输出真实判定**：`ui-detector.ts` 识别两个 template 视图为 UI sprint；`xp-gate ui-review` 在 clean tree 下走 git ls-files 回退，把全部模板列入 `ui_changes_detected`，已修正为实际改动的两个模板；e2e Playwright 套件作为路由/渲染验证，真实浏览器自动化工具不可用按可选链 SKIP 记录。
   - 行动：UI 变更时保留 `xp-gate ui-review` 结果并与 HEAD/时间绑定；手动修正匹配文件列表，保持诚实。

## 遗留事项（转入 M2 / 运维）

- DR-011 残余硬化（RuntimeLease/leader fencing、publishedAt+hardlink 崩溃协议、自动回填/修复 CLI、sweep CAS）按用户优先级在后续里程碑评估；单实例部署假设与失败关闭/手动修复流程写入 `docs/ethics-and-privacy.md`。
- R2 设计评审未达 3/3，不声称已批准；如需实现残余项需重新走需求/设计评审。
- 浏览器自动化验证为可选链 SKIP；人工 UAT 通过 admin 模板编辑页检查 consent/retention 字段与发送后首条同意提示。

## 结论

- 本轮验证闭环：258 test files / 2867 tests passed；tsc/lint/Biome/commit gates 通过；code-walkthrough 3/3 APPROVED；test-alignment PASS。进入 Phase 5 SHIP。
