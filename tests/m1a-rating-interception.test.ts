import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runInterviewGraph } from '../src/core/graph.js';
import type { InterviewState } from '../src/core/types/index.js';
import { InterviewStateRepository } from '../src/repositories/interview-state.repository.js';
import {
  type StreamMessage,
  StreamMessageService,
} from '../src/services/stream-message.service.js';

vi.mock('../src/core/graph.js', () => ({ runInterviewGraph: vi.fn() }));
vi.mock('../src/repositories/interview-state.repository.js', () => ({
  InterviewStateRepository: vi.fn(),
}));
vi.mock('../src/repositories/template.repository.js', () => ({
  TemplateRepository: class {
    findAll = vi.fn().mockResolvedValue([]);
    findById = vi.fn().mockResolvedValue(null);
  },
}));

const mockFetch = vi.fn();
global.fetch = mockFetch;

function makeMessage(messageId: string, content: string, webhook?: string): StreamMessage {
  return {
    specVersion: '1.0',
    type: 'CALLBACK',
    headers: { topic: 'chat', messageId, time: '2026-12-23T00:00:00Z' },
    data: JSON.stringify({
      senderStaffId: 'user-rate',
      text: { content },
      ...(webhook ? { sessionWebhook: webhook } : {}),
    }),
  };
}

function activeState(id = 'iv-active'): InterviewState {
  return {
    userId: 'user-rate',
    interviewId: id,
    templateId: 'test-template',
    status: 'ACTIVE',
    messages: [],
    currentQuestion: 0,
    followupCount: 0,
    maxFollowups: 5,
    nudgeCount: 0,
    responses: [],
    reportGenerated: false,
    version: 1,
    originalVersion: 1,
    pendingMessages: [],
    pendingResponses: [],
  };
}

