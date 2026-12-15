# dialog-survey 质量评估报告

> 评估日期：2026-12-07 · 评估对象：`boyingliu01/dialog-survey` @ `d964d41` (v1.19.3)
> 环境：WSL2 Ubuntu 22.04 · Node v24.22.3 · xp-gate v0.41.85

---

## 一、开发环境搭建结果

| 步骤 | 命令 | 结果 |
|------|------|------|
| 克隆 | `git clone` | ✅ 528 commits |
| 依赖 | `npm ci` | ✅ 838 个包（585 顶层） |
| Prisma 客户端 | `npx prisma generate` | ✅ 7.10.0 |
| 类型检查 | `tsc --noEmit` | ✅ 0 错误 |
| Lint | `biome check .` (325 文件) | ✅ 0 问题 |
| 构建 | `npm run build` | ✅ 通过 |
| CJK 字体 | LFS 指针 → 真实字体 | ⚠️ 需手动修复（见下） |
| Playwright 浏览器 | `npx playwright install` | ❌ 网络受限，未完成 |

### 两个环境坑（均已在仓库 issue 中记录）

**1. CJK 字体是 Git LFS 对象（issue #236，已复现）**
克隆得到的 `assets/fonts/NotoSansCJKsc-Regular.otf` 只有 **133 字节**，是 LFS 指针。
本机未安装 `git-lfs`，导致 9 个 PDF 导出测试失败。已用 #236 中给出的替代方案修复：

```bash
curl -L -o assets/fonts/NotoSansCJKsc-Regular.otf \
  https://media.githubusercontent.com/media/boyingliu01/dialog-survey/v1.19.3/assets/fonts/NotoSansCJKsc-Regular.otf
# sha256 校验通过：51792f60...6188b3，16,437,340 字节
```

**2. Playwright Chromium 下载受阻（环境问题，非仓库缺陷）**
CDN 实测吞吐 ~23 KB/s，177 MB 需约 2 小时，无法在合理时间内完成。
因此 **12 个 E2E 文件无法在本机运行**。其测试骨架本身是健全的
（真实 Fastify + PGlite + 强制 LLM 降级路径），只缺浏览器二进制。

**3. gate 工具版本漂移（环境侧）**
本机 lizard 1.26.1 / semgrep 1.188.0 / detect-secrets 1.5.55 均高于
`tools/gate-tools.json` 的钉版值，`verify:gate-tools` 报 3 项 FAIL。
仓库的钉版设计是对的（lizard 版本变化会改变 CCN 口径），属本机环境偏差。

---

## 二、内部质量：xp-gate 合规度

> ⚠️ **方法论声明**：`xp-gate check . --all` 中 **11/21 个门禁 SKIP**（需要 staged diff 上下文），
> 且 Gate 2/4/6 会扫描 `.sprint-history/`、`docs/sprints/` 等归档目录。
> 直接读 "FAIL / 525 violations" 会严重误判。下表区分了「全树扫描」与「项目自身口径」。

### 门禁总览

| 门禁 | 结果 | 证据 |
|------|------|------|
| **Gate 0** 版本一致性 | ✅ PASS | VERSION = package.json = lockfile = 1.19.3 |
| **Gate 1** 代码质量 | ✅ PASS | Biome 325 文件 0 问题 |
| **Gate 2** 重复代码 | ⚠️ 全树 6.58% / **项目口径 0.07%** | 见下方说明 |
| **Gate 3** 圈复杂度 | ✅ PASS（生产代码） | src/ **0** 个函数 > 10 |
| **Gate 4** Clean Code/SOLID | ⚠️ 0 error / 100 warn / 181 info | 全部 warning 级 |
| **Gate 5** 测试+覆盖率 | ✅ PASS | 95.11% 行 / 86.72% 分支 |
| **Gate 6** 架构 | ✅ PASS（棘轮） | 44 smells，**0 个 high/critical**，评级 8.1/10 Good |
| **Gate 7** IaC | ✅ PASS | checkov 已修（#215-218） |
| **Gate 8** 密钥扫描 | ✅ PASS | 全历史扫描，11 条历史遗留均有归属说明 |
| **Gate 9** 构建完整性 | ✅ PASS | tsc 构建通过 |
| **Gate 10** SAST | ⚠️ 1 条告警 | 见下方 |
| **Gate 11** Sprint Flow | ⏭️ 不适用 | 无 sprint 状态 |
| **Gate 12/13** | ⏭️ 不适用 | TS 项目 |

### 关键指标详解

**Gate 5 — 覆盖率（最强项）**

```
lines       95.11%  (3272/3440)   ≥ 80 ✅
statements  94.68%  (3634/3838)   ≥ 80 ✅
functions   97.30%  (868/892)     ≥ 80 ✅
branches    86.72%  (1777/2049)   ≥ 70 ✅
```

超出阈值 15 个百分点以上。测试代码 53,213 行 vs 源码 15,183 行（**3.5:1**）。

**Gate 3 — 圈复杂度**

