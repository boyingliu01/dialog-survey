# 钉钉受访者导入设计（API + 管理界面）

日期：2026-12-23
Sprint：sprint-20261223-58

## 1. 需求摘要

为 dialog-survey 的访谈问卷导入受访者提供两种使用方式：

1. **API / Agent**：调用方（Agent）通过参数给出要添加的人，支持姓名、userId、手机号、部门、钉钉群等条件；程序解析为候选人，预览后提交导入计划成员。
2. **管理界面**：在计划详情“成员”页提供“从钉钉选择”，可按组织架构、钉钉群、姓名搜索选择受访者，多选后解析预览并导入。

约束：第二种场景不能把计划/访谈/问卷领域与钉钉紧耦合；钉钉访问必须收敛在集成适配层，权限/凭据缺失时可降级，已有 CSV/JSON 与单成员添加保持可用。

## 2. 候选方案与 trade-offs

### 方案 A：前端直连钉钉开放平台
- 优点：实现看起来最直接。
- 缺点：需要向浏览器暴露凭证或换取 token 的接口；CORS/权限/审计不可控；视图直接绑定钉钉响应；拒绝。

### 方案 B：集成层 `DirectoryProvider` + 业务解析服务 + 后台代理接口（推荐）
- 优点：领域模型保持 provider 无关；Agent API 与 UI 复用同一解析/校验/提交管线；钉钉接口变更或权限缺失只影响适配器；可注入 fake provider 测试。
- 缺点：多一层抽象；部门/群接口依赖钉钉开放平台实际开通的权限。

### 方案 C：只补 API，不做界面
- 优点：范围最小。
- 缺点：无法满足管理界面按组织/群/姓名选人的需求，拒绝。

**推荐方案：B。**

## 3. 详细设计

### 3.1 目录契约（集成层）

`src/integrations/directory.ts` 定义：

```ts
export interface DirectoryCandidate {
  userId: string;
  name: string;
  phoneMasked?: string; // maskPhone：digits<7 -> '****'，否则前3 + '****' + 后4
  departmentIds?: number[];
  source?: 'search' | 'department' | 'group' | 'user' | 'phone';
}

export interface DirectoryDepartment {
  id: number;
  name: string;
  parentId: number | null;
}

export interface DirectoryGroup {
  id: string;
  name?: string;
}

export interface DirectoryListResult<T> {
  items: T[];
  truncated: boolean;
}

export type DirectoryErrorCode =
  | 'not_configured'
  | 'permission_denied'
  | 'not_found'
  | 'too_many_results'
  | 'upstream_error';

export class DirectoryError extends Error {
  readonly code: DirectoryErrorCode;
}

export interface DirectoryCallOptions {
  signal?: AbortSignal; // 由服务层 30s 总预算传入
}

export interface DirectoryProvider {
  searchUsers(query: string, opts?: DirectoryCallOptions): Promise<DirectoryCandidate[]>; // 最多 50 条
  getUser(userId: string, opts?: DirectoryCallOptions): Promise<DirectoryCandidate | null>;
  lookupByPhone(phone: string, opts?: DirectoryCallOptions): Promise<DirectoryCandidate | null>;
  listDepartments(parentId: number, opts?: DirectoryCallOptions): Promise<DirectoryDepartment[]>;
  listDepartmentUsers(deptId: number, opts?: DirectoryCallOptions): Promise<DirectoryListResult<DirectoryCandidate>>;
  listGroups(opts?: DirectoryCallOptions): Promise<DirectoryListResult<DirectoryGroup>>;
  listGroupMembers(groupId: string, opts?: DirectoryCallOptions): Promise<DirectoryListResult<DirectoryCandidate>>;
}
```

`src/integrations/dingtalk/directory-provider.ts` 实现 `DingTalkDirectoryProvider`，只在这里调用钉钉接口并做字段归一化/错误分类：

