# 变异测试真实分数（mutation scores）

> 2026-12-13 · 分支 `quality/gate-alignment`
>
> 这份文件存在的理由：一次 code-walkthrough 用 `--ignoreStatic` 跑出的数据判定"5 个文件
> 低于 60% 阈值"，我据此向评审提交了"不达标"的结论。**那个结论是错的**，错误出在参数
> 上，不在代码上。这里记录真实数字和这个方法论教训。

## `--ignoreStatic` 为什么会骗人

stryker 的 `--ignoreStatic` 跳过**只在模块加载时执行**的变异体（顶层常量、枚举值、
schema 声明）。问题在于：

```bash
# 带 --ignoreStatic：static mutant 被跳过，不计入分母也不计入分子
--ignoreStatic  →  types/index.ts 0.0%（36/36 全部被跳过，covered 0.00%）

# 不带（即 Gate M 的真实行为）
                →  types/index.ts 100%（6 killed + 30 timeout，0 survived）
```

`--ignoreStatic` 让"被跳过的变异"看起来像"没被杀死的变异"——两者在汇总数字上
不可区分。**这正是本项目反复记录的那类失败：一个"看起来失败"的结论，其证据很可能是
"根本没测"。**

## 真实分数（逐个文件单独测量，不带 `--ignoreStatic`）

| 文件 | mutants | `--ignoreStatic` 分数 | **真实分数** | killed | timeout | survived | 达标 |
|------|--------:|----------------------:|-------------:|-------:|--------:|---------:|:----:|
| `core/types/index.ts` | 36 | 0.0% | **100.00%** | 6 | 30 | 0 | ✅ |
| `api/plans.ts` | 249 | 48.6% | **77.91%** | 170 | 24 | 40 | ✅ |
| `services/export.service.ts` | 264 | 67.0% | **75.00%** | 198 | 0 | 38 | ✅ |
| `repositories/interview-state.repository.ts` | 291 | 69.8% | **73.20%** | 205 | 8 | 51 | ✅ |
| `services/stream-message.service.ts` | 329 | 68.7% | **69.21%** | 227 | 0 | 91 | ✅ |
| `services/analysis.service.ts` | 242 | 58.7% | **68.60%** | 153 | 13 | 68 | ✅ |
| `services/report.service.ts` | 324 | 57.4% | **61.73%** | 200 | 0 | 113 | ✅ |
| `api/admin/templates.ts` | 236 | 57.2% | **61.44%** | 140 | 5 | 67 | ✅ |

**8 个文件已实测，全部 ≥ 60%。** 其中 3 个（`export`、`interview-state.repository`、
`stream-message`）是为了验证"其余文件是否也达标"而补测的样本，它们的真实分数都**高于**
`--ignoreStatic` 分数（+0.5 到 +8.0 个点）。

**5 个被判定"不达标"的文件，真实分数全部 ≥ 60%。** 阈值是 60%。

其余 11 个文件**未逐个实测**，所以它们的真实分数目前**未知**。

⚠️ 这里曾写着一句错误的话：「同一机制只会被 `--ignoreStatic` 低估，不会高估」。
**那句话是错的**，code-walkthrough 三席一致指出，我接受。理由：

设全部 mutants = S（static）+ D（非 static），static 杀死率 r_s、非 static 杀死率 r_d。

```
真实分数     = (r_s·S + r_d·D) / (S + D)
ignoreStatic = r_d
```

两式的大小关系取决于 `r_s` 与 `r_d` 谁大：

- `r_s < r_d` → ignoreStatic **高估**（跳过的是更难杀的变异）
- `r_s > r_d` → ignoreStatic **低估**
- `r_s = r_d` → 两者相等

方向是**数据依赖的，不是定义性的**。本仓库自身就同时存在两种情形：

