import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RATING_PROMPT, interviewingNode } from '../src/core/nodes/interviewing.js';
import type { InterviewState } from '../src/core/types/index.js';
import { generateSmartResponse } from '../src/services/followup.service.js';

vi.mock('../src/services/followup.service.js', async () => {
  const actual = await vi.importActual<typeof import('../src/services/followup.service.js')>(
    '../src/services/followup.service.js'
  );
  return {
    ...actual,
    generateSmartResponse: vi.fn(),
    isFollowupNeeded: vi.fn().mockResolvedValue(false),
    generateFollowup: vi.fn().mockResolvedValue(null),
  };
});

vi.mock('../src/repositories/template.repository.js', () => ({
  TemplateRepository: class {
    async findById() {
      return null;
    }
    async findAll() {
      return [];
    }
  },
}));

function makeState(overrides: Partial<InterviewState> = {}): InterviewState {
  return {
    userId: 'user-1',
    interviewId: 'interview-1',
    templateId: 'default',
    status: 'ACTIVE',
    messages: [],
    currentQuestion: 3,
    followupCount: 0,
    maxFollowups: 5,
    nudgeCount: 0,
    responses: [],
    reportGenerated: false,
    version: 1,
    originalVersion: 1,
    pendingMessages: [],
    pendingResponses: [],
    ...overrides,
  };
}

const smart = (overrides: Record<string, unknown> = {}) => ({
  response: '感谢分享。',
  action: 'NEXT' as const,
  shouldProceedToNext: true,
  shouldEndInterview: false,
  strategy: 10,
  ...overrides,
});

describe('M1a rating invitation prompt (AC-M1-07)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('appends RATING_PROMPT once on a COMPLETED turn and returns ratingPromptedAt', async () => {
    vi.mocked(generateSmartResponse).mockResolvedValueOnce(smart());

    const result = await interviewingNode(makeState(), { content: '我的回答' });

    expect(result.status).toBe('COMPLETED');
    expect(result.response?.endsWith(RATING_PROMPT)).toBe(true);
    expect(result.response).toContain('打个分');
    expect(result.ratingPromptedAt).toBeInstanceOf(Date);
    expect(result.responses?.[0]?.strategy).toBe(10);
  });

  it('does not append again or change the marker when ratingPromptedAt is already set', async () => {
    vi.mocked(generateSmartResponse).mockResolvedValueOnce(smart());
    const existing = new Date('2026-01-01T00:00:00Z');

    const result = await interviewingNode(makeState({ ratingPromptedAt: existing }), {
      content: '我的回答',
    });

    expect(result.status).toBe('COMPLETED');
    expect(result.response).not.toContain(RATING_PROMPT);
    expect(result.response).not.toContain('打个分');
    expect(result.ratingPromptedAt).toBeUndefined();
  });

  it('does not append on non-COMPLETED turns', async () => {
    vi.mocked(generateSmartResponse).mockResolvedValueOnce(
      smart({ action: 'NEXT', response: '下一题？' })
    );

    const result = await interviewingNode(makeState({ currentQuestion: 0 }), {
      content: '我的回答',
    });

    expect(result.status).not.toBe('COMPLETED');
    expect(result.response).not.toContain(RATING_PROMPT);
    expect(result.ratingPromptedAt).toBeUndefined();
  });

  it('does not append or mark fallback completions and leaves strategy absent', async () => {
    vi.mocked(generateSmartResponse).mockRejectedValueOnce(new Error('LLM unavailable'));

    const result = await interviewingNode(makeState(), { content: '我的回答' });

    expect(result.status).not.toBe('COMPLETED');
    expect(result.response).not.toContain(RATING_PROMPT);
    expect(result.ratingPromptedAt).toBeUndefined();
    expect(result.responses?.[0]?.strategy).toBeUndefined();
  });
});
