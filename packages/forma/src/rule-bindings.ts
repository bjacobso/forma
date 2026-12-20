export interface RuleBinding {
  readonly variable: string;
  /** All inputs must be bound before this output can bind. */
  readonly inputs: readonly string[];
}

/** Resolve unordered positive clauses and computed bindings to a least fixed point. */
export function checkRuleBindings<U extends { readonly variable: string }>(
  positive: Iterable<string>, computed: readonly RuleBinding[], uses: readonly U[],
) {
  const bound = new Set(positive);
  const pending = computed.map(binding => new Set(binding.inputs));
  const waiting = new Map<string, number[]>();
  const queue = [...bound];
  computed.forEach(({ variable }, i) => {
    if (!pending[i]!.size && !bound.has(variable)) {
      bound.add(variable);
      queue.push(variable);
    }
    for (const input of pending[i]!) {
      const list = waiting.get(input) ?? [];
      list.push(i);
      waiting.set(input, list);
    }
  });
  for (const input of queue) for (const i of waiting.get(input) ?? []) {
    const remaining = pending[i]!;
    remaining.delete(input);
    const output = computed[i]!.variable;
    if (!remaining.size && !bound.has(output)) {
      bound.add(output);
      queue.push(output);
    }
  }
  return {
    bound,
    unresolved: computed.filter((_, i) => pending[i]!.size > 0),
    unbound: uses.filter(use => !bound.has(use.variable)),
  };
}
