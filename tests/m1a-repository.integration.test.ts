import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { InterviewState } from '../src/core/types/index.js';
import {
  InterviewStateRepository,
  normalizeStrategyForStorage,
} from '../src/repositories/interview-state.repository.js';
import { TestDatabase } from './helpers/test-db.js';

function makeState(overrides: Partial<InterviewState> = {}): InterviewState {
  return {
    userId: 'm1a-user',
    templateId: 'm1a-template',
    interviewId: 'm1a-interview',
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
    ...overrides,
  };
}

function requireState(state: InterviewState | null): InterviewState {
  if (!state) throw new Error('expected an interview state');
  return state;
}

describe('M1a repository integration (AC-M1-03/07/09)', () => {
  let testDb: TestDatabase;
  let repo: InterviewStateRepository;
  let templateId: string;
  let createdInterviews: string[];

  beforeAll(async () => {
    testDb = new TestDatabase();
    await testDb.setup();
    repo = new InterviewStateRepository(testDb.getPrisma());
  });

  beforeEach(async () => {
    createdInterviews = [];
    const template = await testDb.getPrisma().template.create({
      data: {
        name: 'M1a Template',
        content: JSON.stringify({ invitationPrompt: 'Hello', questions: ['Q1', 'Q2'] }),
        status: 'DRAFT',
      },
    });
    templateId = template.id;
  });

  afterEach(async () => {
    await testDb.cleanup({ interviews: createdInterviews, templates: [templateId] });
  });

  afterAll(async () => {
    await testDb.teardown();
  });

  it('normalizes strategies at the persistence boundary', () => {
    expect(normalizeStrategyForStorage(1)).toBe(1);
    expect(normalizeStrategyForStorage(10)).toBe(10);
    expect(normalizeStrategyForStorage(0)).toBeNull();
    expect(normalizeStrategyForStorage(11)).toBeNull();
    expect(normalizeStrategyForStorage(1.5)).toBeNull();
    expect(normalizeStrategyForStorage('10')).toBeNull();
    expect(normalizeStrategyForStorage(undefined)).toBeNull();
  });

  it('persists valid Response.strategy, stores NULL for invalid values and reloads strategy', async () => {
    const userId = 'm1a-user-strategy';
    const interviewId = await repo.createInterview(userId, templateId);
    createdInterviews.push(interviewId);

    const state = makeState({
      userId,
      templateId,
      interviewId,
      status: 'ACTIVE',
      pendingResponses: [
        { questionId: 'q0', content: 'valid', isFollowup: false, followupDepth: 0, strategy: 7 },
        { questionId: 'q0', content: 'invalid', isFollowup: false, followupDepth: 0, strategy: 11 },
      ],
    });
    await repo.saveFullState(interviewId, state);

    const prisma = testDb.getPrisma();
    const rows = await prisma.response.findMany({ where: { interviewId } });
    const byContent = Object.fromEntries(rows.map((row) => [row.content, row.strategy]));
    expect(byContent['valid']).toBe(7);
    expect(byContent['invalid']).toBeNull();

    const loaded = requireState(await repo.loadFullState(interviewId, userId));
    expect(loaded?.responses.find((r) => r.content === 'valid')?.strategy).toBe(7);
    expect(loaded?.responses.find((r) => r.content === 'invalid')?.strategy).toBeUndefined();

    // saveState delete/create path also preserves valid strategies.
    loaded.status = 'ACTIVE';
    await repo.saveState({ interviewId, state: loaded, version: loaded.version });
    const rowsAfterSaveState = await prisma.response.findMany({ where: { interviewId } });
    const byContentAfter = Object.fromEntries(
      rowsAfterSaveState.map((row) => [row.content, row.strategy])
    );
    expect(byContentAfter['valid']).toBe(7);
    expect(byContentAfter['invalid']).toBeNull();
  });

  it('writes ratingPromptedAt only from explicit state marker and never overwrites it', async () => {
    const userId = 'm1a-user-marker';
    const interviewId = await repo.createInterview(userId, templateId);
    createdInterviews.push(interviewId);
    const prisma = testDb.getPrisma();
    const marker = new Date('2026-01-02T03:04:05.000Z');

    const state = makeState({
      userId,
      templateId,
      interviewId,
      status: 'COMPLETED',
      ratingPromptedAt: marker,
      pendingMessages: [{ role: 'assistant', content: 'closing with invitation' }],
    });
    await repo.saveFullState(interviewId, state);
    expect(
      (await prisma.interview.findUnique({ where: { id: interviewId } }))?.ratingPromptedAt
    ).toEqual(marker);

    const loaded = requireState(await repo.loadFullState(interviewId, userId));
    expect(loaded.ratingPromptedAt).toEqual(marker);
    loaded.status = 'COMPLETED';
    loaded.ratingPromptedAt = new Date('2026-02-03T00:00:00.000Z');
    loaded.pendingMessages = [{ role: 'assistant', content: 'second closing' }];
    await repo.saveFullState(interviewId, loaded);
    expect(
      (await prisma.interview.findUnique({ where: { id: interviewId } }))?.ratingPromptedAt
    ).toEqual(marker);
  });

  it('does not write ratingPromptedAt without the explicit marker, including via saveState', async () => {
    const userId = 'm1a-user-no-marker';
    const interviewId = await repo.createInterview(userId, templateId);
    createdInterviews.push(interviewId);
    const prisma = testDb.getPrisma();

    const state = makeState({
      userId,
      templateId,
      interviewId,
      status: 'COMPLETED',
      pendingMessages: [{ role: 'assistant', content: 'closing without marker' }],
    });
    await repo.saveFullState(interviewId, state);
    expect(
      (await prisma.interview.findUnique({ where: { id: interviewId } }))?.ratingPromptedAt
    ).toBeNull();

    const loaded = requireState(await repo.loadFullState(interviewId, userId));
    loaded.status = 'COMPLETED';
    loaded.ratingPromptedAt = new Date('2026-02-03T00:00:00.000Z');
    await repo.saveState({ interviewId, state: loaded, version: loaded.version });
    expect(
      (await prisma.interview.findUnique({ where: { id: interviewId } }))?.ratingPromptedAt
    ).toBeNull();
  });

  it('finds the latest prompted COMPLETED interview and conditionally records one rating', async () => {
    const userId = 'm1a-user-rating';
    const prisma = testDb.getPrisma();
    const firstId = await repo.createInterview(userId, templateId);
    const secondId = await repo.createInterview(userId, templateId);
    const otherId = await repo.createInterview(userId, templateId);
    createdInterviews.push(firstId, secondId, otherId);

    await prisma.interview.update({
      where: { id: firstId },
      data: {
        status: 'COMPLETED',
        ratingPromptedAt: new Date('2026-01-01T00:00:00.000Z'),
        completedAt: new Date('2026-01-01T00:00:00.000Z'),
      },
    });
    await prisma.interview.update({
      where: { id: secondId },
      data: {
        status: 'COMPLETED',
        ratingPromptedAt: new Date('2026-01-02T00:00:00.000Z'),
        completedAt: new Date('2026-01-02T00:00:00.000Z'),
      },
    });
    await prisma.interview.update({
      where: { id: otherId },
      data: { status: 'COMPLETED', completedAt: new Date('2026-01-03T00:00:00.000Z') },
    });

    const latest = await repo.findLatestPromptedInterview(userId);
    expect(latest?.id).toBe(secondId);
    expect(latest?.respondentRating).toBeNull();

    expect(await repo.recordRespondentRating(secondId, userId, 4)).toBe(1);
    expect((await prisma.interview.findUnique({ where: { id: secondId } }))?.respondentRating).toBe(
      4
    );
    // Already rated: no overwrite.
    expect(await repo.recordRespondentRating(secondId, userId, 5)).toBe(0);
    expect((await prisma.interview.findUnique({ where: { id: secondId } }))?.respondentRating).toBe(
      4
    );
    // Wrong user / uninvited interview: no update.
    expect(await repo.recordRespondentRating(secondId, 'another-user', 5)).toBe(0);
    expect(await repo.recordRespondentRating(otherId, userId, 5)).toBe(0);

    const loadedLatest = await repo.findLatestPromptedInterview(userId);
    expect(loadedLatest?.respondentRating).toBe(4);
    expect(await repo.findLatestPromptedInterview('other-user')).toBeNull();
  });
});
