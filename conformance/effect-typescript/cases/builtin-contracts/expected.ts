import { Option } from "effect";

const __formaInt = (value: number): number => {
  if (!Number.isSafeInteger(value)) throw new RangeError("Int outside the safe integer range");
  return value === 0 ? 0 : value;
};

const __formaDistinct = <T,>(items: ReadonlyArray<T>): ReadonlyArray<T> => {
  const seen = new Set<T>();
  return items.filter(item => {
    if (seen.has(item)) return false;
    seen.add(item);
    return true;
  });
};

export const reversed = (xs: ReadonlyArray<number>): ReadonlyArray<number> => [...xs].reverse();

export const root = (x: number): number => Math.sqrt(x);

export const appended = (xs: ReadonlyArray<number>, x: number): ReadonlyArray<number> => [...xs, x];

export const concatenated = (
  xs: ReadonlyArray<number>,
  ys: ReadonlyArray<number>,
): ReadonlyArray<number> =>
  [...xs, ...ys];

export const collected = (
  init: ReadonlyArray<number>,
  xs: ReadonlyArray<number>,
): ReadonlyArray<number> =>
  xs.reduce<ReadonlyArray<number>>((acc, item) => [...acc, item], init);

export const quotient = (x: number, y: number): number => __formaInt(Math.trunc(x / y));

export const ordered = (xs: ReadonlyArray<string>): ReadonlyArray<string> => __formaDistinct(xs);

export const remaining = (xs: ReadonlyArray<number>): ReadonlyArray<number> =>
  __formaDistinct(xs).slice(1);

export const tail = (xs: ReadonlyArray<number>): ReadonlyArray<number> =>
  __formaDistinct(xs.slice(1));

export const firstFlag = (xs: ReadonlyArray<boolean>): boolean =>
  Option.getOrElse(Option.fromUndefinedOr(xs[0]), (): boolean => true);

export const itemAt = (xs: ReadonlyArray<number>, index: number): number =>
  Option.getOrElse(Option.fromUndefinedOr(xs[index]), (): number => -1);
