import { describe, expect, it, vi } from 'vitest';
import * as buildHelpers from '../src/server-build-helpers.js';
import * as taskHelpers from '../src/server-task-helpers.js';
import { followupConstants } from '../src/services/followup.service.js';
import type { PrismaClient } from '../src/utils/prisma-client.js';

/**
 * @test REFACTOR-MANY-EXPORTS
 * @intent The three Gate 4 `many-exports` warnings were removed by grouping the
 *   followup constants into one namespace and extracting cohesive server helpers
 *   into two focused modules. This pins the new public surface so a future edit
 *   cannot silently re-scatter those exports back into the original modules.
 * @covers followupConstants membership, extracted build/task helper availability,
 *   totalQuestionsOf guard behavior that was previously untested
 */

describe('followupConstants namespace', () => {
  it('groups all three response-shaping constants with their original values', () => {
    expect(followupConstants).toEqual({
      FORCED_NEXT_LEAD_IN: '感谢您刚才的分享。我们接着聊下一个问题：',
      MAX_QUESTION_MARKS: 1,
      FALLBACK_RESPONSE: '感谢您的回答，我们继续下一个话题。',
    });
  });
});

describe('extracted server helper modules', () => {
  it('exposes every build helper from its own module', () => {
    const names = [
      'createFastify',
      'isPackageResolvable',
      'createLoggerConfig',
      'createNunjucksEngine',
      'assertSessionEnv',
      'checkAdminPasswordHash',
      'buildContentSecurityPolicy',
      'addSecurityHeadersHook',
      'registerBodyParsers',
      'registerObservability',
    ] as const;
    for (const name of names) {
      expect(typeof buildHelpers[name]).toBe('function');
    }
  });

  it('exposes every scheduled-task helper from its own module', () => {
    const names = [
      'scheduleAuditCleanup',
      'sendTimeoutNudge',
      'questionsInContent',
      'totalQuestionsOf',
      'scheduleTimeoutSweep',
    ] as const;
    for (const name of names) {
      expect(typeof taskHelpers[name]).toBe('function');
    }
  });
});

describe('totalQuestionsOf (previously unguarded)', () => {
  it('returns 0 without touching the database when no template id is given', async () => {
    const findUnique = vi.fn();
    const prisma = { template: { findUnique } } as unknown as PrismaClient;
    await expect(taskHelpers.totalQuestionsOf(prisma, undefined)).resolves.toBe(0);
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('counts the questions of the loaded template content', async () => {
    const findUnique = vi.fn().mockResolvedValue({
      id: 'tpl-1',
      content: JSON.stringify({ questions: ['a', 'b', 'c'] }),
    });
    const prisma = { template: { findUnique } } as unknown as PrismaClient;
    await expect(taskHelpers.totalQuestionsOf(prisma, 'tpl-1')).resolves.toBe(3);
    expect(findUnique).toHaveBeenCalledWith({ where: { id: 'tpl-1' } });
  });

  it('returns 0 when the template lookup rejects', async () => {
    const findUnique = vi.fn().mockRejectedValue(new Error('db down'));
    const prisma = { template: { findUnique } } as unknown as PrismaClient;
    await expect(taskHelpers.totalQuestionsOf(prisma, 'tpl-1')).resolves.toBe(0);
  });
});
