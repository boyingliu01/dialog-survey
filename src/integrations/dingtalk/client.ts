const API_BASE = 'https://oapi.dingtalk.com';

/**
 * Resolve the DingTalk app credentials from the environment.
 *
 * The installer writes `DINGTALK_CLIENT_ID` / `DINGTALK_CLIENT_SECRET`, while
 * older deployments and the docs use `DINGTALK_APP_KEY` / `DINGTALK_APP_SECRET`.
 * Both spellings must work wherever credentials are read: when only one of the
 * two call sites knew about the alias, `DingTalkClient` signed every request
 * with an empty key and `gettoken` failed with errcode 40035 while
 * `DingTalkTokenManager` — which did fall back — succeeded in the same process.
 */
export function dingTalkCredentialsFromEnv(env: NodeJS.ProcessEnv = process.env): {
  appKey: string;
  appSecret: string;
} {
  return {
    appKey: env['DINGTALK_APP_KEY'] || env['DINGTALK_CLIENT_ID'] || '',
    appSecret: env['DINGTALK_APP_SECRET'] || env['DINGTALK_CLIENT_SECRET'] || '',
  };
}

export interface DingTalkClientOptions {
  appKey: string;
  appSecret: string;
}

/** Factory seam for `DingTalkClient.fromEnv`, kept outside the class body. */
export type DingTalkClientFactory = (options: DingTalkClientOptions) => DingTalkClient;

/** Construct a DingTalk client from resolved credentials (module-level factory). */
export function createDingTalkClient(options: DingTalkClientOptions): DingTalkClient {
  return new DingTalkClient(options);
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  body?: Record<string, unknown>;
  query?: Record<string, string>;
  signal?: AbortSignal;
}

interface AccessTokenResponse {
  errcode: number;
  errmsg: string;
  access_token: string;
  expires_in: number;
}

interface GetUserByMobileResponse {
  errcode: number;
  errmsg: string;
  result?: {
    userid?: string;
    exclusive_account_userid_list?: string[];
  };
}

export type DingTalkUserLookupResult =
  | { found: true; userId: string; name: string }
  | { found: false };

export interface DingTalkUserInfo {
  userid: string;
  name: string | undefined;
  mobile: string | undefined;
  stateCode: string | undefined;
  active: boolean | undefined;
  deptIdList: number[] | undefined;
}

export interface DingTalkDepartmentRecord {
  deptId: number;
  name: string;
  parentId: number | null;
}

export interface DingTalkChatRecord {
  chatId: string;
  name: string | undefined;
}

export interface DingTalkUserListPage {
  users: DingTalkUserInfo[];
  hasMore: boolean;
  nextCursor: number | undefined;
}

export interface DingTalkChatListPage {
  chats: DingTalkChatRecord[];
  hasMore: boolean;
  nextCursor: number | undefined;
}

interface TopApiResponse {
  errcode: number;
  errmsg: string;
  result?: unknown;
}

interface DingTalkUserRaw {
  userid?: string;
  userId?: string;
  name?: string;
  mobile?: string;
  state_code?: string;
  active?: boolean;
  dept_id_list?: number[];
}

interface DingTalkDepartmentRaw {
  dept_id?: number;
  name?: string;
  parent_id?: number;
}

interface DingTalkChatRaw {
  chatid?: string;
  chat_id?: string;
  id?: string;
  name?: string;
  title?: string;
}

