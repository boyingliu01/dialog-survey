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
  webSearch: vi.fn(async () => [{ title: 'xp-gate', url: 'https://e.com', snippet: 'gate tool' }]),
  formatSearchResults: vi.fn(() => '搜索结果'),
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
 * The model only emitted a web_search call when the "look it up" directive was
 * the LAST thing it read. A system message alone was overridden by the template's
 * "only output JSON / write the closing" instructions. This pins that the
 * directive is appended to the user turn, not just the system turn.
 */
describe('web search directive placement', () => {
  it('appends the lookup directive at the end of the user prompt', async () => {
    mockChat.mockResolvedValueOnce({
      content: JSON.stringify({ thinking: 'x', strategy: '1', action: 'NEXT', response: 'ok' }),
      finishReason: 'stop',
    });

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
    // The directive must be at the very end, after the template's JSON-only rule.
    const tail = userMsg.content.slice(-400);
    expect(tail).toContain('调用 web_search');
  });
});
