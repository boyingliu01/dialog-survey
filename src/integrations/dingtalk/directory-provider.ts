import { maskPhone } from '../../utils/pii-anonymizer.js';
import {
  type DirectoryCallOptions,
  type DirectoryCandidate,
  type DirectoryDepartment,
  type DirectoryError,
  type DirectoryGroup,
  type DirectoryListResult,
  type DirectoryProvider,
  classifyDirectoryError,
} from '../directory.js';
import { DingTalkClient, type DingTalkUserInfo, type DingTalkUserListPage } from './client.js';

const PAGE_SIZE = 100;
const MAX_MEMBERS = 2000;
const MAX_GROUPS = 200;

/** Turn a DingTalk user into the normalized candidate shape. */
function toCandidate(
  user: DingTalkUserInfo,
  source: DirectoryCandidate['source']
): DirectoryCandidate {
  return {
    userId: user.userid,
    name: user.name ?? '',
    ...(user.mobile ? { phoneMasked: maskPhone(user.mobile) } : {}),
    ...(user.deptIdList ? { departmentIds: user.deptIdList } : {}),
    ...(source ? { source } : {}),
  };
}

/** Pull one page and fail loudly when the provider cannot confirm pagination. */
async function fetchPage(load: () => Promise<DingTalkUserListPage>): Promise<DingTalkUserListPage> {
  let page: DingTalkUserListPage;
  try {
    page = await load();
  } catch (err) {
    throw classifyDirectoryError(err);
  }
  if (page.hasMore && page.nextCursor === undefined) {
    throw classifyDirectoryError(new Error('无法确认分页完整性'));
  }
  return page;
}

/** Collect member pages up to the shared 2000-member cap. */
async function collectMembers(
  load: (cursor: number) => Promise<DingTalkUserListPage>,
  source: DirectoryCandidate['source']
): Promise<DirectoryListResult<DirectoryCandidate>> {
  const items: DirectoryCandidate[] = [];
  let cursor = 0;
  let hasMore = false;
  while (items.length < MAX_MEMBERS) {
    const page = await fetchPage(() => load(cursor));
    items.push(...page.users.map((u) => toCandidate(u, source)));
    hasMore = page.hasMore;
    if (!hasMore || page.nextCursor === undefined) break;
    cursor = page.nextCursor;
  }
  return { items: items.slice(0, MAX_MEMBERS), truncated: hasMore };
}

/** Read a user by id, returning null for a missing user. */
async function readUser(
  client: DingTalkClient,
  userId: string,
  opts: DirectoryCallOptions | undefined
): Promise<DirectoryCandidate | null> {
  try {
    const user = await client.getUserByUserId(userId, opts?.signal ? { signal: opts.signal } : {});
    return toCandidate(user, 'user');
  } catch (err) {
    const mapped = classifyDirectoryError(err);
    if (mapped.code === 'not_found') return null;
    throw mapped;
  }
}

async function lookupPhone(
  client: DingTalkClient,
  phone: string,
  opts: DirectoryCallOptions | undefined
): Promise<DirectoryCandidate | null> {
  try {
    return await resolvePhoneCandidate(client, phone, opts);
  } catch (err) {
    return nullOnMissing(err);
  }
}

async function resolvePhoneCandidate(
  client: DingTalkClient,
  phone: string,
  opts: DirectoryCallOptions | undefined
): Promise<DirectoryCandidate | null> {
  const lookup = await client.getUserIdByMobile(phone, callOpts(opts));
  if (!lookup.found) return null;
  const user = await readUser(client, lookup.userId, opts);
  return user ?? { userId: lookup.userId, name: lookup.name, source: 'phone' };
}

function nullOnMissing(err: unknown): null {
  const mapped = classifyDirectoryError(err);
  if (mapped.code === 'not_found') return null;
  throw mapped;
}

function groupItems(chats: Array<{ chatId: string; name?: string | undefined }>): DirectoryGroup[] {
  return chats.map((c) => ({ id: c.chatId, ...(c.name ? { name: c.name } : {}) }));
}