- `src/` **零**个函数超过 CCN 10
- 超过 10 的 6 个函数中：5 个在 `tests/`（门禁本就排除），1 个在 `scripts/sync-template-prompts.mjs`（运维脚本）
- 作者的清理记录：137 → 0，且每一步都做了变异测试验证

**Gate 2 — 重复代码的口径差异（重要）**

| 口径 | 文件数 | 重复率 |
|------|--------|--------|
| xp-gate 全树扫描 | 404（含归档/JSON 产物） | 6.58% |
| **项目自有 `npm run duplicates`** | **78（仅 src）** | **0.07%（1 处）** |

全树数字主要来自 `.sprint-history/**/walkthrough-*.json` 的归档产物（JSON 18.09% 重复）
和 `public/js/*.min.js` 压缩库。**真实业务代码重复率 0.07%，近乎为零。**

**Gate 4 — 525 "violations" 的实际构成**

- **0 errors**
- 339 info 全部是 `magic-numbers`（魔数）
- 186 warnings：`many-exports`(19)、`long-function`(18)、`solid.dip`(16)、`code-duplication`(15)、`missing-error-handling`(11)、`large-file`(11)、`solid.srp`(5)、`god-class`(5)

真实技术债集中在 API 路由注册函数过长：

| 文件 | 函数 | 行数 |
|------|------|------|
| `src/api/plans.ts:371` | `interviewPlanRoutes` | **688** |
| `src/api/admin/templates.ts:202` | `registerTemplateCrudRoutes` | 228 |
| `src/api/admin/reports.ts:22` | `registerReportRoutes` | 204 |
| `src/api/templates.ts:72` | `templateRoutes` | 194 |
| `src/api/admin/plans.ts:102` | `registerPlanPageRoutes` | 137 |
| `src/api/admin/analytics.ts:20` | `registerAnalyticsRoutes` | 117 |

God class：`DingTalkStreamClient`(28 方法)、`StreamMessageService`(22)、`TemplateRepository`(19)。

> 注意 `src/api/plans.ts` 同时被 archlint 报为 LargeFile —— **这是当前最值得重构的文件**。

**Gate 10 — semgrep 唯一发现**

`src/api/templates.ts:110` — `direct-response-write`（潜在 XSS，正则规则）。
经人工核查：`formatTemplateResponse()` 返回值经模板渲染，属规则误报，但值得加注释说明。

---

## 三、外部质量：issue 与已知缺陷

### 总体数据

| 指标 | 数值 |
|------|------|
| 总 issue | 181（**178 已关闭 / 3 待处理**） |
| 关闭率 | **98.3%** |
| P0 critical | 13 → **全部修复** |
| P1 high | 25 → **全部修复** |
| PR | 54（41 merged / 13 closed） |
| 待处理严重度 | P2×1、P3×2 |
| CI（近 50 次） | 27 成功 / 19 失败 / 4 取消，**近 20 次全绿** |
| 维护者 | 单人（boyingliu01，524 commits），近 90 天 189 commits |

**历史修复的缺陷含金量很高**（均为真实安全问题，全部有回归测试）：
- #119 API key 认证因查错表完全失效（P0）
- #118 API GET 端点公开模板和访谈数据（P0）
- #121 未配置钉钉时 SIGTERM 无响应（P0）
- #125 CSP 含 unsafe-inline/unsafe-eval（P1）
- #124 服务层调用 prisma disconnect 破坏共享连接（P1）
- #122 LLM prompt 注入漏洞（P1）

### 3 个未关闭 issue（均为作者自测发现，非用户报告）

**#234 [P2] 升级/重启会向进行中访谈重发消息 — 最需关注**

- **代码已确认**：`src/server.ts:604` 的 `fetchStalledInterviews()` 无条件选取所有
  `status ∈ {ACTIVE, PROCESSING}` 访谈，`resendLastAssistantMessage()`(L621) **不检查
  `Message.messageId` 或投递状态**，直接把末条 assistant 消息重发。
- **真实影响**：每次升级/重启/重建容器都会重复打扰进行中的受访者（实测 2 人被重发）。
- 设计源于 #171，但默认开启且升级文档未提示副作用。

**#235 [P3] sync-template-prompts 无法处理无编号结构的 E2E 模板**

- 脚本对不含 `9.` 行的模板拒绝臆造插入位置（**行为本身正确**），
  但与升级文档"每行 has_strategy_10=t"的验收条件冲突。
- 纯运维脚本问题，不影响运行时。

**#236 [P3] 非 git 安装路径字体无路可走**

- **本次已亲自复现**。tarball / 无 git-lfs 环境得到 133 字节指针，
  `verify-font-asset.mjs` 正确退出 1，但提示只给 `git lfs pull`；
  release 也没有字体附件。
- 建议：release 附带字体，或错误提示补上 media URL 下载命令。

### 我额外发现的问题（未被 issue 跟踪）

**🔴 CSP 安全修复被无关提交静默回退 —— 且无测试守护**

这是本次审计最重要的新发现：

