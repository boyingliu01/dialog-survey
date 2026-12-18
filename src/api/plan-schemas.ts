// @no-test-required: covered by tests/plans-api.test.ts (createPlanSchema validation)
import { z } from 'zod';

const createPlanSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  templateId: z.string().uuid(),
  targetDate: z.string().optional(),
  schedule: z.string().optional(),
});

export { createPlanSchema };
