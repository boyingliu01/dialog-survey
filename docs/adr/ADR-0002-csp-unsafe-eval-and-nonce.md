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

## nonce 方案的三项硬约束（走查 FC-01 / FC-03 / FC-04）

加 nonce 不只是加一个指令。它同时要求三件事，缺任何一件都会**静默破坏功能**：

### 1. 熵源必须是 CSPRNG（FC-01）

`createCspNonce()` 用 `crypto.randomBytes(16)`（Node 的 CSPRNG），**不是 `Math.random`**。
理由：可预测的 nonce 等于没有 nonce——攻击者猜中它就能给自己的注入脚本打上同一标签。

「5 次采样互不相同」**不能**证明不可预测性（`Math.random` 也能通过）。保证来自原语本身，
因此这句话写在函数注释里，防止后续重构悄悄降级。

### 2. 内联事件处理器会一并失效（FC-03）

CSP Level 3 下 `script-src` 出现 nonce 时，`'unsafe-inline'` 对 **`<script>` 元素**和
**内联事件处理器属性**（`onclick` / `onchange` …）**都**失效。这类属性无法携带 nonce。

本仓库原有 **5 处 `onclick`**：

| 文件 | 原写法 | 现写法 |
|------|--------|--------|
| `views/reports/detail.njk` | `onclick="reanalyzeInterview(id)"` | `data-action="reanalyze" data-interview-id` |
| `views/reports/index.njk` | `onclick="applyFilters()"` | `data-action="apply-filters"` |
| `views/admin/content/report-detail.njk` | `onclick="reanalyzeInterview(id)"` | 同上 |
| `views/admin/content/plan-detail.njk` | `onclick="htmx.ajax('POST', .../remind, ...)"` | `data-action="remind"` + 委托 |
| `views/admin/content/plan-detail.njk` | `onclick="if(confirm(...)) htmx.ajax('DELETE', ...)"` | `data-action="remove-member"` + 委托 |

全部改为 `data-*` 属性 + 事件委托，绑定在**已带 nonce 的 `<script>` 块**里
（`plan-detail.njk` 原本没有 script 块，新增了一个带 nonce 的）。
`tests/csp-header.test.ts` 现在会扫描 `src/views/**/*.njk`，任何 `on<event>=` 属性都会让它失败
——**最初的实现只检查 `<script>` 标签，所以 5 个按钮静默失效而测试全绿**。

### 3. HTML 不能被缓存（FC-04）

nonce 是**每请求**的。如果页面被浏览器/代理/CDN 缓存，重放的旧 HTML 带着昨天的 nonce，
而响应头宣告的是今天的——浏览器会拦掉页面上的每一个脚本，**整页失效且无任何日志**。

因此 `addSecurityHeadersHook` 对 `content-type: text/html` 的响应加：

```
Cache-Control: no-store
```

用 `no-store` 而非 `no-cache`：后者仍允许存储，一旦跳过再验证就会重放。
作用范围仅 HTML——`/js`、`/css` 静态资源不带 nonce，保留正常缓存。

有一条测试断言该头存在，并用变异验证过（移除 `no-store` → 测试变红）。

## 后果

- 优点：注入脚本被拦；CSP 值从此有测试锁定，回退会立即变红。
- 代价：需要为每个内联脚本维护 nonce 标签；新增裸 HTML 输出时必须带 nonce（有测试兜底）。
- 未解决：`eval` 类注入仍可执行 —— 见上方迁移路径。

## 决定修订（2026-12-14）：nonce 已回退

**本文档描述的 per-request nonce 已被移除。** 保留此节是为了记录"为什么一个看起来正确的方案不成立"。

### 发生了什么

nonce 在 CSP Level 3 下会让 `'unsafe-inline'` 对 script 元素失效，所以每个内联 `<script>` 都必须携带它。实现完成后，真实 Playwright 对 `/admin` 的实测结果：

```
nonces: ["", ""]                              ← nonce 属性存在，但值是空字符串
typeof window.reanalyzeInterview === 'undefined'  ← 内联脚本被 CSP 阻止
```

