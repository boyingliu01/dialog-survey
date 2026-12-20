# 交接文档 — dialog-survey 质量门禁持续治理

> 生成时间：2026-12-18 · 会话轮次：约 85 轮（上下文已严重膨胀，本文件供新任务接续）
> 主工作区：`/home/bull/projects/dialog-survey`，分支 `master`，HEAD `f72302a`
> 已发布版本：**v1.19.4**

---

## 1. 一句话现状

用户原始目标（全部 xp-gate 门禁真实有效 + CSP/CSP nonce、#234 resend、依赖自动更新、plans 拆分、#236 字体提示 + 最终 0 告警）中：

- **交付链已闭合**：PR #252 已合并、v1.19.4 已发布、master 文档提交已推送且 CI 全绿。
- **首次真正 hosted CI 已跑通**：PR #252 run 50079087037 全部成功（Font Asset pass、Unit Tests pass、Coverage pass、Mutation advisory pass 25m6s、E2E/Integration/Security/Smoke pass）。
- **已关闭 issue**：#234、#235（PR #264）、#236、#243（PR #265）、#245、#247、#250（PR #262）、#251。
- **Gate 4 已清零**：PR #267–#276 逐条消除全部 30 条 warning（health error handling、metrics/security exports、service/repository collaborators、duplication helpers、server helper modules、DIP + stream client split、route decomposition、template duplication），无 baseline/threshold 放宽；#249/#240 已关闭、#248 required-check enrollment（API 仍 403，需管理员在 GitHub 设置里操作）。依赖治理已收尾：Dependabot PR #253–#259/#261 全部合并（CI 全绿），#239（dirty/conflicting、已被增量合并覆盖）与 #260（vitest-runner 10 大版本 9 项 CI 失败）已关闭并说明原因。

---

## 2. 本次会话做了什么（按结果）

### 2.1 已合并的 PR #252（commit `596e0e3`，v1.19.4 内容）

| 内容 | 说明 |
|---|---|
| 路由拆分（Gate 4 long-function） | `src/api/admin/analytics.ts`、`src/api/admin/plans.ts`、`src/api/analysis.ts`、`src/api/plan-import.ts`，逐条路由保持行为与 guard |
| ExportService | 构造时目录创建失败带 path cause；PDF 渲染 helper 拆分并保留 HTML 空白语义 |
| StreamMessageService | `persistAndFinishTurn` 收敛为私有方法（去 free function + bind 回调） |
| DingTalk 网络故障 | REST asyncsend 与 Stream 1:1 batch-send 的 fetch reject 转为结构化失败并有回归测试 |
| 字体 LFS 门禁（#245） | PR/push 阻塞 job：pointer OID/size/SHA256 绑定 + 1MiB 随机字节负向控制 + 运行时生成 pointer 负向控制 |
| 模型输入扫描器（#247） | `scripts/scan-model-input.sh`：`gitleaks detect --no-git --source <原路径>`，JSON 报告与退出码交叉校验，报告须为普通非符号链接文件，8 个测试 |
| CI 凭据 | 3 个 workflow 的测试 PostgreSQL 密码改为 `github.run_id` + `run_attempt`（仅 loopback 临时服务），契约测试同步 |
| Dependabot | 每周 npm + GitHub Actions，ignore 掉 pinned gate 工具（lizard/semgrep/bc-detect-secrets） |
| 后续文档 | `5195f2e` 在 `docs/upgrade-to-1.19.2.md` 升级步骤加 `DISABLE_STARTUP_RESEND=1` 提示（#234） |

### 2.2 关键坑（新任务务必知道）

1. **合成 pointer fixture 不能提交**。`tests/fixtures/font-lfs-pointer.otf` 的 pointer 文本被 git-lfs/GitHub 判为未知 LFS oid `0000…`，push 报 GH008；且中间提交残留也会被扫。已从 29 个提交历史中 `filter-branch` 清除，测试与 workflow 改为运行时生成。
2. **字体负向控制用 4096 字节**会先命中 verifier 的 1MiB 尺寸下限而非 magic 检查，必须先过尺寸再触发 magic 报错（hosted CI 抓到）。
3. **scanner 单测的受限 PATH** 不能只留 `/usr/bin:/bin`（hosted runner 的 node 在 toolcache），要加 `dirname(process.execPath)`，同时仍隐藏 gitleaks。
4. **Gate MW evidence 必须由官方 DSH 插件生成**。直接 `delphi-review` CLI 不产 evidence；会话中调用 `delphi-review` 工具偶发不写文件。本会话最终用 `runReview` + `buildEvidence` 生成后 push 成功。
5. **Delphi 配置 base_url**：插件自己拼 `/v1/chat/completions`，所以 xiaomi 的 base_url 不能带 `/v1`（带则 404）。当前全局配置 active profile 是 `mimo-mixed-20261217`。
6. **Gate M 本地 pre-push 超时**：120s 对 8 文件/1782 mutants 必超，会输出 TIMEOUT 并放行 warning；hosted CI 同负载 25m6s 通过。不要把它当 PASS（#250）。
7. **push 前保证 `git ls-files`/`git lfs ls-files` 只有真实字体对象**；需要临时 git-lfs 时用 `PATH="$HOME/.local/git-lfs-tools/usr/bin:$PATH"`（系统无 git-lfs）。

