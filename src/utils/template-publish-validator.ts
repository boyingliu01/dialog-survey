import { parseTemplateContent, validateTemplatePublishContent } from './consent-policy.js';

export class TemplatePublishValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TemplatePublishValidationError';
  }
}

/** Validate a template's content before it is stored in PUBLISHED state. */
export function assertTemplatePublishableContent(content: Record<string, unknown>): void {
  const result = validateTemplatePublishContent(content);
  if (!result.ok) throw new TemplatePublishValidationError(result.message);
}

export function templateContentObject(contentJson: string): Record<string, unknown> {
  return parseTemplateContent(contentJson);
}
