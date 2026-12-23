# Feedback Log — M0

## Sprint 2026-12-22 — M0 冻结与地基

### 流程观察

1. **R2 设计评审的范围漂移**：在 R1 需求已批准后，首版设计加入了大量超出 M0 的自研基础设施（freeze/Node/contract 校验脚本、自定义 XML 状态机、Docker digest、reports 恢复脚本等），导致 15+ 轮 Delphi 评审持续出现新的边界问题，始终无法 3/3 APPROVED。用户决策「精简到 R1 已批准范围后重跑 R2」后，2 轮内达成 3/3 APPROVED。
   - 行动：后续里程碑在写设计文档前先按 R1 需求逐条映射，额外加固项列入“不在本次范围”，不要用新机制回应评审。
2. **code-walkthrough 的严格失败语义**：专家要求「畸形 XML 必须返回 `[]`」不能只靠 regex 的 `<rss`/`<item>` 检查；`parseBingRss` 最终加入标签栈 well-formedness 校验。发布脚本对缺失 README 也必须失败，而不是跳过。
   - 行动：安全/失败契约应在设计阶段就给出可执行判定（非仅示例），并配套负向测试。
3. **Gate 3 ratchet 暴露存量复杂度**：修改 `followup.service.ts` 后，存量函数 `escapeUnquotedStringQuotes`（CCN 16）与旧基线不一致的 `parseLLMResponse`/`callAndParse` 触发 Gate 3 阻断。通过拆分辅助函数（`quoteClosesAt`/`parseJsonPayload`/`callModel`/`callWithWebSearch`/`executeToolCalls`）把被改文件压回阈值。
   - 行动：触及历史文件前先用 `node scripts/ccn-report.cjs --threshold 5` 看该文件是否已有超阈值函数；优先小步提取函数而不是刷新基线。
4. **Gate 8 密钥基线行号**：README 版本/Node/What's New 修改导致 `.secrets.baseline` 中 README 行号变化；pre-commit 自动重写基线后需要 `git add .secrets.baseline` 才能通过。
   - 行动：改 README 后先跑 `detect-secrets scan --baseline .secrets.baseline` 并检查基线差异。
5. **Gate 5a 新 TS 文件规则**：新增 `tests/fixtures/v1-baseline-fixture.ts` 被要求配套测试；作为共享夹具，添加 `// @no-test-required: ...` 说明。
   - 行动：新增非测试 `.ts` 夹具/helper 前先确认 Gate 5a 规则，必要时加说明或放入已有 helper 目录。

### 技术观察

6. **Prisma 测试域构造限制**：测试文件不得直接 `new PrismaClient(...)`（`prisma7-spec-invariants.test.ts` 检查）。基线测试需要 Prisma 与 PGlite 同一连接，因此在 `tests/helpers/create-test-prisma.ts` 增加 `createTestPrismaWithPglite()`。
7. **sync-version 双实现 parity**：`.cjs` 与 `.sh` 必须同步修改 README 徽章目标；parity 测试的 fixture 不含 README，不能依赖它发现差异，因此更新了 live `--list-targets` 期望并同时改两实现。
8. **M0 文档与实现一致性**：README 不再硬编码“当前版本”行，避免下一次发布时徽章已由 sync-version 更新而正文漂移；ADR/runbook 引用 `sprint-state.json` 的 `isolation.branch` 而非硬编码临时 worktree 分支。
9. **`xp-gate check --all` 的 TS Gate 3 不读 legacy 扁平 `.ccn-baseline.json`**（xp-gate v0.41.150）：`check --all` 走 `gates/gate-3.ts`，其 `readBaseline` 只认 `{entries:{...}}`，而本仓库基线（`scripts/ccn-report.cjs --write-baseline`）是扁平 `{path::fn: ccn}`；shell pre-commit Gate 3 支持扁平结构，所以 commit 全绿而 `check --all` 报 168 functions CCN>5。`master` 复跑同一 TS gate 也 EXIT=1（159 functions），确认既有问题。
   - 行动：不修改基线格式/阈值绕过；需要时在 xp-gate 侧修复 `ccn-ratchet.ts` 兼容 legacy 扁平结构（或升级 xp-gate 后复测）。在 SHIP/PR 说明中披露该既有红灯。

### 未决/后续

- 无阻塞性 emergent issue。浏览器验证不适用（无 UI 变更）。
