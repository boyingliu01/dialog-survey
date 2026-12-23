// @no-test-required: shared seed fixture exercised by tests/baseline-metrics.test.ts
import type { PrismaClient } from '../../src/utils/prisma-client.js';

const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const FUTURE = new Date('2099-01-01T00:00:00.000Z');

function minutesBefore(base: number, minutes: number): Date {
  return new Date(base - minutes * MINUTE_MS);
}

/**
 * Seed the main 1.x baseline dataset: interviews covering every duration and
 * drop-off branch, and templates covering valid/missing/empty/wrong-type/
 * invalid-JSON/vertical-tab/NBSP-BOM/literal-v content.
 */
export async function seedV1BaselineFixture(prisma: PrismaClient): Promise<void> {
  const base = Date.now();
  const createdAt = new Date(base - 2 * HOUR_MS);

  const validContent = JSON.stringify({
    invitationPrompt: '您好',
    questions: ['问题一'],
    closingMessage: '谢谢',
    respondentValue: { headline: '  Valid Headline  ' },
    hostStyle: { id: '  host-1  ' },
    consent: { text: '  I agree  ' },
  });
  const templates = [
    ['tpl-01-valid', 'Valid', validContent, createdAt],
    [
      'tpl-02-missing',
      'Missing',
      JSON.stringify({ invitationPrompt: 'x', questions: ['q'] }),
      createdAt,
    ],
    ['tpl-03-empty', 'Empty', '{}', createdAt],
    [
      'tpl-04-wrong',
      'Wrong type',
      JSON.stringify({ respondentValue: 'str', hostStyle: [], consent: { text: 42 } }),
      createdAt,
    ],
    ['tpl-05-invalid', 'Invalid JSON', '{invalid json', createdAt],
    [
      'tpl-06-vtab',
      'Vertical tab',
      JSON.stringify({
        respondentValue: { headline: '\u000B' },
        hostStyle: { id: '\u000B' },
        consent: { text: '\u000B' },
      }),
      createdAt,
    ],
    [
      'tpl-07-nbsp',
      'NBSP BOM',
      JSON.stringify({
        respondentValue: { headline: '\u00A0' },
        hostStyle: { id: '\uFEFF' },
        consent: { text: '\u00A0' },
      }),
      createdAt,
    ],
    [
      'tpl-08-vliteral',
      'Literal v',
      JSON.stringify({
        respondentValue: { headline: 'v' },
        hostStyle: { id: 'v' },
        consent: { text: 'v' },
      }),
      createdAt,
    ],
    ['tpl-09-future', 'Future', validContent, FUTURE],
  ] as const;
  await prisma.template.createMany({
    data: templates.map(([id, name, content, created]) => ({
      id,
      name,
      content,
      status: 'PUBLISHED',
      createdAt: created,
      updatedAt: created,
    })),
  });

  const templateId = 'tpl-01-valid';
  const interviews = [
    ['iv-valid-1', 'u1', 'COMPLETED', minutesBefore(base, 60), minutesBefore(base, 50), createdAt],
    ['iv-valid-2', 'u1', 'COMPLETED', minutesBefore(base, 40), minutesBefore(base, 20), createdAt],
    ['iv-missing-start', 'u2', 'COMPLETED', null, minutesBefore(base, 30), createdAt],
    ['iv-missing-end', 'u3', 'COMPLETED', minutesBefore(base, 50), null, createdAt],
    ['iv-negative', 'u4', 'COMPLETED', minutesBefore(base, 20), minutesBefore(base, 30), createdAt],
    ['iv-active-dropoff', 'u5', 'ACTIVE', minutesBefore(base, 30), null, createdAt],
    ['iv-no-assistant', 'u6', 'ACTIVE', minutesBefore(base, 30), null, createdAt],
    ['iv-response-present', 'u7', 'ACTIVE', minutesBefore(base, 30), null, createdAt],
    ['iv-future-assistant', 'u8', 'ACTIVE', minutesBefore(base, 30), null, createdAt],
    ['iv-future-response', 'u9', 'ACTIVE', minutesBefore(base, 30), null, createdAt],
    ['iv-pending', 'u10', 'PENDING', null, null, createdAt],
    [
      'iv-future-interview',
      'u11',
      'COMPLETED',
      minutesBefore(base, 60),
      minutesBefore(base, 50),
      FUTURE,
    ],
  ] as const;
  await prisma.interview.createMany({
    data: interviews.map(([id, userId, status, startedAt, completedAt, created]) => ({
      id,
      userId,
      templateId,
      status,
      startedAt,
      completedAt,
      createdAt: created,
      updatedAt: created,
    })),
  });

  await prisma.message.createMany({
    data: [
      {
        id: 'msg-valid-1',
        interviewId: 'iv-valid-1',
        role: 'assistant',
        content: 'a',
        createdAt: minutesBefore(base, 55),
      },
      {
        id: 'msg-valid-2',
        interviewId: 'iv-valid-2',
        role: 'assistant',
        content: 'a',
        createdAt: minutesBefore(base, 35),
      },
      {
        id: 'msg-active-dropoff',
        interviewId: 'iv-active-dropoff',
        role: 'assistant',
        content: 'a',
        createdAt: minutesBefore(base, 25),
      },
      {
        id: 'msg-no-assistant',
        interviewId: 'iv-no-assistant',
        role: 'user',
        content: 'u',
        createdAt: minutesBefore(base, 25),
      },
      {
        id: 'msg-response-present',
        interviewId: 'iv-response-present',
        role: 'assistant',
        content: 'a',
        createdAt: minutesBefore(base, 25),
      },
      {
        id: 'msg-future-assistant',
        interviewId: 'iv-future-assistant',
        role: 'assistant',
        content: 'a',
        createdAt: FUTURE,
      },
      {
        id: 'msg-future-response',
        interviewId: 'iv-future-response',
        role: 'assistant',
        content: 'a',
        createdAt: minutesBefore(base, 25),
      },
    ],
  });

  await prisma.response.createMany({
    data: [
      {
        id: 'resp-valid-1',
        interviewId: 'iv-valid-1',
        questionId: 'q1',
        content: 'r',
        createdAt: minutesBefore(base, 52),
      },
      {
        id: 'resp-valid-2',
        interviewId: 'iv-valid-2',
        questionId: 'q1',
        content: 'r',
        createdAt: minutesBefore(base, 25),
      },
      {
        id: 'resp-response-present',
        interviewId: 'iv-response-present',
        questionId: 'q1',
        content: 'r',
        createdAt: minutesBefore(base, 24),
      },
      {
        id: 'resp-future-response',
        interviewId: 'iv-future-response',
        questionId: 'q1',
        content: 'r',
        createdAt: FUTURE,
      },
    ],
  });
}

/**
 * Seed a dataset whose started-based denominators are zero (one PENDING
 * interview, one valid template).
 */
export async function seedV1BaselineZeroDenominatorFixture(prisma: PrismaClient): Promise<void> {
  const base = Date.now();
  const createdAt = new Date(base - HOUR_MS);
  await prisma.template.create({
    data: {
      id: 'tpl-zero-valid',
      name: 'Zero valid',
      content: JSON.stringify({
        respondentValue: { headline: 'headline' },
        hostStyle: { id: 'host' },
        consent: { text: 'consent' },
      }),
      status: 'PUBLISHED',
      createdAt,
      updatedAt: createdAt,
    },
  });
  await prisma.interview.create({
    data: {
      id: 'iv-zero-pending',
      userId: 'u-zero',
      templateId: 'tpl-zero-valid',
      status: 'PENDING',
      startedAt: null,
      completedAt: null,
      createdAt,
      updatedAt: createdAt,
    },
  });
}
