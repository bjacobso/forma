type Domains = Readonly<Record<string, readonly unknown[]>>;
type Input<D extends Domains> = { readonly [K in keyof D]: D[K][number] };

/** Compare pure synchronous evaluators in sorted field order, last field varying fastest. */
export function findInputDifference<const D extends Domains, T>(
  domains: D,
  options: {
    readonly limit: number;
    readonly before: (input: Input<D>) => T;
    readonly after: (input: Input<D>) => T;
    readonly equal: (before: T, after: T) => boolean;
  },
): { status: "limit" | "exhausted"; checked: number }
  | { status: "different"; checked: number; input: Input<D>; before: T; after: T } {
  if (!Number.isSafeInteger(options.limit) || options.limit < 0) throw new RangeError("Expected a non-negative integer limit");
  const keys = Object.keys(domains).sort();
  const values = keys.map(key => domains[key]!);
  if (values.some(v => !Array.isArray(v))) throw new TypeError("Expected arrays of candidate values");
  if (values.some(v => !v.length)) return { status: "exhausted", checked: 0 };
  const indices = keys.map(() => 0);
  let checked = 0;
  while (checked < options.limit) {
    const input = Object.fromEntries(keys.map((key, i) => [key, values[i]![indices[i]!]])) as Input<D>;
    const before = options.before(input);
    const after = options.after(input);
    checked++;
    if (!options.equal(before, after)) return { status: "different", checked, input, before, after };
    let i = keys.length - 1;
    for (; i >= 0; i--) {
      indices[i] = indices[i]! + 1;
      if (indices[i]! < values[i]!.length) break;
      indices[i] = 0;
    }
    if (i < 0) return { status: "exhausted", checked };
  }
  return { status: "limit", checked };
}