管理端的「重新分析」按钮点了没反应。而**响应头仍然宣告着一个 nonce**——这正是"只断言 header 与 body 的 nonce 相等"会持续通过的原因：两者都在，只是一个在头里、一个渲染成空。

### 根因

`{{ cspNonce }}` 在**所有**模板中求值为空。传输点是 `reply.locals`：`@fastify/view` 装饰它，并**从它自己的 `onRequest` hook 把它重置为 `{}`**（`node_modules/@fastify/view/index.js:169`）。从我们 `preHandler` 写入的值没有到达渲染上下文——`onRequest` 与 `preHandler` 的顺序、以及插件作用域的 `decorateReply` 语义共同导致了这一点。

### 为什么选择回退而不是继续修

一个静默禁用自身 JavaScript 的响应头，比没有这个头更糟：它把"安全加固"变成了一次功能回归，而且失败是无声的（按钮无反应、无报错）。修复路径是存在的——逐调用点显式传参 `reply.view(name, { ...data, cspNonce })`，或在 view 重置 `locals` 之后再合并——但两条都未验证，因此不在本次发布中声称。

### 现在生效的策略

`script-src` 保留 `'unsafe-inline'` 与 `'unsafe-eval'`，头部新增的三项独立加固保留：

| 指令 | 作用 |
|---|---|
| `object-src 'none'` | 阻止插件内容（Flash/Java 等遗留面） |
| `base-uri 'self'` | 阻止注入的 `<base>` 改写所有相对 URL |
| `frame-ancestors 'self'` | 阻止被第三方框架嵌入 |

这三项与 nonce 无关，且 `default-src` 在遗留解析器里并不覆盖它们。

### 重新引入 nonce 的验收条件

1. `tests/csp-header.test.ts` 中的 `'nonce-'` **禁止**断言必须同时被删除
2. 新增一条 **浏览器级** 断言：`typeof window.reanalyzeInterview !== 'undefined'`（仅靠 `app.inject()` 无法发现这个问题——它不执行 JavaScript）
3. 全量 `vitest run` 中 E2E 不得被跳过（`browser-available.ts` 的探针必须真的能判断浏览器是否存在）

## 决定修订（2026-12-18）：nonce 重新引入（#243）

三条验收条件已满足：
1. `tests/csp-header.test.ts` 的 `'nonce-'` 禁止断言已改为正向断言（`'nonce-TESTNONCE'` 在 `script-src` 中），并新增 header/body nonce 相等与空 nonce 不产出 `nonce-undefined` 的测试。
2. 新增 **浏览器级** e2e `tests/e2e/csp-nonce.e2e.test.ts`（Playwright）：断言语义上每条 `<script>` 的 `nonce` 与响应头同值、非空，且 `typeof window.reanalyzeInterview === 'function'`（CSP 真的执行了带 nonce 的内联脚本）；并断言两次请求的 nonce 不同。本机无 Chromium 时该测试会按 `browser-available` 探针跳过，hosted CI 安装浏览器后必须真实执行（验收条件 3）。
3. `tests/helpers/browser-available.ts` 已按可执行文件路径判断浏览器存在（2026-12-14 修复），E2E 不再被无条件跳过。

### 传输修复（根因）

`reply.locals.cspNonce` 写入的 hook 现在注册在 `@fastify/view` **之后**（`registerViewPlugins` 先于 `registerSecurityPlugins`），因此它在本请求内看不到 view 的 `reply.locals = {}` 重置；`reply.view` 合并 `locals` 时 `{{ cspNonce }}` 有值。`addSecurityHeadersHook(fastify, nonceFactory)` 接受注入的 nonce 工厂（生产 `crypto.randomBytes(16)`，测试固定值），header 侧的 `buildContentSecurityPolicy(reply.locals.cspNonce ?? '')` 与模板使用同一个值。`tests/helpers/test-server.ts` 复制 CSP 字符串的反模式也已移除，改为调用生产 `addSecurityHeadersHook`。

### 仍保留的边界

`'unsafe-eval'` 仍在（见"迁移路径"）；nonce 只收窄内联 `<script>` 与内联事件处理器，客户端的动态 `innerHTML` 注入不在范围内（需 Trusted Types 或 Alpine CSP 构建）。