- 姓名搜索：`POST /topapi/v2/user/search`（请求体含 `query`，最多 50 条；兼容 `result` 为数组或 `{list}`）。
- 用户详情：`POST /topapi/v2/user/get`。
- 手机号查 userId：`POST /topapi/v2/user/getbymobile`，再取详情补姓名。
- 部门列表：`POST /topapi/v2/department/listsub`（`dept_id`）。
- 部门成员：`POST /topapi/v2/user/list`（`dept_id` + 游标分页，每页 100，最多 2000 人；超过上限返回 `truncated: true`）。
- 群列表：`POST /topapi/chat/list`，每页 100，最多 200 个群，超过返回 `truncated: true`；平台不开放时抛 `DirectoryError`，UI 仍可手输群 ID。
- 群成员：`POST /topapi/chat/member/list`（`chatid` + 游标分页，每页 100，最多 2000 人；超过上限返回 `truncated: true`）。
- 分页契约：每页 100；游标由 provider 内部维护；任何一页失败立即抛出该页原始错误经 `classifyDirectoryError` 映射后的 `DirectoryError`（保留 `not_configured`/`permission_denied`/`not_found`/`upstream_error` 原错误码），不返回部分列表。
- 每次钉钉 HTTP 请求超时取 `min(10 秒, 传入 signal 剩余时间)`；`opts.signal` 触发时中止 fetch 并抛 `DirectoryError('upstream_error', '钉钉请求超时或已取消')`；不自动重试，避免消耗配额。
- 错误映射：40035/缺凭据/缺 appKey → `not_configured`；60011/errcode 88/permission/权限/requiredScopes → `permission_denied`；60121/60111/user not found/no such user → `not_found`；超过结果上限 → `too_many_results`；其余（网络、5xx、未知 errcode、中止）→ `upstream_error`。具体接口路径以管理员实际开通的权限为准，全部封装在适配器内。

### 3.2 业务解析服务

`src/services/respondent-directory.service.ts` 的 `RespondentDirectoryService`：

- `resolve(input)` 接受 `{ names?: string[], userIds?: string[], phones?: string[], departmentIds?: number[], groupIds?: string[] }`。
- **输入校验（400）**：所有数组项必须为非空字符串（trim 后）；`names` 每项长度 1–100；`userIds` 每项 1–128；`groupIds` 每项 1–128；`phones` 每项匹配 `/^[\d\s+\-()]+$/` 且 `normalizePhone` 后为 11 位数字；`departmentIds` 为正整数。输入条件总数 = 五个数组长度之和（去重前），>2000 或 =0 → 400。未知字段严格校验 400。
- **选择器语义**：多个选择器之间是**并集**，按固定顺序处理：`userIds → phones → names → departmentIds → groupIds`；每个选择器独立解析、独立产生结果行，部分选择器失败不影响其他选择器（partial success）。
- **userIds**：`provider.getUser(userId, { signal })`；返回 candidate → ok；返回 null 或 `DirectoryError('not_found')` → `not_found`；其他 `DirectoryError` → 对应行状态。
- **phones**：`provider.lookupByPhone(normalizedPhone, { signal })`；返回 candidate → ok；null 或 `not_found` → `not_found`；其他 `DirectoryError` → 对应行状态。手机号只用于查询，不写入结果行或计划。
- **names**：`provider.searchUsers(trimmedName, { signal })`；先过滤 `name === trimmedName` 的精确同名；精确同名唯一 → ok；否则若搜索结果唯一 → ok；多个 → `ambiguous`（`candidates` 最多 5 个，含 userId/name/phoneMasked/departmentIds）；0 个 → `not_found`。
- **departmentIds**：`provider.listDepartmentUsers(deptId, { signal })`；每个成员生成一行 ok；返回 `truncated:true` 时追加 `truncated` 行并置响应顶层 `truncated:true`。
- **groupIds**：`provider.listGroupMembers(groupId, { signal })`；同上（追加 `truncated` 行）。
- **Provider 错误到行状态映射**（所有选择器一致）：`not_found` → `not_found`；`permission_denied` → `permission_denied`；`not_configured` → `not_configured`；`too_many_results` → `too_many_results`；`upstream_error` → `upstream_error`。行状态集合：`'ok' | 'ambiguous' | 'not_found' | 'not_configured' | 'permission_denied' | 'too_many_results' | 'upstream_error'`。只有 `ok` 可提交。
- **去重**：每解析出一个 userId 后立即检查已见集合；已存在则丢弃该行并 `deduped++`；首次出现保留。顺序即固定选择器顺序 + 每个选择器内的输入顺序/钉钉返回顺序。
- **rowIndex / input 语义**：`rowIndex` 为最终响应 `results` 数组中的 1-based 连续序号（去重后）；`input` 为 userId/phone/name 的原始 trim 值，department 行为 `String(deptId)`，group 行为 groupId。
- **结果行上限**：`results` 行数 ≤ 2000；加入下一行会超过 2000 时立即停止解析，返回 400 `{ error: '解析结果超过 2000 行，请缩小范围' }`。
- **总超时与取消**：单次 resolve 总预算 30 秒（`RESOLVE_DEADLINE_MS = 30000`），创建 `AbortController` 并在 30 秒时 `abort()`；每次 provider 调用传入 `signal`。每处理下一个输入前检查 `Date.now() > deadline`：已超时时不再调用 provider，把当前及剩余未解析输入各生成一行 `status: 'upstream_error'`、`message: '解析超时（30 秒），未解析'`（department/group 选择器整体未开始则每个 id 一行），并设置 `timedOut: true` 后结束；已在途请求被 abort 后按 `upstream_error` 行状态返回。响应 200。
- **响应**：`{ total, ok, ambiguous, failed, deduped, truncated, timedOut, limited, previewToken?, results }`；`failed = total - ok`；`truncated` 为任一列表选择器返回 truncated；`timedOut` 为是否触发总预算；`limited` 为是否触发 200 次调用上限；`previewToken` 仅在存在 ok 行时返回（见 3.3）。
- **结果行结构**：`{ rowIndex, source: 'userId'|'phone'|'name'|'department'|'group', input, status, userId?, inputName?, dingtalkName?, message, candidates? }`。`ok` 行含 `userId`、`dingtalkName`、`inputName`（若有）、`message`，不含 `phone` 字段。
- **解析阶段不写数据库**。