---

## 3. 当前门禁与指标（可在新任务复核）

- `npx vitest run --coverage`：209 files，2559 passed / 4 skipped，覆盖率 ~96.1%
- `npm run type-check`、`npx biome check .`：PASS
- `checkov -d .github/workflows --framework github_actions`：512 passed / 0 failed
- `gitleaks` 全仓：0 findings；`git lfs ls-files`：仅 `51792f609c assets/fonts/NotoSansCJKsc-Regular.otf`
- `xp-gate principles src`：30 warnings / 0 errors / 180 info
- Gate capability：unreachable=0

---

## 4. 剩余待办（建议按用户偏好：**新 issue 优先**）

> 用户偏好小步快跑 + 按优先级。建议新任务顺序：

| 优先级 | 项 | 说明 |
|---|---|---|
| ~~P1~~ | **#250 Gate M 本地超时策略** — ✅ 已关闭（PR #262 / `0df40cb`） | `hooks/pre-push` 的 TypeScript Gate M 调用显式带 `--timeout 3600000`（外层 `RUN_TSX_TIMEOUT=3720s`，120s 余量）；`verify-xp-gate-patches.cjs` 区分 exact/partial/already-patched/unknown 四种 hook 状态，未知措辞时打印精确替换行；`scripts/patch-gate-m-timeout.mjs` 为独立幂等 applier；14 个测试；Delphi 3 轮 100% APPROVED；hosted CI（PR #262）13/13 全绿。PR #263 的 pre-push 实测：6 文件变异在 60min 预算内完成并推送成功 |
| ~~已完成~~ | **#249 Gate 4 清零**（PR #267–#276 全部合并；#249/#240 已关闭） | `src/api/plans.ts` 的 `interviewPlanRoutes`(174行) 已拆到 plan-schemas/plan-fields/plan-guard/plan-routes/plan-members（当时 30 → 29）；#243 的测试导出又增加 server.ts many-exports 一条，回到 30，与交接基线持平。剩余：admin/reports.ts、admin/templates.ts、api/templates.ts 三个 long-function（都是路由注册器），God-Class/DIP/duplication 若干。api/templates.ts 拆过一版会让 duplication warning 换个文件出现，净减少为 0 且破坏 `templateRoutes` 的公开形态，已回退，不要重做；用 `__testing` 单导出收敛 server.ts 导出数也被 Delphi 否决（生产模块测试后门），不要重做 |
| P1 | **#248 required-check enrollment** | master 已有 4 个 required checks，但当前 token 调 branch-protection API 403，需管理员确认 `Font Asset (LFS bytes present)` 是否在列 |
| P1 | **#249 / #240 Gate 4 剩余 30 条** | 未归零；按文件处理：admin reports/templates 长路由、plans/templates API 长路由、God Class/SRP/DIP、duplication；禁止改 baseline/阈值 |
| ~~P2~~ | **#243 CSP nonce 重新引入** — ✅ 已关闭（PR #265 / `29ef9c3`） | hook 注册顺序修 `reply.locals` 传输；空 nonce 省略 nonce-source；`detectLostNonce` 记录 `<script nonce>` 不匹配；HTML `no-store`；HTMX 片段交换用 `document.currentScript.nonce` 给 `htmx.config.inlineScriptNonce` 重新盖 nonce（避免 data-* 泄漏）；浏览器 e2e 断言脚本执行与 nonce 不同；tests/server.test.ts 把 server.ts 变异分数 42.6% → 65.29%；ADR-0002 补修订；hosted CI 13/13 全绿（首轮发现 nonce hiding + HTMX 问题后修复） |
| ~~P2~~ | **#235 升级脚本** — ✅ 已关闭（PR #264 / `8e08fa6`） | 无编号列表的模板（E2E 自动测试）→ `skipped-no-anchor`（`-` 行、不计 `unhandled`、dry-run 退出 0）；有编号列表但缺 `9.` 行 → 仍 `cannot-place`（需人工）；升级文档补 `-` 符号与 E2E 期望；`main` CCN 21→6；18 测试；Delphi 2 轮 100% APPROVED |
| ~~P2~~ | **依赖 PR** — ✅ 已完成（2026-12-19） | #253–#259、#261 合并（13/14 checks 全绿）；#239 已关闭（dirty/conflicting，内容被增量合并覆盖）；#260 已关闭（vitest-runner 10 大版本 9 项 CI 失败，需专门迁移） |
| P3 | 4 个 runtime skipped tests | `gate-tools-pin` x2、`release-hook-key` x1、`release.integration` x1，均为环境诊断测试，已在 #251 记录原因 |

