import { describe, expect, it, vi } from 'vitest';
import type { InterviewState } from '../src/core/types/index.js';
import type { InterviewStateRepository } from '../src/repositories/interview-state.repository.js';
import { type TurnGateDeps, streamTurnGatekeeper } from '../src/services/stream-turn-gatekeeper.js';

function makeState(status = 'ACTIVE'): InterviewState {
  return {
    userId: 'user-1',
    interviewId: 'int-1',
    templateId: 'tpl-1',
    status,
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
  } as unknown as InterviewState;
}

function makeDeps(overrides: Partial<TurnGateDeps> = {}): TurnGateDeps {
  return {
    repo: {
      findCompletedInterview: vi.fn().mockResolvedValue(null),
      saveFullState: vi.fn().mockResolvedValue({}),
    } as unknown as InterviewStateRepository,
    sendReply: vi.fn().mockResolvedValue(true),
    finishWithReply: vi.fn().mockResolvedValue({ success: true, response: 'ack' }),
    ...overrides,
  };
}

describe('streamTurnGatekeeper', () => {
  it('acknowledges a start signal without persisting it as an answer', async () => {
    const state = makeState('ACTIVE');
    const deps = makeDeps();
    const result = await streamTurnGatekeeper.rejectBeforeTurn(
      state,
      { userId: 'user-1', content: '开始', sessionWebhook: 'https://webhook' },
      false,
      deps
    );
    expect(result).toEqual({ success: true, response: 'ack' });
    expect(deps.finishWithReply).toHaveBeenCalledWith(
      'https://webhook',
      '好的，我们这就开始～',
      'int-1'
    );
    expect(deps.repo.saveFullState).not.toHaveBeenCalled();
  });

  it('persists PROCESSING for an ordinary answer', async () => {
    const state = makeState('ACTIVE');
    const deps = makeDeps();
    const result = await streamTurnGatekeeper.rejectBeforeTurn(
      state,
      { userId: 'user-1', content: 'hello' },
      false,
      deps
    );
    expect(result).toBeNull();
    expect(state.status).toBe('PROCESSING');
    expect(deps.repo.saveFullState).toHaveBeenCalledWith('int-1', state);
  });

  it('aborts the turn when the pre-write fails', async () => {
    const deps = makeDeps({
      repo: {
        findCompletedInterview: vi.fn(),
        saveFullState: vi.fn().mockRejectedValue(new Error('db down')),
      } as unknown as InterviewStateRepository,
    });
    const result = await streamTurnGatekeeper.rejectBeforeTurn(
      makeState('ACTIVE'),
      { userId: 'user-1', content: 'hello' },
      false,
      deps
    );
    expect(result).toEqual({ success: false, error: 'db down' });
  });

  it('blocks a restart during the cooldown window', async () => {
    const deps = makeDeps({
      repo: {
        findCompletedInterview: vi
          .fn()
          .mockResolvedValue({ completedAt: new Date(Date.now() - 60_000) }),
        saveFullState: vi.fn(),
      } as unknown as InterviewStateRepository,
    });
    const result = await streamTurnGatekeeper.checkRestartCooldown(
      { userId: 'user-1', sessionWebhook: 'https://webhook' },
      deps
    );
    expect(result?.success).toBe(true);
    expect(deps.sendReply).toHaveBeenCalled();
  });

  it('allows a restart when no completed interview exists', async () => {
    const deps = makeDeps();
    expect(await streamTurnGatekeeper.checkRestartCooldown({ userId: 'user-1' }, deps)).toBeNull();
    expect(deps.sendReply).not.toHaveBeenCalled();
  });
});
