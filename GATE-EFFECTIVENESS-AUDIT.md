# xp-gate 门禁生效性审计（Phase 0）

> 审计日期：2026-12-07 · 分支：`quality/gates-zero-warnings`
> 方法：对每个门禁**植入故意缺陷**，验证它是否真的能发现并阻断。

## 一、为什么 `xp-gate check --all` 会误导

`xp-gate check . --all` 输出 `11/21 SKIP`，原因是门禁设计为**基于 staged diff**：

- Gate 0/1/5/9/11/12/13 在 CLI 下明示 "not invokable from the CLI"
- Gate 2/4/6 在 `--all` 模式下扫描**全树**（含 `.sprint-history/`、`docs/sprints/` 归档），
  与项目自身口径差异巨大（重复代码 6.58% vs 0.07%）

**结论**：判断门禁是否生效，必须用真实 hook 路径（`XP_GATE_ONLY_GATE=<n>`）+ 故意缺陷，
而不是看 `check --all` 的汇总。

> 另注：`XP_GATE_ONLY_GATE` 在保护分支 `master` 上被拒绝，
> 所以全部门禁探测都在特性分支 `quality/gates-zero-warnings` 上进行——这是正确的用法。

## 二、逐个门禁探测结果

| 门禁 | 探测手段 | 实测结果 | 是否生效 |
|------|----------|----------|----------|
| **Gate 0** 版本一致性 | 在 master 上改 `src/` | ❌ BLOCKED，要求 VERSION/CHANGELOG | ✅ 生效 |
| **Gate 1** 代码质量 | 植入 `any` + `console.log` | ❌ BLOCKED - Biome check failed（noConsole error） | ✅ 生效 |
| **Gate 1** 类型检查 | 植入重复声明 | ❌ BLOCKED - TS2451 type error | ✅ 生效 |
| **Gate 2** 重复代码 | — | PASS（jscpd 1 clone / 0.07%） | ✅ 生效 |
| **Gate 3** 圈复杂度 | 植入嵌套 8 层 if | ⚠️ WARN `CCN=10`，**PASS** | ⚠️ 见下 |
| **Gate 4** Clean Code | — | SKIP（无匹配源文件变更） | ⚠️ 需触发 |
| **Gate 5** 测试+覆盖率 | — | SKIP（见下） | ⚠️ 需触发 |
| **Gate 6** 架构 | 干净树直接跑 | ❌ **BLOCKED - 113 new layer violations** | 🔴 **阻断一切提交** |
| **Gate 8** 密钥扫描 | 植入 40 字符 AWS secret | ❌ BLOCKED - Secrets detected | ✅ 生效 |
| **Gate 9** 构建完整性 | — | PASS | ✅ 生效 |
| **Gate 10** SAST | — | SKIP（无代码变更） | ⚠️ 需触发 |
| **Gate 12** 文件卫生 | — | PASS（无待检查文件） | ✅ 生效 |

## 三、发现的两个真实门禁问题

### 🔴 问题 1：Gate 6 在干净树上报 113 个 layer violation，会阻断每一次提交

```
❌ BLOCKED - 113 new layer violation(s) (of 113 total):
   - src/api/admin/analytics.ts  [api -> utils]  imports src/utils/logger
   - src/api/admin/shared.ts     [api -> repositories]  imports src/repositories/template.repository
   - src/api/admin/shared.ts     [api -> services]      imports src/services/analysis.service
```

**根因**：`architecture.yaml` 声明的规则严于实际设计

```yaml
api:
  depends: [services, integrations]   # 但代码还导入了 utils 和 repositories
```

- `src/api/**` 中实际有 12 处 `utils` 导入（logger、prisma-client、metrics、app-version、template-content）
- 另有 6 处 `repositories` 导入
- 且**不存在** `.layer-baseline.json`，所以 113 条全部算 "new"

**这是"门禁在空转的反面"**：它不是没生效，而是生效得过头——任何人都无法提交。
之前没被发现，是因为 Gate 8 的 detect-secrets 先一步拦住了（见问题 2），
链条在 Gate 6 之前就断了。

**修复方向**（择一，需与项目架构意图一致）：
1. 把 `architecture.yaml` 的 `api.depends` 补上 `utils`（logger/工具函数是合理的横切依赖），
   `repositories` 则应该消除——`src/api/admin/shared.ts` 直连 repository 违反分层本意。
