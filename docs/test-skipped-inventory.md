# 测试跳过清单（skipped inventory）

> ## ⚠️ 本文件的归因曾错误（2026-12-14 修正）
>
> 初版把 81 个跳过归因为"本地没有 Chromium"。**那是错的。**
>
> 真实原因是**探针本身的缺陷**：`hasPlaywrightBrowser()` 用
> `npx playwright install --dry-run` 探测，判据是输出里有没有 `Install location:`。
> 实测这一行对每个浏览器**都打印，无论是否已安装**，所以探针**无条件返回 false**。
>
> 后果有两面：
> - 本地：81 个测试被跳过，而缓存里躺着一个能用的 Chromium
>   （`chromium.executablePath()` 存在，`chromium.launch()` 成功）
> - CI：`e2e-tests` job 刚装完浏览器，探针却说没装 → 抛错 → job 失败
>
> 修复后（改为 `existsSync(chromium.executablePath())`）实测，**在两个不同的测试集上**：
>
> | 测试集 | 修复前 | 修复后 |
> |---|---:|---:|
> | 本 PR 分支（`pr1-csp-nonce`） | 2438 passed / 85 skipped | **2490 passed / 4 skipped** |
> | 合并全部 5 个 PR 后 | — | **2540 passed / 4 skipped** |
>
> 两个数字都真实，差别来自测试集本身：PR2–PR5 各自带新测试。引用时请说明是哪一个，
> 否则会读成"同一份代码有 50 个测试的出入"。
>
> 下面的机制描述（CI 抛错、互斥配对）仍然正确，只有"为什么跳过"这一项归因作废。
> 这类错误值得留着：一个"看起来在工作"的探针，比没有探针更难发现。


> 2026-12-11 · 对应 `npx vitest run` 的 2534 个用例中 85 个 skipped
>
> 为什么要这份文件：code-walkthrough 提出「85 skipped 未说明，若其中有投递/nonce 逻辑，
> 覆盖率结论就不可信」。这是个合理要求——**"跳过"必须能解释，否则它和"没测"无法区分**。
> 下面是逐类的实测构成与理由。

## 总量

```
numTotalTests    2534
numPassedTests   2449
numFailedTests      0
numPendingTests    85   ← 本文档说明的对象
numTodoTests        0
```

## 构成（实测，按文件）

| 文件 | skipped | 类别 | 理由 |
|------|--------:|------|------|
| `tests/e2e/member-management.e2e.test.ts` | 14 | 浏览器 | 探针 bug（见下） |
| `tests/e2e/plan-lifecycle.e2e.test.ts` | 13 | 浏览器 | 同上 |
| `tests/e2e/report-viewing.e2e.test.ts` | 11 | 浏览器 | 同上 |
| `tests/e2e/admin-core.e2e.test.ts` | 10 | 浏览器 | 同上 |
| `tests/e2e/admin-auth.e2e.test.ts` | 8 | 浏览器 | 同上 |
| `tests/export.service.test.ts` | 7 | 浏览器 | PDF 渲染需 Chromium（Excel/HTML 用例仍执行） |
| `tests/e2e/admin-template-crud.e2e.test.ts` | 6 | 浏览器 | 同上 |
| `tests/export-font-location.test.ts` | 5 | 浏览器 | 字体定位经 PDF 路径验证 |
| `tests/e2e/admin-ui-coverage.e2e.test.ts` | 5 | 浏览器 | 同上 |
| `tests/e2e/admin-tree-refresh.e2e.test.ts` | 2 | 浏览器 | 同上 |
| `tests/gate-tools-pin.test.ts` | 2 | 条件配对 | 工具链未装时跳过"真实匹配"用例 |
| `tests/release-hook-key.test.ts` | 1 | 条件配对 | 与另一分支互斥 |
| `tests/release.integration.test.ts` | 1 | 条件配对 | 与另一分支互斥 |
| **合计** | **85** | | |

## 类别 1：浏览器依赖（81 个）

### 行为

`tests/helpers/browser-available.ts` 用 `npx playwright install --dry-run` 探测（工具自己的答案，
而不是检查缓存目录——半解压的缓存会让路径检查通过）。