function groupPageInvalid(page: { hasMore: boolean; nextCursor: number | undefined }): boolean {
  return page.hasMore && page.nextCursor === undefined;
}

function callOpts(opts?: DirectoryCallOptions): { signal?: AbortSignal } {
  return opts?.signal ? { signal: opts.signal } : {};
}

function moreGroups(items: DirectoryGroup[], hasMore: boolean): boolean {
  return items.length < MAX_GROUPS && hasMore;
}

async function collectGroupPages(
  client: DingTalkClient,
  opts: DirectoryCallOptions | undefined
): Promise<DirectoryListResult<DirectoryGroup>> {
  const items: DirectoryGroup[] = [];
  let cursor = 0;
  let hasMore = false;
  do {
    const page = await client.listChats(cursor, PAGE_SIZE, callOpts(opts));
    if (groupPageInvalid(page)) throw new Error('无法确认分页完整性');
    items.push(...groupItems(page.chats));
    hasMore = page.hasMore;
    cursor = page.nextCursor ?? cursor;
  } while (moreGroups(items, hasMore));
  return { items: items.slice(0, MAX_GROUPS), truncated: hasMore };
}

async function collectGroups(
  client: DingTalkClient,
  opts: DirectoryCallOptions | undefined
): Promise<DirectoryListResult<DirectoryGroup>> {
  try {
    return await collectGroupPages(client, opts);
  } catch (err) {
    throw classifyDirectoryError(err);
  }
}

/** DingTalk implementation of the directory contract. */
export class DingTalkDirectoryProvider implements DirectoryProvider {
  private client: DingTalkClient;

  constructor(client?: DingTalkClient) {
    this.client = client ?? DingTalkClient.fromEnv();
  }

  async searchUsers(query: string, opts?: DirectoryCallOptions): Promise<DirectoryCandidate[]> {
    try {
      const users = await this.client.searchUsers(query, {
        size: 50,
        ...(opts?.signal ? { signal: opts.signal } : {}),
      });
      return users.map((u) => toCandidate(u, 'search'));
    } catch (err) {
      throw classifyDirectoryError(err);
    }
  }

  async getUser(userId: string, opts?: DirectoryCallOptions): Promise<DirectoryCandidate | null> {
    return readUser(this.client, userId, opts);
  }

  async lookupByPhone(
    phone: string,
    opts?: DirectoryCallOptions
  ): Promise<DirectoryCandidate | null> {
    return lookupPhone(this.client, phone, opts);
  }

  async listDepartments(
    parentId: number,
    opts?: DirectoryCallOptions
  ): Promise<DirectoryDepartment[]> {
    try {
      const departments = await this.client.listSubDepartments(
        parentId,
        opts?.signal ? { signal: opts.signal } : {}
      );
      return departments.map((d) => ({ id: d.deptId, name: d.name, parentId: d.parentId }));
    } catch (err) {
      throw classifyDirectoryError(err);
    }
  }

  async listDepartmentUsers(
    deptId: number,
    opts?: DirectoryCallOptions
  ): Promise<DirectoryListResult<DirectoryCandidate>> {
    return collectMembers(
      (cursor) =>
        this.client.listDepartmentUsers(deptId, cursor, PAGE_SIZE, {
          ...(opts?.signal ? { signal: opts.signal } : {}),
        }),
      'department'
    );
  }

  async listGroups(opts?: DirectoryCallOptions): Promise<DirectoryListResult<DirectoryGroup>> {
    return collectGroups(this.client, opts);
  }

  async listGroupMembers(
    groupId: string,
    opts?: DirectoryCallOptions
  ): Promise<DirectoryListResult<DirectoryCandidate>> {
    return collectMembers(
      (cursor) =>
        this.client.listChatMembers(groupId, cursor, PAGE_SIZE, {
          ...(opts?.signal ? { signal: opts.signal } : {}),
        }),
      'group'
    );
  }
}

/** Construct the DingTalk provider from environment credentials. */
export function createDingTalkDirectoryProvider(): DirectoryProvider {
  return new DingTalkDirectoryProvider();
}

export type { DirectoryError };