### 3.3 快照与提交信任边界

- **快照语义**：resolve 把部门/群成员展开为具体 `userId` 行；提交时只把用户已审阅的 `ok` 行写入计划 `inviteeData`。计划不保存部门 ID、群 ID 或动态成员来源。
- **预览绑定（无状态签名 token，专用密钥 fail-closed）**：`PREVIEW_TOKEN_SECRET` 为必需环境变量（至少 32 字符）；未配置时 resolve 返回 503 `{ error:'未配置 PREVIEW_TOKEN_SECRET，无法生成预览令牌', code:'preview_token_not_configured' }`，不降级复用 ADMIN_API_KEY/SESSION_SALT 或常量。resolve 在存在 ok 行时生成 `previewToken`：payload = base64url(JSON `{v:1, kid:'v1', purpose:'respondent-import', planId, iat: 当前时间, exp: 当前时间+10分钟, jti: uuid, incomplete: boolean, previewHash: sha256(canonical({input, results})), blocking:[{rowIndex,status,message}], rows:[{userId, name}]}`) + `.` + base64url(HMAC-SHA256(payload, PREVIEW_TOKEN_SECRET))；commit 验证严格：payload 必须恰好两段、`v===1`、JSON 结构严格（拒绝未知字段）、先检查 HMAC 与期望值字节长度相等再 `crypto.timingSafeEqual` 常量时间比较（长度不等直接 400，不抛 500）、`exp > Date.now()`、`iat <= Date.now()`、`purpose==='respondent-import'`、`payload.planId === URL planId`。系统无租户/按人所有权模型，所有 admin 均可操作所有计划，因此不绑定 actor（commit 已由 guard 重新认证为 admin）；`kid` 预留给密钥轮换（v1 对应 PREVIEW_TOKEN_SECRET，轮换时可接受新旧两把 key 验证）。commit 不读取客户端传入的 results/rows/name，只读取 token 内已签名快照，因此预览与提交之间不存在 TOCTOU；`previewHash` 覆盖 resolve 的输入与完整 results，作为审计/完整性绑定。`blocking.length>0` 或 `incomplete===true` 时 commit 直接 409 且不导入任何行（整个提交被拒绝，不存在部分导入）。token rows 最多 2000 行、总大小有界（最坏约 700KB，低于 1MB body limit）。token 不是独立 bearer 凭证：commit 路由每次先经过 `browserPlanMutationGuard` 重新认证管理员（无租户/org 模型，管理员角色即可操作所有计划）。`incomplete = results.some(r => r.status !== 'ok')`（任何 ambiguous/not_found/错误/截断/超时/权限/未配置行都会使 incomplete=true，必须解决或移除这些输入后重新解析；token 仅含 ok 行且签名覆盖精确的 userId+name 列表，commit 只使用 token 中的快照，不受 provider 后续变化影响）。`rows` 仅包含 status=ok 的 `{userId, name}`（name 取 dingtalkName 或 inputName 或 ''），最多 2000 行（最坏约 700KB base64，低于 Fastify 1MB JSON body 限制）。resolve 响应返回 `previewToken`。CSV/JSON 导入继续使用既有 `import-commit`，不受影响。
- **目录提交接口**：`POST /api/plans/:id/respondents/commit`，请求 `{ previewToken: string, userIds: string[] }`（`userIds` 必填且非空，按 userId 去重保持首次顺序）。校验：token 格式/签名有效、未过期、payload.planId === URL planId、payload.incomplete === false（否则 409 `{ error:'预览不完整（截断/超时/超限/存在未解决行），请缩小范围重新解析', code:'PREVIEW_INCOMPLETE', blocking:[...] }`，`blocking` 列出 resolve 时非 ok 行的 `{rowIndex,status,message}` 供用户处理）、`userIds` 每个都存在于 token.rows，否则 400；token 过期 → 400 `预览已过期，请重新解析`。提交的 `{userId, name}` 全部取自 token.rows（不信任客户端 name），不调用 provider、不重新解析。token 10 分钟内可重复提交（幂等，不设一次性 nonce）；commit 只写数据库、不发送钉钉消息；按 planId 进程内串行 + `importMembers` 单事务 + 已存在成员跳过 + DB 唯一约束；重复提交返回 `imported:0, skipped:N`（由原子 `ON CONFLICT DO NOTHING` + 唯一约束表达，无需额外状态表）。
- **数据库唯一约束（本次迭代落地）**：`Interview` 增加 `@@unique([planId, userId])`（planId 可空，PostgreSQL 唯一索引允许多个 NULL，不影响独立访谈）并新增迁移 `20261223000000_interview_plan_user_unique`；`importMembers` 改为原子冲突忽略插入：事务内用客户端生成 UUID 的 `createMany({ data: [...], skipDuplicates: true })`（底层 `INSERT ... ON CONFLICT ("planId","userId") DO NOTHING`），随后按本次候选 userId 查询实际存在的访谈记录得到 `interviewIds` 与 `imported`/`skipped` 计数；`inviteeData` 与审计只追加实际创建的行。任何其他唯一冲突仍会抛出。迁移内置守卫：迁移开头用 `DO $$ ... IF EXISTS (SELECT ... GROUP BY planId,userId HAVING COUNT(*)>1) THEN RAISE EXCEPTION ...` 检测重复，存在重复时以明确错误中止而非隐式失败；上线前也可先执行 `SELECT "planId", "userId", COUNT(*) FROM "Interview" WHERE "planId" IS NOT NULL GROUP BY 1,2 HAVING COUNT(*)>1;` 预检并人工清理。测试库在 PGlite 上验证迁移可应用并加并发导入测试。不引入服务端快照存储。
- **信任模型说明**：系统为单管理员角色、无租户；token 绑定 planId/过期时间/服务端解析出的 userId+name，防止客户端替换 userId 或伪造姓名；管理员仍可通过既有 addMember 直接添加任意 userId（既有能力，不在本接口范围）。
- **提交语义**：commit 调用 `planService.importMembers(planId, rows)`：
  - 计划不存在 → 404；计划状态非 PENDING/READY → 400；跨计划未完成访谈冲突 → 409；其他写库错误 → 500。
  - `importMembers` 在单个数据库事务中创建全部新成员；全有或全无（事务失败不留下部分成员）。`userIds` 已按首次顺序去重；同一 planId 的 commit 在进程内串行执行，避免并发重复插入（既有 `import-commit` 也通过同一 service 方法，若需跨实例强一致需后续加 DB 唯一约束，本设计记录为已知限制）。
  - 返回 `{ imported, skipped, interviewIds }`：`imported` = 本次新创建成员数；`skipped` = 已在计划中而跳过的行数；`interviewIds` = 新创建访谈记录 id（顺序与去重后提交行顺序一致）。
  - 若成员在 resolve 与 commit 之间退出组织/群，commit 仍按提交的 userId 导入；若 userId 已被删除，后续发送失败由现有发送路径记录。
