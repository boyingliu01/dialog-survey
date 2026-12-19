import { dimensionsArraySchema } from '../schemas/dimensions.js';
import type { PrismaClient } from '../utils/prisma-client.js';

type TemplateDimensionInput = {
  id: string;
  label: string;
  description?: string;
  keywords?: string[];
};

export async function updateTemplateDimensions(
  prisma: PrismaClient,
  templateId: string,
  dimensions: TemplateDimensionInput[]
) {
  dimensionsArraySchema.parse(dimensions);

  return prisma.template.update({
    where: { id: templateId },
    data: { dimensions, updatedAt: new Date() },
  });
}

/**
 * Service facade so API routes can update template dimensions without
 * holding a raw PrismaClient (REQ-181).
 */
export class TemplateDimensionService {
  constructor(private prisma: PrismaClient) {}

  updateTemplateDimensions(templateId: string, dimensions: TemplateDimensionInput[]) {
    return updateTemplateDimensions(this.prisma, templateId, dimensions);
  }
}
