# ADR-0002：CSP 保留 `unsafe-eval`，以 per-request nonce 收窄 XSS 面

- 状态：Accepted（含显式技术债，见"迁移路径"）
- 日期：2026-12-11
- 触发：code-walkthrough AR-02（Delphi 三席一致 REQUEST_CHANGES）

## 背景

issue #125 报告 CSP 的 `script-src` 同时含 `'unsafe-inline'` 与 `'unsafe-eval'`，
"完全抵消 CSP 的 XSS 防护能力"。该 issue 于 `95803a8` 修复（移除 `unsafe-eval`），
随后被 `4a3f239`（一个 CSV 导入特性提交）**静默回退**，五个月无人发现——因为没有任何
测试断言 CSP 的值：`tests/helpers/test-server.ts` 复制了同一个字符串，复制品永远
不可能与生产代码分歧。

## 决策

**不移除 `unsafe-eval`**，改为添加 per-request `'nonce-…'`。

### 为什么不能只删 `unsafe-eval`

`public/js/alpine.min.js` 是**标准版** Alpine，其求值器实测为：

```js
let r = Object.getPrototypeOf(async function () {}).constructor;  // AsyncFunction
new r(['__self','scope'], `with (scope) { __self.result = ${n} }; …`);
```

`AsyncFunction` 构造器 + `with` 在没有 `unsafe-eval` 的 CSP 下会被浏览器拒绝。
仅删除它不会加固本应用，而是**让每一个 `x-data` 表达式失效**——`x-data="toggleNode(true)"`
这类内联表达式遍布管理端。这正是当时回退的技术原因，不是疏忽。

### 为什么 nonce 是有效收窄

CSP Level 3：一旦 `script-src` 中出现 nonce，浏览器**忽略 `'unsafe-inline'`** 对
`<script>` 元素的作用。注入的 `<script>` 或事件处理器不再执行，而应用自己带
`nonce` 的内联块照常工作。`unsafe-eval` 与这一点正交（它管的是 `eval`/`Function`，
不是内联 `<script>` 元素）。

因此残余面从"任何注入脚本都能执行"收窄为"只有应用自己的 Alpine 表达式可能 eval"。
这是真实的防护提升，且不改变任何模板行为。

## 残余技术债（显式记录）

**`unsafe-eval` 仍然存在，CSP 对 `eval` 类注入不设防。** 这不是"已解决"，
而是"已知、受限、有迁移路径"。

### 迁移路径（消除 `unsafe-eval` 的唯一正路）

1. 换用 Alpine 的 **CSP 构建**（`alpinejs` 的 `csp` 发行版，不依赖 `AsyncFunction` 与 `with`）。
2. 把所有 `x-data="<表达式>"` 改写为 `Alpine.data('name', () => ({...}))` 注册的组件，
   模板中只出现 `x-data="name"`。
3. 把所有内联 `x-on`/`x-bind` 里的表达式收敛为已注册的方法调用。
4. 完成后从 `buildContentSecurityPolicy()` 中删除 `'unsafe-eval'`，并**反转**
   `tests/csp-header.test.ts` 中断言其存在的那个用例——该用例是故意写成"失败要响亮"
   而不是被悄悄删掉的。

### 验收信号

`tests/csp-header.test.ts` 中的这条断言：

```ts
it('documents WHY unsafe-eval remains: the shipped Alpine build needs it', () => {
  expect(buildContentSecurityPolicy('n')).toContain("'unsafe-eval'");
});
```

当技术债还清时它应当翻转为 `not.toContain`。在那之前，**任何人想删 `unsafe-eval`
都会先让这条测试变红**，并被迫读到本 ADR。

## 已生效的防护（本 ADR 同时落地的部分）

| 防护 | 位置 |
|------|------|
| per-request nonce（16 字节 base64url） | `src/server.ts#createCspNonce` |
| nonce 经 `reply.locals` 合并进每次 render | `@fastify/view` 的 `Object.assign` |
| 6 个模板内联 `<script>` 全部带 `nonce="{{ cspNonce }}"` | `src/views/**` |
| 绕过 view 的裸 `reply.send` HTML 也必须带 nonce | `src/api/admin/templates.ts` + 不变量测试 |
| `object-src 'none'` / `base-uri 'self'` / `frame-ancestors 'self'` | `buildContentSecurityPolicy` |
| CSP 值有回归测试（断言生产 builder，非副本） | `tests/csp-header.test.ts` |

## 验证手段的边界（code-walkthrough AR-02 / TC-03）

nonce 的正确性由**两层**测试覆盖，缺一不可：

| 层 | 测试 | 证明什么 | 不能证明什么 |
|---|------|---------|-------------|
| 静态 | 扫描 `src/api/**` 的 `<script>` 是否带 `nonce=` | 源码里没有漏加 nonce 的标签 | 实际响应里 header 与 body 是否用**同一个值** |
| **运行时** | `csp-header.test.ts` 用 `app.inject()` 断言 header 里的 nonce 与响应 body 里的 nonce **相等** | 端到端一致，浏览器不会拦掉页面自己的脚本 | 动态构造的 DOM（客户端 `innerHTML`） |

**静态扫描是必要条件，不是安全保证。** 它可以被这些方式绕过：运行时字符串拼接
（`'<scr'+'ipt>'`）、模板引擎的属性剥离、以及任何不经 `reply.send` 的客户端注入路径。
上面的运行时测试把"header 与 body 同值"这一条钉死（已用变异验证：把 body 的 nonce
改成别的值会让它变红），但**客户端侧的动态注入不在本 ADR 的防护范围内** ——
那需要 Trusted Types 或完整的 Alpine CSP 迁移，见迁移路径。

## 后果

- 优点：注入脚本被拦；CSP 值从此有测试锁定，回退会立即变红。
- 代价：需要为每个内联脚本维护 nonce 标签；新增裸 HTML 输出时必须带 nonce（有测试兜底）。
- 未解决：`eval` 类注入仍可执行 —— 见上方迁移路径。
