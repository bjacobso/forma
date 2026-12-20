/** Explicit value flow within one scope. Labels may include source locations. */
export function traceRelationFlow<L, S extends { readonly variable: string }>(
  sources: Iterable<readonly [string, L]>,
  aliases: Iterable<{ readonly from: string; readonly to: string }>,
  sinks: readonly S[],
  allowed: (label: L, sink: S) => boolean,
) {
  const next = new Map<string, Set<string>>();
  for (const { from, to } of aliases) {
    const targets = next.get(from) ?? new Set<string>();
    targets.add(to);
    next.set(from, targets);
  }
  const labels = new Map<string, Set<L>>();
  const queue: [string, L][] = [];
  function mark(variable: string, label: L) {
    const known = labels.get(variable) ?? new Set<L>();
    if (known.has(label)) return;
    known.add(label);
    labels.set(variable, known);
    queue.push([variable, label]);
  }
  for (const [variable, label] of sources) mark(variable, label);
  for (const [variable, label] of queue) {
    for (const target of next.get(variable) ?? []) mark(target, label);
  }
  const violations: { label: L; sink: S }[] = [];
  for (const sink of sinks) for (const label of labels.get(sink.variable) ?? []) {
    if (!allowed(label, sink)) violations.push({ label, sink });
  }
  return { labels, violations };
}