| 提交 | 日期 | CSP `script-src` |
|------|------|------------------|
| `0e88be6` | 2026-06-23 | 含 `'unsafe-eval'` |
| `95803a8` | 2026-06-27 | ✅ **已移除** `'unsafe-eval'`（修复 #125） |
| `4a3f239` | 2026-07-01 | ❌ **`'unsafe-eval'` 被加回** |

`4a3f239` 的提交信息是 "feat: batch CSV import for interviewees + stream hardening + DI fixes"，
**完全无关**，但 diff 里把安全修复悄悄撤销了。#125 至今仍标记为 CLOSED。

更严重的是：`tests/helpers/test-server.ts:140` **复制了同样不安全的 CSP 字符串**，
而不是断言它应该是安全的——所以这个回退**永远不可能被测试发现**。

当前 `src/server.ts:245` 仍为：
```
script-src 'self' 'unsafe-inline' 'unsafe-eval' https://unpkg.com ...
```
`unsafe-inline` + `unsafe-eval` 并存意味着 **CSP 对 XSS 的防护基本失效**（正是 #125 描述的原始问题）。
建议：新增 `tests/csp-header.test.ts` 断言 `unsafe-eval` 不存在，再按 #125 的三步方案修复。

**🟡 依赖安全：45 条 audit 告警，无自动化更新机制**

```
critical: 2   high: 24   moderate: 19
```

- 仓库**没有 Dependabot / Renovate 配置**（`.github/` 下只有 workflows），所以依赖长期未刷。
- 两条 critical：`cross-spawn`（仅 Windows 批处理注入）、`handlebars`（间接经由 release-it 开发依赖）。
- 生产路径需关注的高危：`@fastify/busboy`（multipart DoS，**直接被使用**）、`fast-uri`、`ws`、`zod`。
- **`xlsx` 无可用修复**（GHSA 原型污染 + ReDoS），但已核查：代码只调用 `writeFile`/`json_to_sheet`
  **写**导出文件，全仓库 **0 处 `XLSX.read`**，不解包任何不可信输入 → **实际不可利用**。

> 另注：本项目主依赖 `fastify@^5.8.4`、`@fastify/static` 等也被标 high，
> 但 audit 的 range 判定较宽，建议用 `npm audit fix` 分批验证后再升级。

---

## 四、结论与评分

| 维度 | 评级 | 说明 |
|------|------|------|
| **内部质量** | **A（优秀）** | 覆盖率 95%/87%，类型/构建/Lint 全绿，CCN 债已清零，架构 0 高危 |
| **外部质量** | **B+（良好）** | 98.3% issue 关闭率，P0/P1 全清；但 3 个未闭环 + 1 个未跟踪的 CSP 回退 |

### 这个项目的真实水平

这是一个**工程纪律罕见地高**的单人项目：
- 覆盖率 95%，测试:源码 = 3.5:1
- 把圈复杂度债从 137 个函数清到 0，且每步都用变异测试验证
- 自己在 AGENTS.md 里记录了 60+ 条踩坑教训（含"扫描没读到东西却报 clean"这类反直觉陷阱）
- 对 xp-gate 自身提了 #209/#467/#524/#594/#636/#729 等多个上游 issue

**主要遗留风险按优先级：**

1. 🔴 **CSP 回退未修复且无测试守护** —— 安全防护名义上存在、实际失效，且会再次回退
2. 🟠 **`fetchStalledInterviews` 无投递证据过滤**（#234）—— 每个部署都会遇到，打扰真实用户
3. 🟠 **依赖无自动化更新**，45 条告警积压；建议加 Dependabot
4. 🟡 **`src/api/plans.ts` 1058 行 / 单函数 688 行** —— 最大的可维护性瓶颈
5. 🟡 **非 git 安装路径字体缺口**（#236）—— 本次已实际踩到

### 建议动作（按顺序）

```bash
# 1. 补 CSP 回归测试（20 分钟，收益最高）
#    断言 script-src 不含 unsafe-eval，然后按 #125 方案用 nonce 修复

# 2. 修 #234（resend 按 messageId/投递状态过滤）

# 3. 加 .github/dependabot.yml（npm 周更 + 分组）

# 4. 拆分 src/api/plans.ts

# 5. #236：release 附带字体 或 完善 verify-font-asset.mjs 的错误提示
```

---

## 附：环境复现命令

```bash
git clone https://github.com/boyingliu01/dialog-survey.git && cd dialog-survey
npm ci
npx prisma generate
# 字体（本机无 git-lfs 时必需）
curl -L -o assets/fonts/NotoSansCJKsc-Regular.otf \
  https://media.githubusercontent.com/media/boyingliu01/dialog-survey/v1.19.3/assets/fonts/NotoSansCJKsc-Regular.otf
npx playwright install chromium   # 本机网络受限未能完成

npx vitest run                    # 2399 passed / 9 failed(仅缺浏览器) / 73 skipped
npx vitest run --coverage         # 95.11% lines
npm run duplicates                # 0.07% (1 clone)
node scripts/ccn-report.cjs --threshold 10   # src/ 0 超标
xp-gate arch                      # 8.1/10 Good, 0 high+
node scripts/scan-git-history-secrets.mjs    # 11 条已归属
```