- **计划 `inviteeData` 由 `importMembers` 写入 `{ userId, name }` 两个字段**，不写 `phone`、部门 ID、群 ID 或钉钉原始结构；测试断言键集合恰为 `['userId','name']`。

### 3.4 API 接口

目录代理接口（`adminAuth`：浏览器 session 或 `x-admin-key`；通用 `x-api-key` 不用于这些只读目录接口）：

- `GET /api/dingtalk/departments?parentId=1` → `{ departments }`
- `GET /api/dingtalk/departments/:id/users` → `{ users, truncated }`
- `GET /api/dingtalk/users/search?q=张三` → `{ users }`
- `GET /api/dingtalk/groups` → `{ groups, truncated }`
- `GET /api/dingtalk/groups/:id/members` → `{ users, truncated }`

目录接口错误 HTTP 映射：`not_configured` → 503；`permission_denied` → 403；`not_found` → 404；`too_many_results` → 422；`upstream_error` → 502；响应体 `{ error: string, code: DirectoryErrorCode }`。日志记录失败原因与操作类型，不打印 token 或完整手机号。

解析接口（`browserPlanMutationGuard`；加入 `administrativePlanPostPattern`）：

- `POST /api/plans/:id/respondents/resolve`
  - 请求：`{ names?, userIds?, phones?, departmentIds?, groupIds? }`
  - 响应：`{ total, ok, ambiguous, failed, deduped, truncated, timedOut, limited, previewToken?, results }`
  - 计划不存在 → 404；计划状态不允许导入（非 PENDING/READY）→ 400；空条件/格式错误/超限 → 400。
  - 解析阶段 provider 错误不返回 5xx，而是写入对应行状态（partial success）；响应始终 200。
