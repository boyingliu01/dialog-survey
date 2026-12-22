import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { InterviewState } from '../src/core/types/index.js';
import { generateSmartResponse } from '../src/services/followup.service.js';

const mockChat = vi.fn();

vi.mock('../src/integrations/llm/openai-compatible.js', () => ({
  OpenAICompatibleLLM: {
    fromEnv: () => ({ chat: mockChat }),
  },
  DEFAULT_MODEL: 'test-model',
}));

vi.mock('../src/services/prompt.service.js', () => ({
  promptService: {
    render: vi.fn(() => 'default prompt text'),
  },
}));

function makeState(): InterviewState {
  return {
    userId: 'test-user',
    status: 'ACTIVE',
    followupCount: 0,
    maxFollowups: 3,
    userName: 'Test User',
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

describe('custom prompt reply never leaks internal JSON fields', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('recovers the response from malformed JSON with unescaped quotes, ' +
    'without leaking thinking/strategy and without the canned fallback', async () => {
    mockChat.mockResolvedValue({
      content:
        '{"thinking":"内部分析：回答具体","strategy":"4","action":"NEXT",' +
        '"response":"你提到从"被推着学"到"自己主动学"的转变不容易。' +
        '接下来聊聊和室友相处的故事？"}',
    });

    const result = await generateSmartResponse(
      makeState(),
      '用户回答',
      '当前问题',
      '下一问题',
      'custom-prompt'
    );

    expect(result.response).toContain('被推着学');
    expect(result.response).not.toContain('thinking');
    expect(result.response).not.toContain('strategy');
    expect(result.response).not.toContain('"action"');
    expect(result.response).not.toBe('感谢您的回答，我们继续下一个话题。');
  });

  it('never echoes an unrecoverable JSON envelope to the interviewee', async () => {
    mockChat.mockResolvedValue({
      content: '{"thinking":"private","strategy":"4","action":"NEXT","response":',
    });

    const result = await generateSmartResponse(
      makeState(),
      '用户回答',
      '当前问题',
      '下一问题',
      'custom-prompt'
    );

    expect(result.response).not.toContain('thinking');
    expect(result.response).not.toContain('strategy');
    expect(result.response).not.toContain('"action"');
  });
});
