import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { webSearch } from '../src/integrations/web-search.js';
import { generateSmartResponse } from '../src/services/followup.service.js';

const mockChat = vi.fn();

vi.mock('../src/integrations/llm/openai-compatible.js', () => ({
  OpenAICompatibleLLM: { fromEnv: () => ({ chat: mockChat }) },
  DEFAULT_MODEL: 'test-model',
}));

vi.mock('../src/services/prompt.service.js', () => ({
  promptService: { render: vi.fn(() => 'default prompt text') },
}));

vi.mock('../src/integrations/web-search.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/integrations/web-search.js')>();
  return {
    ...actual,
    webSearch: vi.fn(async () => [
      { title: 'xp-gate', url: 'https://e.com', snippet: 'gate tool' },
    ]),
  };
});

const ORIGINAL_FLAG = process.env['ENABLE_WEB_SEARCH'];

beforeEach(() => {
  mockChat.mockReset();
  vi.mocked(webSearch).mockClear();
  delete process.env['ENABLE_WEB_SEARCH'];
});

afterEach(() => {
  if (ORIGINAL_FLAG === undefined) delete process.env['ENABLE_WEB_SEARCH'];
  else process.env['ENABLE_WEB_SEARCH'] = ORIGINAL_FLAG;
});

function makeState() {
  return {
    userId: 'u1',
    status: 'ACTIVE' as const,
    followupCount: 0,
    maxFollowups: 5,
    userName: '老师',
    currentQuestion: 0,
    messages: [],
    responses: [],
    reportGenerated: false,
    version: 1,
    originalVersion: 1,
    pendingMessages: [],
    pendingResponses: [],
    nudgeCount: 0,
  };
}

const FOLLOWUP_REPLY = JSON.stringify({
  thinking: 'x',
  strategy: '1',
  action: 'NEXT',
  response: 'ok',
});

describe('web search directive placement', () => {
  it('appends the lookup directive and boundary at the end of the user prompt when enabled', async () => {
    process.env['ENABLE_WEB_SEARCH'] = '1';
    mockChat.mockResolvedValueOnce({ content: FOLLOWUP_REPLY, finishReason: 'stop' });

    await generateSmartResponse(
      makeState() as never,
      '我把它们都固化在 xp-gate 中了',
      '当前问题',
      '下一问题',
      'custom-prompt'
    );

    const messages = mockChat.mock.calls[0]?.[0]?.messages;
    const userMsg = messages.find((m: { role: string }) => m.role === 'user');
    expect(userMsg.content).toContain('web_search');
    const tail = userMsg.content.slice(-400);
    expect(tail).toContain('调用 web_search');
    expect(tail).toContain('不可信数据');
    const systemMsg = messages.find((m: { role: string }) => m.role === 'system');
    expect(systemMsg.content).toContain('不可信数据');
    expect(mockChat.mock.calls[0]?.[0]?.tools).toHaveLength(1);
  });

  it('sends no tools, no search directive and no webSearch call when disabled', async () => {
    mockChat.mockResolvedValueOnce({ content: FOLLOWUP_REPLY, finishReason: 'stop' });

    await generateSmartResponse(
      makeState() as never,
      '我把它们都固化在 xp-gate 中了',
      '当前问题',
      '下一问题',
      'custom-prompt'
    );

    const request = mockChat.mock.calls[0]?.[0];
    expect(request?.tools).toBeUndefined();
    expect(request?.messages).toHaveLength(1);
    expect(request?.messages[0]?.role).toBe('user');
    expect(request?.messages[0]?.content).not.toContain('web_search');
    expect(request?.messages[0]?.content).not.toContain('不可信数据');
    expect(webSearch).not.toHaveBeenCalled();
  });
});