- 提交：`POST /api/plans/:id/respondents/commit`（`previewToken` + `userIds`，见 3.3）；CSV/JSON 继续用 `POST /api/plans/:id/import-commit`。两个 POST 都在 `administrativePlanPostPattern` 中并挂 `browserPlanMutationGuard`（session POST 必须 CSRF；x-admin-key/admin x-api-key 绕过）。

### 3.5 鉴权矩阵（具体 header 与状态码）

| 入口 | 凭证 | 成功 | 失败 |
|---|---|---|---|
| 目录 GET `/api/dingtalk/*` | 浏览器 session cookie（`adminAuth`） | 200 | 无凭证：GET 302 跳登录；无效/过期 session：401；无效 `x-admin-key`：401；仅 `x-api-key`：401 |
| 目录 GET `/api/dingtalk/*` | `x-admin-key` = `ADMIN_API_KEY` | 200 | 不匹配：401；服务端未配置 `ADMIN_API_KEY`：500 |
| 计划 resolve/commit POST | 浏览器 session + `x-csrf-token` | 200 | 无凭证 401；缺/错 CSRF 403；无效 session 401 |
| 计划 resolve/commit POST | `x-admin-key` | 200 | 不匹配 401 |
| 计划 resolve/commit POST | `x-api-key`（数据库 API key） | admin role 200 | 非 admin role 401 `Admin API key required`；无效/吊销 key 401 `Invalid API key` |

- Header 优先级：`verifyApiKey` 先检查 `x-admin-key`，再检查 `x-api-key`；两者都无时，管理 mutation 路由进入 `browserPlanMutationGuard`（session + CSRF 或 `x-admin-key`）。
- 所有 GET 目录接口不做 CSRF 校验；只有 session 认证的 POST mutation 需要 CSRF；`x-admin-key` 和 admin `x-api-key` 绕过 CSRF。
- 当前系统只有 admin 角色，没有按计划归属的租户模型；所有管理员均可操作所有计划。

### 3.6 管理界面

在 `plan-detail.njk` 成员页新增“从钉钉选择”按钮和弹窗：

- 三个 tab：
  1. 组织架构：加载根部门（parentId=1），展开子部门，点击部门加载成员，可勾选成员；显示截断提示。
  2. 钉钉群：加载群列表（失败时显示提示并允许输入群 ID 后点击“加载成员”），点击群加载成员，可勾选；显示截断提示。
  3. 姓名搜索：输入姓名调用搜索，勾选个人。
- 已选列表显示数量；点击“解析并预览”调用 resolve（以选中 userId 为主），展示每个候选的解析结果：ok 可勾选提交；ambiguous 显示最多 5 个候选（姓名 + 脱敏手机号）并提供“用姓名搜索定位”按钮（切到姓名搜索 tab 并填入该输入名）；失败显示原因并提供“重试解析”按钮（重新调用 resolve，不自动重试）；`truncated` 显示“结果已截断，请缩小部门/群范围或分批导入”。
- 确认后以 resolve 返回的 `previewToken` + 用户勾选的 ok 行 userIds 调用 `POST /api/plans/:id/respondents/commit`，成功后刷新计划详情；提交中禁用按钮防重复提交。
- 权限/凭据错误时显示错误信息（含“缺少通讯录/群权限，请联系管理员”），不阻塞原有 CSV 导入和单成员添加入口。
- 前端只请求本系统 `/api/...`，不接触钉钉 token。