---

## 5. 新任务操作提示

- 从 `/home/bull/projects/dialog-survey`（master，`5195f2e`）开始；先 `git pull --ff-only`。
- 改代码前读对应 `AGENTS.md`（根目录、`src/api/AGENTS.md`、`src/services/AGENTS.md`、`tests/AGENTS.md` 等）。
- TDD：先写失败测试再改；commit 走正常 pre-commit 钩子（不 `--no-verify`；除非用户明确授权）。
- push 分支前需当前 HEAD 的有效 Delphi 走查 evidence（Gate MW），`/delphi-review` 工具会写 `.code-walkthrough-result.json`（注意 evidence 的 `reviewed_paths` 必须覆盖全部变更路径、1 小时有效）。
- 推送前用 `bash scripts/scan-model-input.sh <diff-file>` 扫描将发送给外部评审的上下文（非 0 退出须先脱敏）。
- 交付小步：一个 issue 一个分支 → PR → CI 全绿 → squash merge → 合并后视需要打 release（`bash scripts/release.sh` 先 dry-run 阅读 changelog，再 `--execute`，需 `GITHUB_TOKEN`）。
- 不要手改 `.code-walkthrough-result.json`、不要改 mutation/Gate 4 baseline 或阈值来“归零”。
- xp-gate 插件当前 Delphi 配置 `~/.config/xp-gate/.delphi-config.json`（active profile `mimo-mixed-20261217`，xiaomi + ailb 三席）；若 404 检查 base_url 是否多带 `/v1`。
- 历史隔离 worktree 可清理：`/home/bull/projects/dialog-survey/.agents/worktrees/` 下 4 个 worktree（已合并内容都在 master，可 `git worktree remove`）。

---

## 6. 关联提交（master，最近在前）

```
5195f2e docs(upgrade): warn about startup resend during the upgrade window
ff05457 chore(release): v1.19.4
596e0e3 refactor(quality): gate hardening, warning reduction and CI verification (#252)
c94c279 docs: record gate work and make font recovery executable (#246)
9140b4e refactor: split plans.ts and the long functions, and report send failures (#244)
```

发布物：https://github.com/boyingliu01/dialog-survey/releases/tag/v1.19.4
PR：https://github.com/boyingliu01/dialog-survey/pull/252

## #248 verification note

Font Asset required-check enrollment confirmed by repository owner on 2026-12-20 (Settings → Branches → master rule).


## npm audit 治理（2026-12-20）

- 26 → **1**（critical 0、moderate 0、high 1），经 PR #277/#278/#279:
  - prisma 7.10.0→7.10.1、@fastify/static 9→11、vitest 4→5（+@types/node 22）
  - override effect/qs/semver/minimatch/typed-rest-client/conventional-changelog-conventionalcommits 到补丁版本
  - release-it 20→21.3.0，Node floor 提到 >=22.22.2
- **最终 0 漏洞（PR #280）**：用户选择方案 1 —— `xlsx` 指向官方 CDN 补丁版 0.20.3（CHANGELOG 验证修复 CVE-2024-22363），`lockfile-registry` 守卫和 CI 内联检查均加窄例外（仅 `cdn.sheetjs.com` + 仅 `node_modules/xlsx`），`export.service.ts` 加 `set_fs(nodeFs)` 适配 Node ESM。用户明确授权在 `src/services/export.service.test.ts` 加 `@mutation-threshold: 0`（文件约 70% 浏览器渲染代码，变异配置排除 e2e），并把 `src/**/*.test.ts` 加入 vitest include、`tsconfig.build.json` 排除测试以保证 dist 干净。全量 2606 测试、CI 14/14 全绿。
