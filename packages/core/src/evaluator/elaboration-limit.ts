/** Steps each compile-time evaluation may take during elaboration unless the host raises it. */
export const DEFAULT_ELABORATION_STEP_LIMIT = 100_000;

let active = DEFAULT_ELABORATION_STEP_LIMIT;

/** Run synchronous checking or emitting work with `limit` steps for each form hook and compile-time evaluation. */
export function withElaborationStepLimit<T>(limit: number | undefined, work: () => T): T {
  if (limit === undefined) return work();
  const previous = active;
  active = limit;
  try {
    return work();
  } finally {
    active = previous;
  }
}

/** The step limit for the current check or emit. */
export function elaborationStepLimit(): number {
  return active;
}