2. 生成 `.layer-baseline.json` 接受现状（会阻止改进）。
3. 优先 1：修 `api` 层的 repository 直连（6 处），utils 则正式写入规则。

### 🟡 问题 2：gate 工具版本漂移导致 Gate 8 误报

```
本机 detect-secrets 1.5.55  vs  仓库钉版 1.5.52
```

- 版本号写入 `.secrets.baseline` 首行，hook 一跑就改写该文件
- 改写后文件处于 unstaged 状态 → Gate 8 报 "baseline file is unstaged" 并 BLOCKED
- 这是**环境侧**问题，但暴露了仓库钉版与实际不一致
- PyPI 对当前 Python 只提供到 1.5.0，无法降级 → 应**更新 pin 到 1.5.55**

### ⚠️ 问题 3：Gate 3 的阈值语义与 `gate-rules` 声明不一致

- `xp-gate gate-rules` 声明 `ccn.block: 10`
- 实测 CCN=10 只产生 `WARN ... over warn threshold`，最终 **PASS**
- 即：界值是"大于 10 才 block"，而文档读起来像"到达 10 就 block"
- 影响有限（项目当前 src/ 无函数 > 10），但应在报告中注明口径

### ⚠️ 问题 4：`gitleaks git --staged` 的日志误导

`gitleaks 8.30.1` 打印 `INF 0 commits scanned.` 却仍然正确扫描了 index 并检出密钥。
**日志与实际行为不符**，容易让人误判"没扫"。实测：植入密钥时 `leaks found: 1` 且 Gate 8 正确 BLOCKED。
→ 记录为已知上游瑕疵，不影响门禁有效性。

## 四、下一步

1. 修 `architecture.yaml` / 消除 api→repositories 直连，让 Gate 6 回到"只拦新增"
2. 更新 `tools/gate-tools.json` 的 detect-secrets pin 到 1.5.55
3. 再按 CSP → #234 → Dependabot → plans.ts 拆分 → #236 推进

## 附：一个仍然存在但**无法在 CI 中复现**的失败模式（2026-12-14 发现）

> 跟踪 issue：**dialog-survey#245**。下文保留发现的完整经过，因为「怎么发现的」和「要修什么」一样重要。

缺 CJK 字体是静默的数据损失：PDF 导出成功，中文全部空白（#217）。`scripts/verify-font-asset.mjs` 会检查字节并在 LFS 指针时硬失败，Dockerfile 的两个阶段都调用它。

**但没有任何 CI job 能复现这个失败。** 实测经过：

1. 本机没有 git-lfs，`assets/fonts/NotoSansCJKsc-Regular.otf` **就是 133 字节的 LFS 指针**
2. 在这台机器上跑全量测试：**2526 passed / 4 skipped / 0 failed**

即：**整个测试套件在字体是 LFS 指针时仍然全绿。** 原因有两层：

| 层 | 为什么没发现 |
|---|---|
| 单元/集成测试 | `export.service.test.ts` 的 PDF 用例需要 Chromium，本机没有 → 跳过；其余测试不读字体字节 |
| `e2e-tests` job | `npx playwright install --with-deps chromium` 的 `--with-deps` **会安装系统 CJK 字体**，于是 Chromium 回退到系统字体，即使仓库里的 `.otf` 是指针也能渲染出中文 |

而唯一真正检查字节的 `verify-font-asset.mjs` 只在 `docker build` 里跑，`docker build` 不在 PR 的 12 个 job 里。

### 建议的最小修法

给 PR workflow 加一个 job，直接调用现有脚本，**并反向验证它会失败**：

```yaml
  font-asset-check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { lfs: true }
      - uses: actions/setup-node@v4
        with: { node-version-file: '.nvmrc' }
      - run: node scripts/verify-font-asset.mjs
      - name: Verify it FAILS on a pointer
        run: |
          node -e "require('fs').writeFileSync('assets/fonts/NotoSansCJKsc-Regular.otf','version https://git-lfs.github.com/spec/v1\noid sha256:'+'0'.repeat(64)+'\nsize 1\n')"
          ! node scripts/verify-font-asset.mjs
```

第二条是关键：**只测「通过」的检查，不知道自己在字体缺失时是否真的拦得住。**
