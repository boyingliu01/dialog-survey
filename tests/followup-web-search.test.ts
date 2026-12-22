import { describe, expect, it, vi } from 'vitest';
import { generateSmartResponse } from '../src/services/followup.service.js';

const mockChat = vi.fn();

vi.mock('../src/integrations/llm/openai-compatible.js', () => ({
  OpenAICompatibleLLM: { fromEnv: () => ({ chat: mockChat }) },
  DEFAULT_MODEL: 'test-model',
}));

vi.mock('../src/services/prompt.service.js', () => ({
  promptService: { render: vi.fn(() => 'default prompt text') },
}));

vi.mock('../src/integrations/web-search.js', () => ({
  webSearch: vi.fn(async () => [
    { title: 'xp-gate', url: 'https://example.com/xp-gate', snippet: 'quality gate toolchain' },
  ]),
  formatSearchResults: vi.fn((results: unknown[]) => `搜索结果：${results.length} 条`),
}));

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

/**
 * When the interviewee mentions an unfamiliar tool, the model asks for a web
 * lookup, gets results, and then produces a professional reply that reflects
 * what it learned — instead of saying "I don't know" and stalling the interview.
 */
describe('web search tool loop', () => {
  it('executes web_search tool calls and folds results into the final reply', async () => {
    mockChat
      .mockResolvedValueOnce({
        content: '',
        finishReason: 'tool_calls',
        toolCalls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 'web_search', arguments: '{"query":"xp-gate"}' },
          },
        ],
      })
      .mockResolvedValueOnce({
        content: JSON.stringify({
          thinking: '查到了 xp-gate',
          strategy: '1',
          action: 'FOLLOWUP',
          response: '我查了一下，xp-gate 是质量门禁工具链。您平时用它主要跑哪些检查？',
        }),
        finishReason: 'stop',
      });

    const result = await generateSmartResponse(
      makeState() as never,
      '我把它们都固化在 xp-gate 中了',
      '当前问题',
      '下一问题',
      'custom-prompt'
    );

    expect(mockChat).toHaveBeenCalledTimes(2);
    const secondCallMessages = mockChat.mock.calls[1]?.[0]?.messages;
    expect(secondCallMessages?.some((m: { role: string }) => m.role === 'tool')).toBe(true);
    expect(result.response).toContain('xp-gate 是质量门禁工具链');
    expect(result.action).toBe('FOLLOWUP');
  });
});
