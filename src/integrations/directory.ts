/**
 * Provider-agnostic directory contract.
 *
 * Everything outside `src/integrations/dingtalk/directory-provider.ts` consumes
 * these normalized shapes, so the plan/interview domain never learns DingTalk's
 * response fields or error codes.
 */

export interface DirectoryCandidate {
  userId: string;
  name: string;
  phoneMasked?: string;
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

  constructor(code: DirectoryErrorCode, message: string) {
    super(message);
    this.name = 'DirectoryError';
    this.code = code;
  }
}

export interface DirectoryCallOptions {
  signal?: AbortSignal;
}

export interface DirectoryProvider {
  searchUsers(query: string, opts?: DirectoryCallOptions): Promise<DirectoryCandidate[]>;
  getUser(userId: string, opts?: DirectoryCallOptions): Promise<DirectoryCandidate | null>;
  lookupByPhone(phone: string, opts?: DirectoryCallOptions): Promise<DirectoryCandidate | null>;
  listDepartments(parentId: number, opts?: DirectoryCallOptions): Promise<DirectoryDepartment[]>;
  listDepartmentUsers(
    deptId: number,
    opts?: DirectoryCallOptions
  ): Promise<DirectoryListResult<DirectoryCandidate>>;
  listGroups(opts?: DirectoryCallOptions): Promise<DirectoryListResult<DirectoryGroup>>;
  listGroupMembers(
    groupId: string,
    opts?: DirectoryCallOptions
  ): Promise<DirectoryListResult<DirectoryCandidate>>;
}

const ERROR_RULES: ReadonlyArray<{
  pattern: RegExp;
  code: DirectoryErrorCode;
  message: string;
}> = [
  {
    pattern: /errcode:?\s*40035|缺少参数.*appkey|corpid or appkey/i,
    code: 'not_configured',
    message: '钉钉应用凭据未配置或无效',
  },
  {
    pattern: /60011|requiredScopes|permission|权限|errcode:?\s*88\b/i,
    code: 'permission_denied',
    message: '钉钉应用缺少通讯录或群权限',
  },
  {
    pattern: /60121|60111|user not found|no such user/i,
    code: 'not_found',
    message: '钉钉通讯录中不存在该用户',
  },
  {
    pattern: /too_many_results|超过.*上限/i,
    code: 'too_many_results',
    message: '结果超过上限，请缩小范围',
  },
];

/** Map any upstream failure onto the stable directory error vocabulary. */
export function classifyDirectoryError(err: unknown): DirectoryError {
  if (err instanceof DirectoryError) return err;
  const message = err instanceof Error ? err.message : String(err);
  const rule = ERROR_RULES.find((candidate) => candidate.pattern.test(message));
  return rule
    ? new DirectoryError(rule.code, rule.message)
    : new DirectoryError('upstream_error', '钉钉服务暂时不可用');
}