### 3.7 耦合与安全边界

- 只有 `src/integrations/dingtalk/directory-provider.ts` 知道钉钉接口/字段/错误码；服务层依赖 `DirectoryProvider` 接口；通过 Fastify 路由依赖注入 fake provider 测试。
- 计划 `inviteeData` 只写 `{ userId, name }`；本路径不写手机号、部门 ID、群 ID、钉钉原始 JSON。
- 目录响应手机号仅 `phoneMasked`；日志不打印完整手机号或 token。
- 选择即快照：组织/群后续变化不影响已导入成员；resolve 不落库，commit 不重新解析；previewToken 无状态 HMAC 绑定 planId/10 分钟过期/服务端解析出的 userId+name。
- 管理接口全部要求管理员认证；不把钉钉 token 返回给浏览器。
- 凭据/权限缺失时按结构化错误降级，不把钉钉故障伪装成空列表或成功。

## 4. 成功标准 / 验收标准

- AC-001：姓名唯一精确匹配（或唯一搜索结果）时，`resolve` 返回 `status: 'ok'` 的 userId/姓名；提交 import-commit 后成员写入计划。
- AC-002：姓名匹配多人时返回 `ambiguous` 及最多 5 个候选，不自动选人、不可提交。
- AC-003：姓名/手机号/userId 不存在时返回明确 `not_found` 行状态，不静默成功。
- AC-004：支持按部门/群解析出成员并按 userId 去重（首次保留、`deduped` 计数）；列表截断有 `truncated: true`；输入/结果超 2000 返回 400；固定处理顺序 `userIds → phones → names → departmentIds → groupIds`。
- AC-005：计划不存在 404、非 PENDING/READY 400、空条件/格式错误 400；鉴权矩阵逐项验证（session+CSRF、x-admin-key、admin x-api-key、非 admin key、仅 x-api-key 访问目录 GET）；commit 校验 previewToken 严格结构/常量时间签名/过期/planId/incomplete（409 含 blocking 行），拒绝不在 token rows 的 userId，userIds 去重，name 取自 token，且不调用 provider；重复提交幂等（skipped）；Interview(planId,userId) 唯一约束阻止并发重复成员。
- AC-006：钉钉缺凭据/缺权限/网络错误被映射为行状态或目录 HTTP 503/403/404/422/502，不导致 500 崩溃；总解析 30 秒预算触发 abort 并设置 `timedOut: true`，未解析输入有明确超时行；200 次调用上限触发 `limited: true` 且丢弃在途部分页；列表截断产生 `truncated` 行并置 `truncated: true`；`PREVIEW_TOKEN_SECRET` 缺失时 resolve 返回 503；日志不含 token/完整手机号。
- AC-007：管理界面计划详情出现“从钉钉选择”，包含组织架构、钉钉群（含手输群 ID 降级）、姓名搜索三个入口；覆盖 ambiguous 定位、失败重试、截断提示；提交用 previewToken + 选中 ok 行 userIds 到 respondents/commit；目录错误时页面仍可使用 CSV/单成员入口。
- AC-008：DirectoryProvider 契约可注入 fake provider 测试；计划数据中 `inviteeData` 成员键集合仅为 `userId`/`name`，不写入部门/群/钉钉原始结构/手机号；commit 不调用 provider。
- AC-009：新增单元/集成测试覆盖客户端请求、provider 映射、resolve API、鉴权/错误映射、去重/超时、UI 接线；type-check、lint、现有测试全绿。

## 5. 设计决策

- DD-001：新增 `DirectoryProvider` 接口与 `DingTalkDirectoryProvider` 适配器，领域与视图不直接依赖钉钉客户端。
- DD-002：解析与提交分离；解析只读，提交复用现有 `importMembers` 与 `import-commit`，服务端白名单为准；提交不重新解析。
- DD-003：姓名重名不自动选择，返回 ambiguous 候选；多选择器并集、固定顺序、按 userId 去重、部分成功。
- DD-004：组织/群选择只做快照，不存动态来源；快照在 resolve 展开，通过无状态 HMAC `previewToken` 绑定 planId/过期/服务端 userId+name，commit 只接受 token 内 userId。
- DD-005：目录错误结构化降级，错误码到 HTTP 状态固定映射；UI 与 API 均可识别。
