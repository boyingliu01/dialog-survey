# Phase 3/6 BUILD — Summary

- Sprint: `sprint-20261222-92`（M0 冻结与地基）
- 输入：R1 已批准需求、R2 已批准精简设计、`slices-manifest.json` 6 个 AFK 切片

## 交付内容

1. **环境开关与默认关闭**（REQ-M0-3）：
   - 新增 `src/utils/env-flag.ts`（唯一 `isEnvFlagEnabled`，真值 `1/true/yes`，大小写不敏感、去首尾空白）。
   - `src/services/registration.ts`：`isJudgeRegistrationEnabled()` 默认关闭；关闭时 `handleRegistration` 返回 `null`；开启保持既有报名行为。
   - `src/integrations/web-search.ts` / `src/services/followup.service.ts`：`isWebSearchEnabled()` 默认关闭；关闭时无 tools、无 web_search 指令/system、不调用 `webSearch`；开启保留既有 tool 循环。
2. **web search 不可信输入边界**（REQ-M0-4）：
   - 固定边界 header/footer、静态边界声明、`<`/`>` 定界符中和、固定清洗流水线、按 code points 截断 200/500/500、过滤空项取前 5、总 cap 6000 + 测试 seam、无结果精确文案、失败/超时/非 2xx/畸形 XML 降级 `[]`。
   - 注入 fixture 验证搜索结果只在 tool 消息边界块内、不进入 system/tail、action 由模型 JSON 白名单决定。
3. **文档/版本/发布一致性**（REQ-M0-2）：
   - README.md/README.zh-CN.md 徽章 1.21.0、Node `>=22.22.2`、What's New/近期更新指向 CHANGELOG、新增两开关说明；`.env.example` 两开关注释/默认关闭。
   - `scripts/sync-version.cjs` 同步两个 README 徽章（幂等）；`scripts/release.sh` 预检/后检校验两个 README 徽章并输出对应文件原因。
4. **ADR/runbook/兼容**（REQ-M0-1）：
   - ADR-0003/0004 完整章节；`docs/runbooks/v1-freeze-and-rollback.md` 备份/验证/回滚/健康检查/兼容读取说明。
   - `tests/m0-compat.test.ts` 验证旧模板 JSON 经 `loadTemplateContent` 读取。
5. **基线度量**（REQ-M0-5）：
   - `scripts/measure-v1-baseline.sql`（临时表唯一快照、三个结果集、模板 JSON 规则）。
   - `docs/reports/v1-baseline-2026-12-22.md`（定义/字段/psql 命令/「待部署环境执行」声明）。
   - `tests/fixtures/v1-baseline-fixture.ts` + `tests/baseline-metrics.test.ts`（真实 `createTestPglite()` schema + Prisma adapter + golden 断言）。

## 验证结果

- `npx vitest run`：**238 files passed，2770 passed，4 skipped**（退出码 0）。
- `npx tsc --noEmit`：通过（无类型错误）。
- `npm run lint`：通过（103 files checked，0 errors）。
- 未修改 `prisma/schema.prisma` 或 `prisma/migrations/**`；未新增 `package.json` 依赖。
- 验证事件记录：`.sprint-state/phase-outputs/verification-events.jsonl`。

## 备注

- 既有假定 web search / registration 开启的测试已显式设置开关并在 `afterEach` 恢复；新增默认关闭用例。
- 新增 `tests/helpers/create-test-prisma.ts#createTestPrismaWithPglite()` 以在测试域复用 Prisma PGlite 连接（避免在测试文件中直接 `new PrismaClient`）。

## Blind review

- 只读 subagent 评审记录：`.sprint-state/phase-outputs/blind-review-report.md`。
- 2 个 blocking findings（`sync-version.sh` README 同步、baseline 测试 import 顺序）已修复；若干 non-blocking 项已修复或记录理由。
