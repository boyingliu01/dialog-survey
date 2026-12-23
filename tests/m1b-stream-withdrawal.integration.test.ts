import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { InterviewStateRepository } from '../src/repositories/interview-state.repository.js';
import { TemplateRepository } from '../src/repositories/template.repository.js';
import { StreamMessageService } from '../src/services/stream-message.service.js';
import type { StreamMessage } from '../src/services/stream-message.service.js';
import { TestDatabase } from './helpers/test-db.js';

vi.mock('../src/services/followup.service.js', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    polishFirstQuestion: vi.fn(async (question: string) => question),
    generateSmartResponse: vi.fn(async () => ({
      action: 'NEXT',
      response: '收到，我们继续。',
      shouldEndInterview: false,
    })),
  };
});

function envelope(content: string, messageId: string, sender: string): StreamMessage {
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

describe('M1b withdrawal flow (PGlite)', () => {
  let testDb: TestDatabase;
  let service: StreamMessageService;
  let reportsDir: string;
  const originalReportsDir = process.env['REPORTS_DIR'];

  beforeAll(async () => {
    testDb = new TestDatabase();
    await testDb.setup();
  });

  afterAll(async () => {
    await testDb.teardown();
    if (originalReportsDir === undefined) delete process.env['REPORTS_DIR'];
    else process.env['REPORTS_DIR'] = originalReportsDir;
  });

  beforeEach(async () => {
    reportsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm1b-withdraw-'));
    fs.chmodSync(reportsDir, 0o700);
    process.env['REPORTS_DIR'] = reportsDir;
    const prisma = testDb.getPrisma();
    service = new StreamMessageService(
      new InterviewStateRepository(prisma),
      new TemplateRepository(prisma)
    );
  });

  afterEach(async () => {
    fs.rmSync(reportsDir, { recursive: true, force: true });
    const prisma = testDb.getPrisma();
    const templates = await prisma.template.findMany({
      where: { name: { startsWith: 'M1b withdraw' } },
      select: { id: true },
    });
    const templateIds = templates.map((t) => t.id);
    const interviews = await prisma.interview.findMany({
      where: { templateId: { in: templateIds } },
      select: { id: true },
    });
    const interviewIds = interviews.map((i) => i.id);
    await prisma.analysisFailure.deleteMany({ where: { interviewId: { in: interviewIds } } });
    await prisma.analysisReport.deleteMany({ where: { interviewId: { in: interviewIds } } });
    await prisma.message.deleteMany({ where: { interviewId: { in: interviewIds } } });
    await prisma.response.deleteMany({ where: { interviewId: { in: interviewIds } } });
    await prisma.interview.deleteMany({ where: { id: { in: interviewIds } } });
    await prisma.template.deleteMany({ where: { id: { in: templateIds } } });
  });

  async function setupActive(userId: string, policy: 'delete' | 'anonymize'): Promise<string> {
    const prisma = testDb.getPrisma();
    const template = await prisma.template.create({
      data: {
        name: `M1b withdraw ${policy}`,
        status: 'PUBLISHED',
        content: JSON.stringify({
          invitationPrompt: '欢迎',
          questions: ['问题一'],
          consent: { text: '同意说明', version: 'v1' },
          retention: { days: 30, withdrawalPolicy: policy, contact: '联系人' },
        }),
      },
    });
    const first = await service.processStreamMessage(
      envelope('你好', randomUUID(), userId),
      0,
      prisma
    );
    expect(first.response).toContain('同意说明');
    const accepted = await service.processStreamMessage(
      envelope('同意', randomUUID(), userId),
      0,
      prisma
    );
    expect(accepted.success).toBe(true);
    const interview = await prisma.interview.findFirstOrThrow({ where: { userId } });
    expect(interview.templateId).toBe(template.id);
    return interview.id;
  }

  async function addArtifact(interviewId: string): Promise<{ fileName: string; filePath: string }> {
    const id = randomUUID();
    const fileName = `${id}.md`;
    await testDb.getPrisma().generatedArtifact.create({
      data: { id, interviewId, fileName, kind: 'report_md' },
    });
    const filePath = path.join(reportsDir, fileName);
    fs.writeFileSync(filePath, 'report');
    return { fileName, filePath };
  }

  it('anonymizes on confirm, cleans files, keeps snapshot/audit rows and returns pending text on file failure', async () => {
    const prisma = testDb.getPrisma();
    const userId = `withdraw-anon-${randomUUID()}`;
    const interviewId = await setupActive(userId, 'anonymize');
    const artifact = await addArtifact(interviewId);
    const requested = await service.processStreamMessage(
      envelope('撤回', randomUUID(), userId),
      0,
      prisma
    );
    expect(requested.response).toContain('确认撤回');
    expect(
      (await prisma.interview.findUnique({ where: { id: interviewId } }))?.withdrawalRequestedAt
    ).not.toBeNull();
    const confirmed = await service.processStreamMessage(
      envelope('确认撤回', randomUUID(), userId),
      0,
      prisma
    );
    expect(confirmed).toEqual({
      success: true,
      response: '已按您的要求撤回并处理本次访谈数据，我们将不再就本次访谈向您发送消息。',
    });
    const row = await prisma.interview.findUnique({ where: { id: interviewId } });
    expect(row?.status).toBe('WITHDRAWN');
    expect(row?.userId).toMatch(/^anon:v1:/);
    expect(row?.userId).not.toBe(userId);
    expect(row?.consentSnapshot).toMatchObject({ text: '同意说明', withdrawalPolicy: 'anonymize' });
    expect(row?.consentAt).not.toBeNull();
    expect(await prisma.message.count({ where: { interviewId } })).toBe(0);
    expect(await prisma.generatedArtifact.count({ where: { interviewId } })).toBe(0);
    expect(fs.existsSync(artifact.filePath)).toBe(false);
    expect(
      await prisma.auditLog.count({
        where: { entityType: 'Interview', entityId: interviewId, action: 'CONSENT_GRANTED' },
      })
    ).toBe(1);
    expect(
      await prisma.auditLog.count({
        where: { entityType: 'Interview', entityId: interviewId, action: 'INTERVIEW_WITHDRAWN' },
      })
    ).toBe(1);
  });

  it('deletes the row on delete policy and keeps audit rows', async () => {
    const prisma = testDb.getPrisma();
    const userId = `withdraw-del-${randomUUID()}`;
    const interviewId = await setupActive(userId, 'delete');
    const artifact = await addArtifact(interviewId);
    await service.processStreamMessage(envelope('删除', randomUUID(), userId), 0, prisma);
    const confirmed = await service.processStreamMessage(
      envelope('确认删除', randomUUID(), userId),
      0,
      prisma
    );
    expect(confirmed.success).toBe(true);
    expect(await prisma.interview.findUnique({ where: { id: interviewId } })).toBeNull();
    expect(fs.existsSync(artifact.filePath)).toBe(false);
    expect(await prisma.generatedArtifact.count({ where: { interviewId } })).toBe(0);
    expect(
      await prisma.auditLog.count({
        where: { entityType: 'Interview', entityId: interviewId, action: 'INTERVIEW_WITHDRAWN' },
      })
    ).toBe(1);
  });

  it('cancels a pending request on non-confirm messages and blocks confirm on damaged snapshots', async () => {
    const prisma = testDb.getPrisma();
    const userId = `withdraw-bad-${randomUUID()}`;
    const interviewId = await setupActive(userId, 'anonymize');
    await prisma.interview.update({
      where: { id: interviewId },
      data: { consentSnapshot: { text: 'broken' }, withdrawalRequestedAt: new Date() },
    });
    const blocked = await service.processStreamMessage(
      envelope('确认撤回', randomUUID(), userId),
      0,
      prisma
    );
    expect(blocked.success).toBe(false);
    expect(await prisma.interview.findUnique({ where: { id: interviewId } })).not.toBeNull();
    await service.processStreamMessage(envelope('随便聊聊', randomUUID(), userId), 0, prisma);
    expect(
      (await prisma.interview.findUnique({ where: { id: interviewId } }))?.withdrawalRequestedAt
    ).toBeNull();
  });
});