- **探针说没有浏览器** → `describe.skipIf(!hasPlaywrightBrowser())` 跳过
- **CI 无 Chromium** → **抛错**，不跳过：
  ```
  Refusing to skip in CI: a browser suite that did not run must not report green.
  ```

即：跳过**只在本机**发生，且 CI 环境下同样的缺失会硬失败。

### 为什么这样设计

最初这些套件在无浏览器时 `throw`，导致本地 9 个红测试。而 Gate 5 在"改动的文件没有直接对应测试"
时会回退到**全量套件**，于是任何不相关的提交都被这 9 个红测试挡住——一个开发者无法在本地修复
（要下载 177 MB）的红门禁，只会教人学会绕过它。

反方向的错误同样被堵住：CI 下绝不静默跳过（见上）。

### 覆盖缺口有多大

受影响的是 **E2E 端到端路径**与 **PDF 渲染**，不是单元逻辑：

| 未在本地执行 | 已被什么覆盖 |
|-------------|-------------|
| PDF 的 HTML 生成 | `tests/export-html.test.ts`（**不需要浏览器**，5 个用例，含转义与 nonce）、`tests/export.service.test.ts` 的 Excel 用例 |
| CSP nonce 的端到端一致性 | `tests/csp-header.test.ts` 的运行时断言（`app.inject()`，不需要浏览器） |
| 管理端页面渲染 | 各 `*.test.ts` 通过 `app.inject()` 断言 HTML 片段；只有"真实浏览器里点一遍"才需要 Chromium |

也就是说：**跳过的是"真实浏览器交互"，不是"业务逻辑"**。核实方法：

```bash
# 有浏览器时这些会真的跑
npx playwright install chromium
npx vitest run tests/e2e/
```

### CI 上的实际状态

`.github/workflows/pr.yml` 的 `e2e-tests` 与 `unit-tests` 作业都执行
`npx playwright install --with-deps chromium`，因此 **CI 上这 81 个会执行**。
本机的 85 skipped 不代表 CI 的覆盖率。

## 类别 2：条件配对（4 个）

这 4 个是**互斥成对**的，不是漏测：

```ts
// tests/gate-tools-pin.test.ts
it.skipIf(!toolchainInstalled())('reports the real toolchain as matching', ...)

// tests/release-hook-key.test.ts
describe.skipIf(!available)('bare after:bump hook key - behaviour', ...)
describe.skipIf(available)('bare after:bump hook key - environment', ...)   // ← 互补

// tests/release.integration.test.ts
describe.skipIf(!capability.ok)('release chain integration (REQ-153-4)', ...)
describe.skipIf(capability.ok)('release chain integration - environment', ...)  // ← 互补
```

对每组而言，**恰好一半在跑**：能力具备时跑行为用例，不具备时跑"环境不可用"用例并断言该事实。
所以这 4 个 skip 不产生覆盖缺口。

## 如何自行核对

```bash
# 1. 总数与失败数
npx vitest run --reporter=dot

# 2. 逐文件 skipped 分布（本文档的来源）
npx vitest run --reporter=json --outputFile=/tmp/vt.json
python3 -c "
import json; from collections import Counter
d=json.load(open('/tmp/vt.json')); c=Counter()
for r in d['testResults']:
    for t in r['assertionResults']:
        if t.get('status') in ('pending','skipped'): c[r['name'].split('/')[-1]] += 1
print(sum(c.values())); [print(f'{n:4d} {f}') for f,n in c.most_common()]
"

# 3. 装上浏览器后确认它们真的能跑
npx playwright install chromium && npx vitest run tests/e2e/
```

## 结论

- 85 skipped 中 **81 个**是本地缺浏览器的端到端/PDF 用例，**CI 上会执行**，且 CI 缺失时硬失败
- **4 个**是互斥配对，每个时刻恰好一半在跑
- **没有任何 skipped 用例覆盖 `Message.delivered` 的投递判定**：`tests/startup-resend-delivery.test.ts`
  （6 例）与 `tests/message-delivery.integration.test.ts`（8 例）都无条件执行
- **没有任何 skipped 用例覆盖 CSP nonce**：`tests/csp-header.test.ts`（10 例）无条件执行

因此"覆盖率 95.17%"的分母不受这 85 个 skip 影响：它们不改变已执行用例的覆盖范围，只是
把端到端路径推迟到有浏览器的环境。
