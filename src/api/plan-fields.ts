// @no-test-required: covered by tests/plans-api.test.ts, tests/interview-plan-members-phone.test.ts and tests/admin-plan-route-csrf.test.ts
/** The optional plan fields shared by the create and update endpoints. */
export interface EditablePlanFields {
  description?: string | undefined;
  targetDate?: string | undefined;
  schedule?: string | undefined;
}

/**
 * An EMPTY targetDate means the field was cleared, not set to the epoch.
 *
 * A browser serialises an empty date input as `''`; passing that on would either
 * become an Invalid Date or overwrite the column with garbage, so it is dropped and
 * the existing value survives.
 */
export function hasTargetDate(input: EditablePlanFields): input is EditablePlanFields & {
  targetDate: string;
} {
  return input.targetDate != null && input.targetDate !== '';
}

/**
 * The optional fields for `createPlan`, which takes a real Date.
 *
 * Separate from `planUpdateFields` because the two services disagree on the type --
 * create takes a Date, update takes the raw string and converts it itself.
 */
export function createPlanFields(input: EditablePlanFields): {
  description?: string;
  targetDate?: Date;
  schedule?: string;
} {
  const { targetDate, ...rest } = sharedPlanFields(input);
  return {
    ...rest,
    ...(targetDate !== undefined ? { targetDate: new Date(targetDate) } : {}),
  };
}

/** The description/schedule/targetDate fields that create and update copy as-is. */
function sharedPlanFields(input: EditablePlanFields): {
  description?: string;
  targetDate?: string;
  schedule?: string;
} {
  return {
    ...(input.description != null ? { description: input.description } : {}),
    ...(hasTargetDate(input) ? { targetDate: input.targetDate } : {}),
    ...(input.schedule != null ? { schedule: input.schedule } : {}),
  };
}

/** The optional fields for `updatePlan`, which accepts the raw date string. */
export function planUpdateFields(input: EditablePlanFields): {
  description?: string;
  targetDate?: string;
  schedule?: string;
} {
  return sharedPlanFields(input);
}
