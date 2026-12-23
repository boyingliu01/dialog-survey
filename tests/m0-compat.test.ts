import { describe, expect, it, vi } from 'vitest';
import { loadTemplateContent } from '../src/core/nodes/template-utils.js';
import type { PrismaClient } from '../src/utils/prisma-client.js';

const mockFindById = vi.fn();

vi.mock('../src/repositories/template.repository.js', () => ({
  TemplateRepository: class {
    findById = mockFindById;
  },
}));

describe('1.x legacy template compatibility', () => {
  it('reads a template whose content only has the legacy fields', async () => {
    const legacyContent = {
      invitationPrompt: '您好！我们想听听您的想法。',
      questions: ['第一个问题？', '第二个问题？'],
      closingMessage: '谢谢您的参与！',
    };
    mockFindById.mockResolvedValue({
      id: 'tpl-legacy',
      name: '旧版模板',
      content: JSON.stringify(legacyContent),
    });

    const content = await loadTemplateContent('tpl-legacy', {} as PrismaClient);

    expect(content.invitationPrompt).toBe(legacyContent.invitationPrompt);
    expect(content.questions).toEqual(legacyContent.questions);
    expect(content.closingMessage).toBe(legacyContent.closingMessage);
    expect(content.name).toBe('旧版模板');
  });
});