describe('M1a rating interception (AC-M1-07)', () => {
  let service: StreamMessageService;
  let mockRepo: {
    findActiveInterview: ReturnType<typeof vi.fn>;
    findCompletedInterview: ReturnType<typeof vi.fn>;
    createInterview: ReturnType<typeof vi.fn>;
    loadFullState: ReturnType<typeof vi.fn>;
    saveFullState: ReturnType<typeof vi.fn>;
    findLatestPromptedInterview: ReturnType<typeof vi.fn>;
    recordRespondentRating: ReturnType<typeof vi.fn>;
    markAssistantMessageDelivery: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockFetch.mockResolvedValue({ ok: true });
    mockRepo = {
      findActiveInterview: vi.fn(),
      findCompletedInterview: vi.fn().mockResolvedValue(null),
      createInterview: vi.fn().mockResolvedValue('iv-new'),
      loadFullState: vi.fn(),
      saveFullState: vi.fn().mockResolvedValue({ success: true, newVersion: 2, messageIds: [] }),
      findLatestPromptedInterview: vi.fn(),
      recordRespondentRating: vi.fn().mockResolvedValue(1),
      markAssistantMessageDelivery: vi.fn().mockResolvedValue(undefined),
    };
    vi.mocked(InterviewStateRepository).mockImplementation(
      () => mockRepo as unknown as InterviewStateRepository
    );
    service = new StreamMessageService(mockRepo as unknown as InterviewStateRepository);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('stores a pure rating for the latest unrated prompted interview and returns thanks', async () => {
    mockRepo.findActiveInterview.mockResolvedValue(null);
    mockRepo.findLatestPromptedInterview.mockResolvedValue({
      id: 'iv-rated',
      userId: 'user-rate',
      status: 'COMPLETED',
      respondentRating: null,
    });

    const result = await service.processStreamMessage(makeMessage('rating-1', '5'));

    expect(result).toEqual({ success: true, response: '感谢您的评分！' });
    expect(mockRepo.recordRespondentRating).toHaveBeenCalledWith('iv-rated', 'user-rate', 5);
    expect(runInterviewGraph).not.toHaveBeenCalled();
    expect(mockRepo.saveFullState).not.toHaveBeenCalled();
  });

  it('sends the thank-you when a webhook exists and still succeeds if sending throws', async () => {
    mockRepo.findActiveInterview.mockResolvedValue(null);
    mockRepo.findLatestPromptedInterview.mockResolvedValue({
      id: 'iv-rated',
      userId: 'user-rate',
      status: 'COMPLETED',
      respondentRating: null,
    });
    const sendSpy = vi.spyOn(service, 'sendReply').mockRejectedValueOnce(new Error('webhook down'));

    const result = await service.processStreamMessage(
      makeMessage('rating-2', '4分', 'https://oapi.dingtalk.com')
    );

    expect(result).toEqual({ success: true, response: '感谢您的评分！' });
    expect(mockRepo.recordRespondentRating).toHaveBeenCalledWith('iv-rated', 'user-rate', 4);
    expect(sendSpy).toHaveBeenCalledWith('https://oapi.dingtalk.com', '感谢您的评分！');
  });

  it('treats updateMany count=0 as success without retrying', async () => {
    mockRepo.findActiveInterview.mockResolvedValue(null);
    mockRepo.findLatestPromptedInterview.mockResolvedValue({
      id: 'iv-rated',
      userId: 'user-rate',
      status: 'COMPLETED',
      respondentRating: null,
    });
    mockRepo.recordRespondentRating.mockResolvedValueOnce(0);

    const result = await service.processStreamMessage(makeMessage('rating-3', '3'));

    expect(result).toEqual({ success: true, response: '感谢您的评分！' });
    expect(mockRepo.recordRespondentRating).toHaveBeenCalledTimes(1);
    expect(runInterviewGraph).not.toHaveBeenCalled();
  });

  it('does not intercept while an active interview exists', async () => {
    const state = activeState();
    mockRepo.findActiveInterview.mockResolvedValue(state);
    vi.mocked(runInterviewGraph).mockResolvedValueOnce({
      response: '正常回合',
      nextState: { ...state, currentQuestion: 1 },
    });

    const result = await service.processStreamMessage(makeMessage('rating-4', '5'));

    expect(result.response).toBe('正常回合');
    expect(mockRepo.findLatestPromptedInterview).not.toHaveBeenCalled();
    expect(mockRepo.recordRespondentRating).not.toHaveBeenCalled();
    expect(runInterviewGraph).toHaveBeenCalled();
  });

  it('does not intercept when the latest prompted interview is already rated', async () => {
    mockRepo.findActiveInterview.mockResolvedValue(null);
    mockRepo.findLatestPromptedInterview.mockResolvedValue({
      id: 'iv-rated',
      userId: 'user-rate',
      status: 'COMPLETED',
      respondentRating: 4,
    });
    vi.mocked(runInterviewGraph).mockResolvedValueOnce({
      response: '正常回合',
      nextState: { ...activeState('iv-new'), status: 'ACTIVE' },
    });

    const result = await service.processStreamMessage(makeMessage('rating-5', '5'));

    expect(result.response).toBe('正常回合');
    expect(mockRepo.recordRespondentRating).not.toHaveBeenCalled();
    expect(mockRepo.createInterview).toHaveBeenCalled();
  });

  it('does not intercept non-pure-rating messages or when no prompted interview exists', async () => {
    mockRepo.findActiveInterview.mockResolvedValue(null);
    vi.mocked(runInterviewGraph).mockResolvedValue({
      response: '正常回合',
      nextState: { ...activeState('iv-new'), status: 'ACTIVE' },
    });

    const first = await service.processStreamMessage(makeMessage('rating-6', '5分吧'));
    expect(first.response).toBe('正常回合');
    expect(mockRepo.findLatestPromptedInterview).not.toHaveBeenCalled();

    mockRepo.findLatestPromptedInterview.mockResolvedValue(null);
    const second = await service.processStreamMessage(makeMessage('rating-7', '5'));
    expect(second.response).toBe('正常回合');
    expect(mockRepo.recordRespondentRating).not.toHaveBeenCalled();
  });
});