/** Normalize the many user shapes DingTalk returns into one record. */
function toUserInfo(raw: DingTalkUserRaw): DingTalkUserInfo | null {
  const userid = raw.userid ?? raw.userId;
  if (!userid) return null;
  return {
    userid,
    name: raw.name,
    mobile: raw.mobile,
    stateCode: raw.state_code,
    active: raw.active,
    deptIdList: raw.dept_id_list,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function searchSingle(result: unknown): DingTalkUserRaw | null {
  if (!isRecord(result)) return null;
  const single = result as { userid?: string; list?: unknown };
  return single.list === undefined && single.userid ? (result as DingTalkUserRaw) : null;
}

function parseSearchUsers(result: unknown): DingTalkUserInfo[] {
  const single = searchSingle(result);
  if (single) {
    const user = toUserInfo(single);
    return user ? [user] : [];
  }
  return resultList<DingTalkUserRaw>(result)
    .map(toUserInfo)
    .filter((u): u is DingTalkUserInfo => u !== null);
}

function listFromResult(result: unknown, keys: string[]): DingTalkUserRaw[] {
  if (Array.isArray(result)) return result as DingTalkUserRaw[];
  if (!result || typeof result !== 'object') return [];
  const record = result as Record<string, unknown>;
  const value = keys.map((key) => record[key]).find((item) => Array.isArray(item));
  return Array.isArray(value) ? (value as DingTalkUserRaw[]) : [];
}

function parseChatList(result: unknown): DingTalkChatRecord[] {
  const raw = listFromResult(result, ['chat_list', 'list']) as DingTalkChatRaw[];
  return raw
    .map((c) => ({ chatId: c.chatid ?? c.chat_id ?? c.id ?? '', name: c.name ?? c.title }))
    .filter((c) => c.chatId !== '');
}

function parseMemberList(result: unknown): DingTalkUserInfo[] {
  return listFromResult(result, ['member_list', 'list'])
    .map(toUserInfo)
    .filter((u): u is DingTalkUserInfo => u !== null);
}

/** Read a list out of `result`, tolerating array and `{list}` shapes. */
function resultList<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  if (result && typeof result === 'object' && Array.isArray((result as { list?: unknown }).list)) {
    return (result as { list: T[] }).list;
  }
  return [];
}

function combineSignal(signal: AbortSignal | undefined, timeout: AbortSignal): AbortSignal {
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function signalOption(signal: AbortSignal | undefined): { signal?: AbortSignal } {
  return signal ? { signal } : {};
}

function pageMeta(result: unknown): { hasMore: boolean; nextCursor: number | undefined } {
  if (!result || typeof result !== 'object') return { hasMore: false, nextCursor: undefined };
  const record = result as { has_more?: unknown; next_cursor?: unknown };
  const nextCursor = typeof record.next_cursor === 'number' ? record.next_cursor : undefined;
  return { hasMore: record.has_more === true, nextCursor };
}

interface GetUserByUserIdResponse {
  errcode: number;
  errmsg: string;
  result?: {
    userid?: string;
    name?: string;
    mobile?: string;
    state_code?: string;
    active?: boolean;
    dept_id_list?: number[];
  };
}

export class DingTalkClient {
  private appKey: string;
  private appSecret: string;
  private cachedToken: string | null = null;
  private tokenExpiresAt = 0;

  constructor(options: DingTalkClientOptions) {
    this.appKey = options.appKey;
    this.appSecret = options.appSecret;
  }

  async request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const url = this.buildUrl(path, options.query);
    const init: Record<string, unknown> = {
      method: options.method || 'GET',
      headers: {
        'Content-Type': 'application/json',
      },
    };
    if (options.body) {
      init['body'] = JSON.stringify(options.body);
    }
    init['signal'] = combineSignal(options.signal, AbortSignal.timeout(10_000));
    const response = await fetch(url, init as RequestInit);

    if (!response.ok) {
      throw new Error(`DingTalk API error: ${response.status}`);
    }

    const data = (await response.json()) as T;
    return data;
  }

  private buildUrl(path: string, query?: Record<string, string>): string {
    const url = new URL(`${API_BASE}${path}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        url.searchParams.append(key, value);
      }
    }
    return url.toString();
  }

  private async getAccessToken(): Promise<string> {
    const now = Date.now();
    if (this.cachedToken && now < this.tokenExpiresAt) {
      return this.cachedToken;
    }

    const response = await this.request<AccessTokenResponse>('/gettoken', {
      query: {
        appkey: this.appKey,
        appsecret: this.appSecret,
      },
    });

    if (response.errcode !== 0) {
      throw new Error(
        `DingTalk gettoken failed: ${response.errmsg} (errcode: ${response.errcode})`
      );
    }

    this.cachedToken = response.access_token;
    this.tokenExpiresAt = now + response.expires_in * 1000 - 60000;
    return this.cachedToken;
  }

  private async postTopApi<T extends TopApiResponse>(
    path: string,
    body: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<T> {
    const accessToken = await this.getAccessToken();
    return this.request<T>(path, {
      method: 'POST',
      body,
      query: { access_token: accessToken },
      ...(signal ? { signal } : {}),
    });
  }

  async getUserIdByMobile(
    mobile: string,
    options: { signal?: AbortSignal } = {}
  ): Promise<DingTalkUserLookupResult> {
    const response = await this.postTopApi<GetUserByMobileResponse>(
      '/topapi/v2/user/getbymobile',
      { mobile, support_exclusive_account_search: true },
      options.signal
    );
    if (response.errcode === 60121) return { found: false };
    if (response.errcode !== 0) {
      throw new Error(
        `DingTalk getbymobile failed: ${response.errmsg} (errcode: ${response.errcode})`
      );
    }
    const userId = response.result?.userid;
    if (!userId) return { found: false };

    // `/topapi/v2/user/getbymobile` returns only the userid. The name is needed
    // by the phone+name verification this lookup exists to serve, so resolve it
    // with a second call rather than returning an empty name that makes every
    // caller's comparison silently pass (issue #199).
    const userInfo = await this.getUserByUserId(userId, options);
    return { found: true, userId, name: userInfo.name ?? '' };
  }

  async getUserByUserId(
    userId: string,
    options: { signal?: AbortSignal } = {}
  ): Promise<DingTalkUserInfo> {
    const accessToken = await this.getAccessToken();
    const response = await this.request<GetUserByUserIdResponse>('/topapi/v2/user/get', {
      method: 'POST',
      body: {
        userid: userId,
        language: 'zh_CN',
      },
      query: {
        access_token: accessToken,
      },
      ...signalOption(options.signal),
    });

    if (response.errcode !== 0) {
      throw new Error(
        `DingTalk user/get failed: ${response.errmsg} (errcode: ${response.errcode})`
      );
    }

    if (!response.result?.userid) {
      throw new Error('DingTalk user/get returned no userid');
    }

    return {
      userid: response.result.userid,
      name: response.result.name,
      mobile: response.result.mobile,
      stateCode: response.result.state_code,
      active: response.result.active,
      deptIdList: response.result.dept_id_list,
    };
  }

  /** Search users by name/mobile (DingTalk returns at most `size` entries). */
  async searchUsers(
    query: string,
    options: { signal?: AbortSignal; size?: number } = {}
  ): Promise<DingTalkUserInfo[]> {
    const response = await this.postTopApi<TopApiResponse>(
      '/topapi/v2/user/search',
      { query, offset: 0, size: options.size ?? 50 },
      options.signal
    );
    if (response.errcode !== 0) {
      throw new Error(
        `DingTalk user/search failed: ${response.errmsg} (errcode: ${response.errcode})`
      );
    }
    return parseSearchUsers(response.result);
  }

  /** Immediate child departments of `deptId`. */
  async listSubDepartments(
    deptId: number,
    options: { signal?: AbortSignal } = {}
  ): Promise<DingTalkDepartmentRecord[]> {
    const response = await this.postTopApi<TopApiResponse>(
      '/topapi/v2/department/listsub',
      { dept_id: deptId },
      options.signal
    );
    if (response.errcode !== 0) {
      throw new Error(
        `DingTalk department/listsub failed: ${response.errmsg} (errcode: ${response.errcode})`
      );
    }
    const raw = resultList<DingTalkDepartmentRaw>(response.result);
    if (raw.length > 500) throw new Error('too_many_results: 子部门超过 500 个');
    return raw
      .filter((d) => typeof d.dept_id === 'number')
      .map((d) => ({
        deptId: d.dept_id as number,
        name: d.name ?? '',
        parentId: typeof d.parent_id === 'number' ? d.parent_id : null,
      }));
  }

  /** One page of department members. */
  async listDepartmentUsers(
    deptId: number,
    cursor = 0,
    size = 100,
    options: { signal?: AbortSignal } = {}
  ): Promise<DingTalkUserListPage> {
    const response = await this.postTopApi<TopApiResponse>(
      '/topapi/v2/user/list',
      { dept_id: deptId, cursor, size },
      options.signal
    );
    if (response.errcode !== 0) {
      throw new Error(
        `DingTalk user/list failed: ${response.errmsg} (errcode: ${response.errcode})`
      );
    }
    const raw = resultList<DingTalkUserRaw>(response.result);
    const meta = pageMeta(response.result);
    return {
      users: raw.map(toUserInfo).filter((u): u is DingTalkUserInfo => u !== null),
      hasMore: meta.hasMore,
      nextCursor: meta.nextCursor,
    };
  }

  /** One page of groups visible to the app. */
  async listChats(
    cursor = 0,
    size = 100,
    options: { signal?: AbortSignal } = {}
  ): Promise<DingTalkChatListPage> {
    const response = await this.postTopApi<TopApiResponse>(
      '/topapi/chat/list',
      { cursor, size },
      options.signal
    );
    if (response.errcode !== 0) {
      throw new Error(
        `DingTalk chat/list failed: ${response.errmsg} (errcode: ${response.errcode})`
      );
    }
    const meta = pageMeta(response.result);
    return {
      chats: parseChatList(response.result),
      hasMore: meta.hasMore,
      nextCursor: meta.nextCursor,
    };
  }

  /** One page of group members. */
  async listChatMembers(
    chatId: string,
    cursor = 0,
    size = 100,
    options: { signal?: AbortSignal } = {}
  ): Promise<DingTalkUserListPage> {
    const response = await this.postTopApi<TopApiResponse>(
      '/topapi/chat/member/list',
      { chatid: chatId, cursor, size },
      options.signal
    );
    if (response.errcode !== 0) {
      throw new Error(
        `DingTalk chat/member/list failed: ${response.errmsg} (errcode: ${response.errcode})`
      );
    }
    const meta = pageMeta(response.result);
    return {
      users: parseMemberList(response.result),
      hasMore: meta.hasMore,
      nextCursor: meta.nextCursor,
    };
  }

  static fromEnv(factory: DingTalkClientFactory = createDingTalkClient): DingTalkClient {
    // `agentId` is deliberately not carried here: this client never reads it
    // (only `message-sender.ts` needs it, and it reads the env var directly).
    // Keeping a field that is passed in and dropped invited callers to assume
    // it took effect.
    return factory(dingTalkCredentialsFromEnv());
  }
}
