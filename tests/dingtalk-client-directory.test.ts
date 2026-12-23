import { afterEach, describe, expect, it, vi } from 'vitest';
import { DingTalkClient } from '../src/integrations/dingtalk/client.js';

function tokenResponse(): Response {
  return new Response(
    JSON.stringify({ errcode: 0, errmsg: 'ok', access_token: 'tok', expires_in: 7200 }), // pragma: allowlist secret
    {
      status: 200,
    }
  );
}

function apiResponse(result: unknown): Response {
  return new Response(JSON.stringify({ errcode: 0, errmsg: 'ok', result }), { status: 200 });
}

describe('DingTalkClient directory methods', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('searches users and parses a list result', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(
        apiResponse({ list: [{ userid: 'u1', name: '张三', mobile: '13800138000' }] })
      );
    const client = new DingTalkClient({ appKey: 'k', appSecret: 's' });
    const users = await client.searchUsers('张三', { size: 10 });
    expect(users).toEqual([
      {
        userid: 'u1',
        name: '张三',
        mobile: '13800138000',
        stateCode: undefined,
        active: undefined,
        deptIdList: undefined,
      },
    ]);
    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toContain('/topapi/v2/user/search');
    expect(url).toContain('access_token=tok');
    expect(JSON.parse(init.body as string)).toEqual({ query: '张三', offset: 0, size: 10 });
  });

  it('lists sub-departments and rejects more than 500', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(apiResponse([{ dept_id: 2, name: '研发部', parent_id: 1 }]));
    const client = new DingTalkClient({ appKey: 'k', appSecret: 's' });
    await expect(client.listSubDepartments(1)).resolves.toEqual([
      { deptId: 2, name: '研发部', parentId: 1 },
    ]);

    const many = Array.from({ length: 501 }, (_, i) => ({
      dept_id: i + 2,
      name: `D${i}`,
      parent_id: 1,
    }));
    const second = new DingTalkClient({ appKey: 'k', appSecret: 's' });
    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(apiResponse(many));
    await expect(second.listSubDepartments(1)).rejects.toThrow('too_many_results');
  });

  it('returns paged department users, chats and chat members', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(
        apiResponse({ has_more: true, next_cursor: 2, list: [{ userid: 'u1', name: 'A' }] })
      )
      .mockResolvedValueOnce(
        apiResponse({ has_more: false, chat_list: [{ chatid: 'c1', name: '群' }] })
      )
      .mockResolvedValueOnce(
        apiResponse({ has_more: false, member_list: [{ userid: 'u2', name: 'B' }] })
      );
    const client = new DingTalkClient({ appKey: 'k', appSecret: 's' });
    await expect(client.listDepartmentUsers(1, 0, 100)).resolves.toMatchObject({
      users: [{ userid: 'u1', name: 'A' }],
      hasMore: true,
      nextCursor: 2,
    });
    await expect(client.listChats()).resolves.toEqual({
      chats: [{ chatId: 'c1', name: '群' }],
      hasMore: false,
      nextCursor: undefined,
    });
    await expect(client.listChatMembers('c1')).resolves.toMatchObject({
      users: [{ userid: 'u2', name: 'B' }],
      hasMore: false,
    });
  });

  it('throws a DingTalk error when the API returns a non-zero errcode', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ errcode: 88, errmsg: 'permission denied' }), { status: 200 })
      );
    const client = new DingTalkClient({ appKey: 'k', appSecret: 's' });
    await expect(client.searchUsers('x')).rejects.toThrow('errcode: 88');
  });
});
