import { describe, expect, it, vi } from 'vitest';
import type { DingTalkClient } from '../src/integrations/dingtalk/client.js';
import { DingTalkDirectoryProvider } from '../src/integrations/dingtalk/directory-provider.js';
import { DirectoryError } from '../src/integrations/directory.js';

function fakeClient(overrides: Record<string, unknown> = {}): DingTalkClient {
  return {
    searchUsers: vi.fn().mockResolvedValue([]),
    getUserByUserId: vi
      .fn()
      .mockResolvedValue({ userid: 'u1', name: '张三', mobile: '13800138000' }),
    getUserIdByMobile: vi.fn().mockResolvedValue({ found: true, userId: 'u1', name: '张三' }),
    listSubDepartments: vi.fn().mockResolvedValue([]),
    listDepartmentUsers: vi
      .fn()
      .mockResolvedValue({ users: [], hasMore: false, nextCursor: undefined }),
    listChats: vi.fn().mockResolvedValue({ chats: [], hasMore: false, nextCursor: undefined }),
    listChatMembers: vi
      .fn()
      .mockResolvedValue({ users: [], hasMore: false, nextCursor: undefined }),
    ...overrides,
  } as unknown as DingTalkClient;
}

describe('DingTalkDirectoryProvider', () => {
  it('normalizes search results and masks the phone number', async () => {
    const client = fakeClient({
      searchUsers: vi
        .fn()
        .mockResolvedValue([
          { userid: 'u1', name: '张三', mobile: '13800138000', deptIdList: [1, 2] },
        ]),
    });
    const provider = new DingTalkDirectoryProvider(client);
    const users = await provider.searchUsers('张三');
    expect(users).toEqual([
      {
        userId: 'u1',
        name: '张三',
        phoneMasked: '138****8000',
        departmentIds: [1, 2],
        source: 'search',
      },
    ]);
  });

  it('maps a missing user to null and a permission error to DirectoryError', async () => {
    const missing = fakeClient({
      getUserByUserId: vi
        .fn()
        .mockRejectedValue(new Error('DingTalk user/get failed: user not found (errcode: 60121)')),
    });
    await expect(new DingTalkDirectoryProvider(missing).getUser('nope')).resolves.toBeNull();

    const denied = fakeClient({
      searchUsers: vi
        .fn()
        .mockRejectedValue(new Error('requiredScopes [qyapi_get_member] (errcode: 88)')),
    });
    await expect(new DingTalkDirectoryProvider(denied).searchUsers('x')).rejects.toMatchObject({
      code: 'permission_denied',
    });
  });

  it('collects department members across pages and reports truncation at the cap', async () => {
    const page = (start: number, hasMore: boolean, nextCursor: number | undefined) => ({
      users: Array.from({ length: 100 }, (_, i) => ({
        userid: `u${start + i}`,
        name: `N${start + i}`,
      })),
      hasMore,
      nextCursor,
    });
    const listDepartmentUsers = vi
      .fn()
      .mockResolvedValueOnce(page(0, true, 100))
      .mockResolvedValue(page(100, true, 200));
    const provider = new DingTalkDirectoryProvider(fakeClient({ listDepartmentUsers }));
    const result = await provider.listDepartmentUsers(1);
    expect(result.items).toHaveLength(2000);
    expect(result.truncated).toBe(true);
    expect(listDepartmentUsers).toHaveBeenCalledTimes(20);
  });

  it('fails when pagination fields are missing instead of silently truncating', async () => {
    const provider = new DingTalkDirectoryProvider(
      fakeClient({
        listDepartmentUsers: vi.fn().mockResolvedValue({
          users: [{ userid: 'u1', name: 'A' }],
          hasMore: true,
          nextCursor: undefined,
        }),
      })
    );
    await expect(provider.listDepartmentUsers(1)).rejects.toBeInstanceOf(DirectoryError);
  });

  it('lists groups and group members through the client', async () => {
    const client = fakeClient({
      listChats: vi.fn().mockResolvedValue({
        chats: [{ chatId: 'c1', name: '访谈群' }],
        hasMore: false,
        nextCursor: undefined,
      }),
      listChatMembers: vi.fn().mockResolvedValue({
        users: [{ userid: 'u1', name: '张三' }],
        hasMore: false,
        nextCursor: undefined,
      }),
    });
    const provider = new DingTalkDirectoryProvider(client);
    await expect(provider.listGroups()).resolves.toEqual({
      items: [{ id: 'c1', name: '访谈群' }],
      truncated: false,
    });
    await expect(provider.listGroupMembers('c1')).resolves.toEqual({
      items: [{ userId: 'u1', name: '张三', source: 'group' }],
      truncated: false,
    });
  });
});