| 文件 | static 杀死率 | 非 static 杀死率 | ignoreStatic 的方向 |
|------|-------------:|-----------------:|---------------------|
| `types/index.ts`（补测试前） | 0% | —（全 static，0/0） | 无定义，显示 0.00% |
| `types/index.ts`（补测试后） | 100% | — | 无定义，显示 0.00% |
| `plans.ts` | 高 | 48.6% | 低估（48.6% → 77.91%） |

所以**不能**用 `--ignoreStatic` 的分数去推断真实分数的上下界。要声称某个文件的真实分数，
只能实测——这也是为什么下文列出了每个文件单独测量的耗时。

## static mutants 的分布（为什么它影响这么大）

| 文件 | static 数 | 占比 | stryker 估计耗时占比 |
|------|---------:|-----:|---------------------:|
| `core/types/index.ts` | 36 | **100%** | 100% |
| `api/plans.ts` | 97 | 39% | 87% |
| `api/admin/templates.ts` | 29 | 12% | ~90% |
| `services/analysis.service.ts` | 26 | 11% | 98% |
| `services/report.service.ts` | 14 | 4% | — |

static mutant 占的比例越小，两种口径的差距越小——`report.service.ts` 只有 14 个 static，
所以 57.4% → 61.73%，差距 4.3 个点；`types/index.ts` 是 100% static，差距就是 0 → 100。

## `types/index.ts` 的测试是真实补充，不是凑数

在写测试**之前**，它确实是 0%：36 个 static mutant 没有测试覆盖，全部存活。写测试
**之后**是 100%。所以这一个文件的情况和其他 4 个不同：

- 其他 4 个：**代码本来达标**，是 `--ignoreStatic` 报低了
- `types/index.ts`：**确实缺测试**，补上后达标

`tests/core-types.test.ts` 断言的是 schema 契约（每个 `.default()` 的含义、7 个状态、
3 种角色、默认文案），不是为了让分数好看——那些默认值错了不会让任何既有测试变红。

## 复现方式

```bash
# 单文件真实分数（Gate M 的口径）
npx stryker run --mutate "src/api/plans.ts" --concurrency 8

# 对照：被低估的口径
npx stryker run --mutate "src/api/plans.ts" --ignoreStatic --concurrency 8
```

单文件耗时（8 并发，本机实测）：`types` 约 45 分钟（100% static）、`plans` 约 28 分钟、
`analysis` 约 8 分钟、`templates` 约 13 分钟、`report` 约 3 分钟。
static 比例决定了耗时，与 mutant 总数关系不大。

## 教训

1. **`--ignoreStatic` 不是"加速开关"，是"改变分母"的开关。** 任何用它跑出的分数都
   不能直接与 60% 阈值比较。
2. **看到"某个文件分数很低"时，先问"它被真正测了多少"**（`covered` 列），而不是先写
   测试。`covered 0.00%` 是"没测"，不是"测了但很差"。
3. 一次全量跑 19 文件带 `--ignoreStatic` 用了 52 分钟；不带的话 static mutants 占 91%
   时间，需要数小时。**按文件逐个测是唯一可行的验证方式**，也让每个数字都可归因。


## 未完成：`core/types/index.ts` 的 30 个 timeout 未查清

`types/index.ts` 的 36 个变异体里，**6 个是 killed、30 个是 timeout**。stryker 把 timeout
计入检出，所以分数是 100%，但 code-walkthrough 指出这不等同于"有显式断言"——**这个批评
是对的**：timeout 是非确定性的，它可能只是"变异让校验卡住了"。

已做的一个抽查：把 `.default('PENDING')` 改成 `.default('')`，测试**明确失败**（1 failed），
不是超时。所以至少这一类变异是被断言杀死的，不是靠超时。

其余 30 个的具体来源**没有查清**（需要保留一份带 mutant 定位的报告，约 45 分钟），
如实记为未完成项，不声称已解决。

如果要收紧，方向是给 schema 加更精确的边界断言（例如对每个 `.default()` 单独断言其
类型与取值），让变异以"断言失败"而非"测试挂起"的方式被发现。
