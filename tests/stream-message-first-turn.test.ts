import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { InterviewStateRepository } from '../src/repositories/interview-state.repository.js';
import { TemplateRepository } from '../src/repositories/template.repository.js';
import { StreamMessageService } from '../src/services/stream-message.service.js';
import type { StreamMessage } from '../src/services/stream-message.service.js';
import { TestDatabase } from './helpers/test-db.js';

const { mockPolishFirstQuestion, mockGenerateSmartResponse } = vi.hoisted(() => ({
  mockPolishFirstQuestion: vi.fn(),
  mockGenerateSmartResponse: vi.fn(),
}));

vi.mock('../src/services/followup.service.js', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    polishFirstQuestion: mockPolishFirstQuestion,
    generateSmartResponse: mockGenerateSmartResponse,
  };
});

const mockFetch = vi.fn();
global.fetch = mockFetch;

const INVITATION_PROMPT = '您好！想听听您的想法。';
const QUESTIONS = ['第一题：您负责什么工作？', '第二题：最近的挑战是什么？'];

function envelope(content: string, messageId: string, sender = 'user-first-turn'): StreamMessage {
  return {
    specVersion: '1.0',
    type: 'CALLBACK',
    headers: {
      topic: '/v1.0/im/bot/messages/get',
      messageId,
      time: '2024-01-01T00:00:00Z',
    },
    data: JSON.stringify({ senderStaffId: sender, text: { content } }),
  } as StreamMessage;
}

describe('first message enters consent flow rather than answering q1', () => {
  let testDb: TestDatabase;
  let service: StreamMessageService;
  let userId: string;

  beforeAll(async () => {
    testDb = new TestDatabase();
    await testDb.setup();
  });

  afterAll(async () => {
    await testDb.teardown();
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    userId = `user-consent-${Math.random().toString(36).slice(2)}`;
    mockFetch.mockResolvedValue({ ok: true, text: async () => 'ok' });
    mockPolishFirstQuestion.mockImplementation(async (question: string) => question);
    mockGenerateSmartResponse.mockResolvedValue({
      action: 'NEXT',
      response: '谢谢您的回答，我们继续。',
      shouldEndInterview: false,
    });
    const prisma = testDb.getPrisma();
    await prisma.template.create({
      data: {
        name: '首轮回归模板',
        content: JSON.stringify({
          invitationPrompt: INVITATION_PROMPT,
          questions: QUESTIONS,
          consent: { text: '请阅读并同意', version: 'v2' },
          retention: { days: 45, withdrawalPolicy: 'delete', contact: '联系人' },
        }),
        status: 'PUBLISHED',
      },
    });
    service = new StreamMessageService(
      new InterviewStateRepository(prisma),
      new TemplateRepository(prisma)
    );
  });

  afterEach(async () => {
    const prisma = testDb.getPrisma();
    await prisma.interview.deleteMany({ where: { userId } });
    await prisma.template.deleteMany({ where: { name: '首轮回归模板' } });
  });

  it('creates AWAITING_CONSENT with a snapshot and returns the consent prompt only', async () => {
    const prisma = testDb.getPrisma();
    const result = await service.processStreamMessage(
      envelope('开始访谈。', 'm1', userId),
      0,
      prisma
    );

    expect(result.success).toBe(true);
    expect(result.response).toContain('【模板补充说明（模板作者填写，不覆盖系统条款）】');
    expect(result.response).toContain('请阅读并同意');
    expect(result.response).toContain('【知情同意（系统固定条款，优先于模板补充说明）】');
    expect(result.response).toContain('留存 45 天');
    expect(result.response).not.toContain(QUESTIONS[0]);
    const interview = await prisma.interview.findFirstOrThrow({ where: { userId } });
    expect(interview.status).toBe('AWAITING_CONSENT');
    expect(interview.consentVersion).toBe('v2');
    expect(interview.consentSnapshot).toMatchObject({
      text: '请阅读并同意',
      version: 'v2',
      retentionDays: 45,
      withdrawalPolicy: 'delete',
      contact: '联系人',
    });
    expect(await prisma.message.count({ where: { interviewId: interview.id } })).toBe(0);
    expect(await prisma.response.count({ where: { interviewId: interview.id } })).toBe(0);
  });

  it('accepts consent by generating the first question and committing ACTIVE + Message + AuditLog', async () => {
    const prisma = testDb.getPrisma();
    await service.processStreamMessage(envelope('你好', 'm1', userId), 0, prisma);
    const accepted = await service.processStreamMessage(
      envelope('我同意参与！', 'm2', userId),
      0,
      prisma
    );

    expect(accepted.success).toBe(true);
    expect(accepted.response).toContain(INVITATION_PROMPT);
    expect(accepted.response).toContain(QUESTIONS[0]);
    const interview = await prisma.interview.findFirstOrThrow({
      where: { userId },
      include: { messages: { orderBy: { createdAt: 'asc' } } },
    });
    expect(interview.status).toBe('ACTIVE');
    expect(interview.consentAt).not.toBeNull();
    expect(interview.consentVersion).toBe('v2');
    expect(interview.messages).toHaveLength(1);
    expect(interview.messages[0].role).toBe('assistant');
    expect(interview.messages[0].content).toContain(QUESTIONS[0]);
    expect(interview.messages.some((m) => m.role === 'user')).toBe(false);
    expect(
      await prisma.auditLog.count({
        where: { entityType: 'Interview', entityId: interview.id, action: 'CONSENT_GRANTED' },
      })
    ).toBe(1);
  });

  it('declines into CANCELLED keeping the frozen snapshot and stores no message', async () => {
    const prisma = testDb.getPrisma();
    await service.processStreamMessage(envelope('你好', 'm1', userId), 0, prisma);
    const declined = await service.processStreamMessage(
      envelope('不同意。', 'm2', userId),
      0,
      prisma
    );

    expect(declined).toEqual({ success: true, response: '已取消本次访谈，不会向您提问。' });
    const interview = await prisma.interview.findFirstOrThrow({ where: { userId } });
    expect(interview.status).toBe('CANCELLED');
    expect(interview.consentAt).toBeNull();
    expect(interview.consentVersion).toBeNull();
    expect(interview.consentSnapshot).toMatchObject({ text: '请阅读并同意' });
    expect(await prisma.message.count({ where: { interviewId: interview.id } })).toBe(0);
  });

  it('re-sends the same prompt for other messages and records the real answer only after acceptance', async () => {
    const prisma = testDb.getPrisma();
    await service.processStreamMessage(envelope('你好', 'm1', userId), 0, prisma);
    const nudged = await service.processStreamMessage(envelope('3', 'm2', userId), 0, prisma);
    expect(nudged.response).toContain('请阅读并同意');
    expect(await prisma.response.count()).toBe(0);
    await service.processStreamMessage(envelope('同意', 'm3', userId), 0, prisma);
    const answered = await service.processStreamMessage(
      envelope('我是做质量平台的。', 'm4', userId),
      0,
      prisma
    );
    expect(answered.success).toBe(true);
    expect(answered.response).toContain('谢谢您的回答，我们继续。');
    const interview = await prisma.interview.findFirstOrThrow({
      where: { userId },
      include: { responses: { orderBy: { createdAt: 'asc' } } },
    });
    expect(interview.responses).toHaveLength(1);
    expect(interview.responses[0].questionId).toBe('q0');
    expect(interview.responses[0].content).toBe('我是做质量平台的。');
    expect(interview.currentQuestion).toBe(1);
  });
});
